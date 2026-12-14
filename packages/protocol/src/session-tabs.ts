// Tabs for a task's terminals. A task can hold any number of live PTY sessions
// at once — several agents, a shell or two — and the engine already models that
// (agent_sessions is keyed by task, pty:listForTask returns every live one). So
// the tabs are not state of their own: they ARE the session list, and the only
// thing the panel decides is which one to look at. Pure + unit-tested.
//
// Restarting the machine kills the PTY daemon, and with it every terminal. The
// sessions that were open at that moment are marked `stranded` by the engine's
// reconcile and come back here as RESTORABLE tabs: they hold no process, they
// sit at the end of the strip, and clicking one spawns a terminal that resumes
// the same conversation. Everything else about a tab is unchanged.
import type { AgentDTO, SessionDTO, TaskDTO } from "./index";

export interface SessionTab {
	session: SessionDTO;
	label: string;
	/** False for a tab with no process behind it — click to bring it back. */
	live: boolean;
}

/**
 * Is this tab running an agent? Every place that needs the answer asks here, so
 * they cannot disagree. (Which agent's conversation a row holds is another
 * question, answered by its `agentId`: a quit pane's row still holds the one a
 * message resumes.) A tab is a plain shell (`agentId` "shell"), an agent, or
 * a pane whose agent quit: a pane runs `<agent>; notify AgentExit; exec $SHELL`,
 * so its PTY outlives the agent and its session is marked `stopped` on a live
 * PTY (server pty/agent-quit.ts). Such a pane is a shell now, and nothing else
 * writes `stopped` while the PTY lives.
 *
 * Reads the row (or its DTO) alone, so it does not say the terminal is open: a
 * session whose PTY is gone is `stopped` too. A caller holding the daemon asks
 * the server's liveAgent, which adds that.
 *
 * `listening`: the tab's agent is asking for its messages, so a `stopped` pane
 * that is listening runs one again: OpenCode reports no Start to say so, and
 * Claude's listener can ask before its Start is recorded. That is sound only
 * while a quit agent's listener dies with it, or a message goes to an orphan and
 * is marked delivered. Checked on Claude Code 2.1.330 (its hook process was gone
 * within 7 s of /exit, and the hook server drops a waiter whose connection
 * closes); recheck after a major Claude Code update.
 */
export function runsAgent(
	session: Pick<SessionDTO, "agentId" | "status">,
	listening = false,
): boolean {
	return session.agentId !== "shell" && (session.status !== "stopped" || listening);
}

/**
 * Label each session by its agent, numbering only from the second one of a kind
 * ("Claude", "Claude 2") so the common single-session case reads as a plain name.
 * `sessions` must be oldest-first, which keeps a tab's number stable for as long
 * as it lives — numbering the newest would renumber the whole strip on each spawn.
 *
 * Restorable tabs are numbered in the same sequence and follow the live ones, so
 * bringing one back never renumbers a tab you are looking at.
 */
export function sessionTabs(
	sessions: SessionDTO[],
	agents: readonly Pick<AgentDTO, "id" | "label">[],
	restorable: SessionDTO[] = [],
): SessionTab[] {
	const seen = new Map<string, number>();
	const label = (session: SessionDTO): string => {
		const base =
			session.agentId === "shell"
				? session.label?.trim() || "Shell"
				: (agents.find((a) => a.id === session.agentId)?.label ?? session.agentId);
		const n = (seen.get(base) ?? 0) + 1;
		seen.set(base, n);
		return n > 1 ? `${base} ${n}` : base;
	};
	return [
		...sessions.map((session) => ({ session, label: label(session), live: true })),
		...restorable.map((session) => ({ session, label: label(session), live: false })),
	];
}

/**
 * Which session a view should be showing, given the live (oldest-first) list and
 * the tab currently picked. Keeps your pick while it's alive. When it dies, or
 * when a task is opened with sessions this view has never chosen between, it
 * falls to the AGENT session that most recently did something, and only to a
 * plain shell when the task has no agent at all: a terminal you opened to run
 * one command is not what the task is about, so it should not become what you
 * see just by being newest. `null` means the task has no terminal left.
 *
 * Last activity, not last spawned, because a task's sessions are read at the
 * moment it earns your attention: it is the agent that just stopped, or just
 * asked something, that put the task there. Landing on whichever agent happened
 * to be launched last showed the quiet one and hid the news. Sessions that have
 * never reported (a box too old to send `lastEventAt`, or one nothing has run
 * in yet) tie at 0, and the tie goes to the newest — the old behaviour, intact.
 */
export function activeTerminal(sessions: SessionDTO[], current: string | null): string | null {
	if (current && sessions.some((s) => s.terminalId === current)) return current;
	const agents = sessions.filter((s) => s.agentId !== "shell");
	const pool = agents.length ? agents : sessions;
	// `>=` over an oldest-first list means the newest of equal candidates wins.
	let best: SessionDTO | null = null;
	for (const s of pool) if (!best || (s.lastEventAt ?? 0) >= (best.lastEventAt ?? 0)) best = s;
	return best?.terminalId ?? null;
}

/**
 * The conversation a task panel brings back by itself for a task that is still
 * active work: a stranded or reaped tab to restore by id, "latest" for the
 * newest conversation in the worktree, or null for nothing to bring back.
 * `live` and `restorable` are oldest-first. `shown` is the tab the panel last
 * showed for this task, null when it has shown none yet (the task is opening).
 *
 * A live agent settles it, and so does a live tab you are on: a shell you are
 * typing in is never swapped away. The agent you were looking at going to sleep
 * brings that one back. On opening a task with only shells live, the newest
 * sleeping agent comes back: the reaper (pty/reap.ts) takes idle agents and
 * never shells, so such a task used to open on its shell as if the shell were
 * the task. A tab closed on purpose is not restorable, and an older
 * conversation does not take its place. With nothing live at all, the newest
 * sleeping agent, else the latest conversation, as before.
 */
export function conversationToResume(
	live: SessionDTO[],
	restorable: SessionDTO[],
	shown: string | null,
): SessionDTO | "latest" | null {
	if (live.some((s) => s.agentId !== "shell" || s.terminalId === shown)) return null;
	const sleeping = restorable.filter((s) => s.agentId !== "shell");
	const yours = sleeping.find((s) => s.terminalId === shown);
	if (yours) return yours;
	const newest = sleeping[sleeping.length - 1] ?? null;
	if (!live.length) return newest ?? "latest";
	return shown === null ? newest : null;
}

/**
 * The sessions a Mission Control tile shows for a task, or none for no tile.
 * Mission Control is for watching agents, so a task is a tile only while an
 * agent is live in it, and its shells ride along as extra tabs. A session whose
 * agent quit (`stopped` while its PTY lives on as a shell) is neither and gets
 * no tab. Without the agent rule, a task whose agent was reaped stayed on as a
 * tile of its leftover shell.
 */
export function tileSessions(sessions: SessionDTO[]): SessionDTO[] {
	const shown = sessions.filter((s) => s.agentId === "shell" || runsAgent(s));
	return shown.some((s) => runsAgent(s)) ? shown : [];
}

/**
 * The sidebar, rail and board show one glyph per live or restorable tab.
 * With no tabs, the task keeps its last agent or falls back to its name icon.
 */
export function taskGlyphs(task: Pick<TaskDTO, "agentId" | "agentIds" | "tabAgentIds">): string[] {
	const tabs = task.tabAgentIds ?? task.agentIds;
	if (tabs?.length) return tabs;
	return task.agentId ? [task.agentId] : [];
}
