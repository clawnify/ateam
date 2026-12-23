// An agent that hits its usage limit stops mid-task. Ateam notices, puts the
// card in Needs You and asks the user whether another agent should carry on:
// a question with one "Continue with <agent>" option per installed agent, which
// opens that agent in a new tab of the task with @ateam/protocol's
// handoffPrompt, pointing it at get_handoff (handoff.ts).
//
// How each agent says it stopped:
// - Claude Code: its StopFailure hook (instead of Stop) with matcher
//   rate_limit|billing_error, which notify.sh reports as a "Limit" event
//   carrying the limit's own line (last_assistant_message, or error_details).
// - Codex: its PostModelRequest hook (since Stop does not fire on a turn ended
//   by an error, and Codex ignores matchers on PostModelRequest). notify.sh
//   exits immediately unless status is "failed" and the payload carries a
//   limit phrase; HookServer validates the parsed JSON with parseLimitHook so
//   both agents arrive at the engine as the same Limit event.
import { randomUUID } from "node:crypto";
import { getAgent } from "@ateam/agents";
import type { AgentSession, AteamDb, TaskQuestion } from "@ateam/db";
import { repo } from "@ateam/db";
import {
	handoffPrompt,
	SYSTEM_DEFAULT_ACCOUNT_ID,
} from "@ateam/protocol";

/** The Ateam hook event for "this agent hit its usage limit". */
export const LIMIT_EVENT = "Limit";

const MESSAGE_MAX = 300;

/**
 * Error substrings Codex (0.174+) emits in PostModelRequest.error when an
 * account or API key hits a usage, quota, credit or spend limit (as opposed to
 * a transient 5xx / high-demand error). Shared with notify.sh so the shell
 * fast-filter and the JSON check stay in lockstep.
 */
export const CODEX_LIMIT_PATTERNS = [
	"hit your usage limit",
	"Quota exceeded. Check your plan and billing details.",
	"has reached its spend limit.",
	"workspace is out of credits.",
	"hit your spend cap",
] as const;

/** Whether a Codex model error is a usage, quota or spend limit. */
export function isCodexLimitError(error: string): boolean {
	return CODEX_LIMIT_PATTERNS.some((p) => error.includes(p));
}

/**
 * Validate a Limit hook's JSON body and extract the user-facing limit line.
 * - Codex PostModelRequest: must have status === "failed", not be a background
 *   compaction request, and carry a limit error string. Anything else (for
 *   example a non-limit error whose cwd happened to match notify.sh's glob)
 *   is dropped (`matched: false`).
 * - Claude Code StopFailure (or a bodiless Limit ping): already filtered by
 *   Claude's rate_limit|billing_error matcher, so it always matches.
 */
export function parseLimitHook(body: string): { matched: boolean; message?: string } {
	if (!body) return { matched: true };
	let raw: unknown;
	try {
		raw = JSON.parse(body);
	} catch {
		return { matched: true };
	}
	if (!raw || typeof raw !== "object") return { matched: true };
	const o = raw as Record<string, unknown>;
	const str = (v: unknown) =>
		typeof v === "string" && v.trim() ? v.trim().slice(0, MESSAGE_MAX) : undefined;
	if (o.hook_event_name === "PostModelRequest") {
		if (o.status !== "failed" || o.kind === "background_compaction") return { matched: false };
		const error = str(o.error);
		if (!error || !isCodexLimitError(error)) return { matched: false };
		return { matched: true, message: error };
	}
	const message = str(o.last_assistant_message) ?? str(o.error_details);
	return message ? { matched: true, message } : { matched: true };
}

/** One candidate account of an agent that could take over after a limit hit. */
export interface LimitAccountOption {
	id: string;
	label: string;
	loggedIn: boolean;
	/** Tightest active window utilization (0..100), or null when unknown. */
	usedPercent: number | null;
}

export interface LimitDeps {
	db: AteamDb;
	notify(taskId: string): void;
	/** Agents installed where the task runs: id and label. */
	agents(): Promise<{ id: string; label: string }[]>;
	/** Logged-in accounts configured on this host for `agentId`, with cached usage. */
	accounts?(agentId: string): Promise<LimitAccountOption[]>;
	/** Open `agentId` in a new tab of the task with `prompt` as its first instruction. */
	spawn(
		taskId: string,
		agentId: string,
		prompt: string,
		accountId?: string | null,
	): Promise<unknown>;
}

const CONTINUE = "Continue with ";
const WAIT = "Wait for the limit to reset";

/** A handoff question already filed for this tab, shown or queued. */
function pendingFor(
	db: AteamDb,
	session: Pick<AgentSession, "taskId" | "terminalId">,
): TaskQuestion | undefined {
	const task = repo.getTask(db, session.taskId);
	if (!task) return undefined;
	return (
		[task.question, ...(task.queuedQuestions ?? [])].find(
			(q) => q?.kind === "handoff" && q.handoff?.terminalId === session.terminalId,
		) ?? undefined
	);
}

/**
 * The agent in `session` hit its usage limit: the tab is at its prompt, not
 * working, and the user is asked whether another agent should carry on. Asked
 * once per tab until the user types in it again (`UsageLimits.resumed`).
 */
export class UsageLimits {
	private readonly asked = new Set<string>();
	private readonly answering = new Set<string>();

	constructor(private readonly deps: LimitDeps) {}

	async hit(session: AgentSession, message: string | undefined): Promise<void> {
		const { db } = this.deps;
		const now = Date.now();
		repo.updateSession(db, session.id, { status: "idle", lastEventAt: now });
		repo.updateTask(db, session.taskId, { agentStatus: "idle", lastEventAt: now });
		if (this.asked.has(session.terminalId) || pendingFor(db, session)) {
			this.deps.notify(session.taskId);
			return;
		}
		this.asked.add(session.terminalId);
		let installed: { id: string; label: string }[];
		let sameVendorAll: LimitAccountOption[];
		try {
			[installed, sameVendorAll] = await Promise.all([
				this.deps.agents(),
				this.deps.accounts ? this.deps.accounts(session.agentId) : Promise.resolve([]),
			]);
		} catch (err) {
			this.asked.delete(session.terminalId);
			throw err;
		}
		// The user may have typed in the tab (or closed it) while probes ran.
		if (!this.asked.has(session.terminalId) || pendingFor(db, session)) return;
		const from = label(session.agentId);
		const currentAccountId = session.accountId || SYSTEM_DEFAULT_ACCOUNT_ID;
		const currentAcct = sameVendorAll.find((a) => a.id === currentAccountId);
		const fromDisplay =
			sameVendorAll.length > 1 && currentAcct ? `${from} (${currentAcct.label})` : from;

		const sameVendorOthers = sameVendorAll
			.filter((a) => a.id !== currentAccountId && a.loggedIn)
			.sort((a, b) => (a.usedPercent ?? 50) - (b.usedPercent ?? 50))
			.slice(0, 2);
		const crossVendorSlots = Math.max(1, 3 - sameVendorOthers.length);
		const others = installed.filter((a) => a.id !== session.agentId).slice(0, crossVendorSlots);
		const said = message?.trim() || "It hit its usage limit.";

		const targets: Record<string, { agentId: string; accountId?: string | null }> = {};
		const choiceItems: { label: string; description: string }[] = [];

		for (const acct of sameVendorOthers) {
			const pct = acct.usedPercent != null ? ` · ${Math.round(acct.usedPercent)}% used` : "";
			let optLabel = `${CONTINUE}${from} (${acct.label}${pct})`;
			if (optLabel in targets) {
				const slug = acct.id.includes(":") ? acct.id.slice(acct.id.indexOf(":") + 1) : acct.id;
				optLabel = `${CONTINUE}${from} (${acct.label} [${slug}]${pct})`;
			}
			targets[optLabel] = {
				agentId: session.agentId,
				accountId: acct.id,
			};
			choiceItems.push({
				label: optLabel,
				description: `Opens a fresh ${from} tab on ${acct.label}, reads the branch, pull request, uncommitted files and earlier turns with get_handoff, and carries on.`,
			});
		}

		for (const a of others) {
			const optLabel = `${CONTINUE}${a.label}`;
			targets[optLabel] = { agentId: a.id };
			choiceItems.push({
				label: optLabel,
				description: `${a.label} reads the branch, the pull request, the uncommitted files and the latest messages with get_handoff, then carries on.`,
			});
		}

		const options = [...choiceItems.map((c) => c.label), WAIT];
		const hasAlternatives = choiceItems.length > 0;
		repo.enqueueTaskQuestion(db, session.taskId, {
			id: randomUUID(),
			askedAt: now,
			kind: "handoff",
			handoff: {
				terminalId: session.terminalId,
				agentId: session.agentId,
				accountId: session.accountId ?? null,
				message: said,
				targets,
			},
			text: `**${fromDisplay} hit its usage limit** and stopped.\n\n> ${said}\n\n${
				hasAlternatives
					? sameVendorOthers.length > 0
						? "Continue with another account or agent? It opens in a new tab of this task, on the same branch and files, and starts by reading where the work stopped."
						: "Continue with another agent? It opens in a new tab of this task, on the same branch and files, and starts by reading where the work stopped."
					: "No other coding agent or account is available where this task runs, so it waits for the limit to reset."
			}`,
			options,
			allowText: false,
			choices: [
				...choiceItems,
				{
					label: WAIT,
					description: `${fromDisplay} stays as it is. Type in its tab once the limit resets.`,
				},
			],
		});
		this.deps.notify(session.taskId);
	}

	/**
	 * The user typed in the tab, or its agent is working again: a new limit there
	 * is news. Typing in it also settles the question: the user kept this agent,
	 * and the question would otherwise hold the card in Needs You while it works.
	 * Work alone does not (engine.ts: a Working event never masks a question).
	 */
	resumed(session: Pick<AgentSession, "taskId" | "terminalId">, byUser: boolean): void {
		this.asked.delete(session.terminalId);
		const q = byUser ? pendingFor(this.deps.db, session) : undefined;
		if (q && repo.removeTaskQuestion(this.deps.db, session.taskId, q.id))
			this.deps.notify(session.taskId);
	}

	forget(terminalId: string): void {
		this.asked.delete(terminalId);
	}

	/** Whether this answers a handoff question; answer() then settles it. */
	handles(taskId: string, questionId: string): boolean {
		const q = repo.getTask(this.deps.db, taskId)?.question;
		return q?.id === questionId && q.kind === "handoff";
	}

	async answer(req: {
		taskId: string;
		questionId: string;
		answer: string | string[] | null;
	}): Promise<void> {
		const { db } = this.deps;
		const q = repo.getTask(db, req.taskId)?.question;
		if (!q || q.id !== req.questionId || q.kind !== "handoff")
			throw new Error("That question was already answered or replaced.");
		if (this.answering.has(q.id))
			throw new Error("That question was already answered or replaced.");
		const picked = (Array.isArray(req.answer) ? req.answer[0] : req.answer)?.trim() ?? null;
		if (picked == null || picked === WAIT) {
			repo.removeTaskQuestion(db, req.taskId, q.id, { column: "review", isUnread: false });
			this.deps.notify(req.taskId);
			return;
		}
		if (!q.options.includes(picked)) throw new Error(`Pick one of: ${q.options.join(", ")}.`);
		this.answering.add(q.id);
		try {
			let target = q.handoff?.targets?.[picked];
			if (!target) {
				const agents = await this.deps.agents();
				const to = agents.find((a) => picked === `${CONTINUE}${a.label}`);
				if (to) target = { agentId: to.id };
			}
			if (!target) throw new Error(`Pick one of: ${q.options.join(", ")}.`);
			await this.deps.spawn(
				req.taskId,
				target.agentId,
				handoffPrompt({
					from: q.handoff ? label(q.handoff.agentId) : null,
					why: q.handoff?.message,
				}),
				target.accountId,
			);
			repo.removeTaskQuestion(db, req.taskId, q.id, { column: "running", isUnread: false });
			this.deps.notify(req.taskId);
		} finally {
			this.answering.delete(q.id);
		}
	}
}

const label = (agentId: string) => getAgent(agentId)?.label ?? agentId;
