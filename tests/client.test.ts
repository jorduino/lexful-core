import { describe, expect, test } from "bun:test";
import {
	clientFromEnv,
	LexfulClient,
	LexfulError,
	ReadOnlyError,
	type RequestInfo,
} from "../src/client.ts";
import { type Call, json, makeJwt, setup } from "./fake-api.ts";

/** Awaits a promise that should reject with a LexfulError, and returns that error. */
async function lexfulError(promise: Promise<unknown>): Promise<LexfulError> {
	const error = await promise.then(
		() => undefined,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(LexfulError);
	return error as LexfulError;
}

/** Builds an env object without tripping the camelCase lint rule on LEXFUL_* keys. */
function env(entries: [string, string][]): Record<string, string> {
	return Object.fromEntries(entries);
}

// --- authentication -----------------------------------------------------------------------------

describe("authentication", () => {
	test("fetches a token lazily and reuses it", async () => {
		const { client, tokenCalls } = setup(() => json({ ok: true }));
		expect(tokenCalls).toHaveLength(0);

		await client.request("GET", "/v1/organizations");
		await client.request("GET", "/v1/organizations");

		expect(tokenCalls).toHaveLength(1);
		const body = JSON.parse(tokenCalls[0]?.body ?? "{}");
		expect(body).toEqual({ id: "key-1", secret: "secret-1" });
		expect(tokenCalls[0]?.headers.get("x-account-id")).toBe("acct-1");
	});

	test("sends the token and account id on every request", async () => {
		const token = makeJwt(3600);
		const { client, calls } = setup(() => json({}), { tokens: [token] });
		await client.request("GET", "/v1/organizations");
		expect(calls[0]?.headers.get("authorization")).toBe(`Bearer ${token}`);
		expect(calls[0]?.headers.get("x-account-id")).toBe("acct-1");
	});

	test("refreshes a token that is about to expire", async () => {
		// The first token expires in 30s, inside the 60s refresh margin.
		const { client, tokenCalls } = setup(() => json({}), {
			tokens: [makeJwt(30), makeJwt(3600)],
		});
		await client.request("GET", "/v1/organizations");
		await client.request("GET", "/v1/organizations");
		expect(tokenCalls).toHaveLength(2);
	});

	test("on a 401, refreshes once and retries", async () => {
		const first = makeJwt(3600);
		const second = makeJwt(3600) + "b";
		const { client, calls, tokenCalls } = setup(
			call =>
				call.headers.get("authorization") === `Bearer ${first}`
					? json({ message: "Unauthorized" }, 401)
					: json({ ok: true }),
			{ tokens: [first, second] },
		);

		const result = await client.request<{ ok: boolean }>("GET", "/v1/organizations");

		expect(result).toEqual({ ok: true });
		expect(tokenCalls).toHaveLength(2);
		expect(calls).toHaveLength(2);
	});

	test("a second 401 is thrown, not retried forever", async () => {
		const { client, calls } = setup(() => json({ status: 401, message: "Unauthorized" }, 401));
		const error = await lexfulError(client.request("GET", "/v1/organizations"));
		expect(error.status).toBe(401);
		expect(calls).toHaveLength(2);
	});

	test("simultaneous calls share one token refresh", async () => {
		const { client, tokenCalls } = setup(() => json({}), { tokenDelayMs: 20 });
		await Promise.all(
			Array.from({ length: 5 }, () => client.request("GET", "/v1/organizations")),
		);
		expect(tokenCalls).toHaveLength(1);
	});

	test("a failed token request throws a LexfulError", async () => {
		const client = new LexfulClient({
			accountId: "a",
			keyId: "k",
			keySecret: "s",
			fetch: async () => json({ message: "bad key" }, 403),
		});
		const error = await lexfulError(client.request("GET", "/v1/organizations"));
		expect(error.path).toBe("/v1/auth/token");
	});
});

// --- requests -----------------------------------------------------------------------------------

describe("requests", () => {
	test("sends Content-Type only when there is a body", async () => {
		const { client, calls } = setup(() => new Response(null, { status: 204 }));
		await client.request("DELETE", "/v1/assets/servers", {});
		await client.request("PATCH", "/v1/assets/servers/1", { body: { name: "x" } });

		expect(calls[0]?.headers.get("content-type")).toBeNull();
		expect(calls[0]?.body).toBeUndefined();
		expect(calls[1]?.headers.get("content-type")).toBe("application/json");
		expect(calls[1]?.body).toBe('{"name":"x"}');
	});

	test("an empty response body returns undefined", async () => {
		const { client } = setup(() => new Response(null, { status: 204 }));
		expect(await client.request("DELETE", "/v1/assets/servers/1")).toBeUndefined();
	});

	test("encodes arrays as repeated keys and drops undefined values", async () => {
		const { client, calls } = setup(() => json({}));
		await client.request("GET", "/v1/asset_types", {
			query: { names: ["servers", "workstations"], expand: "references", skip: undefined },
		});
		const params = calls[0]?.url.searchParams;
		expect(params?.getAll("names")).toEqual(["servers", "workstations"]);
		expect(params?.get("expand")).toBe("references");
		expect(params?.has("skip")).toBe(false);
	});

	test("turns an error response into a LexfulError with its error code", async () => {
		const { client } = setup(
			() =>
				new Response(
					'{"status":403,"message":"Organization is read-only","error_code":"ORGANIZATION_NOT_WRITABLE","developer_message":"license"}',
					{ status: 403 },
				),
		);
		const error = await lexfulError(
			client.request("PATCH", "/v1/assets/servers/1", { body: {} }),
		);

		expect(error.status).toBe(403);
		expect(error.errorCode).toBe("ORGANIZATION_NOT_WRITABLE");
		expect(error.developerMessage).toBe("license");
		expect(error.method).toBe("PATCH");
		expect(error.path).toBe("/v1/assets/servers/1");
	});
});

// --- retries ------------------------------------------------------------------------------------

describe("retries", () => {
	test("a 429 waits for Retry-After, then succeeds", async () => {
		let n = 0;
		const { client, sleeps } = setup(() =>
			++n === 1 ? json({}, 429, { "retry-after": "2" }) : json({ ok: true }),
		);
		expect(await client.request("GET", "/v1/organizations")).toEqual({ ok: true });
		expect(sleeps).toEqual([2000]);
	});

	test("a GET that gets a 503 is retried", async () => {
		let n = 0;
		const { client, calls } = setup(() => (++n < 3 ? json({}, 503) : json({ ok: true })));
		expect(await client.request("GET", "/v1/organizations")).toEqual({ ok: true });
		expect(calls).toHaveLength(3);
	});

	test("a POST that gets a 503 is NOT retried (it may have been created)", async () => {
		const { client, calls } = setup(() => json({ message: "unavailable" }, 503));
		await lexfulError(client.request("POST", "/v1/assets/servers", { body: { name: "x" } }));
		expect(calls).toHaveLength(1);
	});

	test("a POST that gets a 429 IS retried (nothing was created)", async () => {
		let n = 0;
		const { client, calls } = setup(() => (++n === 1 ? json({}, 429) : json({ id: "new" })));
		expect(await client.request("POST", "/v1/assets/servers", { body: {} })).toEqual({
			id: "new",
		});
		expect(calls).toHaveLength(2);
	});

	test("gives up after maxRetries", async () => {
		const { client, calls } = setup(() => json({}, 500), { maxRetries: 2 });
		await expect(client.request("GET", "/v1/organizations")).rejects.toBeInstanceOf(
			LexfulError,
		);
		expect(calls).toHaveLength(3); // the first try plus two retries
	});

	test("a network error is retried for a GET but not for a POST", async () => {
		let n = 0;
		const { client } = setup(() => {
			if (++n === 1) throw new TypeError("connection reset");
			return json({ ok: true });
		});
		expect(await client.request("GET", "/v1/organizations")).toEqual({ ok: true });

		const { client: postClient, calls } = setup(() => {
			throw new TypeError("connection reset");
		});
		await expect(postClient.request("POST", "/v1/x", { body: {} })).rejects.toThrow(
			"connection reset",
		);
		expect(calls).toHaveLength(1);
	});
});

// --- paging -------------------------------------------------------------------------------------

describe("paging", () => {
	const items = Array.from({ length: 2500 }, (_, i) => ({ id: `a${i}` }));
	const pagedHandler = (total: number) => (call: Call) => {
		const offset = Number(call.url.searchParams.get("offset"));
		const limit = Number(call.url.searchParams.get("limit"));
		return json({ items: items.slice(offset, offset + limit), total });
	};

	test("getAll follows offset until total", async () => {
		const { client, calls } = setup(pagedHandler(2500));
		const all = await client.getAll<{ id: string }>("/v1/assets/servers", { fields: "*" });
		expect(all).toHaveLength(2500);
		expect(calls.map(c => c.url.searchParams.get("offset"))).toEqual(["0", "1000", "2000"]);
		expect(calls[0]?.url.searchParams.get("fields")).toBe("*");
	});

	test("stops on an empty page even if total says there's more", async () => {
		const { client, calls } = setup(pagedHandler(999_999));
		expect(await client.getAll("/v1/assets/servers")).toHaveLength(2500);
		expect(calls).toHaveLength(4); // three full/partial pages, then one empty page
	});

	test("paginate can stop early without fetching every page", async () => {
		const { client, calls } = setup(pagedHandler(2500));
		for await (const item of client.paginate<{ id: string }>("/v1/assets/servers")) {
			if (item.id === "a5") break;
		}
		expect(calls).toHaveLength(1);
	});
});

// --- modes --------------------------------------------------------------------------------------

describe("modes", () => {
	test("read-only refuses writes without calling the API", async () => {
		const { client, calls, tokenCalls } = setup(() => json({}), { mode: "read-only" });
		await expect(client.request("DELETE", "/v1/assets/servers")).rejects.toBeInstanceOf(
			ReadOnlyError,
		);
		expect(calls).toHaveLength(0);
		expect(tokenCalls).toHaveLength(0);

		await client.request("GET", "/v1/organizations"); // reads still work
		expect(calls).toHaveLength(1);
	});

	test("record collects writes instead of sending them", async () => {
		const { client, calls } = setup(() => json({}), { mode: "record" });
		const result = await client.request("PATCH", "/v1/assets/servers/1", {
			body: { name: "x" },
		});

		expect(result).toBeUndefined();
		expect(calls).toHaveLength(0);
		expect(client.recorded).toEqual([
			{
				method: "PATCH",
				path: "/v1/assets/servers/1",
				query: undefined,
				body: { name: "x" },
			},
		]);
	});
});

// --- logging ------------------------------------------------------------------------------------

describe("logging", () => {
	test("onRequest reports each attempt and never sees the token or secrets", async () => {
		const token = makeJwt(3600);
		const logs: RequestInfo[] = [];
		let n = 0;
		const { client } = setup(() => (++n === 1 ? json({}, 503) : json({ value: "hunter2" })), {
			tokens: [token],
			onRequest: info => logs.push(info),
		});
		await client.request("GET", "/v1/assets/system.password/1/secure/password");

		expect(logs.map(l => [l.status, l.attempt])).toEqual([
			[503, 1],
			[200, 2],
		]);
		const text = JSON.stringify(logs);
		expect(text).not.toContain(token);
		expect(text).not.toContain("secret-1");
		expect(text).not.toContain("hunter2");
	});
});

// --- clientFromEnv ------------------------------------------------------------------------------

describe("clientFromEnv", () => {
	test("names every missing variable", () => {
		expect(() => clientFromEnv({}, env([["LEXFUL_KEY_ID", "k"]]))).toThrow(
			"Missing LEXFUL_ACCOUNT_ID, LEXFUL_KEY_SECRET",
		);
	});

	test("builds a client from the environment", () => {
		const client = clientFromEnv(
			{ mode: "record" },
			env([
				["LEXFUL_ACCOUNT_ID", "a"],
				["LEXFUL_KEY_ID", "k"],
				["LEXFUL_KEY_SECRET", "s"],
			]),
		);
		expect(client).toBeInstanceOf(LexfulClient);
		expect(client.mode).toBe("record");
	});
});
