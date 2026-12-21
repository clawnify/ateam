/**
 * Tasks and loops an agent proposes for the user to start (the propose_task and
 * propose_loop board tools).
 *
 * The agent can't create them itself: a task is a new worktree and a running
 * agent, a loop spends tokens on a schedule, so the user decides. The proposal
 * is filed on the agent's own task, and the desktop opens the New task or New
 * loop dialog filled in from it, editable, when that task is on screen (a
 * proposal from a task the user isn't looking at would arrive with no context).
 * Creating it there is the ordinary create; the client then clears the
 * proposal, saying whether it created it (and what) or dismissed it.
 *
 * The agent is not woken for that outcome: it isn't waiting on it, and a
 * message would cost a turn, or restart a stopped agent, for nothing. But it
 * must not go on believing its proposal is still waiting: one did, proposed it
 * again to revise it, and put a duplicate on the board for a task the user had
 * already started. So the outcome is kept on the proposing task
 * (`proposalOutcomes`) and reaches the agent without waking it, three ways:
 *   - its next turn: the UserPromptSubmit hook (Claude, and Codex, which shares
 *     the schema) answers with a note as `additionalContext`, once;
 *   - get_board lists the proposals made in its task with their outcomes;
 *   - propose_task refuses a name the user already created a task from while
 *     that task is in play, and points at send_message instead.
 * Outcomes belong to the task, not to the terminal that proposed: a restarted
 * agent gets a new terminal, and every tab of a task shares its board card.
 *
 * Several can be pending (an agent splitting work proposes a few follow-ups),
 * oldest first. While any is, the card is held in Needs You (repo.updateTask).
 */

import { randomUUID } from "node:crypto";
import { AGENTS, getAgent } from "@ateam/agents";
import {
	type AteamDb,
	type ProposalOutcome,
	repo,
	type Task,
	type TaskProposal,
	type TerminalProposal,
} from "@ateam/db";

export const MAX_NAME = 60;
/** A first instruction can carry a whole brief, but not a transcript. */
export const MAX_PROMPT = 20_000;
/** A shell command can be a short pipeline or script, not a file dump. */
export const MAX_COMMAND = 4_000;
export const MAX_REASON = 300;
export const MAX_FOLLOW_UP = 2_000;
/** Pending on one task at once: enough to split work, few enough to go through. */
export const MAX_PENDING = 5;
/** Decided proposals kept on a task: enough for a long session's follow-ups. */
export const MAX_OUTCOMES = 20;
/** The longest loop interval: a month. */
export const MAX_EVERY_MINUTES = 30 * 24 * 60;
/** Disallow control characters (C0 incl. TAB/LF/CR/ESC/NUL, DEL, C1 incl. CSI),
 *  format/BiDi/zero-width/tag characters (Cf), Unicode line/paragraph separators,
 *  and invisible Hangul fillers in commands so untrusted input cannot trigger
 *  shell completion (TAB), inject hidden keystrokes, or visually spoil what the
 *  user reviews before clicking Run. Variation selectors stay allowed so emoji
 *  in echo/commit messages still work. */
const UNSAFE_COMMAND = /\p{Cc}|\p{Cf}|\p{Zl}|\p{Zp}|\u115F|\u1160|\u3164/u;
/** For display-only name/reason fields, block controls, line separators and
 *  BiDi overrides while allowing ordinary emoji and international joiners. */
const UNSAFE_DISPLAY = /\p{Cc}|\p{Zl}|\p{Zp}|[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;

/** Cap terminal outcomes separately from task/loop outcomes so a busy shell
 *  workflow never evicts created task/loop records needed for dedup. */
function appendOutcome(
	existing: ProposalOutcome[] | null | undefined,
	next: ProposalOutcome,
): ProposalOutcome[] {
	const all = [...(existing ?? []), next];
	const keepIds = new Set<string>([
		...all
			.filter((o) => o.kind !== "terminal")
			.slice(-MAX_OUTCOMES)
			.map((o) => o.id),
		...all
			.filter((o) => o.kind === "terminal")
			.slice(-MAX_OUTCOMES)
			.map((o) => o.id),
	]);
	return all.filter((o) => keepIds.has(o.id));
}

/** What propose_task / propose_loop hand over: the model's arguments, not yet trusted. */
export interface ProposeRequest {
	taskId: string;
	kind: "task" | "loop";
	name?: unknown;
	prompt?: unknown;
	reason?: unknown;
	agent?: unknown;
	yolo?: unknown;
	everyMinutes?: unknown;
	dailyAt?: unknown;
	followUp?: unknown;
}

type Verdict =
	| { ok: true; proposal: Omit<TaskProposal, "id" | "proposedAt"> }
	| { ok: false; reason: string };

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export function validateProposal(req: Omit<ProposeRequest, "taskId">): Verdict {
	const name = text(req.name);
	const prompt = text(req.prompt);
	if (!name) return { ok: false, reason: "give it a name" };
	if (!prompt) return { ok: false, reason: "give it a prompt: the new agent's first instruction" };
	if (name.length > MAX_NAME)
		return {
			ok: false,
			reason: `the name is ${name.length} characters; keep it under ${MAX_NAME}`,
		};
	if (prompt.length > MAX_PROMPT)
		return {
			ok: false,
			reason: `the prompt is ${prompt.length} characters; keep it under ${MAX_PROMPT}`,
		};
	const reason = text(req.reason);
	if (reason.length > MAX_REASON)
		return {
			ok: false,
			reason: `the reason is over ${MAX_REASON} characters; say it in a line or two`,
		};
	const agent = text(req.agent);
	if (agent && !getAgent(agent))
		return { ok: false, reason: `agent is one of ${AGENTS.map((a) => a.id).join(", ")}` };

	const proposal: Omit<TaskProposal, "id" | "proposedAt"> = {
		kind: req.kind,
		name,
		prompt,
		...(reason ? { reason } : {}),
		...(agent ? { agentId: agent } : {}),
		...(req.yolo === true ? { yolo: true } : {}),
	};
	if (req.kind === "task") return { ok: true, proposal };

	const every = req.everyMinutes;
	const daily = text(req.dailyAt);
	if ((every == null) === !daily)
		return {
			ok: false,
			reason: "give the loop one schedule: everyMinutes, or dailyAt as HH:MM",
		};
	if (every != null) {
		if (
			typeof every !== "number" ||
			!Number.isInteger(every) ||
			every < 1 ||
			every > MAX_EVERY_MINUTES
		)
			return {
				ok: false,
				reason: `everyMinutes is a whole number of minutes from 1 to ${MAX_EVERY_MINUTES}`,
			};
		proposal.everyMinutes = every;
	} else {
		const m = /^(\d{1,2}):(\d{2})$/.exec(daily);
		if (!m || Number(m[1]) > 23 || Number(m[2]) > 59)
			return {
				ok: false,
				reason: `dailyAt is a time of day as HH:MM, like 09:00 (got "${daily}")`,
			};
		proposal.dailyAt = `${m[1]!.padStart(2, "0")}:${m[2]}`;
	}
	const followUp = text(req.followUp);
	if (followUp.length > MAX_FOLLOW_UP)
		return { ok: false, reason: `the follow-up is over ${MAX_FOLLOW_UP} characters` };
	if (followUp) proposal.followUp = followUp;
	return { ok: true, proposal };
}

/** File the proposal on its task, which puts the card in Needs You. */
export function applyPropose(
	db: AteamDb,
	req: ProposeRequest,
	notify: (taskId: string) => void,
	now = Date.now(),
): { ok: boolean; reason: string } {
	const task = repo.getTask(db, req.taskId);
	if (!task) return { ok: false, reason: `no task ${req.taskId}` };
	const verdict = validateProposal(req);
	if (!verdict.ok) return verdict;
	const p = verdict.proposal;
	const earlier = latestOutcome(task, p.kind, p.name);
	if (earlier?.outcome === "created") {
		const refusal = alreadyCreated(db, earlier);
		if (refusal) {
			markTold(db, task, [earlier.id]);
			return { ok: false, reason: refusal };
		}
	}
	// The same name again is the agent revising its proposal, not a second one.
	const rest = (task.proposals ?? []).filter((x) => !(x.kind === p.kind && x.name === p.name));
	if (rest.length >= MAX_PENDING)
		return {
			ok: false,
			reason: `${MAX_PENDING} proposals are already waiting on the user; let them decide on those first`,
		};
	repo.updateTask(db, task.id, {
		proposals: [...rest, { id: randomUUID(), proposedAt: now, ...p }],
		column: "needs_attention",
		isUnread: true,
	});
	notify(task.id);
	const what = p.kind === "task" ? "task" : "loop";
	const wasDismissed = earlier?.outcome === "dismissed";
	if (wasDismissed) markTold(db, task, [earlier.id]);
	const dismissed = wasDismissed
		? ` The user dismissed a ${what} proposed under this name before; say in your reply what changed since.`
		: "";
	return {
		ok: true,
		reason: `Proposed. The user sees a New ${what} dialog filled in with it when they open this task, can edit it, and creates or dismisses it. Nothing is created until they confirm. You are not woken for their decision: get_board lists it, and a Claude or Codex session gets a note about it when its next turn starts. Say in a line of your reply what you proposed and why; do not wait for it.${dismissed}`,
	};
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The newest decision on a proposal of this kind and name, if any. */
function latestOutcome(
	task: Task,
	kind: TaskProposal["kind"],
	name: string,
): ProposalOutcome | undefined {
	return (task.proposalOutcomes ?? []).findLast((o) => o.kind === kind && sameName(o.name, name));
}

/**
 * Why proposing `o` again is refused, or null when it may be proposed again:
 * the task made from it is merged or archived, or the loop is gone. A task
 * created on another engine can't be looked up from here, so it is refused
 * with a way to find it.
 */
function alreadyCreated(db: AteamDb, o: ProposalOutcome): string | null {
	const createdName = o.created?.name ?? o.name;
	if (o.kind === "loop") {
		const loop = repo.listLoops(db).find((l) => l.name != null && sameName(l.name, createdName));
		if (!loop) return null;
		return `The user already created a loop from your proposal "${o.name}" ("${loop.name}"); proposing it again would only put a duplicate on the board. The user edits a loop in Loops: say in your reply what you would change.`;
	}
	const made = o.created?.id ? repo.getTask(db, o.created.id) : undefined;
	if (made && (made.column === "merged" || made.archivedAt != null)) return null;
	if (made)
		return `The user already created a task from your proposal "${o.name}": "${made.name}" (task ${made.id}, ${made.column}). Proposing it again would only put a duplicate on the board. To change or add to its work, send it a message with send_message (to: ${made.id}). Propose again only for different work, under a different name.`;
	return `The user already created a task from your proposal "${o.name}" ("${createdName}"), but it is not on this board: it may be on another machine (list_peers with search finds it) or deleted. To change its work, send it a message with send_message. If it is gone and the work still needs doing, propose it under a different name.`;
}

/** Mark these outcomes told, so the next turn's note leaves them out. */
function markTold(db: AteamDb, task: Task, ids: string[]): void {
	const all = task.proposalOutcomes ?? [];
	if (!all.some((o) => ids.includes(o.id) && !o.told)) return;
	repo.updateTask(db, task.id, {
		proposalOutcomes: all.map((o) => (ids.includes(o.id) ? { ...o, told: true } : o)),
	});
}

const clipCommand = (cmd: string | undefined): string => {
	if (!cmd) return "";
	const single = cmd.replace(/\s+/g, " ").trim();
	return single.length > 120 ? `${single.slice(0, 117)}...` : single;
};

/** One outcome as a line for the agent. */
function describeOutcome(db: AteamDb, o: ProposalOutcome): string {
	if (o.kind === "terminal") {
		const cmd = clipCommand(o.command);
		const tab = o.created?.name ?? o.name;
		if (o.outcome === "dismissed")
			return `- Dismissed the terminal command proposed for "${tab}": \`${cmd}\`.`;
		const tid = o.created?.id;
		const reuse = tid
			? ` (terminalId: ${tid}). Read what it printed with read_terminal (terminalId: "${tid}") rather than asking the user; Ateam cannot tell whether it has finished. To propose another command once that tab is back at an idle prompt, pass terminalId: "${tid}" to propose_terminal.`
			: ".";
		return `- Sent to tab "${tab}"${reuse} Command: \`${cmd}\`.`;
	}
	const what = o.kind === "task" ? "task" : "loop";
	if (o.outcome === "dismissed") return `- Dismissed the ${what} proposed as "${o.name}".`;
	const createdName = o.created?.name ?? o.name;
	const renamed = sameName(createdName, o.name) ? "" : ` as "${createdName}"`;
	if (o.kind === "loop") return `- Created the loop proposed as "${o.name}"${renamed}.`;
	const made = o.created?.id ? repo.getTask(db, o.created.id) : undefined;
	if (!made)
		return `- Created the task proposed as "${o.name}"${renamed} (not on this board: another machine, or deleted).`;
	return `- Created the task proposed as "${o.name}": "${made.name}" (task ${made.id}, ${made.column}). To change its work, send it a message with send_message; do not propose it again.`;
}

/**
 * The note for an agent's next turn: what the user did with this task's
 * proposals since it was last told, or undefined when nothing new. Marks them
 * told, so each reaches the agent once.
 */
export function takeProposalNote(db: AteamDb, taskId: string): string | undefined {
	const task = repo.getTask(db, taskId);
	const fresh = (task?.proposalOutcomes ?? []).filter((o) => !o.told);
	if (!task || fresh.length === 0) return undefined;
	markTold(
		db,
		task,
		fresh.map((o) => o.id),
	);
	return [
		"Ateam, not the user: since you were last told, the user decided on proposals made in this task (propose_task / propose_loop / propose_terminal).",
		...fresh.map((o) => describeOutcome(db, o)),
	].join("\n");
}

/** One proposal made in a task, for get_board. */
export interface ProposalStatusView {
	kind: "task" | "loop" | "terminal";
	name: string;
	status: "waiting for the user" | "created" | "ran" | "dismissed";
	/** What the user created or ran in, as it stands now. */
	created?: { name: string; taskId?: string; terminalId?: string; column?: string };
	/** For a terminal proposal: the command. */
	command?: string;
	/** For a pending terminal proposal targeting an existing tab. */
	terminalId?: string;
}

/**
 * The proposals made in a task, pending and decided, for its agent's get_board.
 * Reading them is being told, so the next turn's note leaves them out.
 */
export function proposalsOfTask(db: AteamDb, taskId: string): ProposalStatusView[] {
	const task = repo.getTask(db, taskId);
	if (!task) return [];
	const outcomes = task.proposalOutcomes ?? [];
	markTold(
		db,
		task,
		outcomes.map((o) => o.id),
	);
	return [
		...outcomes.map((o): ProposalStatusView => {
			if (o.kind === "terminal") {
				if (o.outcome === "dismissed")
					return {
						kind: "terminal",
						name: o.name,
						status: "dismissed",
						...(o.command ? { command: o.command } : {}),
					};
				return {
					kind: "terminal",
					name: o.name,
					status: "ran",
					...(o.command ? { command: o.command } : {}),
					...(o.created
						? {
								created: {
									name: o.created.name,
									...(o.created.id ? { terminalId: o.created.id } : {}),
								},
							}
						: {}),
				};
			}
			if (o.outcome === "dismissed") return { kind: o.kind, name: o.name, status: "dismissed" };
			const made = o.kind === "task" && o.created?.id ? repo.getTask(db, o.created.id) : undefined;
			const created = made
				? { name: made.name, taskId: made.id, column: made.column }
				: { name: o.created?.name ?? o.name, ...(o.created?.id ? { taskId: o.created.id } : {}) };
			return { kind: o.kind, name: o.name, status: "created", created };
		}),
		...(task.proposals ?? []).map(
			(p): ProposalStatusView => ({ kind: p.kind, name: p.name, status: "waiting for the user" }),
		),
		...(task.terminalProposals ?? []).map(
			(p): ProposalStatusView => ({
				kind: "terminal",
				name: p.name ?? "Shell",
				command: p.command,
				...(p.terminalId ? { terminalId: p.terminalId } : {}),
				status: "waiting for the user",
			}),
		),
	];
}

/** What the client says the user did with a proposal (tasks:clearProposal). */
export interface ClearProposalRequest {
	taskId: string;
	proposalId: string;
	/** Absent from a client older than protocol v38: then nothing is recorded,
	 *  since a created proposal and a dismissed one look the same. */
	outcome?: "created" | "dismissed";
	/** What was created from it, as the user saved it. */
	created?: { id?: string; name: string };
}

/**
 * Drop a proposal once the user created it or dismissed it, and keep what they
 * did for the agent (see the header). One already gone (cleared from another
 * window) is fine: the user's intent holds either way. The last one out lets
 * the card leave Needs You, to wherever its agent is.
 */
export function clearProposal(
	db: AteamDb,
	req: ClearProposalRequest,
	notify: (taskId: string) => void,
	now = Date.now(),
): void {
	const task = repo.getTask(db, req.taskId);
	if (!task) throw new Error(`Task not found: ${req.taskId}`);
	const before = task.proposals ?? [];
	const gone = before.find((p) => p.id === req.proposalId);
	if (!gone) return;
	const proposals = before.filter((p) => p !== gone);
	const outcome = outcomeOf(gone, req, now);
	repo.updateTask(db, task.id, {
		proposals,
		...(outcome ? { proposalOutcomes: appendOutcome(task.proposalOutcomes, outcome) } : {}),
		isUnread: false,
		// Still held there if something else waits on the user (repo.updateTask).
		...(proposals.length === 0 &&
		!task.terminalProposals?.length &&
		task.column === "needs_attention"
			? { column: task.agentStatus === "running" ? "running" : "review" }
			: {}),
	});
	notify(task.id);
}

/** The record kept for a cleared proposal, from the client's untrusted word. */
function outcomeOf(
	p: TaskProposal,
	req: ClearProposalRequest,
	now: number,
): ProposalOutcome | undefined {
	if (req.outcome !== "created" && req.outcome !== "dismissed") return undefined;
	const name = typeof req.created?.name === "string" ? req.created.name.trim().slice(0, 200) : "";
	const id = typeof req.created?.id === "string" ? req.created.id.trim().slice(0, 100) : "";
	return {
		id: p.id,
		kind: p.kind,
		name: p.name,
		outcome: req.outcome,
		...(req.outcome === "created" && (name || id)
			? { created: { ...(id ? { id } : {}), name: name || p.name } }
			: {}),
		at: now,
	};
}

/** What propose_terminal hands over: the model's arguments, not yet trusted. */
export interface ProposeTerminalRequest {
	taskId: string;
	command?: unknown;
	name?: unknown;
	reason?: unknown;
	terminalId?: unknown;
}

type TerminalVerdict =
	| { ok: true; proposal: Omit<TerminalProposal, "id" | "proposedAt"> }
	| { ok: false; reason: string };

export function validateTerminalCommand(
	raw: unknown,
): { ok: true; command: string } | { ok: false; reason: string } {
	const command = text(raw);
	if (!command) return { ok: false, reason: "give it a command to run" };
	if (command.length > MAX_COMMAND)
		return {
			ok: false,
			reason: `the command is ${command.length} characters; keep it under ${MAX_COMMAND}`,
		};
	if (command.includes("\n") || command.includes("\r"))
		return {
			ok: false,
			reason:
				"use a single-line command (chain steps with && or propose a follow-up command on the tab after)",
		};
	if (command.includes("\t"))
		return {
			ok: false,
			reason:
				"tabs cannot be sent safely to an interactive shell (they trigger tab completion); use spaces instead",
		};
	if (UNSAFE_COMMAND.test(command))
		return {
			ok: false,
			reason:
				"the command contains disallowed control or invisible Unicode characters; use plain single-line text only",
		};
	return { ok: true, command };
}

export function validateTerminalProposal(
	req: Omit<ProposeTerminalRequest, "taskId">,
): TerminalVerdict {
	const cmd = validateTerminalCommand(req.command);
	if (!cmd.ok) return cmd;
	const name = text(req.name);
	if (name.length > MAX_NAME)
		return {
			ok: false,
			reason: `the name is ${name.length} characters; keep it under ${MAX_NAME}`,
		};
	if (UNSAFE_DISPLAY.test(name))
		return { ok: false, reason: "the name contains disallowed control or BiDi characters" };
	const reason = text(req.reason);
	if (reason.length > MAX_REASON)
		return {
			ok: false,
			reason: `the reason is over ${MAX_REASON} characters; say it in a line or two`,
		};
	if (UNSAFE_DISPLAY.test(reason.replace(/[\r\n\t]/g, " ")))
		return { ok: false, reason: "the reason contains disallowed control or BiDi characters" };
	const terminalId = text(req.terminalId);
	return {
		ok: true,
		proposal: {
			command: cmd.command,
			...(name ? { name } : {}),
			...(reason ? { reason } : {}),
			...(terminalId ? { terminalId } : {}),
		},
	};
}

/** File a terminal command proposal on its task, holding the card in Needs You. */
export function applyProposeTerminal(
	db: AteamDb,
	req: ProposeTerminalRequest,
	isLive: (terminalId: string) => boolean,
	notify: (taskId: string) => void,
	now = Date.now(),
): { ok: boolean; reason: string } {
	const task = repo.getTask(db, req.taskId);
	if (!task) return { ok: false, reason: `no task ${req.taskId}` };
	const verdict = validateTerminalProposal(req);
	if (!verdict.ok) return verdict;
	const p = verdict.proposal;
	if (p.terminalId) {
		const session = repo.getSessionByTerminal(db, p.terminalId);
		if (
			!session ||
			session.taskId !== task.id ||
			session.agentId !== "shell" ||
			!isLive(p.terminalId)
		) {
			return {
				ok: false,
				reason: `terminalId "${p.terminalId}" is not a live shell tab in this task; omit terminalId to open a new shell tab, or check list_sessions for open shells`,
			};
		}
	}
	const existing = task.terminalProposals ?? [];
	if (existing.length >= MAX_PENDING)
		return {
			ok: false,
			reason: `${MAX_PENDING} terminal proposals are already waiting on the user; let them decide on those first`,
		};
	repo.updateTask(db, task.id, {
		terminalProposals: [...existing, { id: randomUUID(), proposedAt: now, ...p }],
		column: "needs_attention",
		isUnread: true,
	});
	notify(task.id);
	const target = p.terminalId
		? `in shell tab ${p.terminalId}`
		: p.name
			? `in a new "${p.name}" shell tab`
			: "in a new shell tab";
	return {
		ok: true,
		reason: `Proposed to run ${target}. Nothing runs until the user clicks Run (they can edit the command or dismiss it). You are not woken for their decision: once they run it, get_board, list_sessions and your next turn's note include the tab's terminalId, to read its output with read_terminal and to propose follow-up commands on it. Say in a line of your reply what you proposed and why; do not wait for it.`,
	};
}

/** What the client sends to run a pending terminal proposal (tasks:runTerminalProposal). */
export interface RunTerminalProposalRequest {
	taskId: string;
	proposalId: string;
	/** Optional edited command; falls back to the proposed command. */
	command?: string;
	/** Optional explicit target live shell tab, or null to force a new tab. */
	terminalId?: string | null;
}

export interface RunTerminalProposalDeps {
	db: AteamDb;
	isLive: (terminalId: string) => boolean;
	spawnShell: (task: Task, label?: string | null) => { terminalId: string };
	writeExisting: (terminalId: string, command: string) => void;
	writeNew: (terminalId: string, command: string) => void;
	notify: (taskId: string) => void;
	now?: number;
}

/**
 * Atomically consume a terminal proposal and execute its command in a new or
 * existing live shell tab of the task. Synchronous DB consume + spawn/write
 * prevents two windows or a double-click from running the command twice.
 */
export function runTerminalProposal(
	deps: RunTerminalProposalDeps,
	req: RunTerminalProposalRequest,
): { terminalId: string } {
	const now = deps.now ?? Date.now();
	const task = repo.getTask(deps.db, req.taskId);
	if (!task) throw new Error(`Task not found: ${req.taskId}`);
	const before = task.terminalProposals ?? [];
	const gone = before.find((p) => p.id === req.proposalId);
	if (!gone) throw new Error("That terminal proposal was already run or dismissed.");

	const cmdCheck = validateTerminalCommand(req.command !== undefined ? req.command : gone.command);
	if (!cmdCheck.ok) throw new Error(cmdCheck.reason);
	const command = cmdCheck.command;

	const wanted =
		req.terminalId === undefined
			? gone.terminalId
			: typeof req.terminalId === "string"
				? req.terminalId
				: undefined;
	const wantedRow = wanted ? repo.getSessionByTerminal(deps.db, wanted) : undefined;
	const targetSession =
		wantedRow &&
		wantedRow.taskId === task.id &&
		wantedRow.agentId === "shell" &&
		deps.isLive(wantedRow.terminalId)
			? wantedRow
			: undefined;

	let terminalId: string;
	let tabName: string;
	if (targetSession) {
		terminalId = targetSession.terminalId;
		tabName = targetSession.label?.trim() || gone.name || "Shell";
	} else {
		const fallbackLabel = gone.name || wantedRow?.label?.trim() || undefined;
		const spawned = deps.spawnShell(task, fallbackLabel ?? null);
		terminalId = spawned.terminalId;
		tabName = fallbackLabel || "Shell";
	}

	const remaining = before.filter((p) => p !== gone);
	const outcome: ProposalOutcome = {
		id: gone.id,
		kind: "terminal",
		name: gone.name ?? tabName,
		outcome: "ran",
		created: { id: terminalId, name: tabName },
		command,
		at: now,
	};
	const stillWaiting = remaining.length > 0 || (task.proposals?.length ?? 0) > 0;
	repo.updateTask(deps.db, task.id, {
		terminalProposals: remaining,
		proposalOutcomes: appendOutcome(task.proposalOutcomes, outcome),
		isUnread: false,
		...(!stillWaiting && task.column === "needs_attention"
			? { column: task.agentStatus === "running" ? "running" : "review" }
			: {}),
	});
	deps.notify(task.id);

	if (targetSession) {
		deps.writeExisting(terminalId, command);
	} else {
		deps.writeNew(terminalId, command);
	}
	return { terminalId };
}

/** Dismiss a pending terminal proposal without running it. */
export function dismissTerminalProposal(
	db: AteamDb,
	req: { taskId: string; proposalId: string },
	notify: (taskId: string) => void,
	now = Date.now(),
): void {
	const task = repo.getTask(db, req.taskId);
	if (!task) throw new Error(`Task not found: ${req.taskId}`);
	const before = task.terminalProposals ?? [];
	const gone = before.find((p) => p.id === req.proposalId);
	if (!gone) return;
	const remaining = before.filter((p) => p !== gone);
	const outcome: ProposalOutcome = {
		id: gone.id,
		kind: "terminal",
		name: gone.name ?? "Shell",
		outcome: "dismissed",
		command: gone.command,
		at: now,
	};
	const stillWaiting = remaining.length > 0 || (task.proposals?.length ?? 0) > 0;
	repo.updateTask(db, task.id, {
		terminalProposals: remaining,
		proposalOutcomes: appendOutcome(task.proposalOutcomes, outcome),
		isUnread: false,
		...(!stillWaiting && task.column === "needs_attention"
			? { column: task.agentStatus === "running" ? "running" : "review" }
			: {}),
	});
	notify(task.id);
}
