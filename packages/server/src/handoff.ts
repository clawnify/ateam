// get_handoff: what an agent taking a task over from another needs to carry on
// (the agent before it hit its usage limit, or the user would rather another
// agent finished). Everything is read when asked, nothing is stored: the task's
// own record (ask, summary, branch, PR), the branch's commits and uncommitted
// files, the task's earlier agent tabs, and the turns every agent in the
// worktree had with the user, Claude Code's and Codex's alike, ending with where
// the work stopped. The prompt that points a new agent here is
// @ateam/protocol's handoffPrompt.
import { getAgent } from "@ateam/agents";
import type { AgentSession, Task } from "@ateam/db";
import type { BranchState } from "@ateam/git-core";
import { HANDOFF_MARK } from "@ateam/protocol";
import { readsTurns, type TaskTurn } from "./session-search";

/** Turns per page. Enough for the last few exchanges and the work they set. */
export const HANDOFF_TURNS = 20;
/** One turn's text past this is cut; the start of a reply says what it did. */
const TURN_TEXT_MAX = 2_000;
/** All turns' text together: the page stays a readable tool answer. */
const TURNS_BUDGET = 24_000;

export interface HandoffTurn {
	at: string | null;
	agent: string;
	from: "user" | "agent";
	text: string;
	/** The agent's last words in a turn that never finished (TurnEntry.unfinished). */
	unfinished?: true;
}

export interface Handoff {
	task: {
		name: string;
		/** What the task was asked to do. */
		ask: string | null;
		/** Where it stood when its agent last went quiet; may be out of date. */
		summary: string | null;
		branch: string;
		base: string;
		worktree: string;
		pullRequest: {
			number: number | null;
			url: string;
			state: string | null;
			merge: string | null;
		} | null;
		/** A question to the user still waiting for an answer. */
		openQuestion: string | null;
		waitingFor: string | null;
	};
	git: {
		/** The branch's own commits, newest first; null when its base is missing. */
		commits: string[] | null;
		moreCommits: boolean;
		/** `git status --porcelain`: work that exists only in the worktree. */
		uncommitted: string[] | null;
		moreUncommitted: boolean;
	};
	/** The task's other agent tabs, newest first. */
	agents: {
		agent: string;
		startedAt: string | null;
		endedAt: string | null;
		/** Its process is still up (a tab you could message with send_message). */
		live: boolean;
		status: string;
	}[];
	/** How the last exchange ended. Null when no turns could be read. */
	leftOff: {
		agent: string;
		lastUserMessage: string | null;
		/** The agent's closing reply, or its last words in an unfinished turn. */
		lastAgentMessage: string | null;
		/** False when the turn stopped before the agent's closing reply. */
		finished: boolean;
	} | null;
	/** The latest turns, oldest first. */
	turns: HandoffTurn[];
	/** Pass as `before` to read the turns before these; null when there are none. */
	earlier: string | null;
	/** What could not be read, so a gap does not look like an empty history. */
	notes: string[];
}

export interface HandoffInput {
	task: Task;
	/** The calling tab: its own conversation is left out of the turns. */
	caller: AgentSession | null;
	sessions: AgentSession[];
	isLive: (terminalId: string) => boolean;
	turns: TaskTurn[];
	git: BranchState;
	/** Only turns before this (epoch ms): the next page back. */
	before?: number;
	limit?: number;
}

const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);
const agentName = (id: string) => getAgent(id)?.label ?? id;
const cap = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

export function buildHandoff(input: HandoffInput): Handoff {
	const { task, caller } = input;
	const notes: string[] = [];

	const others = input.sessions.filter(
		(s) => s.agentId !== "shell" && s.terminalId !== caller?.terminalId,
	);
	const unreadable = [...new Set(others.map((s) => s.agentId))].filter((id) => !readsTurns(id));
	for (const id of unreadable)
		notes.push(
			`${agentName(id)} conversations can't be read by Ateam yet, so its messages are missing from turns: read its commits and the uncommitted files instead.`,
		);

	// The caller's own conversation is not history to it; neither is any
	// handoff prompt, which only points here.
	const mine = caller?.agentSessionId ?? null;
	const all = input.turns
		.filter((t) => t.sessionId !== mine)
		.filter((t) => !(t.role === "user" && t.text.startsWith(HANDOFF_MARK)))
		.sort((a, b) => a.at - b.at);
	if (all.length === 0 && others.length > 0 && unreadable.length === 0)
		notes.push("No messages were found in the earlier agents' transcripts.");

	const last = all.at(-1);
	const lastUser = all.findLast((t) => t.role === "user");
	const lastAgent = last?.role === "agent" ? last : null;
	// A Claude Code transcript marks no turn's end: a tab still mid-turn is.
	const stillWorking = input.sessions.some(
		(s) =>
			last != null &&
			s.agentSessionId === last.sessionId &&
			s.status === "running" &&
			input.isLive(s.terminalId),
	);
	const leftOff = last
		? {
				agent: agentName(last.agentId),
				lastUserMessage: lastUser ? cap(lastUser.text, TURN_TEXT_MAX) : null,
				lastAgentMessage: lastAgent ? cap(lastAgent.text, TURN_TEXT_MAX) : null,
				finished: lastAgent != null && !lastAgent.unfinished && !stillWorking,
			}
		: null;

	const limit = input.limit ?? HANDOFF_TURNS;
	const before = input.before;
	const window = before == null ? all : all.filter((t) => t.at < before);
	const page: HandoffTurn[] = [];
	let used = 0;
	let start = window.length;
	for (let i = window.length - 1; i >= 0 && page.length < limit; i--) {
		const t = window[i];
		if (!t) break;
		const text = cap(t.text, TURN_TEXT_MAX);
		if (page.length > 0 && used + text.length > TURNS_BUDGET) break;
		used += text.length;
		start = i;
		page.unshift({
			at: iso(t.at),
			agent: agentName(t.agentId),
			from: t.role,
			text,
			...(t.unfinished ? { unfinished: true as const } : {}),
		});
	}
	const oldest = window[start];
	const earlier = start > 0 && oldest && oldest.at > 0 ? new Date(oldest.at).toISOString() : null;

	if (input.git.commits == null)
		notes.push(
			`The base branch ${task.baseBranch} was not found, so the branch's commits are unknown.`,
		);

	const question = task.question && task.question.kind !== "handoff" ? task.question.text : null;
	return {
		task: {
			name: task.name,
			ask: task.description,
			summary: task.summary,
			branch: task.branch,
			base: task.baseBranch,
			worktree: task.worktreePath,
			pullRequest: task.prUrl
				? {
						number: task.prNumber,
						url: task.prUrl,
						state: task.prState,
						merge: task.mergeStatus,
					}
				: null,
			openQuestion: question,
			waitingFor: task.waitingReason,
		},
		git: input.git,
		agents: others.map((s) => ({
			agent: agentName(s.agentId),
			startedAt: iso(s.startedAt),
			endedAt: iso(s.exitedAt),
			live: input.isLive(s.terminalId),
			status: s.status,
		})),
		leftOff,
		turns: page,
		earlier,
		notes,
	};
}
