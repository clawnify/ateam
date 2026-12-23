import {
	type AgentDefinition,
	type BinaryPresence,
	getAgent,
	type SessionScan,
} from "@ateam/agents";
import { type AgentSession, type AteamDb, type Project, repo, type Task } from "@ateam/db";
import { type ProjectDTO, runsAgent, type SessionDTO, type TaskDTO } from "@ateam/protocol";
import type { AccountManager } from "./accounts";
import { type BoardConnections, boardToolsSentence } from "./board-connections";
import type { FollowUps } from "./follow-ups";
import type { HookServer } from "./hooks/hook-server";
import type { LoopRunner } from "./loops/runner";
import type { MergeQueue } from "./merge-queue";
import type { PageFiles } from "./page-files";
import type { PtyClient } from "./pty/pty-client";
import type { SecretRequests } from "./secret-requests";
import type { BrowserRoute, SharedBrowserHost } from "./shared-browser";
import type { SessionBrowsers } from "./session-browsers";
import { triageTask } from "./task-triage";
import type { WaitTimers } from "./waits";
import type { WorktreeGuard } from "./worktree-guard";

export interface Services {
	browserRoute?: BrowserRoute;
	sharedBrowser?: SharedBrowserHost;
	sessionBrowsers?: SessionBrowsers;
	/** `ateam secret` on a box: requests your Mac or Ateam Go answers (secret-requests.ts). */
	secrets?: SecretRequests;
	db: AteamDb;
	pty: PtyClient;
	hooks: HookServer;
	userDataDir: string;
	/** Files that pages load beside them (page-files.ts), one store per engine. */
	pageFiles: PageFiles;
	hooksDir: string;
	notifyScriptPath: string;
	hookPort: number;
	/** Signs each terminal's peer token (agent-setup `peerToken`). */
	peerSecret: string;
	mergeQueue: MergeQueue;
	loopRunner: LoopRunner;
	/** One-shot follow-up turns, armed at launch and consumed at turn end. */
	followUps: FollowUps;
	/**
	 * Does this machine have an agent's CLI? Asked before every launch, so it is
	 * a seam for the same reason `pty` is: the real one shells out, and a test
	 * would otherwise be asserting which agents happen to be installed on the
	 * machine running it (a CI runner has none). Defaults to the real probe.
	 */
	probeAgent?: (bin: string) => Promise<BinaryPresence>;
	/**
	 * Re-resolve this machine's login PATH, adopting it if it moved; resolves to
	 * whether it changed. A seam for the same reason `probeAgent` is: the real
	 * one runs an interactive login shell. Defaults to the real refresh.
	 */
	refreshPath?: (opts?: { force?: boolean }) => Promise<boolean>;
	/**
	 * The newest conversation an agent holds for a directory, asked before a
	 * resume that would otherwise reach outside it (`latestSessionInDir`, or
	 * `latestCodexThreadInDir` for Codex). A seam for the same reason the two
	 * above are: the real one shells out to the agent's CLI or opens its store.
	 * Defaults to the real scan.
	 */
	latestSession?: (agent: AgentDefinition, cwd: string) => Promise<SessionScan>;
	/**
	 * In-flight `seedWorktree` calls by task id. A task's row is created (and its
	 * card announced) as soon as the worktree exists, so its dependencies are
	 * still landing for up to a minute afterwards; anything that needs them —
	 * launching an agent — awaits the entry here. Absent means nothing pending,
	 * so `await map.get(id)` is the whole protocol.
	 */
	pendingSeeds: Map<string, Promise<void>>;
	/** Keeps launches and seeding out of a worktree while it is deleted. */
	worktreeGuard: WorktreeGuard;
	/** Resurface timers for tasks parked on an outside party. */
	waits: WaitTimers;
	/** Which launched agents reached the board tools (board-connections.ts).
	 *  The engine always sets it; optional so a test's services can leave it out. */
	boardConnections?: BoardConnections;
	/** Machine-local coding-agent accounts and native quota snapshots (accounts.ts). */
	accounts?: AccountManager;
}

export function toProjectDTO(p: Project): ProjectDTO {
	return {
		id: p.id,
		repoPath: p.repoPath,
		name: p.name,
		defaultBranch: p.defaultBranch ?? null,
		githubOwner: p.githubOwner ?? null,
		githubName: p.githubName ?? null,
		color: p.color ?? null,
	};
}

/** Session icons in launch order. Reclaiming a process leaves its tab in place. */
export function taskSessionAgents(
	db: AteamDb,
	pty: { has(terminalId: string): boolean },
	taskId: string,
): Pick<TaskDTO, "agentIds" | "tabAgentIds"> {
	const agentIds: string[] = [];
	const tabAgentIds: string[] = [];
	for (const s of repo.listSessionsByTask(db, taskId).reverse()) {
		if (pty.has(s.terminalId)) {
			// Quitting the agent leaves its live terminal at a shell prompt.
			const id = runsAgent(s) ? s.agentId : "shell";
			agentIds.push(id);
			tabAgentIds.push(id);
		} else if (s.exitReason === "reaped" || s.exitReason === "stranded") {
			tabAgentIds.push(s.agentId);
		}
	}
	return tabAgentIds.length === agentIds.length ? { agentIds } : { agentIds, tabAgentIds };
}

/**
 * TaskDTO.boardToolsMissing: the sentence for the first live session of the
 * task whose agent never reached the board tools, or null. Liveness is the
 * daemon's word.
 */
export function boardToolsMissing(
	pty: { has(terminalId: string): boolean },
	board: BoardConnections | undefined,
	taskId: string,
): string | null {
	const m = board?.missingIn(taskId, (terminalId) => pty.has(terminalId));
	return m ? boardToolsSentence(m, getAgent(m.agentId)?.label ?? m.agentId) : null;
}

export function toTaskDTO(
	t: Task,
	preparing = false,
	sessions: Pick<TaskDTO, "agentIds" | "tabAgentIds"> = { agentIds: [] },
	boardTools: string | null = null,
): TaskDTO {
	return {
		id: t.id,
		projectId: t.projectId,
		name: t.name,
		description: t.description ?? null,
		issueUrl: t.issueUrl ?? null,
		slug: t.slug,
		branch: t.branch,
		baseBranch: t.baseBranch,
		worktreePath: t.worktreePath,
		column: t.column,
		agentStatus: t.agentStatus ?? null,
		agentId: t.agentId ?? null,
		...sessions,
		boardToolsMissing: boardTools,
		mergeStatus: t.mergeStatus ?? null,
		prNumber: t.prNumber ?? null,
		prUrl: t.prUrl ?? null,
		prState: t.prState ?? null,
		gitStatus: t.gitStatus ?? null,
		// A task no hook ever reached falls back to its creation, never to
		// `updatedAt`: background writes (the git-status sweep, PR polling,
		// tagging) bump that, and would float a dormant task to the top of the
		// "Recently updated" sort.
		lastEventAt: t.lastEventAt ?? t.createdAt ?? null,
		isUnread: Boolean(t.isUnread),
		preparing,
		tags: t.tags ?? null,
		waitingReason: t.waitingReason ?? null,
		waitingUntil: t.waitingUntil ?? null,
		waitingFiredAt: t.waitingFiredAt ?? null,
		browserHost: t.browserHost ?? null,
		browserUsedAt: t.browserUsedAt ?? null,
		archivedAt: t.archivedAt ?? null,
		question: t.question ?? null,
		...(t.queuedQuestions?.length
			? { queuedQuestions: t.queuedQuestions.map(({ id, pageId }) => ({ id, pageId })) }
			: {}),
		lastReplyAt: t.lastReplyAt ?? null,
		page: t.page ?? null,
		proposals: t.proposals?.length ? t.proposals : null,
		terminalProposals: t.terminalProposals?.length ? t.terminalProposals : null,
		summary: t.summary ?? null,
		undelivered: t.undelivered ?? null,
		triage: triageTask(t),
	};
}

function browserRouteDTO(
	route: AgentSession["browserRoute"],
): Pick<SessionDTO, "browserRoute" | "browserFallback"> {
	if (route === "fallback" || route === "fallback-new")
		return { browserRoute: "own", browserFallback: true };
	if (route === "own-new") return { browserRoute: "own" };
	if (route === "preferred-new") return { browserRoute: "preferred" };
	return { browserRoute: route ?? undefined };
}

export function toSessionDTO(s: AgentSession): SessionDTO {
	return {
		id: s.id,
		taskId: s.taskId,
		agentId: s.agentId,
		terminalId: s.terminalId,
		...(s.label ? { label: s.label } : {}),
		...(s.accountId ? { accountId: s.accountId } : {}),
		agentSessionId: s.agentSessionId ?? null,
		...browserRouteDTO(s.browserRoute),
		status: s.status,
		cwd: s.cwd,
		lastEventAt: s.lastEventAt ?? null,
	};
}
