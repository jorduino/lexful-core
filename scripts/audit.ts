/**
 * Read-only: how complete each asset type's records are.
 *
 * For every custom type: how often each field and link is filled in, which fields nobody uses,
 * and which records are missing the fields most of their type have (the gaps worth chasing).
 *
 *   bun run audit                          # summary of every type
 *   bun run audit --type firewall_routers  # one type, with every gap listed
 *   bun run audit --org "Acme Test"     # only one org's records
 *   bun run audit --skip "Example Org" --threshold 0.6
 *
 * Saves out/audit.json and out/audit-gaps.csv.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { auditType, clientFromEnv, Lexful, type TypeAudit } from "lexful-core";

const args = Bun.argv.slice(2);
const opt = (flag: string) => {
	const i = args.indexOf(flag);
	return i >= 0 ? args[i + 1] : undefined;
};
const onlyType = opt("--type");
const onlyOrg = opt("--org");
const threshold = Number(opt("--threshold") ?? 0.5);
const skip = new Set(args.flatMap((a, i) => (a === "--skip" && args[i + 1] ? [args[i + 1]] : [])));

const lexful = new Lexful(clientFromEnv({ mode: "read-only" }));
const types = (await lexful.assetTypes())
	.filter(t => (onlyType ? t.name === onlyType : !t.name.startsWith("system.")))
	.sort((a, b) => a.name.localeCompare(b.name));
if (onlyType && !types.length) throw new Error(`No asset type "${onlyType}"`);

const audits: TypeAudit[] = [];
for (const type of types) {
	const records = (await lexful.listAssets(type.name)).filter(
		a => (!onlyOrg || a.organization_name === onlyOrg) && !skip.has(a.organization_name ?? ""),
	);
	audits.push(auditType(type, records, threshold));
}

const pct = (n: number) => `${Math.round(n * 100)}%`;

console.log(
	`\nRecords missing a field that at least ${pct(threshold)} of their type have.` +
		" Checkboxes aren't counted (unticked looks the same as blank).\n",
);
console.table(
	audits
		.filter(a => a.total > 0)
		.map(a => ({
			type: a.label,
			records: a.total,
			"records with gaps": a.gaps.length,
			"usual fields": a.usual.join(", "),
			"fields nobody uses": a.unused.length,
		})),
);

const detailed = onlyType ? audits : [];
for (const a of detailed) {
	console.log(`\n=== ${a.label}: how often each field is filled (${a.total} records)`);
	console.table(
		a.fields.map(f => ({
			field: f.label,
			kind: f.kind,
			filled: `${f.filled}/${f.total}`,
			share: pct(f.share),
		})),
	);
	if (a.gaps.length) {
		console.log(`\n=== ${a.label}: records missing usual fields`);
		console.table(
			a.gaps.map(g => ({ org: g.org, record: g.name, missing: g.missing.join(", ") })),
		);
	}
}
if (!onlyType)
	console.log('\nFor one type in detail: bun run audit --type <name>  (e.g. "firewall_routers")');

mkdirSync("out", { recursive: true });
writeFileSync("out/audit.json", JSON.stringify(audits, null, 2));
const csv = [
	"type,org,record,missing,url",
	...audits.flatMap(a =>
		a.gaps.map(g =>
			[a.label, g.org, g.name, g.missing.join("; "), g.url ?? ""]
				.map(v => `"${String(v).replace(/"/g, '""')}"`)
				.join(","),
		),
	),
].join("\n");
writeFileSync("out/audit-gaps.csv", `${csv}\n`);
console.log("Saved out/audit.json and out/audit-gaps.csv. Nothing was changed.");
