/**
 * Session search — "which session was I working on X?" answered inside the app,
 * instead of opening a fresh agent session just to ask.
 *
 * The corpus is every past agent session that belongs to a task: each harness
 * writes its own transcript store, so one `TranscriptSource` per agent
 * normalizes them into a single `SessionDigest`. Nothing downstream (ranking,
 * re-ranking, the RPC, the UI) knows which agent a session came from — that is
 * what keeps the feature harness-agnostic rather than Claude-shaped.
 */

/** One past agent session, normalized across harnesses. */
export interface SessionDigest {
	/** The agent that wrote it — "claude" | "codex" | "opencode". */
	agentId: string;
	/** The harness's OWN session id, the handle its resume command takes. */
	sessionId: string;
	/** Absolute working directory the session ran in (a task's worktree). */
	cwd: string;
	/** Branch the harness recorded, when it records one. */
	branch: string | null;
	startedAt: number | null;
	endedAt: number | null;
	/** The user's own messages, in order, trimmed. The searchable substance. */
	prompts: string[];
	/** Where the transcript lives, for the cache key and for "reveal". */
	path: string;
	/** mtime of `path` when read — the cache invalidation key. */
	mtimeMs: number;
	/** A thread the harness ran beside the user's conversation (Codex's approval
	 *  reviewer, its subagents, an `exec` code review): its "user" turns are the
	 *  harness talking, not the work. */
	sideThread?: true;
}

/**
 * A harness's transcript store. `digestsFor` takes the worktrees we care about
 * (search is scoped to sessions that belong to a task) so a source can use the
 * cheapest lookup its layout allows: Claude shards by cwd, Codex by date,
 * OpenCode keeps a SQLite table.
 */
export interface TranscriptSource {
	agentId: string;
	/** Digests for sessions whose cwd is one of `cwds`. Never throws: a missing
	 *  or unreadable store is simply an agent with no history to search.
	 *  Async because the engine shares a process with the window — a store this
	 *  size read synchronously freezes the app for the length of the read.
	 *  Optional `roots` overrides the configured transcript root directories for
	 *  this call (used when managed account directories exist on the engine). */
	digestsFor(cwds: string[], roots?: string[]): Promise<SessionDigest[]>;
}

/**
 * One side of a turn in a session, with when it was said: what the user typed,
 * or the agent's reply that ended the turn (its last text before the user spoke
 * again, the same text its Stop hook reports). Tool calls and the agent's
 * mid-turn narration are not turns. Read on demand for one worktree, never
 * memoized: search keeps prompts only, and holding every reply of every session
 * would grow its index by the size of the transcripts.
 */
export interface TurnEntry {
	role: "user" | "agent";
	text: string;
	/** Epoch ms; 0 when the harness recorded no time. */
	at: number;
	/** An agent entry from a turn that never finished: what the agent last said
	 *  mid-turn before an API error (a usage limit), an interrupt, or the end of
	 *  the transcript cut it off. Absent on a turn's closing reply. */
	unfinished?: true;
}

/** A ranked match, before it is joined back to a task for the UI. */
export interface RankedSession {
	digest: SessionDigest;
	score: number;
	/** The prompt lines that matched, for the excerpt and the re-rank prompt. */
	excerpts: string[];
}
