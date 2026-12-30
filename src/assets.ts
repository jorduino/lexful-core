/**
 * Typed helpers over the raw client: organizations, asset types and assets, with the API's
 * quirks handled (links need `expand=references`, single links must not be arrays, bulk archive
 * takes at most 100 IDs, secrets come from the /secure/ endpoint).
 */

import { type ClientOptions, clientFromEnv, type LexfulClient, type Query } from "./client.ts";
import { logArchived } from "./safety.ts";
import type {
	Asset,
	AssetFields,
	AssetType,
	AssetTypeName,
	Organization,
	Reference,
	ReferenceInput,
	RelatedItem,
} from "./types.ts";

const BULK_LIMIT = 100;
/** The API's snake_case key, kept in one place (object-literal keys must be camelCase here). */
const ORG_ID = "organization_id";
/** Prefix of the IDs handed out for creates in record (dry-run) mode. */
export const PLACEHOLDER_PREFIX = "dry-run:";

export interface ListOptions {
	/** Only this org's records. Filtered locally, so it works on every endpoint. */
	organizationId?: string;
	/** Fetch links too (`expand=references`). Default true. */
	references?: boolean;
	/** Extra query parameters, sent as-is. */
	query?: Query;
}

export interface CreateOptions {
	references?: ReferenceInput;
}

export interface UpdateOptions {
	references?: ReferenceInput;
}

/** A field or link problem found by `validate()` before anything is sent. */
export interface ValidationProblem {
	field: string;
	message: string;
}

export class Lexful {
	readonly client: LexfulClient;
	#types: Promise<Map<string, AssetType>> | undefined;
	#orgs: Promise<Organization[]> | undefined;
	#placeholders = 0;

	constructor(client: LexfulClient) {
		this.client = client;
	}

	/** A Lexful built from LEXFUL_* in `.env` (see clientFromEnv). */
	static fromEnv(options: Partial<ClientOptions> = {}): Lexful {
		return new Lexful(clientFromEnv(options));
	}

	// --- organizations -------------------------------------------------------------------------

	/** Every organization. Cached; call `refreshOrganizations()` after adding or renaming one. */
	organizations(): Promise<Organization[]> {
		this.#orgs ??= this.client.getAll<Organization>("/v1/organizations");
		return this.#orgs;
	}

	refreshOrganizations(): void {
		this.#orgs = undefined;
	}

	/**
	 * One organization by ID or by name (names match case-insensitively, ignoring extra spaces).
	 * Returns undefined if there's no match.
	 */
	async organization(idOrName: string): Promise<Organization | undefined> {
		const orgs = await this.organizations();
		const wanted = normalizeName(idOrName);
		return (
			orgs.find(o => o.id === idOrName) ?? orgs.find(o => normalizeName(o.name) === wanted)
		);
	}

	/** Organization ID for a name, e.g. `await lexful.orgId("Acme Test")`. Throws if unknown. */
	async orgId(name: string): Promise<string> {
		const org = await this.organization(name);
		if (!org) throw new Error(`No organization named "${name}"`);
		return org.id;
	}

	/** name -> organization, for looking up many at once. */
	async organizationsByName(): Promise<Map<string, Organization>> {
		return new Map((await this.organizations()).map(o => [o.name, o]));
	}

	/** id -> organization, e.g. to show org names next to asset records. */
	async organizationsById(): Promise<Map<string, Organization>> {
		return new Map((await this.organizations()).map(o => [o.id, o]));
	}

	/** Organization IDs you can write to right now. */
	async writableOrganizationIds(): Promise<Set<string>> {
		const orgs = await this.organizations();
		return new Set(orgs.filter(isWritable).map(o => o.id));
	}

	// --- asset types ---------------------------------------------------------------------------

	/** Every asset type, built-in ones included. Cached; call `refreshTypes()` after changing one. */
	async assetTypes(): Promise<AssetType[]> {
		return [...(await this.#typeMap()).values()];
	}

	/** One asset type by internal name. Throws if it doesn't exist. */
	async assetType(name: AssetTypeName): Promise<AssetType> {
		const type = (await this.#typeMap()).get(name);
		if (!type) throw new Error(`Unknown asset type "${name}"`);
		return type;
	}

	refreshTypes(): void {
		this.#types = undefined;
	}

	// --- reading assets ------------------------------------------------------------------------

	/** Streams a type's records with every field (and links, unless turned off). */
	async *iterateAssets(type: AssetTypeName, options: ListOptions = {}): AsyncGenerator<Asset> {
		const query: Query = { fields: "*", ...options.query };
		if (options.references !== false) query["expand"] = "references";
		for await (const asset of this.client.paginate<Asset>(`${typePath(type)}`, query)) {
			if (!options.organizationId || asset.organization_id === options.organizationId) {
				yield asset;
			}
		}
	}

	/** All of a type's records, as an array. */
	async listAssets(type: AssetTypeName, options: ListOptions = {}): Promise<Asset[]> {
		const out: Asset[] = [];
		for await (const asset of this.iterateAssets(type, options)) out.push(asset);
		return out;
	}

	/** Records whose name matches: a prefix string, or a regular expression. */
	async findAssets(
		type: AssetTypeName,
		name: string | RegExp,
		options: ListOptions = {},
	): Promise<Asset[]> {
		const test =
			typeof name === "string"
				? (n: string) => n.startsWith(name)
				: (n: string) => name.test(n);
		return (await this.listAssets(type, options)).filter(a => test(a.name ?? ""));
	}

	/** One record, with its links. Returns undefined if it doesn't exist (or is archived). */
	async getAsset(type: AssetTypeName, id: string): Promise<Asset | undefined> {
		try {
			return await this.client.request<Asset>("GET", `${typePath(type)}/${id}`, {
				query: { expand: "references" },
			});
		} catch (error) {
			if (isStatus(error, 404)) return undefined;
			throw error;
		}
	}

	/** A secret field's real value (lists and normal reads only return it masked). */
	async getSecret(
		type: AssetTypeName,
		id: string,
		property: string,
	): Promise<string | undefined> {
		const result = await this.client.request<{ value?: unknown }>(
			"GET",
			`${typePath(type)}/${id}/secure/${property}`,
		);
		const value = result?.value;
		return value === undefined || value === null || value === "" ? undefined : String(value);
	}

	async getRelated(type: AssetTypeName, id: string): Promise<RelatedItem[]> {
		const result = await this.client.request<{ items?: RelatedItem[] }>(
			"GET",
			`${typePath(type)}/${id}/related`,
		);
		return result?.items ?? [];
	}

	// --- writing assets ------------------------------------------------------------------------

	/**
	 * Creates a record. Links are formatted per the type's definition (single vs multiple).
	 * In record (dry-run) mode nothing is sent and a placeholder asset is returned, so later
	 * steps can still link to it; check with `isPlaceholder()`.
	 */
	async createAsset(
		type: AssetTypeName,
		organizationId: string,
		fields: AssetFields,
		options: CreateOptions = {},
	): Promise<Asset> {
		const body: Record<string, unknown> = { ...fields, [ORG_ID]: organizationId };
		if (options.references) {
			body["references"] = formatReferences(await this.assetType(type), options.references);
		}
		const created = await this.client.request<Asset | undefined>("POST", `${typePath(type)}`, {
			body,
		});
		if (created) return created;
		this.#placeholders += 1;
		return {
			...fields,
			id: `${PLACEHOLDER_PREFIX}${this.#placeholders}`,
			[ORG_ID]: organizationId,
		} as Asset;
	}

	/** Changes fields and/or links. A link not mentioned is left as it is; null clears one. */
	async updateAsset(
		type: AssetTypeName,
		id: string,
		fields: AssetFields,
		options: UpdateOptions = {},
	): Promise<Asset | undefined> {
		const body: Record<string, unknown> = { ...fields };
		if (options.references) {
			body["references"] = formatReferences(await this.assetType(type), options.references);
		}
		return this.client.request<Asset | undefined>("PATCH", `${typePath(type)}/${id}`, {
			body,
		});
	}

	/**
	 * Archives (soft-deletes) records, 100 at a time. Restorable with `restoreAssets`.
	 * In live mode each batch is also logged to state/archived.json (pass `log: false` to skip).
	 */
	async archiveAssets(
		type: AssetTypeName,
		ids: readonly string[],
		options: { reason?: string; log?: boolean; logPath?: string } = {},
	): Promise<void> {
		for (const batch of chunk(ids, BULK_LIMIT)) {
			await this.client.request("DELETE", `${typePath(type)}`, { body: batch });
			if (this.client.mode === "live" && options.log !== false) {
				logArchived(type, batch, options.reason ?? "archived", options.logPath);
			}
		}
	}

	async restoreAssets(type: AssetTypeName, ids: readonly string[]): Promise<void> {
		for (const batch of chunk(ids, BULK_LIMIT)) {
			await this.client.request("POST", `${typePath(type)}/restore`, { body: batch });
		}
	}

	/** Replaces a record's related items. To add, read them with getRelated and send the union. */
	async setRelated(type: AssetTypeName, id: string, items: RelatedItem[]): Promise<void> {
		await this.client.request("PUT", `${typePath(type)}/${id}/related`, { body: items });
	}

	// --- checks --------------------------------------------------------------------------------

	/**
	 * Checks fields and links against the type's definition before sending: unknown fields,
	 * dropdown values not in the list, links to the wrong type or too many IDs for a single link.
	 * Pass `linkedTypes` (ID -> type name) to check link targets.
	 */
	async validate(
		type: AssetTypeName,
		fields: AssetFields,
		references: ReferenceInput = {},
		linkedTypes: ReadonlyMap<string, string> = new Map(),
	): Promise<ValidationProblem[]> {
		const def = await this.assetType(type);
		const problems: ValidationProblem[] = [];
		const props = new Map(def.properties.map(p => [p.name, p]));
		for (const [name, value] of Object.entries(fields)) {
			const prop = props.get(name);
			if (!prop) {
				problems.push({ field: name, message: `${type} has no field "${name}"` });
				continue;
			}
			if (
				prop.enum &&
				value !== null &&
				value !== undefined &&
				!prop.enum.includes(String(value))
			) {
				problems.push({
					field: name,
					message: `"${String(value)}" isn't one of: ${prop.enum.join(", ")}`,
				});
			}
		}
		const refs = new Map((def.references ?? []).map(r => [r.name, r]));
		for (const [name, value] of Object.entries(references)) {
			const ref = refs.get(name);
			if (!ref) {
				problems.push({ field: name, message: `${type} has no link "${name}"` });
				continue;
			}
			const ids = value === null ? [] : Array.isArray(value) ? value : [value];
			if (!ref.multiple && ids.length > 1) {
				problems.push({
					field: name,
					message: `"${name}" takes one link, got ${ids.length}`,
				});
			}
			for (const id of ids) {
				const target = linkedTypes.get(id);
				const allowed = ref.target_asset_types ?? [];
				if (target && allowed.length && !allowed.includes(target)) {
					problems.push({
						field: name,
						message: `"${name}" can't link to ${target} (allowed: ${allowed.join(", ")})`,
					});
				}
			}
		}
		return problems;
	}

	#typeMap(): Promise<Map<string, AssetType>> {
		this.#types ??= this.client
			.getAll<AssetType>("/v1/asset_types")
			.then(types => new Map(types.map(t => [t.name, t])));
		return this.#types;
	}
}

// --- standalone helpers --------------------------------------------------------------------------

/** "/v1/assets/<type>", with a clear error when the type name is missing (easy to do in the REPL). */
function typePath(type: AssetTypeName | undefined): string {
	if (typeof type !== "string" || type.trim() === "") {
		throw new TypeError(
			'An asset type name is needed, e.g. lexful.listAssets("servers"). ' +
				"List them with (await lexful.assetTypes()).map(t => t.name)",
		);
	}
	return `/v1/assets/${type}`;
}

/** True for the placeholder assets `createAsset` returns in dry-run mode. */
export function isPlaceholder(assetOrId: Asset | string): boolean {
	const id = typeof assetOrId === "string" ? assetOrId : assetOrId.id;
	return id.startsWith(PLACEHOLDER_PREFIX);
}

export function isWritable(org: Organization): boolean {
	return org.asset_management_usable ?? org.asset_management === "enabled";
}

/** The IDs a record links to under one reference name, whatever shape the API returned. */
export function linkedIds(asset: Asset, reference: string): string[] {
	return idsOf(asset.references?.[reference]);
}

/** A field's raw value, or undefined when it's empty ("", [], null, or IT Glue's "<empty>"). */
export function field(asset: Asset, name: string): unknown {
	const value = asset[name];
	if (value === null || value === undefined || value === "") return undefined;
	if (Array.isArray(value) && value.length === 0) return undefined;
	if (typeof value === "string" && ["<empty>", "<p></p>"].includes(value.trim()))
		return undefined;
	return value;
}

/** A field as plain text (HTML tags stripped), or undefined when empty. */
export function text(asset: Asset, name: string): string | undefined {
	const value = field(asset, name);
	if (value === undefined) return undefined;
	const raw = typeof value === "string" ? value : JSON.stringify(value);
	const plain = raw
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
		.replace(/<[^>]+>/g, "")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return plain || undefined;
}

/** Splits a list into pieces of at most `size`. */
export function chunk<T>(items: readonly T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}

/** Turns `{ site: "id", servers: ["a", "b"] }` into what the API wants for each link. */
export function formatReferences(
	type: AssetType,
	references: ReferenceInput,
): Record<string, unknown> {
	const defs = new Map<string, Reference>((type.references ?? []).map(r => [r.name, r]));
	const out: Record<string, unknown> = {};
	for (const [name, value] of Object.entries(references)) {
		const def = defs.get(name);
		if (!def) throw new Error(`${type.name} has no link "${name}"`);
		const ids = value === null ? [] : Array.isArray(value) ? value : [value];
		// Single links must not be sent as an array; an empty single link clears it.
		out[name] = def.multiple ? ids : (ids[0] ?? null);
	}
	return out;
}

function normalizeName(name: string): string {
	return name.trim().replace(/\s+/g, " ").toLowerCase();
}

function idsOf(value: unknown): string[] {
	if (value === null || value === undefined) return [];
	if (typeof value === "string") return [value];
	if (Array.isArray(value)) return value.flatMap(idsOf);
	if (typeof value === "object" && "id" in value && typeof value.id === "string")
		return [value.id];
	return [];
}

function isStatus(error: unknown, status: number): boolean {
	return (
		typeof error === "object" && error !== null && "status" in error && error.status === status
	);
}
