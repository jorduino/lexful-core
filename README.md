# lexful-core

A small TypeScript client for the [Lexful](https://lexful.ai) API, for Bun. It handles the parts
every script needs and that the API doesn't document: token refresh, paging, retries, link
formatting, bulk limits, and a dry-run mode that can't write anything.

## Setup

```bash
bun install
cp .env.example .env    # then fill in your account ID and API key (Platform -> API keys)
```

```ini
LEXFUL_ACCOUNT_ID=
LEXFUL_KEY_ID=
LEXFUL_KEY_SECRET=
# LEXFUL_BASE=https://api.us.lexful.app   (optional)
```

Bun loads `.env` automatically.

## Using it interactively

```bash
bun run repl            # read-only: safe to explore
bun run repl --record   # writes are collected, not sent; plan() shows them
bun run repl --live     # writes go to Lexful
```

```text
lexful> docs = await lexful.findAssets("system.document", "Network: ")
lexful> docs.length
lexful> text(docs[0], "content")
lexful> save("network-docs", docs)      // -> out/network-docs.json
```

`lexful`, `client`, the helpers and everything else (`core.*`) are already loaded, and top-level
`await` works. Once you find yourself typing the same thing twice, move it into a script.

## Reports

Both are read-only and save a CSV in `out/` (which is gitignored, like `state/`).

```bash
bun run triage                          # every document: empty / asset-like / mixed / procedure
bun run audit                           # every custom type: how complete its records are
bun run audit --type firewall_routers   # one type: fill rate per field, and each record's gaps
```

Both take `--org "Name"` (one org only) and `--skip "Name"` (leave an org out, repeatable).
`audit` takes `--threshold 0.6`: a field counts as "usual" when at least that share of the type's
records fill it in, and records missing a usual field are listed as gaps.

## Writing a script

```ts
import { Lexful, startRun, text } from "lexful-core";

const run = startRun("convert-docs"); // dry run unless the script is run with --apply
const lexful = new Lexful(run.client);

const docs = await lexful.findAssets("system.document", "Network: ");
for (const doc of docs) {
	const body = text(doc, "content"); // HTML stripped to plain text
	// ...parse `body` into fields...
	const fields = { name: doc.name?.replace("Network: ", ""), subnet: "10.0.0.0/24" };

	const problems = await lexful.validate("lan_networks", fields);
	if (problems.length) {
		console.log(
			`skip ${doc.name}:`,
			problems.map(p => p.message),
		);
		continue;
	}
	const lan = await lexful.createAsset("lan_networks", doc.organization_id, fields);
	run.note(`created ${lan.id} from document ${doc.id}`);
}

run.finish(); // dry run: prints every change it would make. --apply: makes them and logs them.
```

```bash
bun run convert-docs.ts           # dry run
bun run convert-docs.ts --apply   # for real
```

## What's in it

**`Lexful`** (assets.ts): the main entry point.

| Method                                             | Does                                                                     |
| -------------------------------------------------- | ------------------------------------------------------------------------ |
| `organizations()`, `writableOrganizationIds()`     | Orgs (cached), and which ones you can write to (licensed)                |
| `organization(idOrName)`, `orgId(name)`            | One org by ID or name (case-insensitive), or just its ID                 |
| `organizationsByName()`, `organizationsById()`     | Maps for looking up many at once                                         |
| `assetTypes()`, `assetType(name)`                  | Type definitions (cached; `refreshTypes()` to reload)                    |
| `listAssets(type, opts)`, `iterateAssets(...)`     | Every record of a type, with all fields and links                        |
| `findAssets(type, prefix \| regex, opts)`          | Records by name                                                          |
| `getAsset(type, id)`                               | One record, or `undefined`                                               |
| `getSecret(type, id, field)`                       | A secret's real value (lists only return it masked)                      |
| `createAsset(type, orgId, fields, { references })` | Create; links formatted for you                                          |
| `updateAsset(type, id, fields, { references })`    | Change fields/links; `null` clears a link                                |
| `archiveAssets(type, ids, { reason })`             | Soft-delete in batches of 100, logged to `state/archived.json`           |
| `restoreAssets(type, ids)`                         | Undo an archive                                                          |
| `getRelated` / `setRelated`                        | Related items (`setRelated` replaces the list)                           |
| `validate(type, fields, references?)`              | Finds unknown fields, bad dropdown values, wrong links, _before_ sending |

Options for the list methods: `organizationId` (one org only), `references: false` (skip links).

Helpers: `field(asset, name)` (a value, with `""`, `[]` and IT Glue's `<empty>` read as empty),
`text(asset, name)` (plain text), `linkedIds(asset, link)`, `isPlaceholder(asset)`, `chunk()`.

**`LexfulClient`** (client.ts): the transport, for endpoints `Lexful` doesn't wrap:
`client.request(method, path, { query, body })`, `client.getAll(path)`, `client.paginate(path)`.

**Safety** (safety.ts): `startRun(name)` picks the mode from `--apply`; `formatPlan()` prints recorded
writes with secret-looking values masked; `logArchived()` / `readArchived()`.

## Modes

| Mode               | Reads | Writes                                                                        |
| ------------------ | ----- | ----------------------------------------------------------------------------- |
| `live`             | sent  | sent                                                                          |
| `record` (dry run) | sent  | **not sent**, collected in `client.recorded`; creates return a placeholder ID |
| `read-only`        | sent  | **throw** `ReadOnlyError`                                                     |

## Things the API does that this handles

- Links only come back with `expand=references` (the list methods add it).
- A single link must be sent as one ID, not an array (`createAsset`/`updateAsset` use the type's definition).
- A body-less DELETE must not have `Content-Type: application/json`.
- Bulk archive/restore take at most 100 IDs.
- Secrets are masked everywhere except `GET .../secure/{field}`.
- POSTs aren't retried after a 5xx or a timeout, since the record may already exist.
- Tokens are refreshed before they expire, and once on a 401.

And some it can't, worth knowing:

- A **deleted field's name can never be reused** on that type.
- A link with **more than one target type** is accepted by the API, but the web UI shows "Unable to
  load reference" for links to anything but the first type.
- Dropdowns reject values not on their list; `validate()` catches this before you send.

## Development

```bash
bun run check   # lint, typecheck and tests (the same as CI)
```

The tests use a fake API (`tests/fake-api.ts`) and never touch a real account.
