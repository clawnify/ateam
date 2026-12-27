// @ateam/server — the Ateam engine: git worktrees, agent PTYs, board state,
// hooks, loops, and the merge queue. Electron-free and transport-agnostic, so
// the desktop shell today and the SSH-reachable server later share one engine.
//
// Public API: build the engine, then a dispatcher over it. Each transport
// (Electron ipcMain today, JSON-RPC over SSH next) forwards the engine's events
// and adapts its own request channel to dispatcher.handle().

export {
	AccountManager,
	accountDirFor,
	accountEnvFor,
	accountsRootDir,
	allAccountDirs,
	prepareAccountHome,
	resolveLaunchAccountId,
	slugifyAccountLabel,
} from "./accounts";
export type { SpeechKind, SpeechVerdict } from "./call-gate";
export { judgeSpeech } from "./call-gate";
export {
	CALL_INSTRUCTIONS,
	CALL_MODEL,
	headlineOf,
	judgeCall,
	needWords,
	nudgeFor,
	nudgePrompt,
	seedInput,
	startCall,
} from "./lead/call";
export type { ConnectionDTO, ConnectionRecord, HostTransport, SshHost } from "./connections";
export {
	boxSleepsOf,
	boxSnapshotOf,
	boxWakeOf,
	endpointUrl,
	forgetConnection,
	listConnections,
	readSshHosts,
	recordConnection,
	resolveTransport,
	saveBoxSnapshot,
	sleepingAliases,
} from "./connections";
export { credentialsPath, openAiApiKey, openRouterApiKey } from "./credentials-file";
export type { DecisionModel } from "./decision-model";
export { currentDecisionModel } from "./decision-model";
export type { CallContext, Dispatcher } from "./dispatcher";
export { createDispatcher } from "./dispatcher";
export type { Engine, EngineOptions } from "./engine";
export { createEngine } from "./engine";
export type { GrammarJudgeIssue, GrammarVerdict } from "./grammar-jev";
export { judgeGrammar } from "./grammar-jev";
export { classifyTurn } from "./jev";
// The Lead chat's core: the desktop runs it over every engine it holds (a box's
// engine runs its own for the phone, cli.ts).
export { chatPreferences } from "./lead/settings";
export { sharedMainChat } from "./lead/shared-chat";
export { LEAD_IDLE_STOP_MS } from "./lead/engine-lead";
export { type Lead, type LeadDeps, type LeadPlace, startLead } from "./lead/index";
// Creating a box at a provider lives in @ateam/protocol, which Ateam Go shares.
export type {
	BoxProvider,
	CreatedServer,
	CreateServerInput,
	ProviderOptions,
} from "@ateam/protocol";
export {
	buildCloudInit,
	HETZNER_LOCATIONS,
	HETZNER_SIZES,
	hetznerProvider,
} from "@ateam/protocol";
// Links between machines: a box holds them (cli.ts), and the desktop holds its
// own to the boxes it reaches, so the Mac's tasks join them (v40).
export { BoxLinks, macLinkId, SECRET_NAME } from "./links";
export { childShellEnv } from "./login-env";
export { redactSecrets } from "./secrets";
export type { ServerTransport } from "./rpc";
export { LinkLimiter, serveRpc } from "./rpc";
export type { Services } from "./services";
export {
	DEFAULT_SETTINGS,
	crossBoxChoice,
	readSettings,
	SETTINGS_VERSION,
	settingsPath,
	updateSettings,
} from "./settings-file";
export { askConfiguredTextModel } from "./text-model";
export { socketClientTransport, socketServerTransport } from "./transport/socket";
export type { SshClient, SshExecOptions, SshExecResult, SshOptions } from "./transport/ssh";
export {
	describeSshFailure,
	firstContactFlags,
	installerFailure,
	sshClientTransport,
	sshExec,
} from "./transport/ssh";
export { streamClientTransport, streamServerTransport } from "./transport/stream";
export { wsServerTransport } from "./transport/ws";
