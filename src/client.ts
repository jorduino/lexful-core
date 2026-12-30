/**
 * Low-level transport for the Lexful REST API: auth, requests, retries, paging and safety modes.
 * It knows nothing about asset types; helpers for those live in a layer on top of this one.
 */

export type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
export type QueryValue = string | number | boolean | readonly string[] | undefined;
export type Query = Record<string, QueryValue>;

/**
 * live:      every call goes through.
 * read-only: GETs go through; any write throws ReadOnlyError before touching the network.
 * record:    GETs go through; writes are not sent but collected in `client.recorded` (a dry run).
 */
export type Mode = "live" | "read-only" | "record";

/** What the onRequest hook receives. Never contains headers or bodies, so it is safe to log. */
export interface RequestInfo {
	method: Method;
	path: string;
	status: number | undefined;
	durationMs: number;
	attempt: number;
	error: string | undefined;
}

/** A write captured in record mode. The body may contain secrets: don't print it carelessly. */
export interface RecordedWrite {
	method: Method;
	path: string;
	query: Query | undefined;
	body: unknown;
}

/** The shape every Lexful list endpoint returns. */
export interface Page<T> {
	items: T[];
	total: number;
}

/** The slice of `fetch` the client uses, so tests can pass a plain async function. */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface ClientOptions {
	accountId: string;
	keyId: string;
	keySecret: string;
	baseUrl?: string;
	mode?: Mode;
	maxRetries?: number;
	timeoutMs?: number;
	onRequest?: (info: RequestInfo) => void;
	/** Injected in tests; defaults to the global fetch. */
	fetch?: FetchLike;
	/** Injected in tests so retries don't actually wait; defaults to Bun.sleep. */
	sleep?: (ms: number) => Promise<void>;
}

export interface RequestOptions {
	query?: Query;
	body?: unknown;
}

/** Any non-2xx response from Lexful. Check `errorCode` rather than matching message text. */
export class LexfulError extends Error {
	readonly status: number;
	readonly errorCode: string | undefined;
	readonly developerMessage: string | undefined;
	readonly method: Method;
	readonly path: string;

	constructor(init: {
		status: number;
		message: string;
		errorCode?: string | undefined;
		developerMessage?: string | undefined;
		method: Method;
		path: string;
	}) {
		super(`${init.method} ${init.path} -> HTTP ${init.status}: ${init.message}`);
		this.name = "LexfulError";
		this.status = init.status;
		this.errorCode = init.errorCode;
		this.developerMessage = init.developerMessage;
		this.method = init.method;
		this.path = init.path;
	}
}

/** Thrown in read-only mode when code tries to write. */
export class ReadOnlyError extends Error {
	constructor(method: Method, path: string) {
		super(`Refusing ${method} ${path}: the client is read-only`);
		this.name = "ReadOnlyError";
	}
}

const DEFAULT_BASE_URL = "https://api.us.lexful.app";
const TOKEN_PATH = "/v1/auth/token";
const PAGE_SIZE = 1000;
/** Refresh this long before the token's stated expiry, so a request never races it. */
const REFRESH_MARGIN_MS = 60_000;
/** Used when the token isn't a JWT we can read an expiry from. Tokens last about 60 minutes. */
const FALLBACK_TOKEN_LIFETIME_MS = 55 * 60_000;

export class LexfulClient {
	readonly mode: Mode;
	/** Writes captured in record mode, in the order they were made. */
	readonly recorded: RecordedWrite[] = [];

	readonly #opts: Required<Omit<ClientOptions, "onRequest">> & Pick<ClientOptions, "onRequest">;
	#token: string | undefined;
	#tokenExpiresAt = 0;
	/** The token refresh in progress, shared by every caller that needs a token right now. */
	#refreshing: Promise<string> | undefined;

	constructor(options: ClientOptions) {
		this.mode = options.mode ?? "live";
		this.#opts = {
			baseUrl: DEFAULT_BASE_URL,
			mode: this.mode,
			maxRetries: 5,
			timeoutMs: 30_000,
			fetch: (input, init) => fetch(input, init),
			sleep: ms => Bun.sleep(ms),
			...options,
		};
		this.#opts.baseUrl = this.#opts.baseUrl.replace(/\/+$/, "");
	}

	/** One API call. Every other method goes through this. */
	async request<T>(method: Method, path: string, options: RequestOptions = {}): Promise<T> {
		if (method !== "GET") {
			if (this.mode === "read-only") throw new ReadOnlyError(method, path);
			if (this.mode === "record") {
				this.recorded.push({ method, path, query: options.query, body: options.body });
				return undefined as T;
			}
		}

		const url = this.#buildUrl(path, options.query);
		let refreshedFor401 = false;

		for (let attempt = 1; ; attempt++) {
			const token = await this.#getToken(refreshedFor401 && attempt === 1);
			const started = performance.now();
			let response: Response;

			try {
				response = await this.#opts.fetch(url, {
					method,
					headers: this.#headers(token, options.body !== undefined),
					body: options.body === undefined ? undefined : JSON.stringify(options.body),
					signal: AbortSignal.timeout(this.#opts.timeoutMs),
				});
			} catch (error) {
				// Network failure or timeout. A POST may already have been applied, so only retry the rest.
				const message = error instanceof Error ? error.message : String(error);
				this.#log({ method, path, status: undefined, started, attempt, error: message });
				if (method === "POST" || attempt > this.#opts.maxRetries) throw error;
				await this.#opts.sleep(backoffMs(attempt));
				continue;
			}

			this.#log({
				method,
				path,
				status: response.status,
				started,
				attempt,
				error: undefined,
			});

			if (response.ok) return (await readBody(response)) as T;

			if (response.status === 401 && !refreshedFor401) {
				// The token was rejected: get a fresh one and try once more.
				refreshedFor401 = true;
				this.#token = undefined;
				attempt = 0;
				continue;
			}

			if (this.#shouldRetry(method, response.status) && attempt <= this.#opts.maxRetries) {
				await this.#opts.sleep(retryAfterMs(response) ?? backoffMs(attempt));
				continue;
			}

			throw await toLexfulError(response, method, path);
		}
	}

	/** Yields every item of a list endpoint, fetching pages of 1000 as it goes. */
	async *paginate<T>(path: string, query: Query = {}): AsyncGenerator<T> {
		let offset = 0;
		while (true) {
			const page = await this.request<Page<T>>("GET", path, {
				query: { limit: PAGE_SIZE, ...query, offset },
			});
			if (!page?.items?.length) return;
			yield* page.items;
			offset += page.items.length;
			if (offset >= page.total) return;
		}
	}

	/** Every item of a list endpoint, as one array. */
	async getAll<T>(path: string, query: Query = {}): Promise<T[]> {
		const items: T[] = [];
		for await (const item of this.paginate<T>(path, query)) items.push(item);
		return items;
	}

	#shouldRetry(method: Method, status: number): boolean {
		if (status === 429) return true; // refused, nothing happened: safe for every method
		if (status >= 500) return method !== "POST"; // a POST may have been applied
		return false;
	}

	#headers(token: string, hasBody: boolean): Record<string, string> {
		const headers: Record<string, string> = {
			authorization: `Bearer ${token}`,
			"x-account-id": this.#opts.accountId,
		};
		// Lexful rejects a body-less request (e.g. DELETE) that says it carries JSON.
		if (hasBody) headers["content-type"] = "application/json";
		return headers;
	}

	#buildUrl(path: string, query: Query | undefined): string {
		const url = new URL(this.#opts.baseUrl + path);
		for (const [key, value] of Object.entries(query ?? {})) {
			if (value === undefined) continue;
			if (Array.isArray(value)) for (const v of value) url.searchParams.append(key, v);
			else url.searchParams.set(key, String(value));
		}
		return url.toString();
	}

	async #getToken(force: boolean): Promise<string> {
		if (!force && this.#token && Date.now() < this.#tokenExpiresAt - REFRESH_MARGIN_MS) {
			return this.#token;
		}
		// If a refresh is already running, wait for it instead of starting another.
		this.#refreshing ??= this.#fetchToken().finally(() => {
			this.#refreshing = undefined;
		});
		return this.#refreshing;
	}

	async #fetchToken(): Promise<string> {
		const response = await this.#opts.fetch(this.#opts.baseUrl + TOKEN_PATH, {
			method: "POST",
			headers: { "x-account-id": this.#opts.accountId, "content-type": "application/json" },
			body: JSON.stringify({ id: this.#opts.keyId, secret: this.#opts.keySecret }),
			signal: AbortSignal.timeout(this.#opts.timeoutMs),
		});
		if (!response.ok) throw await toLexfulError(response, "POST", TOKEN_PATH);

		const token = findToken(await readBody(response));
		if (!token) {
			throw new LexfulError({
				status: response.status,
				message: "token response had no recognisable token field",
				method: "POST",
				path: TOKEN_PATH,
			});
		}
		this.#token = token;
		this.#tokenExpiresAt = jwtExpiry(token) ?? Date.now() + FALLBACK_TOKEN_LIFETIME_MS;
		return token;
	}

	#log(entry: {
		method: Method;
		path: string;
		status: number | undefined;
		started: number;
		attempt: number;
		error: string | undefined;
	}): void {
		this.#opts.onRequest?.({
			method: entry.method,
			path: entry.path,
			status: entry.status,
			durationMs: Math.round(performance.now() - entry.started),
			attempt: entry.attempt,
			error: entry.error,
		});
	}
}

/** Builds a client from LEXFUL_ACCOUNT_ID / LEXFUL_KEY_ID / LEXFUL_KEY_SECRET (and optional LEXFUL_BASE). */
export function clientFromEnv(
	overrides: Partial<ClientOptions> = {},
	env: Record<string, string | undefined> = Bun.env,
): LexfulClient {
	const accountId = overrides.accountId ?? env["LEXFUL_ACCOUNT_ID"];
	const keyId = overrides.keyId ?? env["LEXFUL_KEY_ID"];
	const keySecret = overrides.keySecret ?? env["LEXFUL_KEY_SECRET"];
	const missing = [
		accountId ? null : "LEXFUL_ACCOUNT_ID",
		keyId ? null : "LEXFUL_KEY_ID",
		keySecret ? null : "LEXFUL_KEY_SECRET",
	].filter(Boolean);
	if (!accountId || !keyId || !keySecret) {
		throw new Error(`Missing ${missing.join(", ")} (set them in .env)`);
	}
	const baseUrl = overrides.baseUrl ?? env["LEXFUL_BASE"];
	return new LexfulClient({
		...overrides,
		accountId,
		keyId,
		keySecret,
		...(baseUrl ? { baseUrl } : {}),
	});
}

// --- helpers -------------------------------------------------------------------------------------

async function readBody(response: Response): Promise<unknown> {
	const text = await response.text();
	if (!text) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

async function toLexfulError(
	response: Response,
	method: Method,
	path: string,
): Promise<LexfulError> {
	const body = await readBody(response);
	const data = isRecord(body) ? body : {};
	return new LexfulError({
		status: response.status,
		message:
			stringField(data, "message") ?? (typeof body === "string" ? body : response.statusText),
		errorCode: stringField(data, "error_code"),
		developerMessage: stringField(data, "developer_message"),
		method,
		path,
	});
}

/** Lexful's token response field name is unconfirmed, so accept the common spellings. */
function findToken(body: unknown): string | undefined {
	const sources = isRecord(body) ? [body, isRecord(body["data"]) ? body["data"] : {}] : [];
	for (const source of sources) {
		for (const key of ["token", "access_token", "accessToken", "jwt"]) {
			const value = stringField(source, key);
			if (value) return value;
		}
	}
	return undefined;
}

/** The `exp` claim of a JWT, in milliseconds, or undefined if the token isn't a readable JWT. */
function jwtExpiry(token: string): number | undefined {
	const payload = token.split(".")[1];
	if (!payload) return undefined;
	try {
		const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
		const exp = isRecord(claims) ? claims["exp"] : undefined;
		return typeof exp === "number" ? exp * 1000 : undefined;
	} catch {
		return undefined;
	}
}

/** Honour a Retry-After header given in seconds. */
function retryAfterMs(response: Response): number | undefined {
	const seconds = Number(response.headers.get("retry-after"));
	return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

/** 1s, 2s, 4s, 8s... capped at 30s, plus up to 250ms of jitter. */
function backoffMs(attempt: number): number {
	return Math.min(30_000, 1000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 250);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" ? value : undefined;
}
