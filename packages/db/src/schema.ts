import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

// Local-only SQLite schema (text-uuid PKs, epoch-ms timestamps, JSON columns).
// Collapsed model: 1 task = 1 worktree = 1 branch. The project's main worktree
// is NOT a task row, which makes "never make a task out of main" structural
// rather than a runtime check.

const pk = () =>
	text("id")
		.primaryKey()
		.$defaultFn(() => randomUUID());
const epochMs = (name: string) => integer(name, { mode: "number" }).$defaultFn(() => Date.now());

export type KanbanColumn = "todo" | "running" | "needs_attention" | "review" | "merged";

/** As protocol's AgentStatus: ask its runsAgent whether a tab runs an agent. */
export type AgentStatus = "idle" | "running" | "awaiting_input" | "stopped";

export type PrState = "open" | "merged" | "closed";

/**
 * How a terminal session ended. The distinction exists for exactly one reason:
 * only `stranded` and `reaped` sessions are offered back as restorable tabs.
 *
 * - `closed`   — you closed the tab (its PTY was killed on purpose).
 * - `exited`   — the shell behind it ended on its own while the app watched.
 * - `stranded` — it was still open when the app or the machine went down, and
 *                the PTY daemon had forgotten it by the time we reconnected.
 * - `reaped`   — it finished its turn and sat idle long enough that the app
 *                reclaimed the process (see pty/reap.ts). Unlike `stranded`,
 *                this survives a restart: the ending was deliberate, so the tab
 *                stays on offer until the user brings it back or supersedes it.
 * - `restored` — a stranded or reaped session whose conversation has since been
 *                picked back up in a new tab, so it is no longer offered.
 */
export type SessionExitReason = "closed" | "exited" | "stranded" | "reaped" | "restored";

/**
 * Where a task sits in the merge queue. `null` = not queued. The queue is
 * serialized per `${repoPath}::${baseBranch}`, so several tasks targeting the
 * same base sit in `queued` behind whichever is `updating`/`merging`.
 */
export type MergeStatus = "queued" | "updating" | "merging" | "conflict";

/** Cadence of a Loop: a fixed cron-like interval, or self-paced like /loop. */
export type LoopCadenceMode = "fixed" | "self_paced" | "cron";

/** Outcome class of a Loop's last run, surfaced in the Loops panel. */
export type LoopRunStatus = "ok" | "error" | "done";

/** A question an agent asked the user (ask_user); mirrors @ateam/protocol's
 *  TaskQuestionDTO, which documents each field. */
export interface TaskQuestion {
	/** The authenticated tab that asked. Absent on older questions. */
	askingTerminalId?: string;
	id: string;
	text: string;
	options: string[];
	allowText: boolean;
	askedAt: number;
	choices?: QuestionChoice[];
	select?: "one" | "many";
	kind?: "permission" | "askUserQuestion" | "handoff" | "secret";
	/** secret: the name a terminal of the task asked for (secret-requests.ts). */
	secret?: { name: string };
	/** handoff: the tab whose agent hit its usage limit, and what it said. */
	handoff?: {
		terminalId: string;
		agentId: string;
		accountId?: string | null;
		message: string;
		/** Option label -> target agent/account for same-vendor and cross-agent failover (v51). */
		targets?: Record<string, { agentId: string; accountId?: string | null }>;
	};
	pageId?: string;
}

/** A message from the Lead or the user that did not reach the task's agent;
 *  mirrors @ateam/protocol's TaskUndeliveredDTO, which documents each field. */
export interface TaskUndelivered {
	state: "failed" | "stalled";
	from: ("lead" | "user")[];
	why: string;
	opening: string;
	at: number;
}

/** A task or loop an agent proposed (propose_task / propose_loop); mirrors
 *  @ateam/protocol's TaskProposalDTO, which documents each field. */
export interface TaskProposal {
	id: string;
	kind: "task" | "loop";
	name: string;
	prompt: string;
	reason?: string;
	agentId?: string;
	yolo?: boolean;
	everyMinutes?: number;
	dailyAt?: string;
	followUp?: string;
	proposedAt: number;
}

/** A terminal command an agent proposed (propose_terminal); mirrors
 *  @ateam/protocol's TerminalProposalDTO. */
export interface TerminalProposal {
	id: string;
	command: string;
	name?: string;
	reason?: string;
	terminalId?: string;
	proposedAt: number;
}

/**
 * What the user did with a proposal once it left `proposals` or
 * `terminalProposals`: created/ran from it, or dismissed. Kept on the proposing
 * task for its agent (proposals.ts), which is not woken for it: the next turn's
 * hook carries it in (`told` after that), get_board lists it, and propose_task
 * refuses to repeat a created one.
 */
export interface ProposalOutcome {
	/** The proposal's id. */
	id: string;
	kind: "task" | "loop" | "terminal";
	/** The proposal's name, as the agent gave it. */
	name: string;
	outcome: "created" | "ran" | "dismissed";
	/** What the user created or ran in, named as saved. For a task, `id` is the
	 *  task id; for a terminal proposal, `id` is the shell tab's terminalId. */
	created?: { id?: string; name: string };
	/** For a terminal proposal: the command that ran (or was dismissed). */
	command?: string;
	at: number;
	/** The agent has been told: a turn's note, get_board, or a refusal. */
	told?: boolean;
}

/** The task's page, without its HTML (that lives in task_pages); mirrors
 *  @ateam/protocol's TaskPageDTO. */
export interface TaskPage {
	id: string;
	title: string;
	at: number;
	fromQuestion?: boolean;
}

export interface QuestionChoice {
	label: string;
	description?: string;
	pros?: string[];
	cons?: string[];
	risk?: "low" | "medium" | "high";
	recommended?: boolean;
	checked?: boolean;
}

export interface GitStatusSnapshot {
	/** HEAD has a commit outside the base branch. Absent on older snapshots or unknown bases. */
	hasBranchCommits?: boolean;
	ahead: number;
	behind: number;
	dirty: number;
	/** `git status` entries; see the protocol's GitStatusSnapshot. */
	uncommitted?: number;
	updatedAt: number;
}

export const projects = sqliteTable(
	"projects",
	{
		id: pk(),
		repoPath: text("repo_path").notNull(),
		name: text("name").notNull(),
		defaultBranch: text("default_branch"),
		githubOwner: text("github_owner"),
		githubName: text("github_name"),
		worktreesRoot: text("worktrees_root"),
		color: text("color"),
		lastOpenedAt: epochMs("last_opened_at"),
		createdAt: epochMs("created_at"),
	},
	(t) => [
		index("projects_repo_path_idx").on(t.repoPath),
		index("projects_last_opened_idx").on(t.lastOpenedAt),
	],
);

export const tasks = sqliteTable(
	"tasks",
	{
		id: pk(),
		projectId: text("project_id")
			.notNull()
			.references(() => projects.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		/**
		 * The name is the prompt's first words, filled in because nobody typed one,
		 * so the model's title may replace it once (task-labels.ts in the server).
		 * Cleared at that one attempt, whatever it returns: a name other agents may
		 * have learned is never changed after that.
		 */
		nameAuto: integer("name_auto", { mode: "boolean" }).notNull().default(false),
		description: text("description"),
		issueUrl: text("issue_url"),
		slug: text("slug").notNull(),
		branch: text("branch").notNull(),
		baseBranch: text("base_branch").notNull(),
		worktreePath: text("worktree_path").notNull(),
		column: text("column").$type<KanbanColumn>().notNull().default("todo"),
		agentStatus: text("agent_status").$type<AgentStatus>(),
		agentId: text("agent_id"),
		prNumber: integer("pr_number"),
		prUrl: text("pr_url"),
		prState: text("pr_state").$type<PrState>(),
		mergeStatus: text("merge_status").$type<MergeStatus>(),
		gitStatus: text("git_status", { mode: "json" }).$type<GitStatusSnapshot>(),
		/**
		 * Model-assigned topic tags, written once shortly after the agent starts.
		 * Stored rather than derived because a model's answer cannot be recomputed:
		 * the keyword fallback in the renderer covers rows that predate this or
		 * whose tagging call failed.
		 */
		tags: text("tags", { mode: "json" }).$type<string[]>(),
		/**
		 * Parked on an outside party (a review, an approval, an email). Both set
		 * together and cleared together: `waitingUntil` is when to chase it, and
		 * the card resurfaces in Needs You then; `waitingReason` is what it waits
		 * for, shown on the card. Cleared by the user replying or a fresh launch —
		 * see waits.ts in the server package.
		 */
		waitingReason: text("waiting_reason"),
		waitingUntil: integer("waiting_until"),
		/** When the wait resurfaced the card; null while it is still pending. Boot
		 *  re-arms only pending waits, and clients notify once per value. */
		waitingFiredAt: integer("waiting_fired_at"),
		/** When the task's agent first drove the box's browser (a TaskWindow tool
		 *  call, see the BrowserUse hook); null while it never has. */
		browserUsedAt: integer("browser_used_at"),
		browserHost: text("browser_host"),
		/**
		 * Off the board: hidden from every task list (the board, the phone, the
		 * agents' get_board and list_peers) but kept whole, worktree and branch
		 * included. Set by the idle sweep (archive.ts) or by hand, cleared by any
		 * agent activity or an Unarchive. Null while the task is on the board.
		 */
		archivedAt: integer("archived_at"),
		/** When the task was last brought back by hand (Unarchive, starting its
		 *  issue again). The sweep counts idleness from here too, or a task idle
		 *  for months would be archived again within the hour. */
		restoredAt: integer("restored_at"),
		/** The agent's last finished turn, from its Stop hook, so the Lead chat
		 *  can read what a task said without opening its terminal. Capped at
		 *  LAST_REPLY_MAX in the engine; null until a turn has ended. */
		lastReply: text("last_reply"),
		/** A sentence or two on what the task is about and where it stands,
		 *  written once its agent has gone quiet (task-summaries.ts in the
		 *  server); null until the first one. */
		summary: text("summary"),
		/** The `lastEventAt` the summary covers. Activity after it makes the
		 *  summary stale, so the next quiet spell writes a new one. */
		summaryAsOf: integer("summary_as_of"),
		/** The question currently shown by every client. */
		question: text("question", { mode: "json" }).$type<TaskQuestion>(),
		/** Later questions on the same task, in the order they arrived. */
		queuedQuestions: text("queued_questions", { mode: "json" }).$type<TaskQuestion[]>(),
		/** The page the agent made for the user (show_page); its HTML is in
		 *  task_pages, so listing the board never reads it. */
		page: text("page", { mode: "json" }).$type<TaskPage>(),
		/** Tasks and loops the agent proposed for the user to start; null or
		 *  empty when none is pending. Oldest first, a few at most. */
		proposals: text("proposals", { mode: "json" }).$type<TaskProposal[]>(),
		/** Terminal commands the agent proposed to run in a separate shell tab
		 *  (propose_terminal); null or empty when none is pending. */
		terminalProposals: text("terminal_proposals", { mode: "json" }).$type<TerminalProposal[]>(),
		/** What became of this task's decided proposals, newest last; server-side
		 *  only (not in TaskDTO). */
		proposalOutcomes: text("proposal_outcomes", { mode: "json" }).$type<ProposalOutcome[]>(),
		/** The last message from the Lead or the user that did not reach the
		 *  agent (peer-messages.ts in the server); null once an agent of the task
		 *  has shown up since. */
		undelivered: text("undelivered", { mode: "json" }).$type<TaskUndelivered>(),
		lastReplyAt: integer("last_reply_at"),
		lastEventAt: integer("last_event_at"),
		isUnread: integer("is_unread", { mode: "boolean" }).default(false),
		createdBy: text("created_by")
			// "grove" appears in rows written before the product rename.
			.$type<"ateam" | "grove" | "external">()
			.notNull()
			.default("ateam"),
		createdAt: epochMs("created_at"),
		updatedAt: epochMs("updated_at"),
	},
	(t) => [
		index("tasks_project_idx").on(t.projectId),
		index("tasks_issue_url_idx").on(t.issueUrl),
		index("tasks_branch_idx").on(t.branch),
		index("tasks_column_idx").on(t.column),
	],
);

export const agentSessions = sqliteTable(
	"agent_sessions",
	{
		id: pk(),
		taskId: text("task_id")
			.notNull()
			.references(() => tasks.id, { onDelete: "cascade" }),
		agentId: text("agent_id").notNull(),
		/** Managed account profile id for this session (null = host system default). */
		accountId: text("account_id"),
		terminalId: text("terminal_id").notNull().unique(),
		/** Optional custom label for a shell tab (e.g. "Dev server"). */
		label: text("label"),
		/**
		 * The HARNESS's own conversation id — the handle its resume command takes.
		 * Equal to `terminalId` when we minted it (see `sessionIdFlag`), and
		 * carried forward unchanged onto the row of a tab restored from it: the
		 * PTY is new, the conversation is not. Null for a harness that mints its
		 * own id, and for every session that predates this column.
		 */
		agentSessionId: text("agent_session_id"),
		/** Null uses the original terminal address until another conversation takes over this pane. */
		peerRouteId: text("peer_route_id"),
		/** OpenCode root that owns the original terminal address across TUI switches. */
		peerInitialConversation: text("peer_initial_conversation"),
		status: text("status").$type<AgentStatus>().notNull().default("idle"),
		pid: integer("pid"),
		cwd: text("cwd").notNull(),
		startedAt: epochMs("started_at"),
		lastEventAt: integer("last_event_at"),
		exitedAt: integer("exited_at"),
		/** How this session ended — see `SessionExitReason`. Null while it runs. */
		exitReason: text("exit_reason").$type<SessionExitReason>(),
		/** Which browser this session drives (session-browsers.ts); null is the task's
		 *  preferred one. `own` was picked, `fallback` is the box's own while the
		 *  preferred one is away. `-new`: the agent has yet to see that browser's tabs. */
		browserRoute: text("browser_route").$type<
			| "unavailable"
			| "setup"
			| "own-unavailable"
			| "own"
			| "own-new"
			| "fallback"
			| "fallback-new"
			| "preferred-new"
		>(),
	},
	(t) => [
		index("agent_sessions_task_idx").on(t.taskId),
		uniqueIndex("agent_sessions_peer_route_idx").on(t.peerRouteId),
	],
);

export const agentEvents = sqliteTable(
	"agent_events",
	{
		id: pk(),
		sessionId: text("session_id").references(() => agentSessions.id, {
			onDelete: "cascade",
		}),
		terminalId: text("terminal_id").notNull(),
		eventType: text("event_type").notNull(),
		rawAgentSessionId: text("raw_agent_session_id"),
		createdAt: epochMs("created_at"),
	},
	(t) => [index("agent_events_terminal_idx").on(t.terminalId, t.createdAt)],
);

export const layouts = sqliteTable("layouts", {
	taskId: text("task_id")
		.primaryKey()
		.references(() => tasks.id, { onDelete: "cascade" }),
	state: text("state", { mode: "json" }),
	updatedAt: epochMs("updated_at"),
});

/**
 * What the ENGINE records about its own machine: `hookPort` and `loginPath`,
 * runtime cache it writes itself. Not user preferences — those live in
 * `~/.ateam/settings.json` (server/settings-file.ts), where a human can read,
 * grep, diff and sync them.
 *
 * The preference-shaped columns below (`default_*`, `delete_*`, `terminal_*`,
 * `notifications_muted`) are DEPRECATED: nothing outside tests ever wrote them,
 * and their readers now take the file. They stay only because dropping a
 * column is a table rebuild in SQLite; do not wire anything new to them.
 */
export const settings = sqliteTable("settings", {
	id: integer("id").primaryKey().default(1),
	defaultWorktreesRoot: text("default_worktrees_root"),
	defaultAgentId: text("default_agent_id").default("claude"),
	defaultMergeStrategy: text("default_merge_strategy")
		.$type<"merge" | "squash" | "rebase">()
		.default("squash"),
	defaultUpdateStrategy: text("default_update_strategy")
		.$type<"merge" | "rebase">()
		.default("merge"),
	deleteRemoteBranchOnMerge: integer("delete_remote_branch_on_merge", {
		mode: "boolean",
	}).default(false),
	deleteLocalBranchOnRemove: integer("delete_local_branch_on_remove", {
		mode: "boolean",
	}).default(true),
	hookPort: integer("hook_port"),
	installationId: text("installation_id"),
	terminalFontFamily: text("terminal_font_family"),
	terminalFontSize: integer("terminal_font_size"),
	notificationsMuted: integer("notifications_muted", { mode: "boolean" }),
	/**
	 * The last PATH successfully resolved from this machine's login shell.
	 * A GUI launch inherits launchd's PATH, and when the startup probe that
	 * repairs that misses, this is what the engine falls back to instead of
	 * leaving every agent CLI and `gh` unreachable (see login-env.ts).
	 */
	loginPath: text("login_path"),
	/**
	 * The user's IANA time zone, as their apps last reported it when they
	 * connected (system:hello). A box keeps UTC, so a reminder an agent sets for
	 * "tomorrow" or "15:00" is read in this zone (board-mcp.ts parseUntil). Null
	 * until an app has connected; the engine's own zone stands in until then.
	 * One per engine, the last app to connect wins: a reminder belongs to the
	 * task, not to a device, so a phone abroad and a Mac at home take turns.
	 */
	userTimeZone: text("user_time_zone"),
});

/**
 * Persisted runtime state for Loops (periodic reconcilers, modeled on Claude
 * Code's /loop). One row per live loop: a global loop has `id == definitionId`
 * and null `scopeKey`; a per-task loop has `id == "<definitionId>:<taskId>"`
 * with `scopeKey == taskId`. Built-in loops are defined in code; `kind="user"`
 * rows ARE the definition — an instance of a code-side template (`templateId`)
 * with a `name`, a `projectId` scope, JSON `config`, and a cadence override.
 * The table carries enable + last-run telemetry either way, so loops survive
 * restarts and the UI can show/toggle/run-now.
 */
export const loops = sqliteTable(
	"loops",
	{
		id: text("id").primaryKey(),
		definitionId: text("definition_id").notNull(),
		scopeKey: text("scope_key"),
		kind: text("kind").$type<"builtin" | "user">().notNull().default("builtin"),
		/** For user loops: which code-side template this instantiates. */
		templateId: text("template_id"),
		/** User loops: display name + project scope + template options (JSON). */
		name: text("name"),
		projectId: text("project_id").references(() => projects.id, {
			onDelete: "cascade",
		}),
		config: text("config", { mode: "json" }).$type<Record<string, unknown>>(),
		/** Cadence override for user loops; null falls back to template default. */
		cadenceMode: text("cadence_mode").$type<LoopCadenceMode>(),
		intervalMs: integer("interval_ms"),
		/** For cadenceMode "cron": a 5-field cron, read in `timeZone` (IANA). */
		cron: text("cron"),
		timeZone: text("time_zone"),
		enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
		lastRunAt: integer("last_run_at"),
		nextRunAt: integer("next_run_at"),
		lastStatus: text("last_status").$type<LoopRunStatus>(),
		lastSummary: text("last_summary"),
		lastError: text("last_error"),
		runs: integer("runs").notNull().default(0),
		createdAt: epochMs("created_at"),
		updatedAt: epochMs("updated_at"),
	},
	(t) => [index("loops_definition_idx").on(t.definitionId)],
);

/**
 * Audit trail for board moves made by the agent-driven Board Organizer loop.
 * Every applied `set_status` writes one row so a misfiled card is always
 * traceable (and reversible): what moved, from where to where, and the
 * organizer's stated reason. Only APPROVED moves land here — rejections are
 * dropped by the guardrail before this point.
 */
export const boardChanges = sqliteTable(
	"board_changes",
	{
		id: pk(),
		taskId: text("task_id")
			.notNull()
			.references(() => tasks.id, { onDelete: "cascade" }),
		fromColumn: text("from_column").$type<KanbanColumn>().notNull(),
		toColumn: text("to_column").$type<KanbanColumn>().notNull(),
		reason: text("reason").notNull(),
		/** Who made the move — the organizer today; leaves room for other sources. */
		source: text("source").notNull().default("organizer"),
		createdAt: epochMs("created_at"),
	},
	(t) => [index("board_changes_task_idx").on(t.taskId)],
);

/**
 * Messages one task's agent sends another's (the `send_message` board tool).
 * The row is the inbox: it exists before the recipient's agent can take it,
 * because that agent may be mid-turn, idle at its prompt, or not running at all
 * (see peer-messages.ts for how each case is reached). `deliveredAt` null means
 * still pending; `deliveredVia` says which door it went through, and `error`
 * why it never reached the agent after all (an agent started for it quit
 * before reading it, or could not start).
 */
export const peerMessages = sqliteTable(
	"peer_messages",
	{
		id: pk(),
		/** Null for a sender that is not a task's agent (reserved: the user, a box). */
		fromTaskId: text("from_task_id").references(() => tasks.id, { onDelete: "set null" }),
		fromTerminalId: text("from_terminal_id"),
		/** An agent on another box (cross-box): JSON of RemoteSenderDTO, for the
		 *  recipient's header. Its fromTerminalId is then `ateam:task:<its task id>`. */
		fromRemote: text("from_remote"),
		/** The sender's tab label at send time, before a sibling can close and renumber it. */
		fromTabLabel: text("from_tab_label"),
		/** Null for task-wide delivery. Otherwise identifies the addressed tab's session row. */
		toTerminalId: text("to_terminal_id"),
		toTaskId: text("to_task_id")
			.notNull()
			.references(() => tasks.id, { onDelete: "cascade" }),
		body: text("body").notNull(),
		/** Turns in the back-and-forth this message continues; capped against loops. */
		hop: integer("hop").notNull().default(1),
		createdAt: epochMs("created_at"),
		deliveredAt: integer("delivered_at"),
		/** "listener" (a live agent's inbox hook took it) or "launch" (it rode in as the prompt). */
		deliveredVia: text("delivered_via"),
		error: text("error"),
	},
	(t) => [index("peer_messages_to_idx").on(t.toTaskId, t.deliveredAt)],
);

/** The HTML of each task's page (tasks.page holds the rest), one per task. */
export const taskPages = sqliteTable("task_pages", {
	taskId: text("task_id")
		.primaryKey()
		.references(() => tasks.id, { onDelete: "cascade" }),
	html: text("html").notNull(),
});

/** Independent artifacts, with HTML kept off the task row. */
export const savedTaskPages = sqliteTable(
	"saved_task_pages",
	{
		id: text("id").primaryKey(),
		taskId: text("task_id")
			.notNull()
			.references(() => tasks.id, { onDelete: "cascade" }),
		page: text("page", { mode: "json" }).$type<TaskPage>().notNull(),
		html: text("html").notNull(),
		at: integer("at").notNull(),
	},
	(t) => [index("saved_task_pages_task_idx").on(t.taskId, t.at)],
);

/** One step of a task's change, as the change steps write it (change-steps.ts). */
export interface ChangeStep {
	title: string;
	why: string;
	files: { path: string; note: string }[];
}

/** What the change steps say about a task's diff. */
export interface ChangeStepsBody {
	steps: ChangeStep[];
	/** Changes the agent's own account of the work never mentions. */
	unexplained: { path: string; note: string }[];
}

/**
 * A task's diff told as steps, the last ones written. In a table of its own,
 * like a page's HTML, so listing the board never reads it. `diffKey` names the
 * diff they describe (its files and line counts), so a later diff knows they
 * are out of date. Only the steps are kept, never the patch: the diff itself is
 * always read live from git.
 */
export const taskChangeSteps = sqliteTable("task_change_steps", {
	taskId: text("task_id")
		.primaryKey()
		.references(() => tasks.id, { onDelete: "cascade" }),
	diffKey: text("diff_key").notNull(),
	body: text("body", { mode: "json" }).$type<ChangeStepsBody>().notNull(),
	madeAt: integer("made_at").notNull(),
});
export type TaskChangeSteps = typeof taskChangeSteps.$inferSelect;

/**
 * Remote hosts the client can drive an engine on, keyed by `host_alias` — the
 * connection's identity, whose meaning depends on `transport`:
 *
 *   ssh  the `~/.ssh/config` alias. Connection details (hostname/port/keys/
 *        jumphosts) stay OpenSSH's job; we never store them.
 *   ws   the `host:port` endpoint itself, on the box's Tailscale address. There
 *        is no ssh_config to defer to, so the identity IS the endpoint — which
 *        keeps this column a single opaque key either way, with no second
 *        naming concept to keep unique or rename.
 *
 * Beyond that we persist only Ateam's own metadata — the last handshake version,
 * which agents the box has, when it was last reached. This doubles as the offline
 * cache: the connections list renders every known host from here without opening
 * N live connections. Client-only state — the engine never reads this table.
 */
export const hosts = sqliteTable(
	"hosts",
	{
		hostAlias: text("host_alias").primaryKey(),
		/** How to open it: "ssh" (an ssh_config alias) or "ws" (a host:port endpoint). */
		transport: text("transport").notNull().default("ssh"),
		serverVersion: text("server_version"),
		/** The engine's release when last reached (`system:hello`'s release), if it said. */
		engineRelease: text("engine_release"),
		agentsAvailable: text("agents_available", { mode: "json" }).$type<string[]>(),
		lastSeen: integer("last_seen"),
		/** User removed it from the connections list. An ssh_config alias can't be
		 *  deleted (the config would resurface it), so it's flagged instead; a later
		 *  successful connection clears the flag. */
		hidden: integer("hidden").notNull().default(0),
		/** For a "ws" box a provider can put to sleep: which provider wakes it, and the
		 *  machine's own inputs (its name there). The provider's key is not here: it is
		 *  a secret, kept in the app's encrypted store. Null for every other box. */
		wake: text("wake", { mode: "json" }).$type<{ id: string; box: Record<string, string> }>(),
		/** Whether the box last said it sleeps when idle (SystemInfo.provider.sleeps):
		 *  0 while it's always on, so it isn't shown asleep when it doesn't answer.
		 *  Null until it says, or on a box no provider sleeps. */
		sleeps: integer("sleeps", { mode: "boolean" }),
		/** The box's board as last seen (projects, their tasks, loops), so its cards
		 *  stay on the board while it sleeps or can't be reached. Opaque here: the
		 *  desktop writes and reads it (main/offline.ts). Null until first held. */
		snapshot: text("snapshot", { mode: "json" }).$type<unknown>(),
		createdAt: epochMs("created_at"),
	},
	(t) => [index("hosts_last_seen_idx").on(t.lastSeen)],
);

/**
 * Isolated coding-agent account profiles owned by this machine (v51).
 * Never synced across machines: OAuth credentials live on the host that runs
 * the CLI (macOS Keychain or Linux files under `dir`).
 */
export const agentAccounts = sqliteTable(
	"agent_accounts",
	{
		id: text("id").primaryKey(),
		agentId: text("agent_id").notNull(),
		label: text("label").notNull(),
		/** Absolute path to the isolated CLAUDE_CONFIG_DIR or CODEX_HOME directory. */
		dir: text("dir").notNull(),
		email: text("email"),
		plan: text("plan"),
		orgName: text("org_name"),
		loggedIn: integer("logged_in", { mode: "boolean" }).notNull().default(false),
		isDefault: integer("is_default", { mode: "boolean" }).notNull().default(false),
		createdAt: epochMs("created_at"),
		lastUsedAt: integer("last_used_at"),
	},
	(t) => [index("agent_accounts_agent_idx").on(t.agentId)],
);

/**
 * Last observed quota snapshot per (agentId, accountId) on this machine (v51).
 * Keyed by `${agentId}:${accountId || "default"}`.
 */
export const accountQuotas = sqliteTable(
	"account_quotas",
	{
		accountKey: text("account_key").primaryKey(),
		agentId: text("agent_id").notNull(),
		accountId: text("account_id").notNull(),
		source: text("source").$type<"statusline" | "app_server" | "cli">().notNull(),
		windowsJson: text("windows_json").notNull(),
		creditsJson: text("credits_json"),
		updatedAt: integer("updated_at").notNull(),
		error: text("error"),
	},
	(t) => [index("account_quotas_agent_idx").on(t.agentId)],
);

export { sql };

export type Project = typeof projects.$inferSelect;
export type NewProject = typeof projects.$inferInsert;
export type Task = typeof tasks.$inferSelect;
export type NewTask = typeof tasks.$inferInsert;
export type AgentSession = typeof agentSessions.$inferSelect;
export type NewAgentSession = typeof agentSessions.$inferInsert;
export type AgentEvent = typeof agentEvents.$inferSelect;
export type Settings = typeof settings.$inferSelect;
export type Loop = typeof loops.$inferSelect;
export type NewLoop = typeof loops.$inferInsert;
export type BoardChange = typeof boardChanges.$inferSelect;
export type NewBoardChange = typeof boardChanges.$inferInsert;
export type PeerMessage = typeof peerMessages.$inferSelect;
export type NewPeerMessage = typeof peerMessages.$inferInsert;
export type Host = typeof hosts.$inferSelect;
export type NewHost = typeof hosts.$inferInsert;
export type AgentAccount = typeof agentAccounts.$inferSelect;
export type NewAgentAccount = typeof agentAccounts.$inferInsert;
export type AccountQuotaRow = typeof accountQuotas.$inferSelect;
export type NewAccountQuotaRow = typeof accountQuotas.$inferInsert;
