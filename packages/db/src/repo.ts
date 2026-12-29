import {
	and,
	asc,
	desc,
	eq,
	gte,
	inArray,
	isNotNull,
	isNull,
	notExists,
	or,
	sql,
} from "drizzle-orm";
import {
	type AccountQuotaRow,
	accountQuotas,
	type AgentAccount,
	agentAccounts,
	agentEvents,
	agentSessions,
	type BoardChange,
	boardChanges,
	type ChangeStepsBody,
	type Host,
	hosts,
	type Loop,
	loops,
	type NewAccountQuotaRow,
	type NewAgentAccount,
	type NewBoardChange,
	type NewLoop,
	type NewPeerMessage,
	type NewProject,
	type NewTask,
	type PeerMessage,
	peerMessages,
	projects,
	type Settings,
	savedTaskPages,
	settings,
	type TaskChangeSteps,
	type TaskPage,
	type TaskQuestion,
	taskChangeSteps,
	taskPages,
	tasks,
} from "./schema";
import type { AteamDb } from "./types";

function questionFields([question, ...queued]: TaskQuestion[]) {
	return { question: question ?? null, queuedQuestions: queued.length ? queued : null };
}

/**
 * A question's page is the form that answers it. Once the question is gone
 * (answered, dismissed, taken down) its buttons answer nothing, so the page goes
 * with it: from the saved artifacts, and from the latest-page binding that older
 * clients read. Only the page a question names comes this way (ask_user mints
 * that id for the question alone); an artifact from show_page is the agent's and
 * stays. Its files are the caller's to sweep (the dispatcher does, as it does
 * for a deleted task's): this package knows nothing of them.
 */
function dropQuestionPage(db: AteamDb, taskId: string, pageId: string | undefined) {
	if (!pageId) return;
	db.delete(savedTaskPages)
		.where(and(eq(savedTaskPages.id, pageId), eq(savedTaskPages.taskId, taskId)))
		.run();
	const latest = db.select({ page: tasks.page }).from(tasks).where(eq(tasks.id, taskId)).get();
	if (latest?.page?.id !== pageId) return;
	db.delete(taskPages).where(eq(taskPages.taskId, taskId)).run();
	db.update(tasks).set({ page: null }).where(eq(tasks.id, taskId)).run();
}

/**
 * `patch` with its column held in Needs You while the task waits on the user
 * (see updateTask). Reads the row only for a write that could move it.
 */
function holdForUser(db: AteamDb, id: string, patch: Partial<NewTask>): Partial<NewTask> {
	if (
		patch.column === undefined &&
		patch.question === undefined &&
		patch.proposals === undefined &&
		patch.terminalProposals === undefined &&
		patch.agentStatus === undefined
	)
		return patch;
	if (patch.column === "needs_attention" || patch.column === "merged") return patch;
	const now = db
		.select({
			column: tasks.column,
			question: tasks.question,
			proposals: tasks.proposals,
			terminalProposals: tasks.terminalProposals,
			agentStatus: tasks.agentStatus,
		})
		.from(tasks)
		.where(eq(tasks.id, id))
		.get();
	if (!now) return patch;
	const column = patch.column ?? now.column;
	if (column === "needs_attention" || column === "merged") return patch;
	const question = patch.question === undefined ? now.question : patch.question;
	const proposals = patch.proposals === undefined ? now.proposals : patch.proposals;
	const terminalProposals =
		patch.terminalProposals === undefined ? now.terminalProposals : patch.terminalProposals;
	const agentStatus = patch.agentStatus === undefined ? now.agentStatus : patch.agentStatus;
	const waiting =
		question != null ||
		(proposals?.length ?? 0) > 0 ||
		(terminalProposals?.length ?? 0) > 0 ||
		agentStatus === "awaiting_input";
	return waiting ? { ...patch, column: "needs_attention" } : patch;
}

/**
 * Typed data-access layer over the Ateam db. Pure functions taking a `AteamDb`
 * so the same code serves the Electron main process and the in-memory tests.
 */
export const repo = {
	// ---- projects ----
	upsertProject(db: AteamDb, p: NewProject) {
		const existing = db.select().from(projects).where(eq(projects.repoPath, p.repoPath)).get();
		if (existing) {
			db.update(projects)
				.set({ ...p, lastOpenedAt: Date.now() })
				.where(eq(projects.id, existing.id))
				.run();
			return db.select().from(projects).where(eq(projects.id, existing.id)).get();
		}
		return db.insert(projects).values(p).returning().get();
	},

	listProjects(db: AteamDb) {
		return db.select().from(projects).orderBy(desc(projects.lastOpenedAt)).all();
	},

	getProject(db: AteamDb, id: string) {
		return db.select().from(projects).where(eq(projects.id, id)).get();
	},

	/** Patch specific columns. Unlike upsertProject this does NOT touch
	 *  lastOpenedAt, which orders the sidebar — a background repair must not
	 *  reshuffle the board. */
	updateProject(db: AteamDb, id: string, patch: Partial<NewProject>) {
		db.update(projects).set(patch).where(eq(projects.id, id)).run();
		return repo.getProject(db, id);
	},

	deleteProject(db: AteamDb, id: string) {
		db.delete(projects).where(eq(projects.id, id)).run();
	},

	// ---- tasks ----
	/** Addressable tasks include closed history. Only load the fields used for matching. */
	listTaskAddresses(db: AteamDb) {
		return db.select({ id: tasks.id, name: tasks.name, branch: tasks.branch }).from(tasks).all();
	},
	findTaskByIssue(db: AteamDb, issueUrl: string) {
		return db.select().from(tasks).where(eq(tasks.issueUrl, issueUrl)).get();
	},
	createTask(db: AteamDb, t: NewTask) {
		return db.insert(tasks).values(t).returning().get();
	},

	/**
	 * The project's tasks on the board. Archived ones are left out unless asked
	 * for, so a new listing (a board, an agent tool) hides them without having to
	 * know they exist; only the callers that must see the whole project opt in.
	 */
	listTasks(db: AteamDb, projectId: string, opts: { includeArchived?: boolean } = {}) {
		return db
			.select()
			.from(tasks)
			.where(
				opts.includeArchived
					? eq(tasks.projectId, projectId)
					: and(eq(tasks.projectId, projectId), isNull(tasks.archivedAt)),
			)
			.orderBy(desc(tasks.createdAt))
			.all();
	},

	/**
	 * Tasks of every project, column and archive state whose name, branch,
	 * summary or description holds each term (ASCII case ignored), newest first.
	 * Filtered in SQLite, so a search stays cheap however much merged history
	 * piles up.
	 */
	searchTasks(db: AteamDb, terms: string[], limit: number) {
		const text = sql`lower(${tasks.name} || ' ' || ${tasks.branch} || ' ' || coalesce(${tasks.summary}, '') || ' ' || coalesce(${tasks.description}, ''))`;
		return db
			.select()
			.from(tasks)
			.where(and(...terms.map((t) => sql`instr(${text}, lower(${t})) > 0`)))
			.orderBy(desc(tasks.createdAt))
			.limit(limit)
			.all();
	},

	/** The project's archived tasks, most recently archived first. */
	listArchivedTasks(db: AteamDb, projectId: string) {
		return db
			.select()
			.from(tasks)
			.where(and(eq(tasks.projectId, projectId), isNotNull(tasks.archivedAt)))
			.orderBy(desc(tasks.archivedAt))
			.all();
	},

	/** Every task whose wait has not resurfaced yet, across projects: the engine
	 *  re-arms their timers from this at boot, and a sleeping box wakes for the
	 *  earliest. A fired wait stays on its row for the card but is not pending. */
	listPendingWaits(db: AteamDb) {
		return db
			.select()
			.from(tasks)
			.where(and(isNotNull(tasks.waitingUntil), isNull(tasks.waitingFiredAt)))
			.all();
	},

	getTask(db: AteamDb, id: string) {
		return db.select().from(tasks).where(eq(tasks.id, id)).get();
	},

	/**
	 * Patch a task, keeping the board's one rule: a task waiting on the user is
	 * in Needs You. It waits while it has an open question (ask_user, or a
	 * permission prompt passed to Ateam), a task or loop its agent proposed
	 * (propose_task, propose_loop), or while its agent sits at a prompt, and
	 * until then a write that asks for another column lands in needs_attention.
	 * Only Done overrides it. Kept here because this is the only write to a
	 * task's column, so no caller can forget it, and the board, the phone, the
	 * Lead's get_board and list_peers all mean the same by "needs you".
	 */
	updateTask(db: AteamDb, id: string, patch: Partial<NewTask>) {
		db.update(tasks)
			.set({ ...holdForUser(db, id, patch), updatedAt: Date.now() })
			.where(eq(tasks.id, id))
			.run();
		return repo.getTask(db, id);
	},

	enqueueTaskQuestion(db: AteamDb, id: string, question: TaskQuestion) {
		return db.transaction((tx) => {
			const task = repo.getTask(tx, id);
			if (!task) throw new Error(`Task not found: ${id}`);
			const queued = task.question != null;
			repo.updateTask(tx, id, {
				...(queued
					? { queuedQuestions: [...(task.queuedQuestions ?? []), question] }
					: { question }),
				column: "needs_attention",
				archivedAt: null,
				isUnread: true,
			});
			return queued;
		});
	},

	/** A hook can expire even while its card is queued behind another question. */
	removeTaskQuestion(
		db: AteamDb,
		id: string,
		questionId: string,
		settled: Pick<Partial<NewTask>, "column" | "agentStatus" | "isUnread"> = {},
	) {
		return db.transaction((tx) => {
			const task = repo.getTask(tx, id);
			if (!task?.question) return false;
			const queued = task.queuedQuestions ?? [];
			if (task.question.id === questionId) {
				dropQuestionPage(tx, id, task.question.pageId);
				repo.updateTask(tx, id, {
					...settled,
					...questionFields(queued),
					...(queued.length ? { column: "needs_attention", isUnread: true } : {}),
				});
			} else {
				const rest = queued.filter((q) => q.id !== questionId);
				if (rest.length === queued.length) return false;
				dropQuestionPage(tx, id, queued.find((q) => q.id === questionId)?.pageId);
				repo.updateTask(tx, id, { queuedQuestions: rest.length ? rest : null });
			}
			return true;
		});
	},

	/**
	 * Clear a task's undelivered message, if it has one; true when it did. One
	 * statement, no row read: it runs on every hook event an agent sends.
	 */
	clearUndelivered(db: AteamDb, id: string): boolean {
		return (
			db
				.update(tasks)
				.set({ undelivered: null, updatedAt: Date.now() })
				.where(and(eq(tasks.id, id), isNotNull(tasks.undelivered)))
				.returning({ id: tasks.id })
				.all().length > 0
		);
	},

	/**
	 * Tasks marked as having an agent at a prompt with no session open. An exit
	 * once settled that mark only for a card in progress, so a card whose agent
	 * ended in Needs You kept it, and updateTask would hold the card there for
	 * good. A task with a session still open is the strand reconcile's to settle.
	 */
	clearStrandedPrompts(db: AteamDb) {
		const open = db
			.select({ id: agentSessions.id })
			.from(agentSessions)
			.where(and(eq(agentSessions.taskId, tasks.id), isNull(agentSessions.exitedAt)));
		db.update(tasks)
			.set({ agentStatus: "stopped" })
			.where(and(eq(tasks.agentStatus, "awaiting_input"), notExists(open)))
			.run();
	},

	/**
	 * Take down permission prompt cards a previous process filed. Only the
	 * process holding Claude's hook request can answer one, so at startup each
	 * one is a card nothing can answer, often over a terminal that is gone (a
	 * quit on macOS never runs the engine's stop, which would have cleared it).
	 * The card stays where it is on the board: if the agent survived, its own
	 * dialog is still up in the terminal. A secret request (kind "secret") lived
	 * in that process's memory too, so its card goes the same way.
	 */
	clearStalePermissionPrompts(db: AteamDb) {
		db.transaction((tx) => {
			const stale = tx
				.select({ id: tasks.id, question: tasks.question, queued: tasks.queuedQuestions })
				.from(tasks)
				.where(
					or(
						isNotNull(tasks.queuedQuestions),
						inArray(sql`json_extract(${tasks.question}, '$.kind')`, [
							"permission",
							"askUserQuestion",
							"secret",
						]),
					),
				)
				.all();
			for (const { id, question, queued } of stale) {
				const all = question ? [question, ...(queued ?? [])] : (queued ?? []);
				const durable = all.filter(
					(q) => q.kind !== "permission" && q.kind !== "askUserQuestion" && q.kind !== "secret",
				);
				if (durable.length !== all.length || (!question && durable.length))
					repo.updateTask(tx, id, questionFields(durable));
			}
		});
	},

	/**
	 * Drop merge-queue positions left by a previous process (queued/updating/
	 * merging cannot be true at startup). A parked `conflict` is kept: it still
	 * describes the worktree.
	 */
	clearStaleMergeStatuses(db: AteamDb) {
		db.update(tasks)
			.set({ mergeStatus: null })
			.where(inArray(tasks.mergeStatus, ["queued", "updating", "merging"]))
			.run();
	},

	deleteTask(db: AteamDb, id: string) {
		db.delete(tasks).where(eq(tasks.id, id)).run();
	},

	/** Save an artifact, retaining the latest-page binding for older clients. */
	setTaskPage(db: AteamDb, taskId: string, page: TaskPage, html: string) {
		db.transaction((tx) => {
			// Keep the pre-upgrade artifact before replacing the legacy row.
			const previous = tx
				.select({ page: tasks.page, html: taskPages.html })
				.from(tasks)
				.innerJoin(taskPages, eq(tasks.id, taskPages.taskId))
				.where(eq(tasks.id, taskId))
				.get();
			if (previous?.page)
				tx.insert(savedTaskPages)
					.values({
						id: previous.page.id,
						taskId,
						page: previous.page,
						html: previous.html,
						at: previous.page.at,
					})
					.onConflictDoNothing()
					.run();
			tx.insert(savedTaskPages)
				.values({ id: page.id, taskId, page, html, at: page.at })
				.onConflictDoUpdate({ target: savedTaskPages.id, set: { page, html } })
				.run();
			tx.insert(taskPages)
				.values({ taskId, html })
				.onConflictDoUpdate({ target: taskPages.taskId, set: { html } })
				.run();
			tx.update(tasks).set({ page, updatedAt: Date.now() }).where(eq(tasks.id, taskId)).run();
		});
		return repo.getTask(db, taskId);
	},

	getTaskPageHtml(db: AteamDb, taskId: string): string | undefined {
		return db.select().from(taskPages).where(eq(taskPages.taskId, taskId)).get()?.html;
	},

	/** Metadata only; artifact HTML is loaded by id. */
	listTaskPages(db: AteamDb, taskId: string): TaskPage[] {
		const pages = db
			.select({ page: savedTaskPages.page })
			.from(savedTaskPages)
			.where(eq(savedTaskPages.taskId, taskId))
			.orderBy(asc(savedTaskPages.at), asc(savedTaskPages.id))
			.all()
			.map((row) => row.page);
		const legacy = repo.getTask(db, taskId)?.page;
		if (legacy && !pages.some((page) => page.id === legacy.id)) pages.push(legacy);
		return pages;
	},

	getTaskPage(db: AteamDb, taskId: string, pageId?: string): (TaskPage & { html: string }) | null {
		if (pageId) {
			const saved = db
				.select()
				.from(savedTaskPages)
				.where(and(eq(savedTaskPages.taskId, taskId), eq(savedTaskPages.id, pageId)))
				.get();
			if (saved) return { ...saved.page, html: saved.html };
		}
		const legacy = repo.getTask(db, taskId)?.page;
		if (!legacy || (pageId && legacy.id !== pageId)) return null;
		const html = repo.getTaskPageHtml(db, taskId);
		return html === undefined ? null : { ...legacy, html };
	},

	/** A saved artifact's task and current revision, without its HTML: what
	 *  serving one of its files needs, once per file. */
	getSavedPageMeta(db: AteamDb, pageId: string): { taskId: string; page: TaskPage } | null {
		return (
			db
				.select({ taskId: savedTaskPages.taskId, page: savedTaskPages.page })
				.from(savedTaskPages)
				.where(eq(savedTaskPages.id, pageId))
				.get() ?? null
		);
	},

	/** The task's change steps, the last ones written; undefined before the first. */
	getChangeSteps(db: AteamDb, taskId: string): TaskChangeSteps | undefined {
		return db.select().from(taskChangeSteps).where(eq(taskChangeSteps.taskId, taskId)).get();
	},

	/** Replace the task's change steps with the ones written for `diffKey`. */
	setChangeSteps(
		db: AteamDb,
		taskId: string,
		row: { diffKey: string; body: ChangeStepsBody; madeAt: number },
	) {
		db.insert(taskChangeSteps)
			.values({ taskId, ...row })
			.onConflictDoUpdate({ target: taskChangeSteps.taskId, set: row })
			.run();
	},

	// ---- agent sessions & events ----
	createSession(
		db: AteamDb,
		s: {
			taskId: string;
			agentId: string;
			/** Managed account profile id (null = host system default). */
			accountId?: string | null;
			terminalId: string;
			label?: string | null;
			cwd: string;
			pid?: number;
			/** The harness's own conversation id, when we know it. */
			agentSessionId?: string | null;
			/** The browser it starts on; null is the task's preferred one. */
			browserRoute?: (typeof agentSessions.$inferInsert)["browserRoute"];
			/** "running" for a launch that starts work; omitted, the row starts idle. */
			status?: (typeof agentSessions.$inferInsert)["status"];
		},
	) {
		return db.insert(agentSessions).values(s).returning().get();
	},

	getSessionByTerminal(db: AteamDb, terminalId: string) {
		return db.select().from(agentSessions).where(eq(agentSessions.terminalId, terminalId)).get();
	},

	getSessionByPeerRoute(db: AteamDb, route: string) {
		return db
			.select()
			.from(agentSessions)
			.where(
				or(
					eq(agentSessions.peerRouteId, route),
					and(isNull(agentSessions.peerRouteId), eq(agentSessions.terminalId, route)),
				),
			)
			.get();
	},

	// Latest-first: callers that want the most recent chat session (e.g. the
	// cleanup preview) can take the first live one without re-sorting.
	listSessionsByTask(db: AteamDb, taskId: string, openOnly = false) {
		return db
			.select()
			.from(agentSessions)
			.where(
				and(
					eq(agentSessions.taskId, taskId),
					openOnly ? isNull(agentSessions.exitedAt) : undefined,
				),
			)
			.orderBy(desc(agentSessions.startedAt))
			.all();
	},

	// Every session the db still believes is running, across all projects. The
	// engine diffs this against the PTY daemon's live set on connect to find
	// exits that happened while the app was closed (see pty/stranded.ts).
	listOpenSessions(db: AteamDb) {
		return db.select().from(agentSessions).where(isNull(agentSessions.exitedAt)).all();
	},

	updateSession(db: AteamDb, id: string, patch: Partial<typeof agentSessions.$inferInsert>) {
		db.update(agentSessions).set(patch).where(eq(agentSessions.id, id)).run();
	},

	/**
	 * The tabs this task had open when the app last went down — what the panel
	 * offers to bring back. Newest first, like `listSessionsByTask`.
	 *
	 * Deliberately NOT "every session that never got closed". A task in this db
	 * has held as many as 28 sessions over its life, and a strip of 28 dead tabs
	 * is not a restore, it is a history browser nobody asked for. Both sources
	 * are bounded to keep it that way: `stranded` is kept to one app run by
	 * `demoteStrandedSessions`, and `reaped` to one per task by
	 * `demoteReapedSessions`.
	 */
	listRestorableSessions(db: AteamDb, taskId: string) {
		return db
			.select()
			.from(agentSessions)
			.where(
				and(
					eq(agentSessions.taskId, taskId),
					inArray(agentSessions.exitReason, ["stranded", "reaped"]),
				),
			)
			.orderBy(desc(agentSessions.startedAt))
			.all();
	},

	/**
	 * Retire the previous run's stranded sessions to plain history. Called once
	 * per app run, just before the new sweep marks its own: a tab you did not
	 * bring back during a whole run of the app is not still "open", and without
	 * this the strip would accumulate one run's worth of ghosts after another.
	 */
	demoteStrandedSessions(db: AteamDb) {
		db.update(agentSessions)
			.set({ exitReason: "exited" })
			.where(eq(agentSessions.exitReason, "stranded"))
			.run();
	},

	/**
	 * Retire a task's previously reaped tabs to plain history. A task holds one
	 * live session at a time, so a fresh reap supersedes any earlier one. Without
	 * this, a task the user never brings back would collect a dead tab per reap —
	 * the same history-browser strip `listRestorableSessions` exists to avoid.
	 */
	demoteReapedSessions(db: AteamDb, taskId: string) {
		db.update(agentSessions)
			.set({ exitReason: "exited" })
			.where(and(eq(agentSessions.taskId, taskId), eq(agentSessions.exitReason, "reaped")))
			.run();
	},

	/**
	 * The terminal a harness's OWN session id is running on — the link between a
	 * transcript on disk and the PTY tab that produced it, which session search
	 * uses to open the exact terminal a result came from.
	 *
	 * Reads `agent_sessions.agent_session_id`, the id Ateam hands the agent at
	 * launch. It used to read `agent_events.raw_agent_session_id`, which was fed
	 * from a `$CLAUDE_SESSION_ID` the hook environment never defines: every one
	 * of the 20k rows in a real db holds an empty string, so this lookup could
	 * only ever return nothing and no search hit was ever clickable.
	 *
	 * Newest first, because a conversation resumed into a fresh tab keeps its id
	 * while the terminal changes — the latest row is the tab it lives in now.
	 */
	findTerminalByAgentSessionId(db: AteamDb, agentSessionId: string) {
		return db
			.select({ terminalId: agentSessions.terminalId })
			.from(agentSessions)
			.where(eq(agentSessions.agentSessionId, agentSessionId))
			.orderBy(desc(agentSessions.startedAt))
			.get()?.terminalId;
	},

	recordEvent(
		db: AteamDb,
		e: {
			sessionId?: string | null;
			terminalId: string;
			eventType: string;
			rawAgentSessionId?: string | null;
		},
	) {
		return db.insert(agentEvents).values(e).returning().get();
	},

	/**
	 * The conversation id the agent itself last reported from this terminal's
	 * hooks: how a harness that mints its own id (Codex) gets named at all.
	 */
	latestReportedAgentSessionId(db: AteamDb, terminalId: string): string | null {
		return (
			db
				.select({ id: agentEvents.rawAgentSessionId })
				.from(agentEvents)
				.where(
					and(eq(agentEvents.terminalId, terminalId), isNotNull(agentEvents.rawAgentSessionId)),
				)
				.orderBy(desc(agentEvents.createdAt))
				.get()?.id ?? null
		);
	},

	// ---- settings (single row, id=1) ----
	getSettings(db: AteamDb): Settings {
		const row = db.select().from(settings).where(eq(settings.id, 1)).get();
		if (row) return row;
		return db.insert(settings).values({ id: 1 }).returning().get();
	},

	updateSettings(db: AteamDb, patch: Partial<Settings>) {
		db.update(settings).set(patch).where(eq(settings.id, 1)).run();
		return repo.getSettings(db);
	},

	// ---- loops (periodic reconcilers; one row per live loop instance) ----
	listLoops(db: AteamDb): Loop[] {
		return db.select().from(loops).all();
	},

	getLoop(db: AteamDb, id: string): Loop | undefined {
		return db.select().from(loops).where(eq(loops.id, id)).get();
	},

	/**
	 * The loop that owns this task, if any. A loop keeps its persistent task's
	 * id in its config (`lastTaskId` on rows written before the persistent-task
	 * pivot), so the reverse link is a scan of the handful of loop rows rather
	 * than an index — gate calls on a once-per-session event, not a hot path.
	 */
	loopForTask(db: AteamDb, taskId: string): Loop | undefined {
		return repo
			.listLoops(db)
			.find((l) => l.config?.taskId === taskId || l.config?.lastTaskId === taskId);
	},

	/**
	 * Ensure a row exists for a loop instance, returning it. Existing rows keep
	 * their persisted `enabled`/telemetry; only first creation seeds defaults.
	 */
	ensureLoop(db: AteamDb, l: NewLoop): Loop {
		const existing = repo.getLoop(db, l.id);
		if (existing) return existing;
		return db.insert(loops).values(l).returning().get();
	},

	updateLoop(db: AteamDb, id: string, patch: Partial<NewLoop>): Loop | undefined {
		db.update(loops)
			.set({ ...patch, updatedAt: Date.now() })
			.where(eq(loops.id, id))
			.run();
		return repo.getLoop(db, id);
	},

	deleteLoop(db: AteamDb, id: string) {
		db.delete(loops).where(eq(loops.id, id)).run();
	},

	// ---- board changes (organizer audit trail) ----
	recordBoardChange(db: AteamDb, c: NewBoardChange): BoardChange {
		return db.insert(boardChanges).values(c).returning().get();
	},

	/** Most-recent-first audit of organizer moves; optionally scoped to one task. */
	listBoardChanges(db: AteamDb, opts: { taskId?: string; limit?: number } = {}): BoardChange[] {
		const q = db.select().from(boardChanges);
		const rows = (opts.taskId ? q.where(eq(boardChanges.taskId, opts.taskId)) : q)
			.orderBy(desc(boardChanges.createdAt))
			.all();
		return opts.limit ? rows.slice(0, opts.limit) : rows;
	},

	// ---- peer messages (agent-to-agent inbox) ----
	insertPeerMessage(db: AteamDb, m: NewPeerMessage): PeerMessage {
		return db.insert(peerMessages).values(m).returning().get();
	},

	/** A task's undelivered messages, oldest first: the order they were sent. */
	listPendingPeerMessages(db: AteamDb, toTaskId: string): PeerMessage[] {
		return db
			.select()
			.from(peerMessages)
			.where(and(eq(peerMessages.toTaskId, toTaskId), isNull(peerMessages.deliveredAt)))
			.orderBy(asc(peerMessages.createdAt))
			.all();
	},

	/** Every task with something still waiting for it. */
	listTasksWithPendingPeerMessages(db: AteamDb): string[] {
		return db
			.selectDistinct({ toTaskId: peerMessages.toTaskId })
			.from(peerMessages)
			.where(isNull(peerMessages.deliveredAt))
			.all()
			.map((r) => r.toTaskId);
	},

	markPeerMessagesDelivered(db: AteamDb, ids: string[], via: string, at = Date.now()): void {
		if (ids.length === 0) return;
		db.update(peerMessages)
			.set({ deliveredAt: at, deliveredVia: via })
			.where(inArray(peerMessages.id, ids))
			.run();
	},

	/** Messages that never reached their agent: no longer pending (a launch
	 *  already stamped them; one that could not start is stamped now), with why. */
	markPeerMessagesFailed(db: AteamDb, ids: string[], error: string, at = Date.now()): void {
		if (ids.length === 0) return;
		db.update(peerMessages)
			.set({ deliveredAt: sql`coalesce(${peerMessages.deliveredAt}, ${at})`, error })
			.where(inArray(peerMessages.id, ids))
			.run();
	},

	/** Messages between two tasks (either direction) since `since`, newest first. */
	listPeerMessagesBetween(db: AteamDb, a: string, b: string, since: number): PeerMessage[] {
		return db
			.select()
			.from(peerMessages)
			.where(
				and(
					or(
						and(eq(peerMessages.fromTaskId, a), eq(peerMessages.toTaskId, b)),
						and(eq(peerMessages.fromTaskId, b), eq(peerMessages.toTaskId, a)),
					),
					gte(peerMessages.createdAt, since),
				),
			)
			.orderBy(desc(peerMessages.createdAt))
			.all();
	},

	/** Messages one sender sent to `toTaskId` since `since`, newest first, by the
	 *  id it carries in fromTerminalId: an agent on another box (cross-box). */
	listPeerMessagesFromTerminalTo(
		db: AteamDb,
		fromTerminalId: string,
		toTaskId: string,
		since: number,
	): PeerMessage[] {
		return db
			.select()
			.from(peerMessages)
			.where(
				and(
					eq(peerMessages.fromTerminalId, fromTerminalId),
					eq(peerMessages.toTaskId, toTaskId),
					gte(peerMessages.createdAt, since),
				),
			)
			.orderBy(desc(peerMessages.createdAt))
			.all();
	},

	/** How many messages a task has sent since `since` (the sender rate cap). */
	/** Messages one non-task sender (the Lead) sent since `since`, by its terminal id. */
	countPeerMessagesFromTerminal(db: AteamDb, fromTerminalId: string, since: number): number {
		return db
			.select({ id: peerMessages.id })
			.from(peerMessages)
			.where(
				and(eq(peerMessages.fromTerminalId, fromTerminalId), gte(peerMessages.createdAt, since)),
			)
			.all().length;
	},

	countPeerMessagesFrom(db: AteamDb, fromTaskId: string, since: number): number {
		return db
			.select({ id: peerMessages.id })
			.from(peerMessages)
			.where(and(eq(peerMessages.fromTaskId, fromTaskId), gte(peerMessages.createdAt, since)))
			.all().length;
	},

	// ---- hosts (remote connections; client-only) ----
	/** Insert or update a host record by its ssh_config alias. */
	upsertHost(db: AteamDb, h: Partial<Host> & { hostAlias: string }): Host {
		const existing = db.select().from(hosts).where(eq(hosts.hostAlias, h.hostAlias)).get();
		if (existing) {
			db.update(hosts).set(h).where(eq(hosts.hostAlias, h.hostAlias)).run();
			return db.select().from(hosts).where(eq(hosts.hostAlias, h.hostAlias)).get() as Host;
		}
		return db.insert(hosts).values(h).returning().get();
	},

	/** All known hosts, most-recently-reached first (nulls — never connected — last). */
	listHosts(db: AteamDb): Host[] {
		return db.select().from(hosts).orderBy(desc(hosts.lastSeen)).all();
	},

	getHost(db: AteamDb, hostAlias: string): Host | undefined {
		return db.select().from(hosts).where(eq(hosts.hostAlias, hostAlias)).get();
	},

	/** Forget a host — drops only our metadata; ~/.ssh/config is untouched. */
	deleteHost(db: AteamDb, hostAlias: string): void {
		db.delete(hosts).where(eq(hosts.hostAlias, hostAlias)).run();
	},

	// ---- agent accounts & quotas (machine-local, v51) ----
	listAgentAccounts(db: AteamDb, agentId?: string): AgentAccount[] {
		const q = db.select().from(agentAccounts);
		return (agentId ? q.where(eq(agentAccounts.agentId, agentId)) : q)
			.orderBy(asc(agentAccounts.createdAt), asc(agentAccounts.id))
			.all();
	},

	getAgentAccount(db: AteamDb, id: string): AgentAccount | undefined {
		return db.select().from(agentAccounts).where(eq(agentAccounts.id, id)).get();
	},

	getDefaultAgentAccount(db: AteamDb, agentId: string): AgentAccount | undefined {
		return db
			.select()
			.from(agentAccounts)
			.where(and(eq(agentAccounts.agentId, agentId), eq(agentAccounts.isDefault, true)))
			.get();
	},

	createAgentAccount(db: AteamDb, row: NewAgentAccount): AgentAccount {
		return db.insert(agentAccounts).values(row).returning().get();
	},

	updateAgentAccount(
		db: AteamDb,
		id: string,
		patch: Partial<Omit<NewAgentAccount, "id" | "agentId">>,
	): AgentAccount | undefined {
		db.update(agentAccounts).set(patch).where(eq(agentAccounts.id, id)).run();
		return repo.getAgentAccount(db, id);
	},

	/**
	 * Set which account new launches for `agentId` default to on this machine.
	 * Pass `null` or `"default"` to restore the host's native system default.
	 */
	setDefaultAgentAccount(db: AteamDb, agentId: string, accountId: string | null): void {
		db.transaction((tx) => {
			tx.update(agentAccounts)
				.set({ isDefault: false })
				.where(eq(agentAccounts.agentId, agentId))
				.run();
			if (accountId && accountId !== "default") {
				tx.update(agentAccounts)
					.set({ isDefault: true })
					.where(and(eq(agentAccounts.id, accountId), eq(agentAccounts.agentId, agentId)))
					.run();
			}
		});
	},

	deleteAgentAccount(db: AteamDb, id: string): void {
		db.delete(agentAccounts).where(eq(agentAccounts.id, id)).run();
	},

	listAccountQuotas(db: AteamDb, agentId?: string): AccountQuotaRow[] {
		const q = db.select().from(accountQuotas);
		return (agentId ? q.where(eq(accountQuotas.agentId, agentId)) : q).all();
	},

	getAccountQuota(db: AteamDb, key: string): AccountQuotaRow | undefined {
		return db.select().from(accountQuotas).where(eq(accountQuotas.accountKey, key)).get();
	},

	upsertAccountQuota(db: AteamDb, row: NewAccountQuotaRow): AccountQuotaRow {
		db.insert(accountQuotas)
			.values(row)
			.onConflictDoUpdate({
				target: accountQuotas.accountKey,
				set: {
					source: row.source,
					windowsJson: row.windowsJson,
					creditsJson: row.creditsJson ?? null,
					updatedAt: row.updatedAt,
					error: row.error ?? null,
				},
			})
			.run();
		return db
			.select()
			.from(accountQuotas)
			.where(eq(accountQuotas.accountKey, row.accountKey))
			.get() as AccountQuotaRow;
	},

	deleteAccountQuota(db: AteamDb, key: string): void {
		db.delete(accountQuotas).where(eq(accountQuotas.accountKey, key)).run();
	},
};
