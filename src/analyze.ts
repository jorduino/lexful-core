/**
 * Read-only analysis helpers: how complete each asset type's records are, and what shape each
 * document has (an asset written up as a document, a procedure, or empty). No API calls here;
 * feed them records fetched with the Lexful class.
 */

import { field, linkedIds } from "./assets.ts";
import type { Asset, AssetType } from "./types.ts";

// --- completeness --------------------------------------------------------------------------------

export interface FieldStat {
	name: string;
	label: string;
	kind: "field" | "link";
	filled: number;
	total: number;
	/** 0-1 */
	share: number;
}

export interface RecordGap {
	id: string;
	org: string;
	name: string;
	/** Labels of the type's usual fields this record doesn't have. */
	missing: string[];
	url: string | undefined;
}

export interface TypeAudit {
	type: string;
	label: string;
	total: number;
	fields: FieldStat[];
	/** Fields filled in on at least `threshold` of records: the ones worth chasing when missing. */
	usual: string[];
	/** Fields no record fills in: candidates to drop from the type. */
	unused: string[];
	gaps: RecordGap[];
}

/**
 * Fill rate of every field and link on a type, and which records lack the "usual" fields (those
 * most records have). Checkbox fields are left out: an unticked box can't be told from a blank.
 */
export function auditType(type: AssetType, records: readonly Asset[], threshold = 0.5): TypeAudit {
	const props = type.properties.filter(p => p.name !== "name" && p.type !== "boolean");
	const refs = type.references ?? [];
	const total = records.length;

	const isFilled = (a: Asset, name: string, kind: "field" | "link") =>
		kind === "link" ? linkedIds(a, name).length > 0 : field(a, name) !== undefined;

	const defs = [
		...props.map(p => ({
			name: p.name,
			label: p.display_name ?? p.name,
			kind: "field" as const,
		})),
		...refs.map(r => ({
			name: r.name,
			label: r.display_name ?? r.name,
			kind: "link" as const,
		})),
	];
	const fields: FieldStat[] = defs.map(d => {
		const filled = records.filter(a => isFilled(a, d.name, d.kind)).length;
		return { ...d, filled, total, share: total ? filled / total : 0 };
	});
	fields.sort((a, b) => b.share - a.share || a.label.localeCompare(b.label));

	const usualDefs = fields.filter(f => total > 1 && f.share >= threshold && f.share < 1);
	const gaps: RecordGap[] = [];
	for (const a of records) {
		const missing = usualDefs.filter(f => !isFilled(a, f.name, f.kind)).map(f => f.label);
		if (missing.length) {
			gaps.push({
				id: a.id,
				org: a.organization_name ?? "",
				name: a.name ?? "",
				missing,
				url: appUrl(a),
			});
		}
	}
	gaps.sort((a, b) => b.missing.length - a.missing.length || a.org.localeCompare(b.org));

	return {
		type: type.name,
		label: type.display_name ?? type.name,
		total,
		fields,
		usual: usualDefs.map(f => f.label),
		unused: fields.filter(f => f.filled === 0).map(f => f.label),
		gaps,
	};
}

/** The record's link in the Lexful web app, when the API included one. */
export function appUrl(asset: Asset): string | undefined {
	const meta = asset["metadata"];
	if (meta && typeof meta === "object" && "app_url" in meta && typeof meta.app_url === "string") {
		return meta.app_url;
	}
	return undefined;
}

// --- document shape ------------------------------------------------------------------------------

export type DocKind = "empty" | "asset-like" | "procedure" | "mixed";

export interface DocShape {
	kind: DocKind;
	/** `Label: value` lines. */
	pairs: number;
	/** Sentence-like lines (8+ words, not a label/value pair). */
	prose: number;
	/** Numbered steps. */
	steps: number;
	chars: number;
	/** The asset type it most likely describes, from its wording. Empty when unclear. */
	suggestedType: string;
}

const TYPE_HINTS: [RegExp, string][] = [
	[/connection details|primary isp|\bwan ip\b/i, "wan_networks"],
	[/ip scheme|vlan id|dhcp scope/i, "lan_networks"],
	[/\bssid\b|wpa2|wpa3/i, "wifi_networks"],
	[/site-to-site|tunnel|ipsec|wireguard peer/i, "vpn_tunnels"],
	[/registrar|nameserver|dns records?/i, "system.domain"],
	[/printer|toner|copier/i, "printers"],
	[/account manager|vendor|support contract/i, "vendors"],
	[/firewall|gateway model|wan port/i, "firewall_routers"],
	[/hypervisor|virtual machine|\bvm\b/i, "servers"],
];

/** Classifies a document by its shape, so asset-like ones can be converted and procedures kept. */
export function classifyDoc(content: string): DocShape {
	const lines = content
		.split("\n")
		.map(l => l.trim())
		.filter(Boolean);
	let pairs = 0;
	let prose = 0;
	let steps = 0;
	for (const line of lines) {
		if (/^#/.test(line)) continue;
		if (/^\*\*.+?:\*\*/.test(line) || /^[-*]?\s*[A-Za-z][\w /&().-]{0,40}:\s+\S/.test(line)) {
			pairs += 1;
			continue;
		}
		if (/^\d+[.)]\s/.test(line)) steps += 1;
		if (line.split(/\s+/).length >= 8) prose += 1;
	}
	const chars = content.trim().length;
	let kind: DocKind;
	if (chars < 80) kind = "empty";
	else if (pairs >= 3 && prose <= 2 && steps <= 1) kind = "asset-like";
	else if (steps >= 3 || prose >= 6) kind = "procedure";
	else kind = "mixed";
	const suggestedType =
		kind === "asset-like" || kind === "mixed"
			? (TYPE_HINTS.find(([re]) => re.test(content))?.[1] ?? "")
			: "";
	return { kind, pairs, prose, steps, chars, suggestedType };
}
