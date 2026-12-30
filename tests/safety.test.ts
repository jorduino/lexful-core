import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatPlan, mask, startRun } from "../src/safety.ts";

const credentials = { accountId: "a", keyId: "k", keySecret: "s" };

describe("startRun", () => {
	let dir = "";
	afterEach(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	test("is a dry run unless --apply is passed", () => {
		dir = mkdtempSync(join(tmpdir(), "lexful-"));
		const lines: string[] = [];
		const run = startRun("demo", {
			...credentials,
			argv: ["bun", "script.ts"],
			stateDir: dir,
			print: l => lines.push(l),
		});
		expect(run.apply).toBe(false);
		expect(run.client.mode).toBe("record");
		run.note("this is not logged in a dry run");
		run.finish();
		expect(lines.join("\n")).toContain("DRY RUN");
		expect(existsSync(join(dir, "demo.log"))).toBe(false);
	});

	test("--apply makes the client live and keeps a log", () => {
		dir = mkdtempSync(join(tmpdir(), "lexful-"));
		const run = startRun("demo", {
			...credentials,
			argv: ["bun", "script.ts", "--apply"],
			stateDir: dir,
			print: () => {},
		});
		expect(run.apply).toBe(true);
		expect(run.client.mode).toBe("live");
		run.note("created LAN Main");
		run.finish();
		const log = readFileSync(join(dir, "demo.log"), "utf8");
		expect(log).toContain("created LAN Main");
		expect(log).toContain("run finished");
	});
});

describe("formatPlan and mask", () => {
	test("lists recorded writes and hides secret-looking values", () => {
		const plan = formatPlan([
			{
				method: "POST",
				path: "/v1/assets/system.password",
				query: undefined,
				body: { name: "Router", password: "hunter2", nested: { wifiKey: "abc" } },
			},
		]);
		expect(plan).toContain("1 change(s)");
		expect(plan).toContain("POST   /v1/assets/system.password");
		expect(plan).not.toContain("hunter2");
		expect(plan).not.toContain("abc");
	});

	test("an empty plan says so", () => {
		expect(formatPlan([])).toContain("No changes");
	});

	test("mask leaves empty secrets alone and keeps other values", () => {
		expect(mask({ password: "", name: "x", list: [{ token: "t" }] })).toEqual({
			password: "",
			name: "x",
			list: [{ token: "***" }],
		});
	});
});
