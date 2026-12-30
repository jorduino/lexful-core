/**
 * Read-only: classifies every document by shape (empty / asset-like / procedure / mixed) and
 * guesses which asset type the asset-like ones describe.
 *
 *   bun run triage                       # every org
 *   bun run triage --org "Acme Test"  # one org
 *   bun run triage --skip "Example Org"
 *
 * Saves out/doc-triage.csv.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { appUrl, classifyDoc, clientFromEnv, Lexful } from "lexful-core";

const args = Bun.argv.slice(2);
const opt = (flag: string) => {
	const i = args.indexOf(flag);
	return i >= 0 ? args[i + 1] : undefined;
};
const onlyOrg = opt("--org");
const skip = new Set(args.flatMap((a, i) => (a === "--skip" && args[i + 1] ? [args[i + 1]] : [])));

const lexful = new Lexful(clientFromEnv({ mode: "read-only" }));
const docs = (await lexful.listAssets("system.document", { references: false })).filter(
	d => (!onlyOrg || d.organization_name === onlyOrg) && !skip.has(d.organization_name ?? ""),
);

const rows = docs
	.map(d => ({ d, shape: classifyDoc(String(d["content"] ?? "")) }))
	.sort(
		(a, b) =>
			a.shape.kind.localeCompare(b.shape.kind) ||
			(a.d.organization_name ?? "").localeCompare(b.d.organization_name ?? "") ||
			(a.d.name ?? "").localeCompare(b.d.name ?? ""),
	);

const order = ["empty", "asset-like", "mixed", "procedure"] as const;
const counts = Object.fromEntries(order.map(k => [k, rows.filter(r => r.shape.kind === k).length]));
console.log(`\n${rows.length} document(s):`, counts, "\n");

for (const kind of order) {
	const group = rows.filter(r => r.shape.kind === kind);
	if (!group.length) continue;
	console.log(`=== ${kind} (${group.length})`);
	console.table(
		group.map(({ d, shape }) => ({
			org: d.organization_name,
			document: d.name,
			"label:value lines": shape.pairs,
			"prose lines": shape.prose,
			steps: shape.steps,
			chars: shape.chars,
			"looks like": shape.suggestedType,
		})),
	);
}

const csv = [
	"kind,org,document,pairs,prose,steps,chars,suggested_type,id,url",
	...rows.map(({ d, shape }) =>
		[
			shape.kind,
			d.organization_name,
			d.name,
			shape.pairs,
			shape.prose,
			shape.steps,
			shape.chars,
			shape.suggestedType,
			d.id,
			appUrl(d) ?? "",
		]
			.map(v => `"${String(v ?? "").replace(/"/g, '""')}"`)
			.join(","),
	),
].join("\n");
mkdirSync("out", { recursive: true });
writeFileSync("out/doc-triage.csv", `${csv}\n`);
console.log("Saved out/doc-triage.csv. Nothing was changed.");
