// biome-ignore-all lint/style/useNamingConvention: fixtures mirror the API's snake_case JSON.
import { describe, expect, test } from "bun:test";
import { appUrl, auditType, classifyDoc } from "../src/analyze.ts";
import type { Asset, AssetType } from "../src/types.ts";

const FIREWALLS: AssetType = {
	id: "t",
	name: "firewall_routers",
	display_name: "Firewall/Routers",
	properties: [
		{ name: "name", type: "string" },
		{ name: "mgmt_ip", type: "string", display_name: "Mgmt IP" },
		{ name: "model", type: "string", display_name: "Model" },
		{ name: "serial", type: "string", display_name: "Serial" },
		{ name: "ha_enabled", type: "boolean", display_name: "HA" },
	],
	references: [
		{
			name: "site",
			display_name: "Site",
			target_asset_types: ["system.location"],
			multiple: false,
		},
	],
};

const fw = (id: string, extra: Record<string, unknown>): Asset =>
	({ id, organization_id: "o", organization_name: "Org", name: id, ...extra }) as Asset;

describe("auditType", () => {
	const records = [
		fw("a", {
			mgmt_ip: "10.0.0.1",
			model: "UDM",
			references: { site: { id: "l1" } },
			metadata: { app_url: "https://x/a" },
		}),
		fw("b", { mgmt_ip: "10.0.0.2", model: "", references: { site: null } }),
		fw("c", { mgmt_ip: "<empty>", model: "EFG", references: { site: ["l2"] } }),
		fw("d", { mgmt_ip: "10.0.0.4", model: "UCG", references: {} }),
	];
	const audit = auditType(FIREWALLS, records, 0.5);

	test("counts how often each field and link is filled", () => {
		const share = Object.fromEntries(audit.fields.map(f => [f.name, f.filled]));
		expect(share).toEqual({ mgmt_ip: 3, model: 3, site: 2, serial: 0 });
	});

	test("leaves out the name and checkbox fields", () => {
		expect(audit.fields.map(f => f.name)).not.toContain("name");
		expect(audit.fields.map(f => f.name)).not.toContain("ha_enabled");
	});

	test("usual fields are the ones at least the threshold of records have, but not all", () => {
		expect(audit.usual.sort()).toEqual(["Mgmt IP", "Model", "Site"]);
		expect(audit.unused).toEqual(["Serial"]);
	});

	test("lists each record missing a usual field, worst first, with its link", () => {
		expect(audit.gaps.map(g => [g.name, g.missing.sort()])).toEqual([
			["b", ["Model", "Site"]],
			["c", ["Mgmt IP"]],
			["d", ["Site"]],
		]);
		expect(audit.gaps.find(g => g.name === "a")).toBeUndefined();
	});

	test("a single record has no gaps (nothing to compare it to)", () => {
		expect(auditType(FIREWALLS, [fw("only", {})]).gaps).toEqual([]);
	});

	test("appUrl reads metadata.app_url", () => {
		expect(appUrl(records[0] as Asset)).toBe("https://x/a");
		expect(appUrl(records[1] as Asset)).toBeUndefined();
	});
});

describe("classifyDoc", () => {
	test("label:value write-ups are asset-like, with a type guess", () => {
		const doc =
			"# Cox Fiber\n\n## Connection Details\n\n**Type:** Fiber\n**Provider:** Cox\n**Primary ISP:** Yes\n";
		expect(classifyDoc(doc)).toMatchObject({
			kind: "asset-like",
			pairs: 3,
			suggestedType: "wan_networks",
		});
	});

	test("numbered steps are a procedure", () => {
		const doc =
			"# Setup\n\n1. Open the admin panel and sign in with the admin account.\n" +
			"2. Go to Settings, then Backups.\n3. Click Save and wait for the green banner.\n";
		expect(classifyDoc(doc).kind).toBe("procedure");
	});

	test("paragraphs are a procedure", () => {
		const para =
			"This explains how the integration works and why it was set up this way for us.";
		expect(classifyDoc(Array(6).fill(para).join("\n")).kind).toBe("procedure");
	});

	test("almost nothing is empty", () => {
		expect(classifyDoc("# Active Directory\n").kind).toBe("empty");
	});

	test("a few facts plus some explanation is mixed", () => {
		const doc =
			"# Remote Access\n\n**Tool:** ScreenConnect\n**URL:** https://x\n\n" +
			"Staff connect from home through the portal and then pick their own desk computer.\n" +
			"Contractors get a separate login that expires after their project ends each time.\n" +
			"Ask the office manager before creating any new accounts for anyone at all here.\n";
		expect(classifyDoc(doc).kind).toBe("mixed");
	});
});
