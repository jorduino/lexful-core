// biome-ignore-all lint/style/useNamingConvention: fixtures mirror the API's snake_case JSON.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	chunk,
	field,
	formatReferences,
	isPlaceholder,
	Lexful,
	linkedIds,
	text,
} from "../src/assets.ts";
import type { Mode } from "../src/client.ts";
import { readArchived } from "../src/safety.ts";
import type { Asset, AssetType } from "../src/types.ts";
import { type Call, json, setup } from "./fake-api.ts";

// --- fixtures (invented data only) ---------------------------------------------------------------

const LAN: AssetType = {
	id: "type-lan",
	name: "lan_networks",
	properties: [
		{ name: "name", type: "string" },
		{ name: "subnet", type: "string" },
		{ name: "status", type: "string", enum: ["Active", "Retired"] },
	],
	references: [
		{ name: "site", target_asset_types: ["system.location"], multiple: false },
		{ name: "firewall", target_asset_types: ["firewall_routers"], multiple: true },
	],
};

const DOC_TYPE: AssetType = { id: "type-doc", name: "system.document", properties: [] };

function asset(id: string, org: string, name: string, extra: Record<string, unknown> = {}): Asset {
	return { id, organization_id: org, name, ...extra } as Asset;
}

const DOCS = [
	asset("d1", "org-a", "Network: Main", { content: "<p>Subnet: 10.0.0.0/24</p>" }),
	asset("d2", "org-a", "Network: Guest"),
	asset("d3", "org-b", "Network: Main"),
	asset("d4", "org-a", "Onboarding checklist"),
];

/** Routes requests to small handlers by "METHOD /path". */
function lexfulWith(routes: Record<string, (call: Call) => Response>, mode: Mode = "live") {
	const fake = setup(
		call => {
			const route = routes[`${call.method} ${call.url.pathname}`];
			return route ? route(call) : json({ message: "not found" }, 404);
		},
		{ mode },
	);
	return { lexful: new Lexful(fake.client), ...fake };
}

const typesRoute = () => json({ items: [LAN, DOC_TYPE], total: 2 });

// --- reading ------------------------------------------------------------------------------------

describe("reading", () => {
	test("listAssets asks for every field and the links", async () => {
		const { lexful, calls } = lexfulWith({
			"GET /v1/assets/system.document": () => json({ items: DOCS, total: DOCS.length }),
		});
		expect(await lexful.listAssets("system.document")).toHaveLength(4);
		expect(calls[0]?.url.searchParams.get("fields")).toBe("*");
		expect(calls[0]?.url.searchParams.get("expand")).toBe("references");
	});

	test("references: false leaves links out", async () => {
		const { lexful, calls } = lexfulWith({
			"GET /v1/assets/system.document": () => json({ items: [], total: 0 }),
		});
		await lexful.listAssets("system.document", { references: false });
		expect(calls[0]?.url.searchParams.has("expand")).toBe(false);
	});

	test("findAssets matches a name prefix or a regex, optionally within one org", async () => {
		const { lexful } = lexfulWith({
			"GET /v1/assets/system.document": () => json({ items: DOCS, total: DOCS.length }),
		});
		const byPrefix = await lexful.findAssets("system.document", "Network: ");
		expect(byPrefix.map(d => d.id)).toEqual(["d1", "d2", "d3"]);

		const inOrg = await lexful.findAssets("system.document", /^Network: /, {
			organizationId: "org-a",
		});
		expect(inOrg.map(d => d.id)).toEqual(["d1", "d2"]);
	});

	test("a missing type name gives a clear error instead of /v1/assets/undefined", async () => {
		const { lexful, calls } = lexfulWith({});
		const untyped = lexful as unknown as { listAssets: () => Promise<unknown> };
		await expect(untyped.listAssets()).rejects.toThrow("asset type name is needed");
		expect(calls).toHaveLength(0);
	});

	test("getAsset returns undefined for a missing record", async () => {
		const { lexful } = lexfulWith({});
		expect(await lexful.getAsset("servers", "nope")).toBeUndefined();
	});

	test("getSecret reads the /secure/ endpoint", async () => {
		const { lexful, calls } = lexfulWith({
			"GET /v1/assets/system.password/p1/secure/password": () => json({ value: "s3cret" }),
		});
		expect(await lexful.getSecret("system.password", "p1", "password")).toBe("s3cret");
		expect(calls).toHaveLength(1);
	});

	test("asset types are fetched once and cached", async () => {
		const { lexful, calls } = lexfulWith({ "GET /v1/asset_types": typesRoute });
		await lexful.assetType("lan_networks");
		await lexful.assetType("system.document");
		expect(calls).toHaveLength(1);
		await expect(lexful.assetType("nope")).rejects.toThrow('Unknown asset type "nope"');
	});

	test("finds organizations by ID or name, and caches the list", async () => {
		const orgs = [
			{ id: "o1", name: "Acme Test Co" },
			{ id: "o2", name: "Globex Example" },
		];
		const { lexful, calls } = lexfulWith({
			"GET /v1/organizations": () => json({ items: orgs, total: 2 }),
		});
		expect((await lexful.organization("o2"))?.name).toBe("Globex Example");
		expect((await lexful.organization("  acme   TEST co "))?.id).toBe("o1");
		expect(await lexful.organization("Nope")).toBeUndefined();
		expect(await lexful.orgId("Globex Example")).toBe("o2");
		await expect(lexful.orgId("Nope")).rejects.toThrow('No organization named "Nope"');
		expect((await lexful.organizationsByName()).get("Acme Test Co")?.id).toBe("o1");
		expect((await lexful.organizationsById()).get("o1")?.name).toBe("Acme Test Co");
		expect(calls).toHaveLength(1);

		lexful.refreshOrganizations();
		await lexful.organizations();
		expect(calls).toHaveLength(2);
	});

	test("writableOrganizationIds uses asset_management_usable", async () => {
		const orgs = [
			{ id: "o1", name: "A", ["asset_management_usable"]: true },
			{ id: "o2", name: "B", ["asset_management_usable"]: false },
		];
		const { lexful } = lexfulWith({
			"GET /v1/organizations": () => json({ items: orgs, total: 2 }),
		});
		expect([...(await lexful.writableOrganizationIds())]).toEqual(["o1"]);
	});
});

// --- writing ------------------------------------------------------------------------------------

describe("writing", () => {
	test("createAsset sends the org and formats single vs multiple links", async () => {
		const { lexful, calls } = lexfulWith({
			"GET /v1/asset_types": typesRoute,
			"POST /v1/assets/lan_networks": () =>
				json({ id: "new-1", ["organization_id"]: "org-a" }),
		});
		const created = await lexful.createAsset(
			"lan_networks",
			"org-a",
			{ name: "Main", subnet: "10.0.0.0/24" },
			{ references: { site: ["loc-1"], firewall: "fw-1" } },
		);

		expect(created.id).toBe("new-1");
		const body = JSON.parse(calls.find(c => c.method === "POST")?.body ?? "{}");
		expect(body["organization_id"]).toBe("org-a");
		expect(body.references).toEqual({ site: "loc-1", firewall: ["fw-1"] });
	});

	test("in record mode, createAsset sends nothing and returns a placeholder", async () => {
		const { lexful, client, calls } = lexfulWith(
			{ "GET /v1/asset_types": typesRoute },
			"record",
		);
		const created = await lexful.createAsset("lan_networks", "org-a", { name: "Main" });

		expect(isPlaceholder(created)).toBe(true);
		expect(created.name).toBe("Main");
		expect(calls.filter(c => c.method === "POST")).toHaveLength(0);
		expect(client.recorded).toHaveLength(1);
	});

	test("archiveAssets sends batches of at most 100", async () => {
		const { lexful, calls } = lexfulWith(
			{ "DELETE /v1/assets/servers": () => new Response(null, { status: 204 }) },
			"live",
		);
		const ids = Array.from({ length: 250 }, (_, i) => `s${i}`);
		await lexful.archiveAssets("servers", ids, { log: false });
		expect(calls.map(c => JSON.parse(c.body ?? "[]").length)).toEqual([100, 100, 50]);
	});
});

describe("archive log", () => {
	let dir = "";
	afterEach(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	test("live archives are logged; dry runs are not", async () => {
		dir = mkdtempSync(join(tmpdir(), "lexful-"));
		const logPath = join(dir, "archived.json");
		const route = { "DELETE /v1/assets/servers": () => new Response(null, { status: 204 }) };

		await lexfulWith(route, "record").lexful.archiveAssets("servers", ["a"], { logPath });
		expect(existsSync(logPath)).toBe(false);

		await lexfulWith(route, "live").lexful.archiveAssets("servers", ["a", "b"], {
			reason: "test",
			logPath,
		});
		const log = readArchived(logPath);
		expect(log).toHaveLength(1);
		expect(log[0]).toMatchObject({ type: "servers", ids: ["a", "b"], reason: "test" });
	});
});

// --- validation ---------------------------------------------------------------------------------

describe("validate", () => {
	test("catches unknown fields, bad dropdown values and link mistakes", async () => {
		const { lexful } = lexfulWith({ "GET /v1/asset_types": typesRoute });
		const problems = await lexful.validate(
			"lan_networks",
			{ subnet: "10.0.0.0/24", status: "Broken", vlan: "10" },
			{ site: ["loc-1", "loc-2"], firewall: ["srv-1"], nope: "x" },
			new Map([["srv-1", "servers"]]),
		);
		const fields = problems.map(p => p.field);
		expect(fields).toContain("status"); // "Broken" isn't in the dropdown
		expect(fields).toContain("vlan"); // no such field
		expect(fields).toContain("site"); // single link, two IDs
		expect(fields).toContain("firewall"); // links to a server, but only takes firewall_routers
		expect(fields).toContain("nope"); // no such link
		expect(problems).toHaveLength(5);
	});

	test("a link with no target types (some built-in ones) doesn't crash", async () => {
		const loose: AssetType = {
			id: "t",
			name: "loose",
			properties: [],
			references: [{ name: "anything", multiple: true }],
		};
		const { lexful } = lexfulWith({
			"GET /v1/asset_types": () => json({ items: [loose], total: 1 }),
		});
		expect(
			await lexful.validate("loose", {}, { anything: ["x"] }, new Map([["x", "servers"]])),
		).toEqual([]);
	});

	test("valid input has no problems", async () => {
		const { lexful } = lexfulWith({ "GET /v1/asset_types": typesRoute });
		expect(
			await lexful.validate("lan_networks", { status: "Active" }, { site: "loc-1" }),
		).toEqual([]);
	});
});

// --- helpers ------------------------------------------------------------------------------------

describe("helpers", () => {
	test("linkedIds reads every shape the API returns links in", () => {
		const a = asset("x", "o", "x", {
			references: {
				site: { id: "l1", name: "HQ" },
				servers: [{ id: "s1" }, "s2"],
				none: null,
			},
		});
		expect(linkedIds(a, "site")).toEqual(["l1"]);
		expect(linkedIds(a, "servers")).toEqual(["s1", "s2"]);
		expect(linkedIds(a, "none")).toEqual([]);
		expect(linkedIds(a, "missing")).toEqual([]);
	});

	test("field treats IT Glue's empty markers as empty", () => {
		const a = asset("x", "o", "x", { a: "", b: "<empty>", c: [], d: "value", e: 0 });
		expect([field(a, "a"), field(a, "b"), field(a, "c")]).toEqual([
			undefined,
			undefined,
			undefined,
		]);
		expect(field(a, "d")).toBe("value");
		expect(field(a, "e")).toBe(0);
	});

	test("text strips HTML into plain lines", () => {
		const a = asset("x", "o", "x", {
			content: "<p>Subnet: 10.0.0.0/24</p><p>Gateway:&nbsp;10.0.0.1<br>VLAN 1 &amp; 2</p>",
		});
		expect(text(a, "content")).toBe("Subnet: 10.0.0.0/24\nGateway: 10.0.0.1\nVLAN 1 & 2");
		expect(text(a, "missing")).toBeUndefined();
	});

	test("formatReferences rejects unknown links", () => {
		expect(() => formatReferences(LAN, { nope: "x" })).toThrow('no link "nope"');
		expect(formatReferences(LAN, { site: null })).toEqual({ site: null });
	});

	test("chunk splits evenly and keeps the remainder", () => {
		expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
		expect(chunk([], 2)).toEqual([]);
	});
});
