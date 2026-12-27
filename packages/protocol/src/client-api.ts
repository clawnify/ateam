// Bind the AteamApi surface to an RpcClient — the client-side mirror of the
// desktop preload's `window.ateam`, but over any transport (SSH stdio, a socket,
// a WebSocket) instead of Electron IPC. Every request becomes an rpc.call(CH.x);
// every push event (taskUpdated/loopsUpdated/ptyData/ptyExit) an rpc.on(...).
//
// It returns a *total* AteamApi by taking a `native` adapter for the handful of
// methods that are inherently client-local — a native file dialog, the OS
// clipboard, webUtils' path-for-a-dropped-File — which no remote engine can
// serve. Local-desktop supplies these from Electron; a remote client supplies
// them from its own OS (or, later, from server-fs RPC helpers).
import type {
	AccountsSnapshotDTO,
	AddAccountResult,
	AgentAccountDTO,
	ReloginAccountResult,
	AgentDTO,
	AteamApi,
	AttachDelivery,
	BoxLinkDTO,
	BoxLinksSetDTO,
	BoxUpdateStarted,
	ChangeStepsDTO,
	CleanupCandidate,
	CleanupReport,
	CreateLoopInput,
	CredentialsResult,
	DiffResultDTO,
	DirListingDTO,
	FileDelivery,
	GithubAccessDTO,
	GithubIssueDTO,
	GithubIssuesDTO,
	GitStatusSnapshot,
	InstallAgentDTO,
	KanbanColumn,
	LoopDTO,
	LoopTemplateDTO,
	MergeEnqueueDTO,
	MergeStrategy,
	PairedDeviceDTO,
	PairingGrantDTO,
	PairingInviteDTO,
	PairingStatusDTO,
	ProjectDTO,
	PtyDataEvent,
	PtyExitEvent,
	PtySnapshot,
	RepoAccessDTO,
	SessionDTO,
	SessionHitDTO,
	SettingsResult,
	SkillDTO,
	SkillLinkResult,
	SystemInfo,
	TaskDTO,
	TaskPageDTO,
	UpdateLoopInput,
	UpdateResultDTO,
} from "./index";
import { CH } from "./index";
import {
	LEAD_CH,
	LEAD_EVENT,
	type LeadCallVerdict,
	type LeadClient,
	type LeadEvent,
	type LeadFile,
	type LeadItem,
	type LeadSnapshot,
} from "./lead";
import type { RpcClient } from "./rpc";

/**
 * The connect-time handshake: ask the engine its protocol version + agents. Call
 * this on the raw RpcClient BEFORE building the full api, and compare
 * `info.protocolVersion` against `PROTOCOL_VERSION` to gate a version-skewed
 * remote. It's a low-level connect primitive, deliberately not on AteamApi.
 */
export function serverHandshake(
	rpc: RpcClient,
	token?: string,
	timeZone?: string,
	scopePty?: boolean,
): Promise<SystemInfo> {
	// The device token for a locked box (v29); an open box ignores it. The user's
	// time zone (v44), from their own app only: the engine reads reminders in it.
	// `scopePty` (v47) is a client that shows only some terminals asking not to be
	// sent the rest: it then asks for each one it shows (AteamApi.pty.watch). Sticky
	// on the box's side, so a later probe that leaves it out does not undo it.
	const hello = {
		...(token && { token }),
		...(timeZone && { timeZone }),
		...(scopePty && { ptyScoped: true }),
	};
	return rpc.call(
		CH.systemHello,
		Object.keys(hello).length > 0 ? [hello] : [],
	) as Promise<SystemInfo>;
}

/** A box's lock (v29), for a client on its own wire. */
/** The links a box holds to other boxes (cross-box, v30), for the Mac that sets
 *  them up on each box's own wire. */
export function linksClient(rpc: RpcClient) {
	return {
		list: () => rpc.call(CH.linksList) as Promise<BoxLinkDTO[]>,
		remove: (links: { id: string; device: string | null }[]) =>
			rpc.call(CH.linksRemove, [links]) as Promise<BoxLinkDTO[]>,
		set: (req: BoxLinksSetDTO) => rpc.call(CH.linksSet, [req]) as Promise<BoxLinkDTO[]>,
		/** This Mac, by `name`, as a link the box reaches back down this connection (v40). */
		offer: (name: string) => rpc.call(CH.linksOffer, [{ name }]) as Promise<void>,
		/** Take that link down again. */
		withdraw: () => rpc.call(CH.linksWithdraw) as Promise<void>,
	};
}

export function pairingClient(rpc: RpcClient) {
	return {
		status: () => rpc.call(CH.pairingStatus) as Promise<PairingStatusDTO>,
		invite: () => rpc.call(CH.pairingInvite) as Promise<PairingInviteDTO>,
		/** Trade a one-time code for this device's own token. */
		redeem: (code: string, label: string, kind: PairedDeviceDTO["kind"]) =>
			rpc.call(CH.pairingRedeem, [{ code, label, kind }]) as Promise<PairingGrantDTO>,
		/** Lock an open box, pairing this device first. */
		lock: (label: string, kind: PairedDeviceDTO["kind"]) =>
			rpc.call(CH.pairingLock, [{ label, kind }]) as Promise<PairingGrantDTO>,
		revoke: (id: string) => rpc.call(CH.pairingRevoke, [{ id }]) as Promise<PairingStatusDTO>,
	};
}

/**
 * Ask the box to update ITSELF, the only route a phone has: there is no SSH here,
 * and pty:spawnShell needs a taskId, so no client without a shell could reach the
 * installer before this. Resolves as soon as the installer is launched, NOT when it
 * finishes: the install stops the engine partway through (that is the whole point of
 * the restart fix), so the socket this reply came over is about to drop. Treat the
 * drop as success-in-progress and reconnect; the daemon comes back on the new dist.
 *
 * Live agents are unaffected: they belong to the PTY daemon, which the installer
 * never signals.
 *
 * Also deliberately not on AteamApi, for the same reason as the handshake: it is a
 * connection-level operation, not part of the board surface.
 */
export function requestBoxUpdate(rpc: RpcClient): Promise<BoxUpdateStarted> {
	return rpc.call(CH.systemUpdate) as Promise<BoxUpdateStarted>;
}

/**
 * A box's own Lead chat (v24), for a client holding one box. Off AteamApi like
 * the update call: it addresses the box, not an entity a multi-engine client
 * could route by id. Gate it on boxSupports("lead", info.protocolVersion).
 */
export function leadClient(rpc: RpcClient): LeadClient {
	const call = (method: string, ...args: unknown[]) => rpc.call(method, args);
	return {
		snapshot: (opts) =>
			(opts?.tail !== undefined
				? call(LEAD_CH.snapshot, { tail: opts.tail })
				: call(LEAD_CH.snapshot)) as Promise<LeadSnapshot>,
		older: (beforeId, limit) =>
			call(LEAD_CH.older, beforeId, limit) as Promise<{ items: LeadItem[]; more: boolean }>,
		send: async (text, files, id) =>
			void (await call(LEAD_CH.send, text, files ?? [], ...(id ? [id] : []))),
		attachBytes: (name, base64) => call(LEAD_CH.attachBytes, name, base64) as Promise<LeadFile>,
		interrupt: async () => void (await call(LEAD_CH.interrupt)),
		reset: async () => void (await call(LEAD_CH.reset)),
		reply: async (taskId, text) => void (await call(LEAD_CH.reply, taskId, text)),
		react: async (id, emoji) => void (await call(LEAD_CH.react, id, emoji)),
		answer: async (input) => void (await call(LEAD_CH.answer, input)),
		permission: async (id, answer) => void (await call(LEAD_CH.permission, id, answer)),
		setAuto: async (on) => void (await call(LEAD_CH.setAuto, on)),
		callActive: async (on, lease) =>
			void (await call(LEAD_CH.callActive, on, ...(lease ? [lease] : []))),
		callStart: (sdp, input) =>
			call(LEAD_CH.callStart, sdp, input) as Promise<{ sdp: string; sessionId: string }>,
		callJudge: (pieces, context, opts) =>
			call(LEAD_CH.callJudge, pieces, context, opts) as Promise<LeadCallVerdict[] | null>,
		callNudge: (task, reply) => call(LEAD_CH.callNudge, task, reply) as Promise<string>,
		dismissProposal: async (id) => void (await call(LEAD_CH.proposal, id, "dismissed")),
		proposalCreated: async (id, taskId) =>
			void (await call(LEAD_CH.proposal, id, "created", ...(taskId ? [taskId] : []))),
		onEvent: (cb) => rpc.on(LEAD_EVENT, (e) => cb(e as LeadEvent)),
	};
}

/**
 * The client-local slice of AteamApi — methods that touch the *client's* OS, not
 * the engine: the native folder/file dialogs, the clipboard image staging, and
 * webUtils' synchronous path-for-a-File. The host that owns the real device
 * (Electron main today) provides these; everything else flows over RPC.
 */
export interface NativeClientApi {
	pathForFile(file: File): string;
	pick(): Promise<string | null>;
	pickFiles(): Promise<string[]>;
	attachImages(terminalId: string, paths: string[] | null): Promise<AttachDelivery>;
	attachClipboardImage(terminalId: string): Promise<AttachDelivery>;
	deliverFiles(terminalId: string, paths: string[]): Promise<FileDelivery>;
	// Multi-window is a host-OS concern (an engine can't open the client's windows),
	// so the window surface is client-native too. A single-window client stubs these.
	openProject(projectId: string): Promise<void>;
	boundProjectId(): string | null;
	/** Resolve the in-app editor URL for a task — how a client REACHES the engine's
	 *  editor is transport knowledge only the client has. Optional: a client without
	 *  an editor surface omits it and AteamApi.editor.open rejects with guidance. */
	editorOpen?(taskId: string): Promise<{ url: string } | { needsInstall: true }>;
	/** Resolve a task's box browser URL, for the same reason as editorOpen. */
	browserView?(taskId: string, terminalId?: string): Promise<{ url: string }>;
	/** Pick a skill folder or SKILL.md. Optional: a client with no file dialog
	 *  omits it and skills.pick resolves null. */
	pickSkill?(): Promise<string | null>;
}

/** Build the full AteamApi over an RpcClient, delegating client-local bits to `native`. */
export function buildAteamApi(rpc: RpcClient, native: NativeClientApi): AteamApi {
	// Typed thin wrapper: rpc.call is Promise<unknown>; each method fixes its type.
	const call = <T>(method: string, args: unknown[] = []): Promise<T> =>
		rpc.call(method, args) as Promise<T>;

	return {
		projects: {
			pick: native.pick,
			register: (repoPath, opts) => call<ProjectDTO>(CH.projectsRegister, [repoPath, opts]),
			remoteUrl: (projectId) => call<string | null>(CH.projectsRemoteUrl, [projectId]),
			issues: (repository, refresh) =>
				call<GithubIssuesDTO>(CH.projectsIssues, [repository, refresh]),
			createIssue: (repository, input) =>
				call<GithubIssueDTO>(CH.projectsCreateIssue, [repository, input]),
			list: () => call<ProjectDTO[]>(CH.projectsList),
			remove: (id) => call<void>(CH.projectsRemove, [id]),
		},
		tasks: {
			createFromIssue: (input) =>
				call<{ task: TaskDTO; created: boolean }>(CH.tasksCreateFromIssue, [input]),
			list: (projectId) => call<TaskDTO[]>(CH.tasksList, [projectId]),
			create: (input) => call<TaskDTO>(CH.tasksCreate, [input]),
			remove: (input) => call<void>(CH.tasksRemove, [input]),
			setColumn: (id, column: KanbanColumn) => call<TaskDTO>(CH.tasksSetColumn, [id, column]),
			markRead: (id) => call<TaskDTO>(CH.tasksMarkRead, [id]),
			setWaiting: (id, wait) => call<TaskDTO>(CH.tasksSetWaiting, [id, wait]),
			answerQuestion: (input) => call<TaskDTO>(CH.tasksAnswerQuestion, [input]),
			clearProposal: (input) => call<TaskDTO>(CH.tasksClearProposal, [input]),
			runTerminalProposal: (input) =>
				call<{ task: TaskDTO; terminalId: string }>(CH.tasksRunTerminalProposal, [input]),
			dismissTerminalProposal: (input) =>
				call<TaskDTO>(CH.tasksDismissTerminalProposal, [input]),
			cleanupPreview: (projectId) => call<CleanupReport>(CH.tasksCleanupPreview, [projectId]),
			cleanupCandidates: (projectId) =>
				call<CleanupCandidate[]>(CH.tasksCleanupCandidates, [projectId]),
			cleanup: (projectId) => call<CleanupReport>(CH.tasksCleanup, [projectId]),
			listArchived: (projectId) => call<TaskDTO[]>(CH.tasksListArchived, [projectId]),
			setArchived: (id, archived) => call<TaskDTO>(CH.tasksSetArchived, [id, archived]),
			changeSteps: (taskId) => call<ChangeStepsDTO>(CH.tasksChangeSteps, [taskId]),
			pages: (taskId) => call<TaskPageDTO[]>(CH.tasksPages, [taskId]),
		},
		git: {
			commit: (taskId, message) => call<{ sha: string }>(CH.gitCommit, [taskId, message]),
			push: (taskId) => call<void>(CH.gitPush, [taskId]),
			update: (taskId) => call<UpdateResultDTO>(CH.gitUpdate, [taskId]),
			merge: (taskId, strategy: MergeStrategy) =>
				call<MergeEnqueueDTO>(CH.gitMerge, [taskId, strategy]),
			diff: (taskId) => call<DiffResultDTO>(CH.gitDiff, [taskId]),
			fileDiff: (taskId, file) => call<string>(CH.gitFileDiff, [taskId, file]),
			status: (taskId) => call<GitStatusSnapshot>(CH.gitStatus, [taskId]),
		},
		agents: {
			list: () => call<AgentDTO[]>(CH.agentsList),
			effort: (input) => call(CH.agentsEffort, [input]),
			install: (input) => call<InstallAgentDTO>(CH.agentsInstall, [input]),
		},
		accounts: {
			list: () => call<AccountsSnapshotDTO>(CH.accountsList),
			add: (input) => call<AddAccountResult>(CH.accountsAdd, [input]),
			relogin: (input) => call<ReloginAccountResult>(CH.accountsRelogin, [input]),
			rename: (input) => call<AgentAccountDTO>(CH.accountsRename, [input]),
			remove: (input) => call<void>(CH.accountsRemove, [input]),
			setDefault: (input) => call<AccountsSnapshotDTO>(CH.accountsSetDefault, [input]),
			refreshQuota: (input) => call<AccountsSnapshotDTO>(CH.accountsRefreshQuota, input ? [input] : []),
			onUpdated: (cb) => rpc.on("accountsUpdated", (p) => cb(p as AccountsSnapshotDTO)),
		},
		settings: {
			get: () => call<SettingsResult>(CH.settingsGet, []),
			update: (patch) => call<SettingsResult>(CH.settingsUpdate, [patch]),
		},
		credentials: {
			get: () => call<CredentialsResult>(CH.credentialsGet, []),
			update: (patch) => call<CredentialsResult>(CH.credentialsUpdate, [patch]),
		},
		githubAccess: {
			status: () => call<GithubAccessDTO>(CH.githubAccessStatus, []),
			connect: (token) => call<GithubAccessDTO>(CH.githubAccessConnect, [token]),
			check: (repos) => call<RepoAccessDTO[]>(CH.githubAccessCheck, [repos]),
		},
		editor: {
			open:
				native.editorOpen ??
				(() => Promise.reject(new Error("This client has no editor surface."))),
			install: (taskId) => call<void>(CH.editorInstall, [taskId]),
		},
		browser: {
			selectSession: (taskId, terminalId, target) =>
				call<void>(CH.browserSessionSelect, [taskId, terminalId, target]),
			view:
				native.browserView ??
				(() => Promise.reject(new Error("This client has no browser surface."))),
			install: (taskId) => call<void>(CH.browserInstall, [taskId]),
		},
		search: {
			sessions: (input) => call<SessionHitDTO[]>(CH.searchSessions, [input]),
		},
		skills: {
			list: (terminalId) => call<SkillDTO[]>(CH.skillsList, [terminalId]),
			link: (input) => call<SkillLinkResult>(CH.skillsLink, [input]),
			pick: native.pickSkill ?? (() => Promise.resolve(null)),
		},
		fs: {
			listDir: (path) => call<DirListingDTO>(CH.fsListDir, [path]),
		},
		loops: {
			list: () => call<LoopDTO[]>(CH.loopsList),
			setEnabled: (id, enabled) => call<LoopDTO[]>(CH.loopsSetEnabled, [id, enabled]),
			runNow: (id) => call<LoopDTO[]>(CH.loopsRunNow, [id]),
			templates: () => call<LoopTemplateDTO[]>(CH.loopsTemplates),
			create: (input: CreateLoopInput) => call<LoopDTO[]>(CH.loopsCreate, [input]),
			update: (input: UpdateLoopInput) => call<LoopDTO[]>(CH.loopsUpdate, [input]),
			remove: (id, opts) => call<LoopDTO[]>(CH.loopsDelete, opts ? [id, opts] : [id]),
			state: (id) => call<string | null>(CH.loopsState, [id]),
			onUpdated: (cb) => rpc.on("loopsUpdated", (p) => cb(p as LoopDTO[])),
		},
		pty: {
			spawnAgent: (input) => call(CH.ptySpawnAgent, [input]),
			spawnShell: (input) => call<{ terminalId: string }>(CH.ptySpawnShell, [input]),
			boxShell: () => call<{ terminalId: string }>(CH.ptyBoxShell, []),
			// Fire-and-forget in the API; over RPC each still gets a (tiny) ack frame.
			// shortcut: per-keystroke ptyWrite pays a round-trip ack. Fine over SSH
			// (bytes are tiny); add a one-way "notify" frame if it ever shows latency.
			write: (terminalId, data) => void call<void>(CH.ptyWrite, [terminalId, data]),
			resize: (terminalId, cols, rows) => void call<void>(CH.ptyResize, [terminalId, cols, rows]),
			kill: (terminalId) => void call<void>(CH.ptyKill, [terminalId]),
			snapshot: (terminalId) => call<PtySnapshot>(CH.ptySnapshot, [terminalId]),
			watch: async (terminalId) => {
				try {
					await call<void>(CH.ptyWatch, [terminalId]);
				} catch (err) {
					// A box before v47 has no such method and sends every terminal to
					// every client, so there is nothing to ask for: the output comes.
					// Matched loosely, as lead/tools.ts does: the reply may arrive wrapped.
					if (!/Unknown method/.test(err instanceof Error ? err.message : String(err))) throw err;
					return () => {};
				}
				let released = false;
				return () => {
					if (released) return;
					released = true;
					// Best effort: a socket that is gone has dropped its watches already.
					call<void>(CH.ptyUnwatch, [terminalId]).catch(() => {});
				};
			},
			listForTask: (taskId) => call<SessionDTO[]>(CH.ptyListForTask, [taskId]),
			listRestorable: (taskId) => call<SessionDTO[]>(CH.ptyListRestorable, [taskId]),
			restoreSession: (input) => call<{ terminalId: string }>(CH.ptyRestoreSession, [input]),
			onData: (cb) => rpc.on("ptyData", (p) => cb(p as PtyDataEvent)),
			onExit: (cb) => rpc.on("ptyExit", (p) => cb(p as PtyExitEvent)),
		},
		events: {
			onTaskUpdated: (cb) => rpc.on("taskUpdated", (p) => cb(p as TaskDTO)),
			onTaskRemoved: (cb) => rpc.on("taskRemoved", (p) => cb(p as string)),
		},
		window: {
			openProject: native.openProject,
			boundProjectId: native.boundProjectId,
		},
		utils: {
			pathForFile: native.pathForFile,
			pickFiles: native.pickFiles,
			attachImages: native.attachImages,
			attachClipboardImage: native.attachClipboardImage,
			deliverFiles: native.deliverFiles,
			writeImageBytes: (base64, ext) => call<string>(CH.utilWriteImageBytes, [base64, ext]),
		},
	};
}
