// The Ateam engine: constructs the whole local subsystem (SQLite, PTY daemon
// client, hook server, merge queue, loops) and owns the agent → board state
// machine. It is transport-agnostic — instead of pushing to an Electron
// renderer it EMITS abstract events, so the desktop shell (which forwards them
// to webContents) and the SSH server (which frames them as JSON-RPC
// notifications) drive the exact same engine.
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { listAgents } from "@ateam/agents";
import { createDb, repo, type SessionExitReason } from "@ateam/db";
import { branchState, diff, patches } from "@ateam/git-core";
import {
	type AccountsSnapshotDTO,
	type AgentStatus,
	type KanbanColumn,
	type LoopDTO,
	type MergeStrategy,
	type PtyDataEvent,
	type PtyExitEvent,
	type RemoteSenderDTO,
	runsAgent,
	type TaskDTO,
	tightestQuotaWindow,
} from "@ateam/protocol";
import {
	AccountManager,
	accountDirFor,
	accountEnvFor,
	resolveLaunchAccountId,
} from "./accounts";
import {
	ensureGhShim,
	ensureNotifyScript,
	ensurePeerSecret,
	verifyPeerToken,
	verifySecretToken,
} from "./agent-setup";
import { AntigravityQuestions, claudeShape } from "./antigravity-questions";
import { ARCHIVE_SWEEP_MS, archiveIdleTasks } from "./archive";
import { BoardConnections } from "./board-connections";
import { stampBrowserUse } from "./browser";
import {
	type ChangeSteps,
	createChangeSteps,
	lastMergedPrAt,
	STEPS_MODEL,
	STEPS_TIMEOUT_MS,
} from "./change-steps";
import { FollowUps } from "./follow-ups";
import { buildHandoff } from "./handoff";
import { askAgent } from "./headless";
import {
	type HookEvent,
	HookServer,
	type MergeRequestEvent,
	type QuotaEvent,
} from "./hooks/hook-server";
import {
	childShellEnv,
	ensureLoginEnv,
	hasResolvedLoginEnv,
	refreshLoginPath,
} from "./login-env";
import { applySetStatus, buildBoardView } from "./loops/board-signals";
import { LoopRunner } from "./loops/runner";
import { MergeQueue, ownPullRequest } from "./merge-queue";
import {
	capPeers,
	peerAddress,
	PEER_SEARCH_LIMIT,
	type PeerSearch,
	type PeerView,
	PeerMessenger,
	type SendResult,
} from "./peer-messages";
import { applyAgentQuit, columnAfterExit } from "./pty/agent-quit";
import { PtyClient } from "./pty/pty-client";
import { reapableSessions } from "./pty/reap";
import { makeStrandReconciler } from "./pty/reconcile";
import { queueCodexMessage } from "./codex-queue";
import { codexThreadIsConversation } from "./codex-threads";
import { boardToolsMissing, type Services, taskSessionAgents, toTaskDTO } from "./services";
import { SessionBrowsers } from "./session-browsers";
import { type BrowserRoute, SharedBrowserHost } from "./shared-browser";
import {
	adoptReportedConversation,
	createSessionInCallerTask,
	createTaskInProject,
	isCodexSideThreadEvent,
	ResumeInFlightError,
	spawnAgentInTask,
	spawnShellInTask,
	writeWhenShellReady,
} from "./sessions";
import { ASK_TOOL, parseQuestions, PermissionBridge } from "./permissions";
import { PageFiles } from "./page-files";
import { applyShowPage, sweepPageFiles, trimPageFiles } from "./pages";
import {
	applyPropose,
	applyProposeTerminal,
	type ClearProposalRequest,
	clearProposal,
	dismissTerminalProposal,
	proposalsOfTask,
	type RunTerminalProposalRequest,
	runTerminalProposal,
	takeProposalNote,
} from "./proposals";
import { answerQuestion, applyAskUser } from "./questions";
import { SECRET_DECLINE, SecretRequests, secretQuestion } from "./secret-requests";
import { readSettings } from "./settings-file";
import { readTerminal } from "./terminal-read";
import { createTurnClassifier } from "./turn-classifier";
import { createSummarizer, SUMMARY_SWEEP_MS } from "./task-summaries";
import { LIMIT_EVENT, UsageLimits } from "./usage-limits";
import { labelFromReply } from "./task-labels";
import { askConfiguredTextModel, currentTextModel } from "./text-model";
import { transcriptRootsForDb, turnsFor, userPromptsFor } from "./session-search";
import { applySetWaiting, CLEAR_WAIT, isFiredWait, WaitTimers } from "./waits";
import { WorktreeGuard } from "./worktree-guard";
import { createWorktreeSweep, type WorktreeSweep } from "./worktree-sweep";

export interface EngineOptions {
	browserRoute?: BrowserRoute;
	/** Who answers `ateam secret` on a box (secret-requests.ts): the Mac that holds
	 *  it (links.ts) and the paired phones that hold the name. */
	secrets?: {
		/** Whether this box is private: only then is it sent secrets. */
		allowed(): boolean;
		mac: {
			hasSecretMac(): boolean;
			macSecret(
				session: { taskId: string; terminalId: string },
				name: string,
				signal?: AbortSignal,
			): Promise<string>;
		};
		phones: { has(name: string): { holds: boolean; online: boolean } };
	};
	/** Where the SQLite db, hooks, and notify script live (app userData or ~/.ateam). */
	dataDir: string;
	/** Path to the built PTY daemon entry (out/main/daemon.js). */
	daemonPath: string;
	/** Binary that runs the detached daemon: the Electron binary as node on the
	 *  desktop, or bun/node on a server. */
	execPath: string;
	/** Unix socket for the PTY daemon (defaults to ~/.ateam/pty-daemon.sock). */
	sockPath?: string;
	log?: (line: string) => void;
	/** The boxes this one links to (cross-box, links.ts): its agents' list_peers
	 *  and send_message reach their tasks too. On the desktop's engine, the boxes
	 *  the Mac holds once it is linked with them (v40, mac-link.ts). */
	peerRelay?: PeerRelay;
	leadRole?: () => Promise<import("@ateam/protocol").LeadRole | null>;
}

/** What an engine's agents reach on linked boxes through (links.ts). */
export interface PeerRelay {
	/** Whether this box holds any link; without one nothing changes. */
	active(): boolean;
	/** The tasks on every linked box, or the ones matching a search, each with its
	 *  box, and the boxes that didn't answer. */
	list(search: string | undefined): Promise<{
		peers: (PeerView & { box: string })[];
		more: boolean;
		unreachable: { box: string; reason: string }[];
	}>;
	/** The linked box with the task `to` (an id, or an exact name or branch), or
	 *  why none is, for the agent. */
	find(to: string): Promise<{ box: string; taskId: string } | { box: null; reason: string }>;
	/** Hand a message to the box that has the task. */
	deliver(
		box: string,
		msg: {
			to: string;
			body: string;
			hop: number;
			from: Omit<RemoteSenderDTO, "box">;
			/** The task's id, as find gave it: `to` may be a terminal address naming it. */
			taskId?: string;
		},
	): Promise<SendResult>;
}

/**
 * How long one connection attempt may take before Node gives up on that address
 * and tries the next. Node's default is 250ms, and it ABORTS the attempt rather
 * than racing the next one beside it (Chromium and curl keep it going). On a slow
 * link every attempt outlives 250ms, so every new connection fails: on
 * 2026-11-02, with ~460ms to Cloudflare and no IPv6 route, Electron 34's fetch
 * to OpenRouter failed 8 of 8 with ETIMEDOUT at ~510ms (v4 cut off, v6
 * unreachable, twice), and Node's passed 8 of 8 at 1s or more. Against a host
 * ~380ms away with OpenRouter's two-v4/two-v6 lookup, Electron 34 fails every
 * connect at 250ms and makes every one at 2.5s. Titles, summaries and Jev all
 * died that way, and a title gets one attempt. The cost of a longer
 * wait is paid only when an address hangs outright, and then by a call that
 * runs in the background.
 */
const CONNECT_ATTEMPT_MS = 2_500;

/** Abstract engine events — the transport-neutral superset of what used to be
 *  `win.webContents.send(...)` calls. */
export interface EngineEventMap {
	agentQuit: [{ terminalId: string }];
	taskUpdated: [TaskDTO];
	taskRemoved: [string];
	loopsUpdated: [LoopDTO[]];
	accountsUpdated: [AccountsSnapshotDTO];
	ptyData: [PtyDataEvent];
	ptyExit: [PtyExitEvent];
}

export interface Engine {
	readonly services: Services;
	/** Machine-local coding-agent accounts and native quota snapshots (accounts.ts). */
	readonly accounts: AccountManager;
	on<K extends keyof EngineEventMap>(
		event: K,
		listener: (...args: EngineEventMap[K]) => void,
	): () => void;
	/** Re-read a task and emit taskUpdated (used across handlers + loops). */
	sendTaskUpdated(taskId: string): void;
	/** Emit taskRemoved so every client drops the deleted task's card. */
	sendTaskRemoved(taskId: string): void;
	/** Emit the current loop list. */
	sendLoopsUpdated(): void;
	/** Queue a message to a task's agent from the Lead chat or from the user
	 *  typing in an Ateam client (peer-messages.ts). */
	messageFrom(
		sender: "lead" | "user",
		req: { to: string; body: string },
	): { ok: boolean; reason: string };
	/** This box's tasks for an agent on a linked box (peers:list, cross-box):
	 *  every task in play, or the ones matching a search. */
	peersForBox(search?: string, recipient?: string): PeerView[] | PeerSearch;
	/** A message to a task here from an agent on a linked box (peers:sendFromBox). */
	messageFromBox(
		req: { to: unknown; body: unknown; hop?: unknown; from: unknown },
		/** The box it came through, by that link's pairing: it names the sender. */
		viaBox?: string,
	): SendResult;
	/** Answer (or with null dismiss) the question a task's agent asked (questions.ts). */
	answerQuestion(req: {
		taskId: string;
		questionId: string;
		answer: string | string[] | null;
		via?: "lead";
	}): void | Promise<void>;
	/** Drop a task or loop the task's agent proposed, once created or dismissed (proposals.ts). */
	clearProposal(req: ClearProposalRequest): void;
	/** Atomically run a terminal proposal in a new or existing live shell tab (proposals.ts). */
	runTerminalProposal(req: RunTerminalProposalRequest): { terminalId: string };
	/** Dismiss a pending terminal proposal without running it (proposals.ts). */
	dismissTerminalProposal(req: { taskId: string; proposalId: string }): void;
	/** Keeps every task's git + PR facts fresh, not just the open one. The
	 *  `CH.gitStatus` handler shares its throttle (see worktree-sweep.ts). */
	readonly worktreeSweep: WorktreeSweep;
	/** A task's diff told as steps, for `CH.tasksChangeSteps` (change-steps.ts). */
	readonly changeSteps: ChangeSteps;
	/** Connect to (or launch) the detached PTY daemon and learn live sessions. */
	connectPty(): Promise<void>;
	/** Settles once connectPty() has finished, attached or not. The dispatcher waits
	 *  on it, so no call reads the empty live set from before the daemon's hello. */
	ptyReady(): Promise<void>;
	/** Start the user's scheduled loops (rebuilt from their persisted rows). */
	startLoops(): void;
	/**
	 * Is an agent doing work right now: a live agent session mid-turn, a task
	 * still being prepared, or a merge in flight. A session waiting on the user
	 * or finished with its turn is not work. What keeps a box awake.
	 */
	isWorking(): boolean;
	/**
	 * When someone last typed into any of this engine's terminals, or null. Keeps
	 * a box awake for a person in a shell, where no agent works.
	 */
	lastInputAt(): number | null;
	/** Detach the client and stop hooks/loops — never kills PTY sessions. */
	stop(): void;
	/** Stop just the hook server (used by the headless smoke check). */
	stopHooks(): void;
}

/** How long an agent sits finished before the app reclaims its process. */
const REAP_IDLE_MS = 2 * 60 * 60 * 1000;
/** How often to look for reapable sessions. One indexed read over open rows. */
const REAP_SWEEP_MS = 5 * 60 * 1000;

function mapEventToStatus(eventType: string): AgentStatus {
	if (eventType === "PermissionRequest") return "awaiting_input";
	if (eventType === "Stop") return "idle";
	return "running";
}

/**
 * A session's status after `eventType`. A Start is the process coming up (a
 * `--resume`, or compaction mid-turn), not work, so the session keeps what it
 * was. isWorking() reads this: a resume written as "running" held its box awake
 * for as long as the idle pane lived, because only a Stop clears it. The one
 * exception is a pane whose agent quit (`stopped`, pty/agent-quit.ts): a Start
 * there is an agent the user ran again by hand, at its prompt, so it is `idle`.
 */
export function sessionStatusAfter(eventType: string, current: AgentStatus): AgentStatus {
	if (eventType !== "Start") return mapEventToStatus(eventType);
	return current === "stopped" ? "idle" : current;
}

function mapEventToColumn(eventType: string): KanbanColumn {
	if (eventType === "PermissionRequest") return "needs_attention";
	if (eventType === "Stop") return "review";
	return "running";
}

/**
 * Does this event count as news for the user? `isUnread` is a claim about
 * novelty, and the renderer's triage order ranks ANY unread task above every
 * triage bucket, so a card that re-arms the flag on a schedule permanently
 * outranks real work.
 *
 * A loop's tick ends with a Stop on every run (hourly by default), and a
 * scheduled job finishing on schedule is not news — that is the cron contract
 * loops already declare: silent on success, loud on exception. So a loop's own
 * card skips the Stop-driven flag and keeps the PermissionRequest one, which
 * means the agent is blocked on the user and genuinely needs them.
 */
export function mapEventToUnread(eventType: string, ownedByLoop: boolean): boolean {
	if (eventType === "PermissionRequest") return true;
	return eventType === "Stop" && !ownedByLoop;
}

export async function createEngine(opts: EngineOptions): Promise<Engine> {
	const { dataDir, daemonPath, execPath } = opts;
	// Process-wide, and the engine is the process: the desktop main and a box's
	// `ateam daemon` both start here, before anything below opens a connection.
	setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_MS);
	const emitter = new EventEmitter();
	const pendingShellWrites = new Set<() => void>();
	// Captured before any session of this run can exist, so the reconcile below
	// can tell "stranded by a previous run" from "spawning right now".
	const engineStartedAt = Date.now();

	// Ensure the data dir exists. Electron's userData always does; a fresh
	// server's ~/.ateam may not, and better-sqlite3 won't create parent dirs.
	if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });

	// One-time migration from the pre-rename database filename.
	const dbPath = join(dataDir, "ateam.sqlite");
	if (!existsSync(dbPath) && existsSync(join(dataDir, "grove.sqlite"))) {
		for (const suffix of ["", "-wal", "-shm"]) {
			const old = join(dataDir, `grove.sqlite${suffix}`);
			if (existsSync(old)) renameSync(old, `${dbPath}${suffix}`);
		}
	}
	const db = createDb(dbPath);
	// An agent marked at a prompt holds its card in Needs You (repo.updateTask),
	// so a mark left behind by an agent that is long gone must not.
	repo.clearStrandedPrompts(db);
	// Likewise a permission prompt's card: the hook request behind it died with
	// the process that held it, so only its terminal can answer it now.
	repo.clearStalePermissionPrompts(db);

	// Before anything is spawned: a GUI launch inherits launchd's PATH, so the
	// agent CLIs, `gh` and every headless turn would look uninstalled. Awaited
	// because agent detection runs seconds from here.
	await ensureLoginEnv({ db, log: opts.log ?? ((line) => console.log(line)) });

	// Prune stale image attachments (written by util:writeImageBytes to the OS temp dir
	// when a client attaches an image) older than a week, so temp files never accumulate
	// unboundedly. A path handed to an agent is read within the session it's given.
	const attachmentsDir = join(tmpdir(), "ateam-attachments");
	if (existsSync(attachmentsDir)) {
		const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
		for (const name of readdirSync(attachmentsDir)) {
			const f = join(attachmentsDir, name);
			try {
				if (statSync(f).mtimeMs < cutoff) rmSync(f);
			} catch {
				/* raced/removed — ignore */
			}
		}
	}

	// Declared here rather than inline in `services` below because the broadcast
	// closure needs it: a card's "preparing" state is exactly "is there a seed in
	// flight for this task", and that answer must ride along on every update.
	const pendingSeeds = new Map<string, Promise<void>>();

	const sendTaskUpdated = (taskId: string): void => {
		const task = repo.getTask(db, taskId);
		// An archived task is off every board. Clients add a task they have not
		// seen on an update, so a background write to one (a git-status refresh)
		// would put the card back; a removal keeps it off, old clients included.
		if (task?.archivedAt != null) {
			emitter.emit("taskRemoved", taskId);
			return;
		}
		if (task) {
			emitter.emit(
				"taskUpdated",
				toTaskDTO(
					task,
					pendingSeeds.has(taskId),
					taskSessionAgents(db, pty, taskId),
					boardToolsMissing(pty, boardConnections, taskId),
				),
			);
		}
	};
	// Which launched agents reached the board tools; a change re-announces the task.
	const boardConnections = new BoardConnections({ onChange: (taskId) => sendTaskUpdated(taskId) });

	// The detached PTY daemon survives restarts; daemonPath is run via execPath as
	// node (ELECTRON_RUN_AS_NODE on the desktop) so node-pty's ABI matches.
	const pty = new PtyClient(
		daemonPath,
		opts.sockPath ?? join(homedir(), ".ateam", "pty-daemon.sock"),
		execPath,
	);
	let markPtyReady!: () => void;
	const ptyReady = new Promise<void>((r) => {
		markPtyReady = r;
	});
	const hooks = new HookServer();
	const hookPort = await hooks.start(repo.getSettings(db).hookPort ?? undefined, {
		log: opts.log,
	});
	const notifyScriptPath = await ensureNotifyScript(dataDir);
	await ensureGhShim(dataDir);
	const peerSecret = await ensurePeerSecret(dataDir);
	const hooksDir = join(dataDir, "hooks");
	repo.updateSettings(db, { hookPort });
	// What pages load beside them; a sweep drops what a deleted task left, and a
	// trim keeps them within their budget.
	const pageFiles = new PageFiles(join(dataDir, "page-files"));
	sweepPageFiles(db, pageFiles);
	trimPageFiles(db, pageFiles);

	const mergeQueue = new MergeQueue({ db, onTaskUpdated: sendTaskUpdated });
	const followUps = new FollowUps();
	// Tasks parked on an outside party resurface on their date — see waits.ts.
	const waits = new WaitTimers({ db, onExpired: sendTaskUpdated });
	// Loops are user-created only; nothing is registered here. A loop tick
	// starts an agent session through the same task-create + spawn path the
	// composer uses. (`services` is declared just below and also holds this
	// runner; loops only fire long after createEngine returns.)
	const loopRunner = new LoopRunner({
		db,
		log: opts.log ?? ((line) => console.log(line)),
		// A scheduled tick has no RPC call to answer, so it pushes its own update
		// — otherwise the UI keeps the pre-tick DTOs (no taskId, stale telemetry)
		// until some unrelated event happens to re-list.
		onChanged: () => emitter.emit("loopsUpdated", loopRunner.describe()),
		paused: () => readSettings().settings.engine.loopsPaused,
		sessions: {
			createTask: async (input) => {
				const task = await createTaskInProject(services, sendTaskUpdated, input);
				return { taskId: task.id };
			},
			spawnAgent: (input) => spawnAgentInTask(services, sendTaskUpdated, input),
			stopTaskSessions: (taskId) => {
				for (const s of repo.listSessionsByTask(db, taskId)) pty.kill(s.terminalId);
			},
			// Daemon ground truth — the persisted agentStatus can strand at
			// "running" when an exit happened while the app was closed.
			isTaskAgentLive: (taskId) =>
				repo.listSessionsByTask(db, taskId).some((s) => pty.has(s.terminalId)),
		},
	});

	// Board Organizer tools: the organizer loop's headless `claude -p` turn reads
	// the board and proposes moves through these, guarded by validateSetStatus.
	hooks.setBoardHandlers({
		get: async (callerTerminalId) => {
			const view = await buildBoardView(db);
			const session = callerTerminalId ? repo.getSessionByTerminal(db, callerTerminalId) : undefined;
			if (!session) return view;
			const task = repo.getTask(db, session.taskId);
			const mine = proposalsOfTask(db, session.taskId);
			return {
				...view,
				pendingQuestionsFromYourTask: task?.question
					? [task.question, ...(task.queuedQuestions ?? [])].map(({ id, text }) => ({ id, text }))
					: [],
				...(mine.length ? { proposalsFromYourTask: mine } : {}),
			};
		},
		createSession: (req) => createSessionInCallerTask(services, sendTaskUpdated, req),
		listSessions: async (callerTerminalId) => {
			await ptyReady;
			return peers.listSessions(callerTerminalId);
		},
		getHandoff: async (callerTerminalId, before) => {
			const caller = repo.getSessionByTerminal(db, callerTerminalId);
			const task = caller ? repo.getTask(db, caller.taskId) : undefined;
			if (!caller || !task) throw new Error("only an agent working in a task can read its handoff");
			await ptyReady;
			const [turns, git] = await Promise.all([
				turnsFor(task.worktreePath, null, transcriptRootsForDb(db)),
				branchState(task.worktreePath, task.baseBranch),
			]);
			return buildHandoff({
				task,
				caller,
				sessions: repo.listSessionsByTask(db, task.id),
				isLive: (id) => pty.has(id),
				turns,
				git,
				before,
			});
		},
		setStatus: async (req) => applySetStatus(db, req, sendTaskUpdated),
		setWaiting: async (req) => applySetWaiting(db, req, waits, sendTaskUpdated),
		userTimeZone: () => repo.getSettings(db).userTimeZone ?? undefined,
		listPeers: async (callerTerminalId, search) => {
			// Unsearched, the head of this machine's board: a busy one is more than an
			// agent can read in one answer, and search finds the rest.
			const here = search
				? peers.searchPeers(callerTerminalId, search)
				: capPeers(peers.listPeers(callerTerminalId), PEER_SEARCH_LIMIT);
			const relay = opts.peerRelay;
			const role = await opts.leadRole?.();
			const lead = role ? { lead: role } : {};
			if (!relay?.active()) return { ...here, ...lead };
			// The linked machines' tasks too, each with its machine (cross-box).
			const there = await relay.list(search);
			const gone = there.unreachable.length > 0 ? { unreachable: there.unreachable } : {};
			return {
				peers: [...here.peers, ...there.peers],
				more: here.more || there.more,
				...gone,
				...lead,
			};
		},
		sendMessage: async (req) => {
			if (req.to.trim().startsWith("tab:")) await ptyReady;
			const relay = opts.peerRelay;
			const address = peerAddress(req.to);
			if (!relay?.active() || !peers.missing(address.task)) return peers.send(req);
			// No such task here: the linked box that has it takes the message.
			const found = await relay.find(address.task);
			if (found.box === null) return { ok: false, reason: found.reason };
			const out = peers.outgoing({
				...req,
				to: found.taskId,
			});
			if (!out.ok) return out;
			return relay.deliver(found.box, {
				to: address.terminalId ? req.to.trim() : found.taskId,
				taskId: found.taskId,
				body: out.body,
				hop: out.hop,
				from: out.from,
			});
		},
		askUser: async (req) => {
			const session = repo.getSessionByTerminal(db, req.callerTerminalId);
			if (!session)
				return { ok: false, reason: "only an agent working in a task can ask the user" };
			return applyAskUser(
				db,
				{ taskId: session.taskId, ...req },
				sendTaskUpdated,
				Date.now(),
				pageFiles,
			);
		},
		showPage: async (req) => {
			const session = repo.getSessionByTerminal(db, req.callerTerminalId);
			if (!session) return { ok: false, reason: "only an agent working in a task can show a page" };
			return applyShowPage(
				db,
				{ taskId: session.taskId, ...req },
				sendTaskUpdated,
				Date.now(),
				pageFiles,
			);
		},
		propose: async (req) => {
			const session = repo.getSessionByTerminal(db, req.callerTerminalId);
			if (!session) return { ok: false, reason: "only an agent working in a task can propose" };
			return applyPropose(db, { taskId: session.taskId, ...req }, sendTaskUpdated);
		},
		proposeTerminal: async (req) => {
			await ptyReady;
			const session = repo.getSessionByTerminal(db, req.callerTerminalId);
			if (!session)
				return { ok: false, reason: "only an agent working in a task can propose a command" };
			return applyProposeTerminal(
				db,
				{ taskId: session.taskId, ...req },
				(id) => pty.has(id),
				sendTaskUpdated,
			);
		},
		readTerminal: async (req) => {
			await ptyReady;
			return readTerminal(
				{ db, isLive: (id) => pty.has(id), snapshot: (id) => pty.snapshot(id) },
				req,
			);
		},
	});

	// A finished turn with a follow-up armed continues instead of stopping. The
	// lookup consumes, so it can only ever fire once per launch.
	hooks.setFollowUpResolver((terminalId, eventType) => followUps.take(terminalId, eventType));
	// What the user did with this task's proposals, into the agent's next turn
	// rather than a turn of its own (proposals.ts).
	hooks.setTurnNoteResolver((terminalId) => {
		const session = repo.getSessionByTerminal(db, terminalId);
		return session ? takeProposalNote(db, session.taskId) : undefined;
	});

	const accounts = new AccountManager({
		db,
		pty,
		onUpdated: (snap) => emitter.emit("accountsUpdated", snap),
	});

	const services: Services = {
		browserRoute: opts.browserRoute,
		sharedBrowser: opts.browserRoute ? SharedBrowserHost.onBox(dataDir) : undefined,
		secrets: undefined,
		db,
		pty,
		hooks,
		userDataDir: dataDir,
		pageFiles,
		hooksDir,
		notifyScriptPath,
		hookPort,
		mergeQueue,
		loopRunner,
		followUps,
		pendingSeeds,
		worktreeGuard: new WorktreeGuard(),
		waits,
		peerSecret,
		boardConnections,
		accounts,
	};
	// A request on the board's /mcp with the terminal's own token: its agent has the tools.
	hooks.on("boardRequest", (terminalId: string) => boardConnections.seen(terminalId));
	// Claude Code's native statusLine rate_limits teed via statusline.sh.
	hooks.on("quota", (e: QuotaEvent) => {
		accounts.recordClaudeStatusLine(e.terminalId, e.body);
	});

	// An agent that hits its usage limit: the user is asked whether another
	// account or agent should carry on (usage-limits.ts). Both Claude Code
	// (StopFailure) and Codex (PostModelRequest) arrive as the Limit event below.
	const limits = new UsageLimits({
		db,
		notify: sendTaskUpdated,
		agents: async () => {
			await (services.refreshPath?.() ?? refreshLoginPath({ db }));
			return (
				await listAgents({ loginShell: !hasResolvedLoginEnv(), env: childShellEnv() })
			).filter((a) => a.available);
		},
		accounts: async (agentId) => {
			if (!accounts.hasCheckedSystemAuth(agentId)) {
				await accounts.refresh({ agentId }).catch(() => {});
			}
			const snap = accounts.snapshot();
			const quotaById = new Map(
				snap.quotas.filter((q) => q.agentId === agentId).map((q) => [q.accountId, q]),
			);
			return snap.accounts
				.filter((a) => a.agentId === agentId)
				.map((a) => {
					const quota = quotaById.get(a.id);
					const tightest = quota ? tightestQuotaWindow(quota) : null;
					return {
						id: a.id,
						label: a.label,
						loggedIn: a.loggedIn,
						usedPercent: tightest ? tightest.usedPercent : null,
					};
				});
		},
		spawn: (taskId, agentId, prompt, accountId) =>
			spawnAgentInTask(services, sendTaskUpdated, {
				taskId,
				agentId,
				prompt,
				...(accountId !== undefined ? { accountId } : {}),
			}),
	});

	// Agent-to-agent messages (peer-messages.ts). Its two engine-side moves are
	// the reaper's kill and the restore path's resume, with the message as the
	// prompt; everything about WHEN lives in the messenger.
	const waitForExit = (terminalId: string, ms: number): Promise<void> =>
		new Promise((resolve) => {
			const onExit = (e: { terminalId: string }) => {
				if (e.terminalId === terminalId) done();
			};
			const timer = setTimeout(() => done(), ms);
			function done() {
				clearTimeout(timer);
				pty.off("exit", onExit);
				resolve();
			}
			pty.on("exit", onExit);
		});
	// Claude's permission prompts, answerable from any client (permissions.ts).
	const permissions = new PermissionBridge({ db, notify: (id) => sendTaskUpdated(id) });
	hooks.setPermissionHandler((req) => permissions.ask(req));
	// Antigravity's question dialog, answered from the same cards (antigravity-questions.ts).
	const agyQuestions = new AntigravityQuestions({
		snapshot: (id) => pty.snapshot(id),
		write: (id, data) => pty.write(id, data),
	});
	/** A question of the tab's own conversation: a subagent's never takes its cards. */
	const ownQuestion = (terminalId: string, sessionId?: string) => {
		const s = repo.getSessionByTerminal(db, terminalId);
		return !!s && (!s.agentSessionId || !sessionId || s.agentSessionId === sessionId);
	};
	hooks.setQuestionHandlers({
		opened: ({ terminalId, sessionId, toolInput }) => {
			if (!ownQuestion(terminalId, sessionId)) return;
			const shaped = claudeShape(toolInput);
			// The card before the status: a task seen waiting without a card reads as
			// a prompt only its terminal can answer (lead/follow.ts says so).
			if (parseQuestions(shaped))
				permissions.ask({
					terminalId,
					toolName: ASK_TOOL,
					toolInput: shaped,
					suggestions: [],
					submit: (questions, answers) => agyQuestions.submit(terminalId, questions, answers),
				});
			// What Claude's own prompt reports: the task needs the user, card or not.
			hooks.emit("hook", { terminalId, eventType: "PermissionRequest", sessionId });
		},
		closed: ({ terminalId, sessionId }) => {
			if (!ownQuestion(terminalId, sessionId)) return null;
			const result = agyQuestions.closed(terminalId);
			// Answered or skipped in the terminal: the user replied there.
			if (result === null) hooks.emit("hook", { terminalId, eventType: "UserReply", sessionId });
			return result;
		},
	});

	const peers = new PeerMessenger({
		db,
		isLive: (terminalId) => pty.has(terminalId),
		lastInputAt: (terminalId) => pty.lastInputAt(terminalId),
		stopSession: async (session) => {
			// Exactly a reap (see reapIdleSessions): stamped first, so the exit
			// handler files it as reclaimed rather than as news.
			repo.demoteReapedSessions(db, session.taskId);
			repo.updateSession(db, session.id, { exitReason: "reaped" });
			const exited = waitForExit(session.terminalId, 10_000);
			pty.kill(session.terminalId);
			await exited;
		},
		launch: async (task, prompt, opts) => {
			// The conversation the task last had, resumed by id when known; a task
			// that never had an agent gets a fresh one on the default. If a client
			// is already bringing that conversation back (it saw the agent stop),
			// this is refused (ResumeInFlightError): the batch stays pending, and
			// the new tab's listener takes it once it is up (the sweep, for an
			// agent without one).
			const last =
				opts?.target ?? repo.listSessionsByTask(db, task.id).find((s) => s.agentId !== "shell");
			const agentId =
				last?.agentId ?? task.agentId ?? readSettings().settings.engine.defaultAgentId;
			// `fresh`: that conversation would not reopen, so a new one stands in
			// for it. The next message resumes the new one, now the task's last.
			const resume =
				!last || opts?.fresh
					? null
					: last.agentSessionId
						? { resumeSessionId: last.agentSessionId }
						: { resume: true };
			try {
				const started = await spawnAgentInTask(services, sendTaskUpdated, {
					taskId: task.id,
					agentId,
					...(resume && last?.accountId ? { accountId: last.accountId } : {}),
					prompt,
					...(resume ?? (opts?.fresh ? { standIn: true } : {})),
				});
				return { ...started, resumed: resume != null };
			} catch (e) {
				if (e instanceof ResumeInFlightError) return null;
				throw e;
			}
		},
		discard: async (terminalId) => {
			// A closed tab, exactly (pty:kill): stamped before the exit lands, so
			// the conversation its CLI refused is never offered back as a tab.
			const session = repo.getSessionByTerminal(db, terminalId);
			if (session && session.exitedAt == null) {
				repo.updateSession(db, session.id, { exitReason: "closed" });
			}
			if (!pty.has(terminalId)) return;
			const exited = waitForExit(terminalId, 10_000);
			pty.kill(terminalId);
			await exited;
		},
		// A live Codex takes a message through its own queue (codex-queue.ts).
		queue: (session, text) =>
			session.agentSessionId
				? queueCodexMessage(
						session.agentSessionId,
						text,
						session.cwd,
						undefined,
						accountEnvFor(db, "codex", session.accountId),
					)
				: Promise.resolve(false),
		notify: (taskId) => sendTaskUpdated(taskId),
		log: opts.log ?? ((line) => console.log(line)),
	});
	if (opts.browserRoute && services.sharedBrowser) {
		const browsers = new SessionBrowsers(db, opts.browserRoute, services.sharedBrowser, sendTaskUpdated);
		services.sessionBrowsers = browsers;
		hooks.setBrowserRelay((terminalId, service, body, signal) =>
			browsers.call(terminalId, service, body, signal),
		);
	}
	if (opts.secrets) {
		const from = opts.secrets;
		const isShell = (terminalId: string) =>
			repo.getSessionByTerminal(db, terminalId)?.agentId === "shell";
		const requests = new SecretRequests({
			allowed: () => from.allowed(),
			mac: () =>
				from.mac.hasSecretMac()
					? (asker, name, signal) => from.mac.macSecret(asker, name, signal)
					: null,
			phone: (name) => from.phones.has(name),
			// Filed on its task: Needs You, on the board and the phone, until answered.
			opened: (r) => {
				repo.enqueueTaskQuestion(
					db,
					r.asker.taskId,
					secretQuestion(r, isShell(r.asker.terminalId)),
				);
				sendTaskUpdated(r.asker.taskId);
			},
			closed: (r, end) => {
				const shell = isShell(r.asker.terminalId);
				const answered = end.how === "sent" || end.how === "declined";
				// Running while an agent of the task is at work, or is about to be told
				// to run it again; otherwise Review, as for a dismissed question.
				const working = repo.getTask(db, r.asker.taskId)?.agentStatus === "running";
				const settled = (answered && !shell) || working ? "running" : "review";
				if (repo.removeTaskQuestion(db, r.asker.taskId, r.id, { column: settled, isUnread: false }))
					sendTaskUpdated(r.asker.taskId);
				// Its run had given up waiting: tell the agent, which would otherwise
				// sit on "waiting for approval". A shell's user reruns it themselves.
				if (!answered || end.delivered || shell) return;
				const res = peers.sendFrom("user", {
					to: r.asker.taskId,
					toTerminalId: r.asker.terminalId,
					body:
						end.how === "sent"
							? `${r.name} was approved. Run the same \`ateam secret ${r.name}\` command again now to get it (it waits 10 minutes).`
							: `${r.name} was not approved (${end.reason}). Carry on without it, or ask the user.`,
				});
				if (!res.ok)
					console.warn(`[ateam] secret ${r.name}: could not tell the agent: ${res.reason}`);
			},
		});
		services.secrets = requests;
		hooks.setSecretRelay(async (terminalId, name, signal) => {
			const session = repo.getSessionByTerminal(db, terminalId);
			if (!session || !pty.has(terminalId)) throw new Error("This terminal's session has ended.");
			return requests.ask({ taskId: session.taskId, terminalId }, name, signal);
		});
	}
	hooks.setPeerInbox({
		verify: (terminalId, token) => verifyPeerToken(peerSecret, terminalId, token),
		verifySecret: (terminalId, token) => verifySecretToken(peerSecret, terminalId, token),
		// A listener polling is its agent up: OpenCode's only sign, as it sends no hooks.
		wait: (terminalId, conversationId, generation, openCode) => {
			boardConnections.up(terminalId, false);
			return peers.wait(terminalId, conversationId, generation, openCode);
		},
		waitUser: (terminalId) => {
			boardConnections.up(terminalId, false);
			return peers.waitUser(terminalId);
		},
		ackUser: (terminalId, deliveryId, entered, drop) =>
			peers.ackUser(terminalId, deliveryId, entered, drop),
	});

	// Record an agent's exit: close the session and file its card. Shared by the
	// live exit event and the reconcile below so an exit we watched and an exit
	// we slept through land the card in the same place.
	//
	// `markUnread` is the one thing they must NOT share. A live exit is real news
	// ("your agent just finished"). The reconcile is a BACKFILL of bookkeeping we
	// missed, possibly weeks ago — flagging all of it unread would drown the
	// genuine news on a board that has hundreds of stranded cards, and claim the
	// user hasn't seen work they have. Correcting the column is the value there.
	const applyAgentExit = (
		sessionId: string,
		taskId: string,
		exitedAt: number,
		markUnread: boolean,
		exitReason: SessionExitReason,
	): void => {
		repo.updateSession(db, sessionId, { status: "stopped", exitedAt, exitReason });
		const task = repo.getTask(db, taskId);
		if (!task) return;
		if (task.column === "running") {
			repo.updateTask(db, task.id, {
				agentStatus: "stopped",
				column: columnAfterExit(task),
				...(markUnread ? { isUnread: true } : {}),
			});
		} else if (
			task.agentStatus === "awaiting_input" &&
			!repo
				.listSessionsByTask(db, task.id)
				.some((s) => s.status === "awaiting_input" && pty.has(s.terminalId))
		) {
			// No agent of the task is at a prompt now. Left as it was, the mark
			// would hold the card in Needs You (repo.updateTask) after its agent
			// is gone.
			repo.updateTask(db, task.id, { agentStatus: "stopped" });
		}
		// Announced whether or not the column moved: a session ending changes
		// what the task is running (TaskDTO.agentIds), and a shell closing on a
		// reviewed task would otherwise keep its glyph on the card for good.
		sendTaskUpdated(task.id);
	};

	// PTY output/exit → emitted for the transport to forward.
	pty.on("data", (e) => {
		emitter.emit("ptyData", e);
		// An agent started to take a message: what it prints, should it quit unread.
		peers.agentOutput(e.terminalId, e.data);
	});
	pty.on("exit", (e) => {
		emitter.emit("ptyExit", e);
		// What it asked for, and any value it never took, go with it.
		services.secrets?.ended(e.terminalId);
		permissions.settle(e.terminalId);
		// Record the exit in the DB so a session is never left looking "running"
		// after its process is gone — the gap that previously stranded cards in
		// the running column. Code that needs liveness must ask the PTY daemon
		// (pty.has), not this status.
		// The pane is gone, so a follow-up armed for it can never be delivered.
		followUps.discard(e.terminalId);
		limits.forget(e.terminalId);
		// An agent started to take a message whose pane died before it showed up.
		peers.agentQuit(e.terminalId);
		boardConnections.gone(e.terminalId);
		const session = repo.getSessionByTerminal(db, e.terminalId);
		if (!session) return;
		// A message still waiting for this task now goes in by launch.
		queueMicrotask(() => peers.kick(session.taskId));
		// `closed` is stamped by the kill handler before the PTY goes; anything
		// else reaching here ended on its own. Either way the tab is not coming
		// back on its own, so neither is offered as restorable.
		if (session.exitedAt == null) {
			// A reap is the app reclaiming an idle process, not news: the card must
			// not claim the user has something new to look at because a timer fired.
			const reaped = session.exitReason === "reaped";
			applyAgentExit(
				session.id,
				session.taskId,
				Date.now(),
				!reaped,
				session.exitReason ?? "exited",
			);
		}
	});

	// The backstop for exits nobody watched. The daemon outlives the app, so an
	// agent that finishes while the app is closed broadcasts to no one and is
	// then dropped from the daemon's map — leaving its card in `running` for
	// good. Every connect hands us the daemon's live set, which is exactly the
	// evidence needed to close those out. See pty/stranded.ts for why this is
	// scoped to sessions predating this engine.
	// Marking them `stranded` is also what lets the panel offer them back as
	// tabs — see pty/reconcile.ts for the once-per-run rule that keeps that set
	// to "what was open at shutdown".
	const reconcileStranded = makeStrandReconciler(db, engineStartedAt, (s) => {
		// Best guess at when it died: we only know it was gone by now.
		applyAgentExit(s.id, s.taskId, Date.now(), false, "stranded");
	});
	pty.on("attached", (terminals: { terminalId: string }[]) => {
		const live = new Set(terminals.map((t) => t.terminalId));
		const open = repo.listOpenSessions(db);
		const stranded = reconcileStranded(live);
		// Always log: this is a bulk mutation of the board, so "it did nothing"
		// has to be as visible as "it closed 700 cards". The desktop passes no
		// `log`, so fall back to console like LoopRunner does.
		const log = opts.log ?? ((line: string) => console.log(line));
		log(
			`[ateam] pty attach: ${live.size} live, ${open.length} open in db → closed ${stranded.length}`,
		);
	});

	// With a decision model's key (Jev on OpenRouter, Luna on OpenAI), it may
	// re-file a finished turn the rule filed in Review (turn-classifier.ts).
	// Without one it never calls out.
	const turns = createTurnClassifier({ db, notifyTaskUpdated: sendTaskUpdated, log: opts.log });
	// Where each task stands, written once its agent has gone quiet (see task-summaries.ts).
	const summaries = createSummarizer({
		db,
		notifyTaskUpdated: sendTaskUpdated,
		hasModel: () => currentTextModel() !== null,
		ask: (prompt) =>
			askConfiguredTextModel(prompt, {
				maxTokens: 160,
				timeoutMs: 30_000,
				env: accountEnvFor(db, "claude", resolveLaunchAccountId(db, "claude")),
			}),
		userPrompts: (worktree) => userPromptsFor(worktree, transcriptRootsForDb(db)),
	});

	// A title held for the agent's first reply (task-labels.ts); the launch's own
	// call is made in sessions.ts.
	const labelDeps = {
		db,
		notifyTaskUpdated: sendTaskUpdated,
		ask: (prompt: string) =>
			askConfiguredTextModel(prompt, {
				maxTokens: 120,
				timeoutMs: 30_000,
				env: accountEnvFor(db, "claude", resolveLaunchAccountId(db, "claude")),
			}),
	};

	// Agent status hooks → update session/task, drive the kanban column.
	hooks.on("hook", (e: HookEvent) => {
		const session = repo.getSessionByTerminal(db, e.terminalId);
		if (!session) return;
		// Codex's side threads report their turns from this terminal too.
		const codexHome =
			session.agentId === "codex" ? accountDirFor(db, "codex", session.accountId) : null;
		if (
			isCodexSideThreadEvent(session, e.sessionId, (id) =>
				codexThreadIsConversation(id, { home: codexHome ?? undefined }),
			)
		)
			return;
		if (
			session.agentId === "antigravity" &&
			e.sessionId &&
			session.agentSessionId &&
			e.sessionId !== session.agentSessionId
		)
			return;
		// Before anything below can act on this event: the peer messenger
		// restarts an agent at its Stop, and that restart must resume by id.
		adoptReportedConversation(db, session, e.sessionId, e.eventType);
		// The agent moving on means a prompt held for an Ateam client was answered
		// in its terminal (or abandoned): take that card down. Its own
		// PermissionRequest notification is not moving on.
		if (e.eventType !== "PermissionRequest" && e.eventType !== "BrowserUse")
			permissions.settle(e.terminalId, e.eventType);
		// Any sign of life from an agent started to take a message: it is up.
		if (e.eventType !== "AgentExit") {
			peers.agentEvent(e.terminalId, session.taskId);
			boardConnections.up(e.terminalId);
		}
		// The agent called a browser tool. Its Working fires alongside and drives
		// the status, so this only stamps the task.
		if (e.eventType === "BrowserUse") {
			if (stampBrowserUse(db, session.taskId)) sendTaskUpdated(session.taskId);
			return;
		}
		if (e.eventType === "AgentExit") {
			// Before any other event: an agent started to take a message never read
			// it. It left on its own, which for a resume means its CLI no longer has
			// the conversation.
			peers.agentQuit(e.terminalId, true);
			// Its pane is a shell now: an agent run there next was started by hand.
			boardConnections.quit(e.terminalId, session.taskId, session.agentId);
			repo.recordEvent(db, {
				sessionId: session.id,
				terminalId: e.terminalId,
				eventType: e.eventType,
				rawAgentSessionId: null,
			});
			// The agent quit and its pane lives on as a shell (see pty/agent-quit.ts).
			// Its follow-up can never be delivered now.
			followUps.discard(e.terminalId);
			const taskId = applyAgentQuit(db, pty, session);
			emitter.emit("agentQuit", { terminalId: e.terminalId });
			if (taskId) {
				sendTaskUpdated(taskId);
				void worktreeSweep.refresh(taskId, { force: true });
			}
			peers.kick(session.taskId);
			return;
		}
		// The agent hit its usage limit and sits at its prompt (usage-limits.ts).
		if (e.eventType === LIMIT_EVENT) {
			accounts.scheduleRefresh(session.agentId, session.accountId);
			repo.recordEvent(db, {
				sessionId: session.id,
				terminalId: session.terminalId,
				eventType: LIMIT_EVENT,
				rawAgentSessionId: e.sessionId ?? null,
			});
			limits.hit(session, e.lastAssistantMessage).catch((err) => {
				(opts.log ?? console.log)(`usage limit question failed: ${String(err)}`);
			});
			return;
		}
		// Back at work, or the user typed in the tab: a later limit there is news.
		if (e.eventType === "UserReply" || e.eventType === "Working")
			limits.resumed(session, e.eventType === "UserReply");
		const status = sessionStatusAfter(e.eventType, session.status);
		repo.updateSession(db, session.id, {
			status,
			lastEventAt: Date.now(),
		});
		// "Working" fires on every tool use — too chatty for the append-only
		// event log; it only needs to drive status/column.
		if (e.eventType !== "Working") {
			repo.recordEvent(db, {
				sessionId: session.id,
				terminalId: e.terminalId,
				eventType: e.eventType,
				rawAgentSessionId: e.sessionId ?? null,
			});
		}
		// A Start is the process coming up, not the conversation doing anything:
		// it fires on `--resume` (and on compaction) exactly as on a fresh launch.
		// A fresh launch already filed the card as running when it spawned, and
		// its first Working follows within seconds; a resume sits idle at the
		// prompt and must not move the card or refresh its "last activity".
		if (e.eventType === "Start") {
			// A pane drawn as a shell holds an agent again (sessionStatusAfter):
			// the card's tab glyphs follow (taskSessionAgents).
			if (!runsAgent(session)) sendTaskUpdated(session.taskId);
			return;
		}
		const task = repo.getTask(db, session.taskId);
		if (task) {
			// Activity brings an archived task back, whatever the event: the early
			// returns below skip the write for a Working that changes nothing, and
			// leave lastEventAt old, so restoredAt is what holds off the sweep.
			if (task.archivedAt != null) {
				repo.updateTask(db, task.id, { archivedAt: null, restoredAt: Date.now() });
				sendTaskUpdated(task.id);
			}
			// Even UserReply can be about something else. Hook activity updates the
			// task's status, while its open board question holds it in Needs You.
			const column = mapEventToColumn(e.eventType);
			// Subagents fire PreToolUse too, so a Working event must never mask a
			// pending question — only an explicit user reply (UserReply), Stop, or
			// a fresh Start may move a task out of needs_attention.
			if (e.eventType === "Working" && task.column === "needs_attention") {
				return;
			}
			// Skip no-op Working updates so the renderer isn't pinged per tool use.
			if (e.eventType === "Working" && task.column === column && task.agentStatus === status) {
				return;
			}
			// Only a Stop is ever suppressed, so only a Stop pays for the lookup:
			// `Working` fires on every tool use and must not hit the loops table.
			const ownedByLoop = e.eventType === "Stop" && repo.loopForTask(db, task.id) !== undefined;
			// The user typing into a task whose wait already resurfaced is the one
			// hook event that ends it: they came back to it. A wait still pending is
			// left alone, since chatting in the task says nothing about the outside
			// party it waits on. See waits.ts.
			const cameBack = e.eventType === "UserReply" && isFiredWait(task);
			repo.updateTask(db, task.id, {
				agentStatus: status,
				column,
				lastEventAt: Date.now(),
				// Working/Start mean the user just interacted or launched — the
				// task isn't "unread"; Stop/PermissionRequest are news for them,
				// unless the Stop is just a loop's tick ending on schedule.
				isUnread: mapEventToUnread(e.eventType, ownedByLoop),
				...(cameBack ? CLEAR_WAIT : {}),
				// What the Lead chat reads back (tasks:lastReply).
				...(e.eventType === "Stop" && e.lastAssistantMessage
					? { lastReply: e.lastAssistantMessage, lastReplyAt: Date.now() }
					: {}),
			});
			sendTaskUpdated(task.id);
			if (e.eventType === "UserReply" && e.prompt) turns.userReplied(task.id, e.prompt);
			// Every Stop, message or not: it also retires any verdict still in
			// flight for the previous turn.
			if (e.eventType === "Stop") void turns.turnEnded(task.id, e.lastAssistantMessage);
			// A task whose words could not name it is named from this reply (task-labels.ts).
			if (e.eventType === "Stop" && task.nameAuto && e.lastAssistantMessage)
				void labelFromReply(labelDeps, task.id, e.lastAssistantMessage);
			// A turn ending is when a message held for a busy agent can go in, and
			// when this turn's edits/commits/PR state are ready to measure.
			if (e.eventType === "Stop") {
				accounts.scheduleRefresh(session.agentId, session.accountId);
				peers.kick(task.id);
				void worktreeSweep.refresh(task.id, { force: true });
			}
		}
	});

	// Reclaim agents that finished their turn and went quiet (see pty/reap.ts).
	// Stamp the ending BEFORE the kill, exactly as the close-tab handler does:
	// the exit handler above reads it back, and `reaped` is what puts the tab on
	// the restorable strip instead of retiring it to history.
	// Refresh git + PR facts for tasks nobody is looking at, so a list row can
	// say something true about a worktree whose panel was never opened.
	const taskIsLive = (taskId: string): boolean =>
		repo.listSessionsByTask(db, taskId).some((s) => pty.has(s.terminalId));
	const worktreeSweep = createWorktreeSweep({
		db,
		onTaskUpdated: (taskId) => sendTaskUpdated(taskId),
		isLive: taskIsLive,
	});
	// A task's diff told as steps, written when the Changes view asks (change-steps.ts).
	const changeSteps = createChangeSteps({
		db,
		// The same files and patches the flat list and the file view show.
		diffOf: async (task) => {
			await worktreeSweep.freshenBase(task);
			return (await diff({ worktreePath: task.worktreePath, baseBranch: task.baseBranch })).files;
		},
		patchesOf: (task, files) =>
			patches({ worktreePath: task.worktreePath, baseBranch: task.baseBranch, files }),
		turnsOf: (task, since) => turnsFor(task.worktreePath, since, transcriptRootsForDb(db)),
		lastMergeAt: (task) => lastMergedPrAt(task.worktreePath, task.branch),
		ask: (agentId, prompt) =>
			askAgent(agentId, prompt, STEPS_TIMEOUT_MS, {
				model: STEPS_MODEL,
				env: accountEnvFor(db, agentId, resolveLaunchAccountId(db, agentId)),
			}),
	});

	let reapTimer: ReturnType<typeof setInterval> | null = null;
	let archiveTimer: ReturnType<typeof setInterval> | null = null;
	let summaryTimer: ReturnType<typeof setInterval> | null = null;
	// Take open tasks idle past `engine.archiveAfterDays` off every board (see
	// archive.ts). Read per pass, so a settings edit applies at the next one.
	const archiveIdle = (): void => {
		const ids = archiveIdleTasks(
			{ db, isLive: taskIsLive },
			readSettings().settings.engine.archiveAfterDays,
		);
		for (const id of ids) emitter.emit("taskRemoved", id);
		if (ids.length > 0) {
			const log = opts.log ?? ((line: string) => console.log(line));
			log(`[ateam] archived ${ids.length} idle task(s)`);
		}
	};
	const reapIdleSessions = (): void => {
		const open = repo
			.listOpenSessions(db)
			.map((s) => ({ ...s, lastInputAt: pty.lastInputAt(s.terminalId) }));
		const due = reapableSessions(open, Date.now(), REAP_IDLE_MS);
		let count = 0;
		for (const s of due) {
			// Already gone: its exit is the live path's to record, not ours.
			if (!pty.has(s.terminalId)) continue;
			repo.demoteReapedSessions(db, s.taskId);
			repo.updateSession(db, s.id, { exitReason: "reaped" });
			pty.kill(s.terminalId);
			count += 1;
		}
		if (count > 0) {
			const log = opts.log ?? ((line: string) => console.log(line));
			log(`[ateam] reaped ${count} idle session(s) — restorable from their tabs`);
		}
	};

	// Agent ran `gh pr merge` in its terminal → the gh shim routed it here.
	// Resolve the task from the terminal and enqueue, so terminal merges and the
	// in-app Merge button share one serialized queue per base branch. The outcome
	// goes back to the shim, so the agent reads it in its own terminal. A command
	// that means any other pull request is not ours to answer: null hands it back.
	hooks.setMergeHandler(async (e: MergeRequestEvent) => {
		const session = repo.getSessionByTerminal(db, e.terminalId);
		if (!session) return null;
		const task = repo.getTask(db, session.taskId);
		if (!task) return null;
		const project = repo.getProject(db, task.projectId);
		if (!project) return null;
		const prNumber = await ownPullRequest(task.worktreePath, e);
		if (prNumber === null) return null;
		const { engine: settings } = readSettings().settings;
		const requested = e.strategy ?? "";
		const strategy = (
			["merge", "squash", "rebase"].includes(requested) ? requested : settings.defaultMergeStrategy
		) as MergeStrategy;
		return mergeQueue.enqueue({
			task,
			prNumber,
			repoPath: project.repoPath,
			strategy,
			updateStrategy: settings.defaultUpdateStrategy,
			deleteRemoteBranch: settings.deleteRemoteBranchOnMerge,
		});
	});

	// Timers for waits that were armed before this process started.
	waits.start();

	return {
		services,
		accounts,
		on(event, listener) {
			emitter.on(event, listener as (...a: unknown[]) => void);
			return () => emitter.off(event, listener as (...a: unknown[]) => void);
		},
		sendTaskUpdated,
		worktreeSweep,
		changeSteps,
		sendTaskRemoved(taskId: string) {
			emitter.emit("taskRemoved", taskId);
		},
		sendLoopsUpdated() {
			emitter.emit("loopsUpdated", loopRunner.describe());
		},
		messageFrom: (sender, req) => peers.sendFrom(sender, req),
		peersForBox: (search, recipient) => {
			if (recipient) return peers.recipientPeers(recipient);
			return search ? peers.searchPeers(undefined, search) : peers.listPeers(undefined);
		},
		messageFromBox: (req, viaBox) => peers.receive(req, viaBox),
		answerQuestion: (req) => {
			// Ateam's own question when an agent hit its usage limit: an answer
			// opens the chosen agent rather than messaging the stopped one.
			if (limits.handles(req.taskId, req.questionId)) return limits.answer(req);
			// A request for a secret: anyone may decline it here, and only a device
			// sends it (secrets:answer from Ateam Go, the Mac after Touch ID).
			const asked = repo.getTask(db, req.taskId)?.question;
			if (asked?.id === req.questionId && asked.kind === "secret") {
				const picked = Array.isArray(req.answer) ? req.answer[0] : req.answer;
				if (picked != null && picked !== SECRET_DECLINE)
					throw new Error("Send it from Ateam Go or your Mac, or decline it.");
				if (services.secrets?.pending(asked.id))
					return services.secrets.answer(asked.id, { decline: true });
				// Nothing waits on it any more (it ended with its terminal or the engine).
				if (
					repo.removeTaskQuestion(db, req.taskId, asked.id, { column: "review", isUnread: false })
				)
					sendTaskUpdated(req.taskId);
				return;
			}
			// A permission prompt is answered by resolving the hook that holds it,
			// not by a message: the agent is mid-turn, waiting on exactly this.
			if (permissions.holds(req.questionId)) {
				if (repo.getTask(db, req.taskId)?.question?.id !== req.questionId)
					throw new Error("That prompt is not the current question on this task.");
				return permissions.answer(req.questionId, req.answer);
			}
			return answerQuestion(db, (sender, r) => peers.sendFrom(sender, r), req, sendTaskUpdated);
		},
		clearProposal: (req) => clearProposal(db, req, sendTaskUpdated),
		runTerminalProposal: (req) =>
			runTerminalProposal(
				{
					db,
					isLive: (id) => pty.has(id),
					spawnShell: (task, label) =>
						spawnShellInTask(services, sendTaskUpdated, task, { label }),
					writeExisting: (tid, cmd) => pty.write(tid, `${cmd}\r`),
					writeNew: (tid, cmd) => {
						let cancel: () => void = () => {};
						cancel = writeWhenShellReady(pty, tid, cmd, {
							onDone: () => pendingShellWrites.delete(cancel),
						});
						pendingShellWrites.add(cancel);
					},
					notify: sendTaskUpdated,
				},
				req,
			),
		dismissTerminalProposal: (req) => dismissTerminalProposal(db, req, sendTaskUpdated),
		async connectPty() {
			try {
				await pty.connect();
			} finally {
				// A daemon that can't be reached leaves calls to answer without one.
				markPtyReady();
			}
		},
		ptyReady: () => ptyReady,
		startLoops() {
			loopRunner.start();
			reapTimer ??= setInterval(reapIdleSessions, REAP_SWEEP_MS);
			// Liveness needs the daemon: before it answers, every terminal reads as gone.
			if (!archiveTimer) {
				archiveTimer = setInterval(archiveIdle, ARCHIVE_SWEEP_MS);
				void ptyReady.then(archiveIdle);
			}
			worktreeSweep.start();
			peers.start();
			summaryTimer ??= setInterval(() => void summaries.sweep(), SUMMARY_SWEEP_MS);
			// Seed local auth status and Codex/Antigravity quotas once after boot;
			// subsequent refreshes are event-driven (Stop/Limit hooks and user refresh).
			void accounts.refresh().catch(() => {});
		},
		isWorking() {
			if (pendingSeeds.size > 0 || mergeQueue.busy() || summaries.busy() || changeSteps.busy())
				return true;
			// The row's status says mid-turn; the daemon says the process is still
			// there (a row can strand at "running" after an exit nobody watched).
			return repo
				.listOpenSessions(db)
				.some((s) => s.status === "running" && s.agentId !== "shell" && pty.has(s.terminalId));
		},
		lastInputAt: () => pty.lastInput(),
		stop() {
			for (const cancel of pendingShellWrites) cancel();
			pendingShellWrites.clear();
			pty.disconnect();
			hooks.stop();
			loopRunner.stop();
			worktreeSweep.stop();
			if (reapTimer) {
				clearInterval(reapTimer);
				reapTimer = null;
			}
			if (archiveTimer) {
				clearInterval(archiveTimer);
				archiveTimer = null;
			}
			if (summaryTimer) {
				clearInterval(summaryTimer);
				summaryTimer = null;
			}
			waits.stop();
			peers.stop();
			permissions.stop();
			boardConnections.stop();
			accounts.stop();
		},
		stopHooks() {
			hooks.stop();
		},
	};
}
