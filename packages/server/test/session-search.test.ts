import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cleanPrompt, contentText, pushPrompt } from "../src/session-search/digest";
import { rank, terms } from "../src/session-search/rank";
import { extractJson, parseVerdicts } from "../src/session-search/rerank";
import { claudeSource, readClaudeTurns } from "../src/session-search/sources/claude";
import { codexSource, readCodexTurns } from "../src/session-search/sources/codex";
import { readFirstLine } from "../src/session-search/sources/files";
import type { SessionDigest } from "../src/session-search/types";

function digest(id: string, prompts: string[], endedAt = 0): SessionDigest {
	return {
		agentId: "claude",
		sessionId: id,
		cwd: `/w/${id}`,
		branch: id,
		startedAt: endedAt,
		endedAt,
		prompts,
		path: `/t/${id}.jsonl`,
		mtimeMs: 0,
	};
}
const input = (d: SessionDigest, ...titles: string[]) => ({ digest: d, titles });

describe("digest", () => {
	test("keeps what the user typed", () => {
		expect(cleanPrompt("  make the   sidebar  flicker stop ")).toBe(
			"make the sidebar flicker stop",
		);
	});

	test("drops the harness's own injected blocks", () => {
		expect(cleanPrompt("<command-message>merge</command-message>")).toBe("");
		expect(cleanPrompt("<system-reminder>be nice</system-reminder>")).toBe("");
		expect(cleanPrompt("[Request interrupted by user]")).toBe("");
	});

	test("keeps the user's words when a block is only part of the message", () => {
		expect(cleanPrompt("<system-reminder>ctx</system-reminder> fix the caret")).toBe(
			"fix the caret",
		);
	});

	test("flattens block-array content", () => {
		expect(
			contentText([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }]),
		).toBe("a  b");
	});

	test("pushPrompt skips empties", () => {
		const out: string[] = [];
		pushPrompt(out, "   ");
		pushPrompt(out, "real words");
		expect(out).toEqual(["real words"]);
	});
});

describe("terms", () => {
	test("drops stopwords and punctuation", () => {
		expect(terms("the session Where I fixed the CARET!")).toEqual(["fixed", "caret"]);
	});
});

describe("rank", () => {
	test("finds the session that used the words", () => {
		const hits = rank(
			[
				input(digest("a", ["make the terminal caret render"])),
				input(digest("b", ["add a merge queue"])),
			],
			"caret",
			5,
		);
		expect(hits.map((h) => h.digest.sessionId)).toEqual(["a"]);
		expect(hits[0]?.excerpts[0]).toBe("make the terminal caret render");
	});

	test("a match in the task title outweighs one in the body", () => {
		const body = input(digest("body", ["something about the caret here"]));
		const title = input(digest("title", ["unrelated chatter"]), "caret fixes");
		const hits = rank([body, title], "caret", 5);
		expect(hits[0]?.digest.sessionId).toBe("title");
	});

	test("length normalization keeps a long paste from burying a short answer", () => {
		const short = input(digest("short", ["the caret is invisible"]));
		const long = input(digest("long", [`${"unrelated words ".repeat(200)} caret`]));
		const hits = rank([short, long], "caret", 5);
		expect(hits[0]?.digest.sessionId).toBe("short");
	});

	test("a whole word beats a prefix match", () => {
		const word = input(digest("word", ["run it in a box"]));
		const prefix = input(digest("prefix", ["boxd machine new", "boxd auth login"]));
		const hits = rank([word, prefix], "box", 5);
		expect(hits[0]?.digest.sessionId).toBe("word");
	});

	test("matching every typed term beats repeating one", () => {
		const both = input(digest("both", ["the caret in the titlebar"]));
		const one = input(digest("one", ["caret caret caret caret"]));
		const hits = rank([both, one], "caret titlebar", 5);
		expect(hits[0]?.digest.sessionId).toBe("both");
	});

	test("expansions find a session the typed words miss", () => {
		const typed = input(digest("typed", ["fix the consent dialog"]));
		const expanded = input(digest("expanded", ["ask before the first connection"]));
		expect(rank([typed, expanded], "consent", 5)).toHaveLength(1);
		const widened = rank([typed, expanded], "consent", 5, { expansions: ["connection"] });
		expect(widened.map((h) => h.digest.sessionId).sort()).toEqual(["expanded", "typed"]);
	});

	test("a term the user typed counts for more than one the model suggested", () => {
		const typed = input(digest("typed", ["the consent dialog"]));
		const expanded = input(digest("expanded", ["the connection dialog"]));
		const hits = rank([typed, expanded], "consent", 5, { expansions: ["connection"] });
		expect(hits[0]?.digest.sessionId).toBe("typed");
	});

	test("recency only breaks ties", () => {
		const now = 1_000_000_000_000;
		const day = 24 * 60 * 60 * 1000;
		const old = input(digest("old", ["the caret"], now - 60 * day));
		const fresh = input(digest("fresh", ["the caret"], now - day));
		expect(rank([old, fresh], "caret", 5, { now })[0]?.digest.sessionId).toBe("fresh");
		// ...but never over a genuinely better match.
		const better = input(digest("better", ["the caret in the caret field"], now - 60 * day));
		const worse = input(
			digest("worse", [`one caret ${"and a lot of other words ".repeat(20)}`], now - day),
		);
		expect(rank([better, worse], "caret", 5, { now })[0]?.digest.sessionId).toBe("better");
	});

	test("an empty or stopword-only query matches nothing", () => {
		const only = [input(digest("a", ["anything"]))];
		expect(rank(only, "", 5)).toEqual([]);
		expect(rank(only, "the and of", 5)).toEqual([]);
	});
});

describe("verdicts", () => {
	test("reads JSON out of a fenced reply", () => {
		expect(extractJson('```json\n{"results":[]}\n```')).toEqual({ results: [] });
	});

	test("reads JSON out of a reply with prose around it", () => {
		expect(extractJson('Here you go: {"results":[]} — hope that helps')).toEqual({ results: [] });
	});

	test("returns null rather than throwing on junk", () => {
		expect(extractJson("I cannot help with that")).toBeNull();
	});

	test("drops ids that were never candidates", () => {
		const reply =
			'{"results":[{"id":"real","why":"w","confidence":"high"},{"id":"made-up","why":"w"}]}';
		expect(parseVerdicts(reply, new Set(["real"]))).toEqual([
			{ sessionId: "real", why: "w", confidence: "high" },
		]);
	});

	test("defaults an unusable confidence to low, and dedupes", () => {
		const reply =
			'{"results":[{"id":"a","why":"w","confidence":"certain"},{"id":"a","why":"again"}]}';
		expect(parseVerdicts(reply, new Set(["a"]))).toEqual([
			{ sessionId: "a", why: "w", confidence: "low" },
		]);
	});
});

describe("readFirstLine", () => {
	async function withFile<T>(body: string, fn: (path: string) => Promise<T>): Promise<T> {
		const path = join(await mkdtemp(join(tmpdir(), "ateam-search-")), "f.jsonl");
		await writeFile(path, body);
		try {
			return await fn(path);
		} finally {
			await rm(dirname(path), { recursive: true, force: true });
		}
	}

	test("returns a header line far longer than one read chunk", async () => {
		// The bug this guards: Codex writes its whole system prompt into the
		// session_meta line (~19KB and growing), so any fixed head budget
		// truncates it — and a truncated JSON line does not raise, it silently
		// parses to nothing and every Codex session disappears from search.
		const header = `{"pad":"${"x".repeat(300_000)}","cwd":"/w"}`;
		const line = await withFile(`${header}\n{"body":1}\n`, readFirstLine);
		expect(line).toBe(header);
		expect(JSON.parse(line).cwd).toBe("/w");
	});

	test("stops at the newline instead of reading the body", async () => {
		const line = await withFile(`{"a":1}\n${"y".repeat(500_000)}\n`, readFirstLine);
		expect(line).toBe('{"a":1}');
	});

	test("decodes a multi-byte character that straddles a chunk boundary", async () => {
		// 64_000 is the chunk size, and "€" is 3 bytes: pad so one lands across
		// the seam. Decoding per chunk instead of once at the end mangles it.
		const line = `${"a".repeat(63_999)}€tail`;
		expect(await withFile(`${line}\n`, readFirstLine)).toBe(line);
	});

	test("a file with no newline at all still returns its content", async () => {
		expect(await withFile('{"a":1}', readFirstLine)).toBe('{"a":1}');
	});
});

describe("codexSource", () => {
	test("indexes a rollout whose header line exceeds any fixed budget", async () => {
		const root = await mkdtemp(join(tmpdir(), "ateam-codex-"));
		const store = join(root, ".codex", "sessions");
		const day = join(store, "2026", "09", "01");
		await mkdir(day, { recursive: true });
		const cwd = join(root, "worktrees", "a-task");
		// Same shape as a real rollout: an oversized session_meta, then the turns.
		const meta = JSON.stringify({
			timestamp: "2026-09-01T10:00:00.000Z",
			type: "session_meta",
			payload: { id: "sess-1", cwd, base_instructions: { text: "z".repeat(200_000) } },
		});
		const turn = JSON.stringify({
			timestamp: "2026-09-01T10:01:00.000Z",
			payload: { role: "user", content: [{ type: "input_text", text: "make the search cheap" }] },
		});
		await writeFile(join(day, "rollout-2026-09-01T10-00-00-sess-1.jsonl"), `${meta}\n${turn}\n`);

		try {
			const digests = await codexSource(store).digestsFor([cwd]);
			expect(digests.map((d) => d.sessionId)).toEqual(["sess-1"]);
			expect(digests[0]?.cwd).toBe(cwd);
			expect(digests[0]?.prompts).toEqual(["make the search cheap"]);
			// A rollout from some other repo is skipped without reading its body.
			expect(await codexSource(store).digestsFor(["/somewhere/else"])).toEqual([]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	// Codex files its approval reviewer, subagents and `exec` code reviews as
	// rollouts in the same worktree: their turns are not the conversation.
	test("marks a rollout Codex ran beside the conversation as a side thread", async () => {
		const root = await mkdtemp(join(tmpdir(), "ateam-codex-"));
		const store = join(root, ".codex", "sessions");
		const day = join(store, "2026", "12", "05");
		await mkdir(day, { recursive: true });
		const cwd = join(root, "worktrees", "a-task");
		const rollout = async (id: string, source: unknown) => {
			const meta = { type: "session_meta", payload: { id, cwd, ...(source ? { source } : {}) } };
			const turn = {
				timestamp: "2026-12-05T10:01:00.000Z",
				payload: { role: "user", content: [{ type: "input_text", text: `prompt of ${id}` }] },
			};
			await writeFile(
				join(day, `rollout-2026-12-05T10-00-00-${id}.jsonl`),
				`${JSON.stringify(meta)}\n${JSON.stringify(turn)}\n`,
			);
		};
		await rollout("tui", "cli");
		await rollout("old", null);
		await rollout("review", "exec");
		await rollout("guardian", { subagent: { other: "guardian" } });
		try {
			const side = Object.fromEntries(
				(await codexSource(store).digestsFor([cwd])).map((d) => [
					d.sessionId,
					d.sideThread === true,
				]),
			);
			expect(side).toEqual({ tui: false, old: false, review: true, guardian: true });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

// The change steps read a task's turns as the agent's account of the work: each
// prompt, and the reply that ended each turn (not the narration mid-turn).
describe("turn readers", () => {
	const at = (s: number) => new Date(Date.UTC(2026, 10, 3, 12, 0, s)).toISOString();
	const write = async (lines: object[]) => {
		const dir = await mkdtemp(join(tmpdir(), "turns-"));
		const path = join(dir, "t.jsonl");
		await writeFile(path, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
		return { path, done: () => rm(dir, { recursive: true, force: true }) };
	};

	test("Claude: prompts, and each turn's last text", async () => {
		const { path, done } = await write([
			{ type: "user", timestamp: at(0), message: { content: "add the dot" } },
			{
				type: "assistant",
				timestamp: at(1),
				message: { content: [{ type: "text", text: "Looking." }] },
			},
			{
				type: "assistant",
				timestamp: at(2),
				message: { content: [{ type: "tool_use", id: "x", name: "Read", input: {} }] },
			},
			{
				type: "user",
				timestamp: at(3),
				message: { content: [{ type: "tool_result", tool_use_id: "x", content: "file" }] },
			},
			{
				type: "assistant",
				timestamp: at(4),
				message: { content: [{ type: "text", text: "Added the dot." }] },
			},
			{
				type: "user",
				timestamp: at(5),
				isMeta: true,
				message: { content: "<command-name>/x</command-name>" },
			},
			{
				type: "assistant",
				timestamp: at(6),
				isSidechain: true,
				message: { content: [{ type: "text", text: "side" }] },
			},
			{ type: "user", timestamp: at(7), message: { content: "now the docs" } },
			{
				type: "assistant",
				timestamp: at(8),
				message: { content: [{ type: "text", text: "Docs done." }] },
			},
		]);
		try {
			const turns = await readClaudeTurns(path);
			expect(turns.map((t) => [t.role, t.text])).toEqual([
				["user", "add the dot"],
				["agent", "Added the dot."],
				["user", "now the docs"],
				["agent", "Docs done."],
			]);
			expect(turns[1]?.at).toBe(Date.parse(at(4)));
		} finally {
			await done();
		}
	});

	test("Codex: prompts, and each turn's last_agent_message", async () => {
		const { path, done } = await write([
			{ type: "session_meta", payload: { id: "s", cwd: "/w" } },
			{
				timestamp: at(0),
				type: "response_item",
				payload: {
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "fix the bug" }],
				},
			},
			{
				timestamp: at(1),
				type: "response_item",
				payload: {
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "On it." }],
				},
			},
			{
				timestamp: at(2),
				type: "event_msg",
				payload: { type: "task_complete", last_agent_message: "Fixed the off-by-one." },
			},
		]);
		try {
			const turns = await readCodexTurns(path);
			expect(turns.map((t) => [t.role, t.text])).toEqual([
				["user", "fix the bug"],
				["agent", "Fixed the off-by-one."],
			]);
		} finally {
			await done();
		}
	});

	test("Codex: a turn the usage limit cut off ends on the agent's last words, unfinished", async () => {
		const user = (n: number, text: string) => ({
			timestamp: at(n),
			type: "response_item",
			payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
		});
		const said = (n: number, text: string) => ({
			timestamp: at(n),
			type: "response_item",
			payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
		});
		const { path, done } = await write([
			{ type: "session_meta", payload: { id: "s", cwd: "/w" } },
			user(0, "move the lines"),
			said(1, "Found the timeline renderer."),
			said(2, "Now moving the guides behind the clips."),
			// The limit: the turn ends with no message of its own.
			{
				timestamp: at(3),
				type: "event_msg",
				payload: { type: "task_complete", last_agent_message: null },
			},
			user(4, "continue"),
			said(5, "Picking up the guides."),
			// Still running when the transcript was read.
		]);
		try {
			const turns = await readCodexTurns(path);
			expect(turns.map((t) => [t.role, t.text, t.unfinished ?? false])).toEqual([
				["user", "move the lines", false],
				["agent", "Now moving the guides behind the clips.", true],
				["user", "continue", false],
				["agent", "Picking up the guides.", true],
			]);
		} finally {
			await done();
		}
	});

	test("Claude: a turn an API error ended keeps the agent's last words, unfinished", async () => {
		const { path, done } = await write([
			{ type: "user", timestamp: at(0), message: { content: "ship it" } },
			{
				type: "assistant",
				timestamp: at(1),
				message: { content: [{ type: "text", text: "Running the tests first." }] },
			},
			{
				type: "assistant",
				timestamp: at(2),
				isApiErrorMessage: true,
				error: "rate_limit",
				message: { content: [{ type: "text", text: "You've hit your weekly limit" }] },
			},
			{ type: "user", timestamp: at(3), message: { content: "continue" } },
			{
				type: "assistant",
				timestamp: at(4),
				message: { content: [{ type: "text", text: "Shipped." }] },
			},
		]);
		try {
			const turns = await readClaudeTurns(path);
			expect(turns.map((t) => [t.role, t.text, t.unfinished ?? false])).toEqual([
				["user", "ship it", false],
				["agent", "Running the tests first.", true],
				["user", "continue", false],
				["agent", "Shipped.", false],
			]);
		} finally {
			await done();
		}
	});
});

// A headless `claude -p` session opens with queue entries that carry its whole
// prompt, so with a big prompt its `cwd` lies past the head that is read. Two of
// them listed first used to hide their directory, and every real session in it.
describe("claudeSource", () => {
	test("finds a directory's cwd past transcripts whose head never names it", async () => {
		const root = await mkdtemp(join(tmpdir(), "claude-store-"));
		const cwd = "/work/task";
		const dir = join(root, "-work-task");
		await mkdir(dir);
		const headless = (id: string) =>
			[
				{
					type: "queue-operation",
					operation: "enqueue",
					sessionId: id,
					content: "x".repeat(70_000),
				},
				{ type: "user", cwd, sessionId: id, message: { content: "big prompt" } },
			]
				.map((l) => JSON.stringify(l))
				.join("\n");
		// Nine headless sessions and one real one: listing order is the
		// filesystem's, so the real one must be found wherever it lands.
		const ids = ["h1", "h2", "h3", "h4", "h5", "h6", "h7", "h8", "h9"];
		for (const id of ids) await writeFile(join(dir, `${id}.jsonl`), headless(id));
		await writeFile(
			join(dir, "real.jsonl"),
			`${JSON.stringify({ type: "user", cwd, sessionId: "real", timestamp: "2026-11-03T10:00:00Z", message: { content: "add steps to the Changes view" } })}\n`,
		);
		try {
			const digests = await claudeSource(root).digestsFor([cwd]);
			expect(digests.map((d) => d.sessionId).sort()).toEqual([...ids, "real"]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});
