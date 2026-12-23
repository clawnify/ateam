// Claude Code's transcript store: ~/.claude/projects/<slugged-cwd>/<session>.jsonl,
// one JSONL line per event.
//
// We deliberately do NOT reproduce Claude's cwd→directory slug rule. It is
// undocumented, and a rule that drifts would silently return "no sessions"
// rather than fail loudly. Instead each directory is asked what cwd it holds by
// reading the `cwd` field off the FIRST BYTES of its first transcript, and the
// answer is remembered: a directory's cwd is what its name was derived from, so
// it cannot change under us.
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { cleanPrompt, contentText, pushPrompt } from "../digest";
import type { SessionDigest, TranscriptSource, TurnEntry } from "../types";
import { fileMemo, mtimeOf, readHead } from "./files";

const ROOT = () => join(homedir(), ".claude", "projects");

/** How much of a transcript is read to find its `cwd`. The field is on the
 *  session's first events; reading the whole file to reach them cost a
 *  gigabyte of I/O across 229 directories (1.3s) instead of 14MB (0.1s). */
const HEAD_BYTES = 64_000;

/** How many transcripts are tried for a `cwd` before a directory is given up.
 *  Not just the first: a headless `claude -p` session opens with queue entries
 *  that carry its whole prompt, and with a big prompt the `cwd` comes after
 *  HEAD_BYTES (at 246KB in one seen 2026-11-03). Two such sessions listed first
 *  hid their directory, and every interactive session in it, from search,
 *  summaries and the change steps. The usual directory still stops at its first. */
const MAX_HEAD_FILES = 20;

/** dir → cwd, for the life of the process. Misses are NOT remembered: a
 *  directory that is empty now holds the session you start next. */
const dirCwds = new Map<string, string>();

/** Read the `cwd` a project directory belongs to, from its transcripts' heads. */
async function dirCwd(dir: string): Promise<string | null> {
	const known = dirCwds.get(dir);
	if (known) return known;
	let files: string[];
	try {
		files = (await readdir(dir)).filter((f) => f.endsWith(".jsonl"));
	} catch {
		return null;
	}
	for (const f of files.slice(0, MAX_HEAD_FILES)) {
		let head: string;
		try {
			head = await readHead(join(dir, f), HEAD_BYTES);
		} catch {
			continue;
		}
		for (const line of head.split("\n")) {
			if (!line.includes('"cwd"')) continue;
			try {
				const cwd = (JSON.parse(line) as { cwd?: unknown }).cwd;
				if (typeof cwd === "string" && cwd) {
					dirCwds.set(dir, cwd);
					return cwd;
				}
			} catch {
				/* a truncated last line — keep looking */
			}
		}
	}
	return null;
}

/** Parse one transcript into a digest, or null if it holds no real prompts. */
export async function readClaudeTranscript(
	path: string,
	mtimeMs: number,
): Promise<SessionDigest | null> {
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch {
		return null;
	}
	const prompts: string[] = [];
	let cwd = "";
	let branch: string | null = null;
	let startedAt: number | null = null;
	let endedAt: number | null = null;
	let sessionId = "";
	for (const line of raw.split("\n")) {
		if (!line) continue;
		// Every transcript is mostly assistant/tool traffic; only user turns and
		// the session header matter, so skip the rest before paying for a parse.
		if (!line.includes('"type":"user"') && !sessionId) {
			if (!line.includes('"sessionId"')) continue;
		} else if (!line.includes('"type":"user"')) {
			continue;
		}
		let ev: Record<string, unknown>;
		try {
			ev = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (!sessionId && typeof ev.sessionId === "string") sessionId = ev.sessionId;
		// `isMeta` marks a user-role event the HARNESS injected, not something the
		// user typed: an expanded slash command, a skill body, a hook's output.
		// They are long, near-identical across sessions, and ranking them as
		// speech buried the real prompts under pasted skill documentation.
		if (ev.type !== "user" || ev.isSidechain || ev.isMeta) continue;
		if (typeof ev.sourceToolUseID === "string") continue;
		if (typeof ev.cwd === "string" && !cwd) cwd = ev.cwd;
		if (typeof ev.gitBranch === "string" && !branch) branch = ev.gitBranch;
		const ts = typeof ev.timestamp === "string" ? Date.parse(ev.timestamp) : Number.NaN;
		if (Number.isFinite(ts)) {
			startedAt ??= ts;
			endedAt = ts;
		}
		const message = ev.message as { content?: unknown } | undefined;
		pushPrompt(prompts, message?.content);
	}
	if (!sessionId || prompts.length === 0) return null;
	return { agentId: "claude", sessionId, cwd, branch, startedAt, endedAt, prompts, path, mtimeMs };
}

/**
 * A transcript's turns: each real user prompt, and the agent's last text before
 * the next one (or before the end). Harness-injected user events (isMeta, tool
 * results, a compaction's summary) and side chains are not turns.
 */
export async function readClaudeTurns(path: string): Promise<TurnEntry[]> {
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch {
		return [];
	}
	const turns: TurnEntry[] = [];
	let reply: TurnEntry | null = null;
	for (const line of raw.split("\n")) {
		const user = line.includes('"type":"user"');
		if (!user && !line.includes('"type":"assistant"')) continue;
		let ev: Record<string, unknown>;
		try {
			ev = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (ev.isSidechain) continue;
		const at = typeof ev.timestamp === "string" ? Date.parse(ev.timestamp) || 0 : 0;
		const content = (ev.message as { content?: unknown } | undefined)?.content;
		if (ev.type === "assistant") {
			// Claude Code's own line for a turn an API error ended ("You've hit
			// your weekly limit"), not the agent's words: the turn stopped at what
			// the agent said before it.
			if (ev.isApiErrorMessage) {
				if (reply) reply.unfinished = true;
				continue;
			}
			const text = Array.isArray(content)
				? content
						.filter((b) => (b as { type?: unknown })?.type === "text")
						.map((b) => String((b as { text?: unknown }).text ?? ""))
						.join("\n")
						.trim()
				: "";
			if (text) reply = { role: "agent", text, at };
			continue;
		}
		if (ev.type !== "user" || ev.isMeta || ev.isCompactSummary) continue;
		if (typeof ev.sourceToolUseID === "string") continue;
		const text = cleanPrompt(contentText(content));
		if (!text) continue;
		if (reply) turns.push(reply);
		reply = null;
		turns.push({ role: "user", text, at });
	}
	if (reply) turns.push(reply);
	return turns;
}

/**
 * `roots` accepts one directory, an array of directories, or a thunk returning
 * directories (used when managed CLAUDE_CONFIG_DIR profiles exist so every
 * account's `projects/` tree is indexed).
 */
export function claudeSource(
	roots: string | string[] | (() => string[]) = () => [ROOT()],
): TranscriptSource {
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
		agentId: "claude",
		async digestsFor(cwds, overrideRoots) {
			const wanted = new Set(cwds);
			const out: SessionDigest[] = [];
			const seenPaths = new Set<string>();
			for (const root of resolveRoots(overrideRoots)) {
				let dirs: string[];
				try {
					dirs = await readdir(root);
				} catch {
					continue;
				}
				for (const name of dirs) {
					const dir = join(root, name);
					const cwd = await dirCwd(dir);
					if (!cwd || !wanted.has(cwd)) continue;
					let files: string[];
					try {
						files = await readdir(dir);
					} catch {
						continue;
					}
					// One file at a time on purpose: a transcript can be tens of MB, and
					// reading a directory's worth in parallel would spike memory for no
					// gain — the awaits already keep the process responsive.
					for (const f of files) {
						if (!f.endsWith(".jsonl")) continue;
						const path = join(dir, f);
						if (seenPaths.has(path)) continue;
						seenPaths.add(path);
						const mtimeMs = await mtimeOf(path);
						if (mtimeMs === null) continue;
						const digest = await digests(path, mtimeMs, () => readClaudeTranscript(path, mtimeMs));
						// The directory maps to one cwd, but trust the transcript's own.
						if (digest && wanted.has(digest.cwd || cwd)) {
							out.push({ ...digest, cwd: digest.cwd || cwd });
						}
					}
				}
			}
			return out;
		},
	};
}
