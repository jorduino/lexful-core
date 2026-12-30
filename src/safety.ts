/**
 * The dry-run / --apply pattern, and logs of what a script changed.
 *
 *   const run = startRun("convert-docs");          // dry run unless --apply was passed
 *   const lexful = new Lexful(run.client);
 *   ...
 *   run.finish();                                   // prints the plan (dry run) or a summary
 */

import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
	type ClientOptions,
	clientFromEnv,
	type LexfulClient,
	type RecordedWrite,
	type RequestInfo,
} from "./client.ts";

export interface RunOptions extends Partial<ClientOptions> {
	/** Command-line arguments to look for --apply in. Default: Bun.argv. */
	argv?: readonly string[];
	/** Folder for logs. Default "state". */
	stateDir?: string;
	/** Print the plan / summary to this function. Default console.log. */
	print?: (line: string) => void;
}

export interface Run {
	readonly name: string;
	/** True only when --apply was passed. */
	readonly apply: boolean;
	/** A client in "live" mode with --apply, otherwise "record" (writes are collected, not sent). */
	readonly client: LexfulClient;
	/** Write a line to the run's change log (state/<name>.log). */
	note(message: string): void;
	/** Prints the dry-run plan, or how many writes were made. */
	finish(): void;
}

/** Starts a script run: dry run by default, live only with --apply. */
export function startRun(name: string, options: RunOptions = {}): Run {
	const argv = options.argv ?? Bun.argv;
	const apply = argv.includes("--apply");
	const stateDir = options.stateDir ?? "state";
	const print = options.print ?? console.log;
	const logPath = `${stateDir}/${name}.log`;
	let writes = 0;

	const write = (line: string) => {
		mkdirSync(dirname(logPath), { recursive: true });
		appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`);
	};

	const onRequest = (info: RequestInfo) => {
		options.onRequest?.(info);
		if (apply && info.method !== "GET" && info.status !== undefined && info.status < 300) {
			writes += 1;
			write(`${info.method} ${info.path} -> ${info.status}`);
		}
	};

	const client = clientFromEnv({ ...options, mode: apply ? "live" : "record", onRequest });
	print(`== ${name} ${apply ? "(APPLY)" : "(dry run: nothing will be changed)"}`);
	if (apply) write(`--- run started`);

	return {
		name,
		apply,
		client,
		note: message => {
			if (apply) write(message);
		},
		finish: () => {
			if (apply) {
				print(`\nDone: ${writes} change(s) made. Log: ${logPath}`);
				write(`--- run finished, ${writes} change(s)`);
				return;
			}
			print(formatPlan(client.recorded));
			print("\nDRY RUN. Re-run with --apply to make these changes.");
		},
	};
}

/** A readable summary of recorded writes, with secret-looking values masked. */
export function formatPlan(recorded: readonly RecordedWrite[]): string {
	if (recorded.length === 0) return "\nNo changes.";
	const lines = [`\n${recorded.length} change(s) would be made:`];
	for (const write of recorded) {
		lines.push(`  ${write.method.padEnd(6)} ${write.path}`);
		if (write.body !== undefined) lines.push(`         ${JSON.stringify(mask(write.body))}`);
	}
	return lines.join("\n");
}

const SECRET_KEYS = /pass(word)?|secret|token|key|psk|pin/i;

/** Copies a value with anything under a secret-looking key replaced by "***". */
export function mask(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(mask);
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([k, v]) => [k, SECRET_KEYS.test(k) && v ? "***" : mask(v)]),
		);
	}
	return value;
}

/** One archive operation, in the same format the Python scripts wrote, so restores work alike. */
export interface ArchiveEntry {
	type: string;
	ids: string[];
	reason: string;
	at: string;
}

/** Appends archived IDs to state/archived.json, so they can be restored later. */
export function logArchived(
	type: string,
	ids: readonly string[],
	reason: string,
	path = "state/archived.json",
): void {
	const log = readArchived(path);
	log.push({ type, ids: [...ids], reason, at: new Date().toISOString() });
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp`;
	writeFileSync(tmp, JSON.stringify(log, null, 2));
	// Rename is atomic, so a crash mid-write can't leave a half-written log.
	renameSync(tmp, path);
}

export function readArchived(path = "state/archived.json"): ArchiveEntry[] {
	if (!existsSync(path)) return [];
	const data: unknown = JSON.parse(readFileSync(path, "utf8"));
	return Array.isArray(data) ? (data as ArchiveEntry[]) : [];
}
