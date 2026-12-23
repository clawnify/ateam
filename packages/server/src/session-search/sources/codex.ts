// Codex's transcript store: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl.
//
// Sharded by DATE, not by cwd, so there is no directory to look up: the session
// header (`session_meta`, always the first line) carries the cwd. Reading that
// line ALONE is what keeps a whole-history scan cheap — a rollout that ran in
// some other repo must never cost more than the one line that says so, rather
// than the megabytes behind it.
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isConversationSource } from "../../codex-threads";
import { cleanPrompt, contentText, pushPrompt } from "../digest";
import type { SessionDigest, TranscriptSource, TurnEntry } from "../types";
import { fileMemo, mtimeOf, readFirstLine } from "./files";

const ROOT = () => join(homedir(), ".codex", "sessions");

interface Header {
	sessionId: string;
	cwd: string;
	/** Codex ran it beside the conversation (`isConversationSource`). */
	sideThread?: true;
}

/** Every rollout file under the date-sharded tree. */
async function rolloutFiles(root: string): Promise<string[]> {
	const out: string[] = [];
	const walk = async (dir: string, depth: number) => {
		let entries: import("node:fs").Dirent[];
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			const p = join(dir, e.name);
			// YYYY/MM/DD — three levels of directories, then the files.
			if (e.isDirectory() && depth < 3) await walk(p, depth + 1);
			else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
		}
	};
	await walk(root, 0);
	return out;
}

/** The cwd a rollout ran in, from its `session_meta` header line. */
function parseHeader(path: string, line: string): Header | null {
	if (!line.includes('"session_meta"')) return null;
	try {
		const payload = (
			JSON.parse(line) as { payload?: { id?: string; cwd?: string; source?: unknown } }
		).payload;
		// An older rollout names no source: it is kept, as before.
		const side = payload?.source !== undefined && !isConversationSource(payload.source);
		if (payload?.cwd)
			return {
				sessionId: payload.id ?? path,
				cwd: payload.cwd,
				...(side ? { sideThread: true as const } : {}),
			};
	} catch {
		/* not a header we can read — the rollout is skipped */
	}
	return null;
}

export async function readCodexRollout(
	path: string,
	mtimeMs: number,
	header: Header,
): Promise<SessionDigest | null> {
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch {
		return null;
	}
	const prompts: string[] = [];
	let startedAt: number | null = null;
	let endedAt: number | null = null;
	for (const line of raw.split("\n")) {
		if (!line.includes('"role":"user"')) continue;
		let ev: { timestamp?: string; payload?: { role?: string; content?: unknown } };
		try {
			ev = JSON.parse(line);
		} catch {
			continue;
		}
		if (ev.payload?.role !== "user") continue;
		const ts = ev.timestamp ? Date.parse(ev.timestamp) : Number.NaN;
		if (Number.isFinite(ts)) {
			startedAt ??= ts;
			endedAt = ts;
		}
		// Codex blocks are {type:"input_text", text}, which contentText handles.
		pushPrompt(prompts, ev.payload.content);
	}
	if (prompts.length === 0) return null;
	return {
		agentId: "codex",
		sessionId: header.sessionId,
		cwd: header.cwd,
		branch: null, // Codex records no branch; the task's branch stands in.
		startedAt,
		endedAt,
		prompts,
		path,
		mtimeMs,
		...(header.sideThread ? { sideThread: true as const } : {}),
	};
}

/**
 * A rollout's turns: each user message (the same cleaned text search reads,
 * so Codex's injected environment and instruction blocks drop out), and the
 * reply that ended each turn, which Codex records as `task_complete` with its
 * `last_agent_message`.
 */
export async function readCodexTurns(path: string): Promise<TurnEntry[]> {
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch {
		return [];
	}
	const turns: TurnEntry[] = [];
	// What the agent last said in the turn still open. A turn the usage limit
	// cut off ends with a task_complete that carries no message (an interrupt,
	// with turn_aborted), so this is the only account of how far it got.
	let said: TurnEntry | null = null;
	const cutOff = () => {
		if (said) turns.push({ ...said, unfinished: true });
		said = null;
	};
	for (const line of raw.split("\n")) {
		const user = line.includes('"role":"user"');
		if (
			!user &&
			!line.includes('"role":"assistant"') &&
			!line.includes('"task_complete"') &&
			!line.includes('"turn_aborted"')
		)
			continue;
		let ev: {
			timestamp?: string;
			type?: string;
			payload?: { type?: string; role?: string; content?: unknown; last_agent_message?: unknown };
		};
		try {
			ev = JSON.parse(line);
		} catch {
			continue;
		}
		const at = ev.timestamp ? Date.parse(ev.timestamp) || 0 : 0;
		const p = ev.payload;
		if (p?.type === "task_complete") {
			const text = typeof p.last_agent_message === "string" ? p.last_agent_message.trim() : "";
			if (text) {
				turns.push({ role: "agent", text, at });
				said = null;
			} else cutOff();
		} else if (p?.type === "turn_aborted") {
			cutOff();
		} else if (p?.role === "user") {
			const text = cleanPrompt(contentText(p.content));
			if (!text) continue;
			cutOff();
			turns.push({ role: "user", text, at });
		} else if (ev.type === "response_item" && p?.type === "message" && p.role === "assistant") {
			const text = contentText(p.content).trim();
			if (text) said = { role: "agent", text, at };
		}
	}
	cutOff();
	return turns;
}

/**
 * `roots` accepts one directory, an array of directories, or a thunk returning
 * directories (used when managed CODEX_HOME profiles exist so every account's
 * `sessions/` tree is indexed).
 */
export function codexSource(
	roots: string | string[] | (() => string[]) = () => [ROOT()],
): TranscriptSource {
	// Two memos, because they answer different questions at different prices:
	// which repo a rollout belongs to (one line), and what it said (the whole
	// file, up to 7.6MB on this machine).
	// Neither depends on which project is searching, so both are safe to share
	// across projects.
	const headers = fileMemo<Header | null>();
	const digests = fileMemo<SessionDigest | null>();
	const resolveRoots = (override?: string[]) =>
		override && override.length > 0
			? override
			: typeof roots === "function"
				? roots()
				: Array.isArray(roots)
					? roots
					: [roots];
	return {
		agentId: "codex",
		async digestsFor(cwds, overrideRoots) {
			const wanted = new Set(cwds);
			const out: SessionDigest[] = [];
			const seenPaths = new Set<string>();
			for (const root of resolveRoots(overrideRoots)) {
				for (const path of await rolloutFiles(root)) {
					if (seenPaths.has(path)) continue;
					seenPaths.add(path);
					const mtimeMs = await mtimeOf(path);
					if (mtimeMs === null) continue;
					const header = await headers(path, mtimeMs, async () =>
						parseHeader(path, await readFirstLine(path).catch(() => "")),
					);
					if (!header || !wanted.has(header.cwd)) continue;
					const digest = await digests(path, mtimeMs, () => readCodexRollout(path, mtimeMs, header));
					if (digest) out.push(digest);
				}
			}
			return out;
		},
	};
}
