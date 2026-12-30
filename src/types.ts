// biome-ignore-all lint/style/useNamingConvention: these mirror the API's snake_case JSON exactly.

/**
 * Shapes of the objects the Lexful API returns. Field names match the JSON as sent, so a value read
 * from the API can be passed straight back to it.
 */

export interface Organization {
	id: string;
	name: string;
	/** The real "can I write here" flag. `asset_management` stays "read_only" either way. */
	asset_management_usable?: boolean;
	asset_management?: string;
	[key: string]: unknown;
}

/** A field on an asset type. Dropdowns are `type: "string"` with an `enum`. */
export interface Property {
	name: string;
	display_name?: string;
	/** e.g. "string", "richtext", "date", "boolean", "secret". */
	type: string;
	required?: boolean;
	enum?: string[];
	description?: string;
	[key: string]: unknown;
}

/** A link from one asset type to others. */
export interface Reference {
	name: string;
	display_name?: string;
	/**
	 * More than one works in the API, but the web UI only displays links to the first.
	 * Missing on some built-in links, so treat it as possibly undefined.
	 */
	target_asset_types?: string[];
	multiple: boolean;
	required?: boolean;
	description?: string;
	[key: string]: unknown;
}

export interface LayoutItem {
	item: string;
	[key: string]: unknown;
}

export interface UiConfig {
	icon?: string;
	detail_layout?: LayoutItem[];
	list_column_order?: string[];
	list_hidden_columns?: string[];
	[key: string]: unknown;
}

export interface AssetType {
	id: string;
	/** Internal name, used in URLs: "servers", "system.document"... */
	name: string;
	display_name?: string;
	description?: string;
	is_system?: boolean;
	properties: Property[];
	references?: Reference[];
	ui_config?: UiConfig;
	[key: string]: unknown;
}

/** One linked record, as returned with `expand=references`. */
export interface ReferenceTarget {
	id: string;
	name?: string;
	[key: string]: unknown;
}

/**
 * An asset (record) of any type. Custom fields sit at the top level next to `id` and `name`,
 * which is why the rest is `unknown`: read them with `field()` / `text()` from assets.ts.
 */
export interface Asset {
	id: string;
	organization_id: string;
	organization_name?: string;
	name?: string;
	created_at?: string;
	updated_at?: string;
	/** Only present when fetched with `expand=references`. Values: a target, a list, or IDs. */
	references?: Record<string, unknown>;
	[field: string]: unknown;
}

/** An entry of an asset's "related items" list. */
export interface RelatedItem {
	asset_id: string;
	description?: string;
	[key: string]: unknown;
}

/** Built-in types, for autocomplete. Any custom type name is accepted as well. */
export type SystemAssetType =
	| "system.configuration"
	| "system.contact"
	| "system.document"
	| "system.domain"
	| "system.file"
	| "system.location"
	| "system.password";

export type AssetTypeName = SystemAssetType | (string & {});

/** Field values for creating or updating an asset (everything except links). */
export type AssetFields = Record<string, unknown>;

/** Links to set: reference name -> one ID or several. Single links take only the first. */
export type ReferenceInput = Record<string, string | string[] | null>;
