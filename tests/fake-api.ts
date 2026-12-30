/** A fake Lexful API for tests: no network, no real account. */
import { type ClientOptions, LexfulClient } from "../src/client.ts";

export interface Call {
	method: string;
	url: URL;
	headers: Headers;
	body: string | undefined;
}

export type Handler = (call: Call) => Response | Promise<Response>;

/** A JWT whose `exp` is `secondsFromNow` away. The signature is fake; the client doesn't check it. */
export function makeJwt(secondsFromNow: number): string {
	const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
	const exp = Math.floor(Date.now() / 1000) + secondsFromNow;
	return `${part({ alg: "none" })}.${part({ exp })}.signature`;
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

/**
 * Builds a client wired to a fake API. Token requests are answered automatically
 * (by `tokens`, in order, then the last one forever); everything else goes to `handler`.
 */
export function setup(
	handler: Handler,
	options: Partial<ClientOptions> & { tokens?: string[]; tokenDelayMs?: number } = {},
) {
	const calls: Call[] = [];
	const tokenCalls: Call[] = [];
	const sleeps: number[] = [];
	const tokens = options.tokens ?? [makeJwt(3600)];

	const fakeFetch = async (url: string, init: RequestInit) => {
		const call: Call = {
			method: init.method ?? "GET",
			url: new URL(url),
			headers: new Headers(init.headers),
			body: typeof init.body === "string" ? init.body : undefined,
		};
		if (call.url.pathname === "/v1/auth/token") {
			tokenCalls.push(call);
			if (options.tokenDelayMs) await Bun.sleep(options.tokenDelayMs);
			const token = tokens[Math.min(tokenCalls.length - 1, tokens.length - 1)];
			return json({ token });
		}
		calls.push(call);
		return handler(call);
	};

	const client = new LexfulClient({
		accountId: "acct-1",
		keyId: "key-1",
		keySecret: "secret-1",
		baseUrl: "https://lexful.test",
		fetch: fakeFetch,
		sleep: async ms => {
			sleeps.push(ms);
		},
		...options,
	});
	return { client, calls, tokenCalls, sleeps };
}
