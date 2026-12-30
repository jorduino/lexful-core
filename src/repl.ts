#!/usr/bin/env bun
/**
 * An interactive Lexful session: `bun run repl` (read-only) or `bun run repl --live` (can write).
 *
 *   lexful> orgs = await lexful.organizations()
 *   lexful> docs = await lexful.findAssets("system.document", "Network: ")
 *   lexful> docs.length
 *   lexful> text(docs[0], "content")
 *   lexful> save("network-docs", docs)            // writes out/network-docs.json
 *
 * Top-level await works. Read-only by default, so nothing can be changed by accident.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import repl from "node:repl";
import * as core from "./index.ts";

const live = Bun.argv.includes("--live");
const record = Bun.argv.includes("--record");
const mode: core.Mode = live ? "live" : record ? "record" : "read-only";

const client = core.clientFromEnv({ mode });
const lexful = new core.Lexful(client);

/** Writes data to out/<name>.json and returns the path. */
function save(name: string, data: unknown): string {
	mkdirSync("out", { recursive: true });
	const path = `out/${name}.json`;
	writeFileSync(path, JSON.stringify(data, null, 2));
	return path;
}

/** Prints recorded writes (in --record mode). */
function plan(): void {
	console.log(core.formatPlan(client.recorded));
}

const banner = {
	"read-only":
		"read-only: writes throw. Start with --live to make changes, --record to dry-run them.",
	record: "record: writes are collected, not sent. Call plan() to see them.",
	live: "LIVE: writes go to Lexful for real.",
}[mode];

console.log(`lexful-core ${core.VERSION} | ${banner}`);
console.log(
	"In scope: lexful, client, field, text, linkedIds, chunk, save(name, data), plan(), core.*\n",
);

// A promise that wasn't awaited and then fails shouldn't kill the whole session.
process.on("unhandledRejection", error => {
	console.error(
		`\n${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
	);
	console.error("(tip: put `await` in front of a call to see its result)");
});

const session = repl.start({ prompt: live ? "lexful (LIVE)> " : "lexful> " });
Object.assign(session.context, {
	core,
	client,
	lexful,
	save,
	plan,
	field: core.field,
	text: core.text,
	linkedIds: core.linkedIds,
	chunk: core.chunk,
});
