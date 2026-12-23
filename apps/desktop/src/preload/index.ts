import "./task-pins";
import {
	type AccountsSnapshotDTO,
	type AteamApi,
	type AteamLead,
	CH,
	type KanbanColumn,
	LEAD_CH,
	LEAD_ROLE,
	type LeadEvent,
	type LeadHome,
	type LoopDTO,
	type MergeStrategy,
	type PtyDataEvent,
	type PtyExitEvent,
	type TaskDTO,
} from "@ateam/protocol";
import { contextBridge, ipcRenderer, webUtils } from "electron";
import {
	type AteamHost,
	type ConnectProgressEvent,
	type CreateProgressEvent,
	HOST_CH,
	type HostStatus,
	type InstallLogEvent,
	type MacPermissionNotice,
} from "../shared/host";
import { type AteamTheme, THEME_CH, themeOrDefault } from "../shared/theme";

// A notification can open a new window before React subscribes. Keep the
// latest destination until the dashboard is ready to take it.
let pendingOpenTask: TaskDTO | undefined;
const openTaskListeners = new Set<(task: TaskDTO) => void>();
ipcRenderer.on(CH.evtOpenTask, (_event, task: TaskDTO) => {
	if (!openTaskListeners.size) pendingOpenTask = task;
	for (const listen of openTaskListeners) listen(task);
});

const api: AteamApi = {
	projects: {
		issues: (repository, refresh) => ipcRenderer.invoke(CH.projectsIssues, repository, refresh),
		createIssue: (repository, input) =>
			ipcRenderer.invoke(CH.projectsCreateIssue, repository, input),
		pick: () => ipcRenderer.invoke(CH.projectsPick),
		register: (repoPath, opts) => ipcRenderer.invoke(CH.projectsRegister, repoPath, opts),
		remoteUrl: (projectId) => ipcRenderer.invoke(CH.projectsRemoteUrl, projectId),
		list: () => ipcRenderer.invoke(CH.projectsList),
		remove: (id) => ipcRenderer.invoke(CH.projectsRemove, id),
	},
	tasks: {
		pages: (taskId) => ipcRenderer.invoke(CH.tasksPages, taskId),
		createFromIssue: (input) => ipcRenderer.invoke(CH.tasksCreateFromIssue, input),
		list: (projectId) => ipcRenderer.invoke(CH.tasksList, projectId),
		create: (input) => ipcRenderer.invoke(CH.tasksCreate, input),
		remove: (input) => ipcRenderer.invoke(CH.tasksRemove, input),
		setColumn: (id, column: KanbanColumn) => ipcRenderer.invoke(CH.tasksSetColumn, id, column),
		markRead: (id) => ipcRenderer.invoke(CH.tasksMarkRead, id),
		setWaiting: (id, wait) => ipcRenderer.invoke(CH.tasksSetWaiting, id, wait),
		answerQuestion: (input) => ipcRenderer.invoke(CH.tasksAnswerQuestion, input),
		clearProposal: (input) => ipcRenderer.invoke(CH.tasksClearProposal, input),
		runTerminalProposal: (input) => ipcRenderer.invoke(CH.tasksRunTerminalProposal, input),
		dismissTerminalProposal: (input) =>
			ipcRenderer.invoke(CH.tasksDismissTerminalProposal, input),
		cleanupPreview: (projectId) => ipcRenderer.invoke(CH.tasksCleanupPreview, projectId),
		cleanup: (projectId) => ipcRenderer.invoke(CH.tasksCleanup, projectId),
		cleanupCandidates: (projectId) => ipcRenderer.invoke(CH.tasksCleanupCandidates, projectId),
		listArchived: (projectId) => ipcRenderer.invoke(CH.tasksListArchived, projectId),
		setArchived: (id, archived) => ipcRenderer.invoke(CH.tasksSetArchived, id, archived),
		changeSteps: (taskId) => ipcRenderer.invoke(CH.tasksChangeSteps, taskId),
	},
	git: {
		commit: (taskId, message) => ipcRenderer.invoke(CH.gitCommit, taskId, message),
		push: (taskId) => ipcRenderer.invoke(CH.gitPush, taskId),
		update: (taskId) => ipcRenderer.invoke(CH.gitUpdate, taskId),
		merge: (taskId, strategy: MergeStrategy) => ipcRenderer.invoke(CH.gitMerge, taskId, strategy),
		diff: (taskId) => ipcRenderer.invoke(CH.gitDiff, taskId),
		fileDiff: (taskId, file) => ipcRenderer.invoke(CH.gitFileDiff, taskId, file),
		status: (taskId) => ipcRenderer.invoke(CH.gitStatus, taskId),
	},
	agents: {
		list: () => ipcRenderer.invoke(CH.agentsList),
		effort: (input) => ipcRenderer.invoke(CH.agentsEffort, input),
		install: (input) => ipcRenderer.invoke(CH.agentsInstall, input),
	},
	accounts: {
		list: () => ipcRenderer.invoke(CH.accountsList),
		add: (input) => ipcRenderer.invoke(CH.accountsAdd, input),
		relogin: (input) => ipcRenderer.invoke(CH.accountsRelogin, input),
		rename: (input) => ipcRenderer.invoke(CH.accountsRename, input),
		remove: (input) => ipcRenderer.invoke(CH.accountsRemove, input),
		setDefault: (input) => ipcRenderer.invoke(CH.accountsSetDefault, input),
		refreshQuota: (input) => ipcRenderer.invoke(CH.accountsRefreshQuota, input),
		onUpdated: (cb: (snapshot: AccountsSnapshotDTO) => void) => {
			const handler = (_: unknown, snapshot: AccountsSnapshotDTO) => cb(snapshot);
			ipcRenderer.on(CH.evtAccountsUpdated, handler);
			return () => ipcRenderer.off(CH.evtAccountsUpdated, handler);
		},
	},
	settings: {
		get: () => ipcRenderer.invoke(CH.settingsGet),
		update: (patch) => ipcRenderer.invoke(CH.settingsUpdate, patch),
	},
	credentials: {
		get: () => ipcRenderer.invoke(CH.credentialsGet),
		update: (patch) => ipcRenderer.invoke(CH.credentialsUpdate, patch),
	},
	// The engine the aggregate routes to. Box UIs use window.ateamHost's per-alias
	// githubAccess/connectGithub/checkGithub instead, which name their box.
	githubAccess: {
		status: () => ipcRenderer.invoke(CH.githubAccessStatus),
		connect: (token) => ipcRenderer.invoke(CH.githubAccessConnect, token),
		check: (repos) => ipcRenderer.invoke(CH.githubAccessCheck, repos ?? null),
	},
	editor: {
		open: (taskId) => ipcRenderer.invoke(CH.editorOpenUrl, taskId),
		install: (taskId) => ipcRenderer.invoke(CH.editorInstall, taskId),
	},
	browser: {
		selectSession: (taskId, terminalId, target) =>
			ipcRenderer.invoke(CH.browserSessionSelect, taskId, terminalId, target),
		view: (taskId, terminalId) => ipcRenderer.invoke(CH.browserViewUrl, taskId, terminalId),
		install: (taskId) => ipcRenderer.invoke(CH.browserInstall, taskId),
	},
	search: {
		sessions: (input) => ipcRenderer.invoke(CH.searchSessions, input),
	},
	skills: {
		list: (terminalId) => ipcRenderer.invoke(CH.skillsList, terminalId),
		link: (input) => ipcRenderer.invoke(CH.skillsLink, input),
		pick: () => ipcRenderer.invoke(CH.skillsPick),
	},
	fs: {
		listDir: (path) => ipcRenderer.invoke(CH.fsListDir, path),
	},
	loops: {
		list: () => ipcRenderer.invoke(CH.loopsList),
		setEnabled: (id, enabled) => ipcRenderer.invoke(CH.loopsSetEnabled, id, enabled),
		runNow: (id) => ipcRenderer.invoke(CH.loopsRunNow, id),
		templates: () => ipcRenderer.invoke(CH.loopsTemplates),
		create: (input) => ipcRenderer.invoke(CH.loopsCreate, input),
		update: (input) => ipcRenderer.invoke(CH.loopsUpdate, input),
		remove: (id, opts) => ipcRenderer.invoke(CH.loopsDelete, id, opts),
		state: (id) => ipcRenderer.invoke(CH.loopsState, id),
		onUpdated: (cb: (loops: LoopDTO[]) => void) => {
			const handler = (_: unknown, loops: LoopDTO[]) => cb(loops);
			ipcRenderer.on(CH.evtLoopsUpdated, handler);
			return () => ipcRenderer.off(CH.evtLoopsUpdated, handler);
		},
	},
	pty: {
		spawnAgent: (input) => ipcRenderer.invoke(CH.ptySpawnAgent, input),
		spawnShell: (input) => ipcRenderer.invoke(CH.ptySpawnShell, input),
		boxShell: () => ipcRenderer.invoke(CH.ptyBoxShell),
		write: (terminalId, data) => ipcRenderer.send(CH.ptyWrite, terminalId, data),
		resize: (terminalId, cols, rows) => ipcRenderer.send(CH.ptyResize, terminalId, cols, rows),
		kill: (terminalId) => ipcRenderer.invoke(CH.ptyKill, terminalId),
		snapshot: (terminalId) => ipcRenderer.invoke(CH.ptySnapshot, terminalId),
		// The desktop's connections are never scoped (v47): every terminal's output
		// reaches it, which its panes and Mission Control already take.
		watch: async () => () => {},
		listForTask: (taskId) => ipcRenderer.invoke(CH.ptyListForTask, taskId),
		listRestorable: (taskId) => ipcRenderer.invoke(CH.ptyListRestorable, taskId),
		restoreSession: (input) => ipcRenderer.invoke(CH.ptyRestoreSession, input),
		onData: (cb: (e: PtyDataEvent) => void) => {
			const handler = (_: unknown, e: PtyDataEvent) => cb(e);
			ipcRenderer.on(CH.evtPtyData, handler);
			return () => ipcRenderer.off(CH.evtPtyData, handler);
		},
		onExit: (cb: (e: PtyExitEvent) => void) => {
			const handler = (_: unknown, e: PtyExitEvent) => cb(e);
			ipcRenderer.on(CH.evtPtyExit, handler);
			return () => ipcRenderer.off(CH.evtPtyExit, handler);
		},
	},
	utils: {
		pathForFile: (file) => webUtils.getPathForFile(file),
		pickFiles: () => ipcRenderer.invoke(CH.utilPickFiles),
		attachImages: (terminalId, paths) => ipcRenderer.invoke(CH.utilAttachImages, terminalId, paths),
		attachClipboardImage: (terminalId) =>
			ipcRenderer.invoke(CH.utilAttachClipboardImage, terminalId),
		deliverFiles: (terminalId, paths) => ipcRenderer.invoke(CH.utilDeliverFiles, terminalId, paths),
		writeImageBytes: (base64, ext) => ipcRenderer.invoke(CH.utilWriteImageBytes, base64, ext),
		openInEditor: (worktreePath, alias) =>
			ipcRenderer.invoke(CH.utilOpenInEditor, worktreePath, alias),
		openBrowser: (alias) => ipcRenderer.invoke(CH.utilOpenBrowser, alias),
	},
	events: {
		onTaskUpdated: (cb: (task: TaskDTO) => void) => {
			const handler = (_: unknown, task: TaskDTO) => cb(task);
			ipcRenderer.on(CH.evtTaskUpdated, handler);
			return () => ipcRenderer.off(CH.evtTaskUpdated, handler);
		},
		onOpenSettings: (cb: () => void) => {
			const handler = () => cb();
			ipcRenderer.on(CH.evtOpenSettings, handler);
			return () => ipcRenderer.off(CH.evtOpenSettings, handler);
		},
		onOpenTask: (cb: (task: TaskDTO) => void) => {
			openTaskListeners.add(cb);
			if (pendingOpenTask) {
				const task = pendingOpenTask;
				pendingOpenTask = undefined;
				cb(task);
			}
			return () => {
				openTaskListeners.delete(cb);
			};
		},
		onTaskRemoved: (cb: (taskId: string) => void) => {
			const handler = (_: unknown, taskId: string) => cb(taskId);
			ipcRenderer.on(CH.evtTaskRemoved, handler);
			return () => ipcRenderer.off(CH.evtTaskRemoved, handler);
		},
	},
	window: {
		openProject: (projectId) => ipcRenderer.invoke(CH.windowOpenProject, projectId),
		// The main process stamps ?projectId=<id> onto a detached window's URL. The
		// preload runs in the renderer world, so `location` exists at runtime; this
		// project is node-typed (no DOM lib), so reach it through globalThis.
		boundProjectId: () =>
			new URLSearchParams(
				(globalThis as { location?: { search: string } }).location?.search ?? "",
			).get("projectId"),
	},
};

contextBridge.exposeInMainWorld("ateam", api);

// The connection-control surface (which engine drives the app) — separate from
// window.ateam (the engine itself). See apps/desktop/src/shared/host.ts.
const host: AteamHost = {
	list: () => ipcRenderer.invoke(HOST_CH.list),
	connect: (alias, opts) => ipcRenderer.invoke(HOST_CH.connect, alias, opts),
	disconnect: (alias) => ipcRenderer.invoke(HOST_CH.disconnect, alias),
	forget: (alias) => ipcRenderer.invoke(HOST_CH.forget, alias),
	connected: () => ipcRenderer.invoke(HOST_CH.connected),
	origins: () => ipcRenderer.invoke(HOST_CH.origins),
	failures: () => ipcRenderer.invoke(HOST_CH.failures),
	canUpdateBoxes: () => ipcRenderer.invoke(HOST_CH.canUpdateBoxes),
	appRelease: () => ipcRenderer.invoke(HOST_CH.appRelease),
	boxGithub: () => ipcRenderer.invoke(HOST_CH.boxGithub),
	pairingStatus: (alias) => ipcRenderer.invoke(HOST_CH.pairingStatus, alias),
	pairingInvite: (alias) => ipcRenderer.invoke(HOST_CH.pairingInvite, alias),
	pairingRevoke: (alias, id) => ipcRenderer.invoke(HOST_CH.pairingRevoke, alias, id),
	pairingLock: (alias) => ipcRenderer.invoke(HOST_CH.pairingLock, alias),
	phonePairing: (aliases) => ipcRenderer.invoke(HOST_CH.phonePairing, aliases),
	sharedBrowserSet: (worker, owner, access) =>
		ipcRenderer.invoke(HOST_CH.sharedBrowserSet, worker, owner, access),
	sharedBrowserRevoke: (owner, device) =>
		ipcRenderer.invoke(HOST_CH.sharedBrowserRevoke, owner, device),
	crossBoxStatus: () => ipcRenderer.invoke(HOST_CH.crossBoxStatus),
	crossBoxSet: (on) => ipcRenderer.invoke(HOST_CH.crossBoxSet, on),
	macBrowserSelect: (box, on) => ipcRenderer.invoke(HOST_CH.macBrowserSelect, box, on),
	macBrowserSessions: () => ipcRenderer.invoke(HOST_CH.macBrowserSessions),
	macBrowserDecide: (id, allow) => ipcRenderer.invoke(HOST_CH.macBrowserDecide, id, allow),
	onMacBrowserSessions: (cb) => {
		const changed = () => cb();
		ipcRenderer.on(HOST_CH.evtMacBrowserSessions, changed);
		return () => ipcRenderer.off(HOST_CH.evtMacBrowserSessions, changed);
	},
	macLinkStatus: () => ipcRenderer.invoke(HOST_CH.macLinkStatus),
	macLinkSet: (on) => ipcRenderer.invoke(HOST_CH.macLinkSet, on),
	boxSecretsGet: () => ipcRenderer.invoke(HOST_CH.boxSecretsGet),
	boxSecretsSet: (value) => ipcRenderer.invoke(HOST_CH.boxSecretsSet, value),
	linkedSet: (member, linked) => ipcRenderer.invoke(HOST_CH.linkedSet, member, linked),
	provision: (alias, input) => ipcRenderer.invoke(HOST_CH.provision, alias, input),
	install: (dest, opts) => ipcRenderer.invoke(HOST_CH.install, dest, opts),
	createBox: (spec) => ipcRenderer.invoke(HOST_CH.createBox, spec),
	installAgent: (alias, agentId) => ipcRenderer.invoke(HOST_CH.installAgent, alias, agentId),
	boxReadiness: (alias) => ipcRenderer.invoke(HOST_CH.boxReadiness, alias),
	updateBox: (alias) => ipcRenderer.invoke(HOST_CH.updateBox, alias),
	phoneAccess: (alias) => ipcRenderer.invoke(HOST_CH.phoneAccess, alias),
	setBoxAlwaysOn: (alias, on) => ipcRenderer.invoke(HOST_CH.boxAlwaysOn, alias, on),
	dotfilesStatus: (alias) => ipcRenderer.invoke(HOST_CH.dotfilesStatus, alias),
	prepareDotfiles: (alias, config) => ipcRenderer.invoke(HOST_CH.prepareDotfiles, alias, config),
	applyDotfiles: (alias, id) => ipcRenderer.invoke(HOST_CH.applyDotfiles, alias, id),
	proxyStatus: (alias) => ipcRenderer.invoke(HOST_CH.proxyStatus, alias),
	updateProxy: (alias, patch) => ipcRenderer.invoke(HOST_CH.updateProxy, alias, patch),
	checkProxy: (alias) => ipcRenderer.invoke(HOST_CH.checkProxy, alias),
	githubAccess: (alias) => ipcRenderer.invoke(HOST_CH.githubAccess, alias),
	connectGithub: (alias, token) => ipcRenderer.invoke(HOST_CH.connectGithub, alias, token),
	checkGithub: (alias, repos) => ipcRenderer.invoke(HOST_CH.checkGithub, alias, repos),
	accountsList: (alias) => ipcRenderer.invoke(HOST_CH.accountsList, alias),
	accountsAdd: (alias, input) => ipcRenderer.invoke(HOST_CH.accountsAdd, alias, input),
	accountsRelogin: (alias, input) => ipcRenderer.invoke(HOST_CH.accountsRelogin, alias, input),
	accountsRename: (alias, input) => ipcRenderer.invoke(HOST_CH.accountsRename, alias, input),
	accountsRemove: (alias, input) => ipcRenderer.invoke(HOST_CH.accountsRemove, alias, input),
	accountsSetDefault: (alias, input) =>
		ipcRenderer.invoke(HOST_CH.accountsSetDefault, alias, input),
	accountsRefreshQuota: (alias, input) =>
		ipcRenderer.invoke(HOST_CH.accountsRefreshQuota, alias, input),
	onAccountsChanged: (cb) => {
		const handler = (_: unknown, e: { alias: string | null; snapshot: AccountsSnapshotDTO }) =>
			cb(e);
		ipcRenderer.on(HOST_CH.evtAccountsChanged, handler);
		return () => ipcRenderer.off(HOST_CH.evtAccountsChanged, handler);
	},
	openGithub: (url) => ipcRenderer.invoke(HOST_CH.openGithub, url),
	openConsole: (url) => ipcRenderer.invoke(HOST_CH.openConsole, url),
	secretsStatus: () => ipcRenderer.invoke(HOST_CH.secretsStatus),
	saveSecrets: (patch) => ipcRenderer.invoke(HOST_CH.saveSecrets, patch),
	providerOptions: (token) => ipcRenderer.invoke(HOST_CH.providerOptions, token),
	wakeStatus: () => ipcRenderer.invoke(HOST_CH.wakeStatus),
	saveWakeAccount: (providerId, values) =>
		ipcRenderer.invoke(HOST_CH.saveWakeAccount, providerId, values),
	judgeGrammar: (draft, issues) => ipcRenderer.invoke(HOST_CH.judgeGrammar, draft, issues),
	onConnectionsChanged: (cb: (connected: HostStatus[]) => void) => {
		const handler = (_: unknown, connected: HostStatus[]) => cb(connected);
		ipcRenderer.on(HOST_CH.evtConnectionsChanged, handler);
		return () => ipcRenderer.off(HOST_CH.evtConnectionsChanged, handler);
	},
	onGithubChanged: (cb: () => void) => {
		const handler = () => cb();
		ipcRenderer.on(HOST_CH.evtGithubChanged, handler);
		return () => ipcRenderer.off(HOST_CH.evtGithubChanged, handler);
	},
	onInstallLog: (cb: (e: InstallLogEvent) => void) => {
		const handler = (_: unknown, e: InstallLogEvent) => cb(e);
		ipcRenderer.on(HOST_CH.evtInstallLog, handler);
		return () => ipcRenderer.off(HOST_CH.evtInstallLog, handler);
	},
	onCreateProgress: (cb: (e: CreateProgressEvent) => void) => {
		const handler = (_: unknown, e: CreateProgressEvent) => cb(e);
		ipcRenderer.on(HOST_CH.evtCreateProgress, handler);
		return () => ipcRenderer.off(HOST_CH.evtCreateProgress, handler);
	},
	onConnectProgress: (cb: (e: ConnectProgressEvent) => void) => {
		const handler = (_: unknown, e: ConnectProgressEvent) => cb(e);
		ipcRenderer.on(HOST_CH.evtConnectProgress, handler);
		return () => ipcRenderer.off(HOST_CH.evtConnectProgress, handler);
	},
	onMacPermissionPrompt: (cb: (notice: MacPermissionNotice) => void) => {
		const handler = (_: unknown, notice: MacPermissionNotice) => cb(notice);
		ipcRenderer.on(HOST_CH.evtMacPermissionPrompt, handler);
		return () => ipcRenderer.off(HOST_CH.evtMacPermissionPrompt, handler);
	},
	openMacPermissionTask: (taskId: string) =>
		ipcRenderer.invoke(HOST_CH.macPermissionOpenTask, taskId),
};

contextBridge.exposeInMainWorld("ateamHost", host);

const lead: AteamLead = {
	settings: (machine) => ipcRenderer.invoke(LEAD_CH.settings, machine),
	updateSettings: (machine, patch) => ipcRenderer.invoke(LEAD_CH.updateSettings, machine, patch),
	snapshot: (opts) => ipcRenderer.invoke(LEAD_CH.snapshot, opts),
	older: (beforeId, limit) => ipcRenderer.invoke(LEAD_CH.older, beforeId, limit),
	mainHistory: (id, request) => ipcRenderer.invoke(LEAD_ROLE.mainChat, id, request),
	send: (text, files, expectedBox, id) =>
		ipcRenderer.invoke(LEAD_CH.send, text, files, expectedBox, id),
	attach: (paths, expected) => ipcRenderer.invoke(LEAD_CH.attach, paths, expected),
	attachBytes: (name, data, expected) =>
		ipcRenderer.invoke(LEAD_CH.attachBytes, name, data, expected),
	thumb: (path) => ipcRenderer.invoke(LEAD_CH.thumb, path),
	interrupt: () => ipcRenderer.invoke(LEAD_CH.interrupt),
	reset: (expected) => ipcRenderer.invoke(LEAD_CH.reset, expected),
	reply: (taskId, text) => ipcRenderer.invoke(LEAD_CH.reply, taskId, text),
	react: (id, emoji) => ipcRenderer.invoke(LEAD_CH.react, id, emoji),
	answer: (input) => ipcRenderer.invoke(LEAD_CH.answer, input),
	permission: (id, answer) => ipcRenderer.invoke(LEAD_CH.permission, id, answer),
	setAuto: (on) => ipcRenderer.invoke(LEAD_CH.setAuto, on),
	proposal: (id, outcome, taskId, source) =>
		ipcRenderer.invoke(LEAD_CH.proposal, id, outcome, taskId, source),
	onEvent: (cb: (e: LeadEvent) => void) => {
		const handler = (_: unknown, e: LeadEvent) => cb(e);
		ipcRenderer.on(LEAD_CH.evtEvent, handler);
		return () => ipcRenderer.off(LEAD_CH.evtEvent, handler);
	},
	home: () => ipcRenderer.invoke(LEAD_CH.home),
	setHome: (box) => ipcRenderer.invoke(LEAD_CH.setHome, box),
	setFallback: (box) => ipcRenderer.invoke(LEAD_CH.setFallback, box),
	control: (pairId, target) => ipcRenderer.invoke(LEAD_ROLE.control, pairId, target),
	onHome: (cb: (home: LeadHome) => void) => {
		const handler = (_: unknown, home: LeadHome) => cb(home);
		ipcRenderer.on(LEAD_CH.evtHome, handler);
		return () => ipcRenderer.off(LEAD_CH.evtHome, handler);
	},
	callStart: (sdp, input) => ipcRenderer.invoke(LEAD_CH.callStart, sdp, input),
	callJudge: (pieces, context, opts) =>
		ipcRenderer.invoke(LEAD_CH.callJudge, pieces, context, opts),
	callActive: (on, lease) => ipcRenderer.invoke(LEAD_CH.callActive, on, lease),
	callNudge: (task, reply) => ipcRenderer.invoke(LEAD_CH.callNudge, task, reply),
};
contextBridge.exposeInMainWorld("ateamLead", lead);

// The theme (shared/theme.ts): read synchronously so the renderer can set it
// before React's first paint, on every load and reload of the window.
const theme: AteamTheme = {
	saved: () => themeOrDefault(ipcRenderer.sendSync(THEME_CH.get)),
	set: (id) => ipcRenderer.invoke(THEME_CH.set, id),
	firstRun: () => ipcRenderer.invoke(THEME_CH.firstRun),
	onChange: (cb) => {
		const handler = (_: unknown, id: unknown) => cb(themeOrDefault(id));
		ipcRenderer.on(THEME_CH.evtChanged, handler);
		return () => ipcRenderer.off(THEME_CH.evtChanged, handler);
	},
};
contextBridge.exposeInMainWorld("ateamTheme", theme);
