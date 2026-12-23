// The connection controller: which engines drive the app. Owns the always-alive
// local engine and holds any connected boxes CONCURRENTLY — one board unions their
// tasks, each task's "environment" being the engine that owns it. Every call is
// routed to the owning engine by createAggregate (main/aggregate.ts); every held
// engine's push-events are forwarded to the renderer. Connecting to a box opens a
// transport — the `attach` relay over OpenSSH, or a WebSocket to its Tailscale
// listener — handshakes (gating the protocol version), and ADDS it: connecting
// never drops the others.

import { hostname } from "node:os";
import { join } from "node:path";
import { getAgent } from "@ateam/agents";
import {
	type AccountsSnapshotDTO,
	type AddAccountInput,
	type AddAccountResult,
	type AgentAccountDTO,
	type Aggregate,
	asSnapshot,
	type BoxUpdateStarted,
	type BrowserViewDTO,
	beginStep,
	boxSupports,
	browserViewUrl,
	CH,
	type ClientTransport,
	type ConnectStep,
	type CredentialsPatch,
	type CredentialsResult,
	createAggregate,
	createRpcClient,
	DEFAULT_EDITOR_PORT,
	type DotfilesConfig,
	type DotfilesPlan,
	type DotfilesStatus,
	type EditorEndpointDTO,
	type EditorOpenResult,
	type EngineSettings,
	FEATURE_MIN_VERSION,
	failActive,
	filled,
	type GithubAccessDTO,
	INSTALL_SH_URL,
	LEARN_FROM,
	NEEDS_PAIRING,
	type PairingGrantDTO,
	type PairingInviteDTO,
	type PairingStatusDTO,
	PROTOCOL_VERSION,
	type ProjectDTO,
	type ProxyCheck,
	type ProxyPatch,
	type ProxyStatus,
	providerById,
	type RefreshQuotaInput,
	type ReloginAccountInput,
	type ReloginAccountResult,
	type RemoveAccountInput,
	type RenameAccountInput,
	type RepoAccessDTO,
	type RpcClient,
	reconnectDelay,
	relabelActive,
	reportedWake,
	type ServerEndTransport,
	type SetDefaultAccountInput,
	type SettingsResult,
	type SystemInfo,
	serverHandshake,
	splitClientTransport,
	takeSnapshot,
	tolerantRpc,
	type WakeAdapter,
	WOKEN_CONNECT_MS,
	WOKEN_RETRY_GAP_MS,
	waitingLabel,
	wakeAdapter,
	withTimeout,
	wsClientTransport,
} from "@ateam/protocol";
import {
	judgeGrammar as askJevAboutGrammar,
	boxSleepsOf,
	boxSnapshotOf,
	boxWakeOf,
	buildCloudInit,
	currentDecisionModel,
	describeSshFailure,
	type Engine,
	endpointUrl,
	firstContactFlags,
	forgetConnection,
	type HostTransport,
	hetznerProvider,
	installerFailure,
	listConnections,
	openAiApiKey,
	openRouterApiKey,
	readSettings,
	recordConnection,
	resolveTransport,
	saveBoxSnapshot,
	sleepingAliases,
	sshClientTransport,
	sshExec,
} from "@ateam/server";
import { app, ipcMain, shell } from "electron";
import WebSocket from "ws";
import {
	type BoxReadiness,
	type BoxUpdateResult,
	type ConnectOptions,
	type ConnectProgressEvent,
	type CreateBoxSpec,
	type CreateProgressEvent,
	type GrammarJudgeIssue,
	HOST_CH,
	type HostConnection,
	type HostStatus,
	type InstallAgentResult,
	type InstallLogEvent,
	type PhonePairing,
	type PhonePairingBox,
	type ProviderOptions,
	type SecretsStatus,
	TAILSCALE_LOGIN_URL,
	type WakeStatus,
} from "../shared/host";
import {
	type Backend,
	type BackendEvent,
	localBackend,
	type Router,
	remoteBackend,
} from "./backend";
import {
	createSecretStore,
	generateBoxKey,
	waitForSsh,
	waitForTailscale,
	writeSshConfigEntry,
} from "./box-setup";
import { boxForwardFlags, browserLocalPort, editorLocalPort } from "./box-tunnel";
import { friendlyBoxName, linkUrlOf, pairLinkOf, phonePairLinkOf } from "./cross-box-plan";
import { offlineBackend } from "./offline";

// The one pre-quoted remote command (ssh space-joins remote args, so `bash -lc`
// must arrive as a single element): a login shell (agent-CLI PATH) execing the
// attach relay. Proven live against the Hetzner box.
const REMOTE_ATTACH = "bash -lc 'exec ateam attach --stdio'";
// The canonical box installer, reused verbatim (single source of truth for how a
// box is set up — the same script the docs tell users to curl by hand).
const INSTALL_URL = INSTALL_SH_URL;
// Default WebSocket port baked into a provisioned box's Tailscale listener (matches
// the picker's placeholder). The listener only exists if the box is on Tailscale.
const WS_DEFAULT_PORT = 8787;

// Probe a box's task-readiness (base64'd over SSH to dodge quoting) and self-heal the
// git identity: once the box is signed into GitHub, derive name+email from the account
// — `gh auth login` authenticates but does NOT set the commit identity. `\\(` becomes
// `\(` in the string so jq gets its interpolation syntax.
const READINESS_PROBE = `GH=$(command -v gh || DISABLE_AUTO_UPDATE=true bash -ilc 'p=$(command -v gh 2>/dev/null) && printf "\\n__ATEAM_BIN__%s\\n" "$p"' </dev/null 2>/dev/null | sed -n 's/^__ATEAM_BIN__//p' | tail -n 1 || true)
SIGNED=0; LOGIN=""
if [ -n "$GH" ] && "$GH" auth status >/dev/null 2>&1; then
	SIGNED=1
	LOGIN=$("$GH" api user -q .login 2>/dev/null || true)
	if [ -z "$(git config --global user.name || true)" ] || [ -z "$(git config --global user.email || true)" ] ||
		[ "$(git config --global user.email || true)" = noreply@sprites.dev ]; then
		N=$("$GH" api user -q '.name // .login' 2>/dev/null || true)
		E=$("$GH" api user -q '"\\(.id)+\\(.login)@users.noreply.github.com"' 2>/dev/null || true)
		[ -n "$N" ] && git config --global user.name "$N"
		[ -n "$E" ] && git config --global user.email "$E"
	fi
fi
echo "gh_installed=$([ -n "$GH" ] && echo 1 || echo 0)"
echo "gh_signed_in=$SIGNED"
echo "gh_login=$LOGIN"
echo "git_name=$(git config --global user.name || true)"
echo "git_email=$(git config --global user.email || true)"
echo "ts_key_expiry=$(tailscale status --json --peers=false 2>/dev/null | sed -n 's/.*"KeyExpiry": *"\\([^"]*\\)".*/\\1/p' | head -1)"`;
// Cap a connect: ssh can hang on an auth prompt or an unreachable host with no
// error, and the UI must not wait forever. A live daemon replies in well under this.
const CONNECT_TIMEOUT_MS = 20_000;
// A WebSocket over Tailscale goes HALF-OPEN on NAT/WireGuard idle timeout (and on
// laptop sleep) with no close event — and createRpcClient has no per-call timeout,
// because it relies on onClose to reject in-flight calls. Without a health probe
// the board would simply stop responding, silently and forever. So: ping, and treat
// a failed ping as the close the socket never sent. 15s is well under the ~25s
// typical NAT/WireGuard mapping timeout; the same interval the phone settled on.
// SSH needs none of this — a dead ssh child exits and closes the pipe for real.
const WS_PING_INTERVAL_MS = 15_000;
const WS_PING_TIMEOUT_MS = 10_000;
// Shorter than MERGE_TIMEOUT_MS (10s) so half-open sockets caught on wake swap
// to their offline stand-in before a merged projects:list read times out.
const WS_RESUME_PING_TIMEOUT_MS = 5_000;
// A held box's board is re-read this long after its first change, so a burst of
// updates costs one read and what is kept for its sleep is at most this stale.
const SNAPSHOT_DELAY_MS = 10_000;
// The events that change what a box's board shows.
const BOARD_EVENTS: BackendEvent[] = ["taskUpdated", "taskRemoved", "loopsUpdated"];

/** The push-events forwarded from every held backend to every window. */
const FORWARDED: { event: BackendEvent; channel: string }[] = [
	{ event: "taskUpdated", channel: CH.evtTaskUpdated },
	{ event: "taskRemoved", channel: CH.evtTaskRemoved },
	{ event: "loopsUpdated", channel: CH.evtLoopsUpdated },
	{ event: "accountsUpdated", channel: CH.evtAccountsUpdated },
	{ event: "ptyData", channel: CH.evtPtyData },
	{ event: "ptyExit", channel: CH.evtPtyExit },
];

/** The main-process connection controller (the renderer-facing shape is AteamHost). */
export interface Host {
	/** The stable indirection the IPC bridge registers against once. */
	readonly router: Router;
	list(): Promise<HostConnection[]>;
	connect(alias: string | null, healed?: boolean, opts?: ConnectOptions): Promise<HostStatus>;
	disconnect(alias: string): void;
	/** Remove a box from the connections list (disconnecting it first if held). */
	forget(alias: string): void;
	connected(): Promise<HostStatus[]>;
	/** id → owning-engine alias (null = local), from the aggregate's learned registry. */
	origins(): Record<string, string | null>;
	/** alias → why the last self-initiated connect failed (empty once it succeeds). */
	failures(): Record<string, string>;
	/** Whether this build can upgrade a box to its own version (packaged only). */
	canUpdateBoxes(): boolean;
	/** Start the in-app editor on the task's engine and resolve the URL THIS
	 *  client loads for it (localhost, ssh forward, or tailnet endpoint) — or
	 *  report that the engine still needs code-server installed. */
	editorUrl(taskId: string): Promise<{ url: string } | { needsInstall: true }>;
	/** Resolve the URL THIS client loads for a box task's browser (noVNC, signed
	 *  in), over the ssh forward or the tailnet endpoint. */
	browserUrl(taskId: string, terminalId?: string): Promise<{ url: string }>;
	/** Connect the box if needed, then clone+register a repo ON it (from its remote URL). */
	provision(alias: string, input: { cloneUrl: string }): Promise<ProjectDTO>;
	/** Install the ateam engine on a reachable SSH box (idempotent), streaming the
	 *  installer's output, then connect. `dest` is an ssh_config alias or user@host. */
	install(dest: string, opts?: { wsAddr?: string; tailscale?: boolean }): Promise<HostStatus>;
	/** Join a box reached over SSH to the tailnet and open its network port there
	 *  (the installer with --tailscale), then connect it again. */
	phoneAccess(alias: string): Promise<HostStatus>;
	/** Create a box from scratch at a provider, provision it, and connect. */
	createBox(spec: CreateBoxSpec): Promise<HostStatus>;
	/** Install an agent's CLI on a connected box, streaming the log; returns the login step. */
	installAgent(alias: string, agentId: string): Promise<InstallAgentResult>;
	/** Probe a connected box's task-readiness (and self-heal git identity once signed in). */
	boxReadiness(alias: string): Promise<BoxReadiness>;
	/** Bring a box's engine up to date: over SSH to this app's release, or, for a
	 *  Tailscale box, by asking its engine to update itself (what the phone does). */
	updateBox(alias: string): Promise<BoxUpdateResult>;
	/** Keep a connected box always on, or let it sleep when idle (box.alwaysOn there). */
	setBoxAlwaysOn(alias: string, on: boolean): Promise<{ sleeps: boolean | null }>;
	/** Explicit dotfiles preview/apply on the named connected box. */
	dotfilesStatus(alias: string): Promise<DotfilesStatus>;
	prepareDotfiles(alias: string, config: DotfilesConfig): Promise<DotfilesPlan>;
	applyDotfiles(alias: string, planId: string): Promise<DotfilesStatus>;
	/** A connected box's own proxy (v39). The address goes to the box once and never comes back. */
	proxyStatus(alias: string): Promise<ProxyStatus>;
	updateProxy(alias: string, patch: ProxyPatch): Promise<ProxyStatus>;
	checkProxy(alias: string): Promise<ProxyCheck>;
	/** A connected box's GitHub access: what its gh and git sign in with. */
	githubAccess(alias: string): Promise<GithubAccessDTO>;
	/** Hand a connected box a GitHub token; answers its new access. The token never comes back. */
	connectGithub(alias: string, token: string): Promise<GithubAccessDTO>;
	/** Per repo, whether a connected box can push, only read, or not see it (none = its projects). */
	checkGithub(alias: string, repos?: string[]): Promise<RepoAccessDTO[]>;
	/** Machine-scoped coding-agent accounts and live quotas (alias=null for this Mac). */
	accountsList(alias: string | null): Promise<AccountsSnapshotDTO>;
	accountsAdd(alias: string | null, input: AddAccountInput): Promise<AddAccountResult>;
	accountsRelogin(alias: string | null, input: ReloginAccountInput): Promise<ReloginAccountResult>;
	accountsRename(alias: string | null, input: RenameAccountInput): Promise<AgentAccountDTO>;
	accountsRemove(alias: string | null, input: RemoveAccountInput): Promise<void>;
	accountsSetDefault(
		alias: string | null,
		input: SetDefaultAccountInput,
	): Promise<AccountsSnapshotDTO>;
	accountsRefreshQuota(
		alias: string | null,
		input?: RefreshQuotaInput,
	): Promise<AccountsSnapshotDTO>;
	/** The GitHub access each box last reported, by alias: on connect, from its panel, or
	 *  after a token was connected there. What the "needs you" dots read. */
	githubStatuses(): Record<string, GithubAccessDTO>;
	/** Which provisioning secrets are saved (booleans, never the values). */
	secretsStatus(): SecretsStatus;
	/** Persist provider credentials (encrypted). Returns the new saved-status. */
	saveSecrets(patch: { hetznerToken?: string; tailscaleAuthKey?: string }): SecretsStatus;
	/** The provider's real regions + sizes for the given token (or the saved one). */
	providerOptions(token?: string): Promise<ProviderOptions>;
	/** Which wake providers have a key saved on this Mac. */
	wakeStatus(): WakeStatus;
	/** Check a wake provider's key and save it (encrypted), or clear it with null. */
	saveWakeAccount(providerId: string, values: Record<string, string> | null): Promise<WakeStatus>;
	/** Which grammar issues to show, by this Mac's decision model; null = show them all. */
	judgeGrammar(draft: string, issues: GrammarJudgeIssue[]): Promise<boolean[] | null>;
	/** A held box's own connection and protocol version, for calls that address
	 *  the box itself rather than a board entity (its Lead), or null when it isn't
	 *  held. Never through the router: it sends unknown methods to this Mac. */
	boxLink(alias: string): BoxLink | null;
	/** Every box held right now, by alias (this Mac's own engine isn't one). */
	heldBoxes(): string[];
	/** Ping held WebSocket boxes now (e.g. on system resume) to drop dead sockets promptly. */
	probeConnections(): void;
	/** Told when a box comes to be held, stops being held, or is forgotten. */
	onBoxChange(cb: (alias: string, change: BoxChange) => void): () => void;
	/** Told when this Mac locks a box (pairing:lock), so links to it can pair. */
	onLocked(cb: (alias: string) => void): () => void;
	/** A held box's lock (pairing:*, v29): see AteamHost.pairingStatus. */
	pairingStatus(alias: string): Promise<PairingStatusDTO>;
	pairingInvite(alias: string): Promise<PairingInviteDTO & { link: string | null }>;
	pairingRevoke(alias: string, id: string): Promise<PairingStatusDTO>;
	pairingLock(alias: string): Promise<PairingStatusDTO>;
	phonePairing(aliases?: string[]): Promise<PhonePairing>;
}

/** A held box's own wire (Host.boxLink). */
export interface BoxLink {
	supportsSharedBrowser?: true;
	/** A stable witness for this engine, when the handshake supplied one. */
	identity?: string;
	rpc: RpcClient;
	supportsLeadRole?: true;
	supportsMainChat?: true;
	supportsMainChatControl?: true;
	version: number;
	/** Where its network port listens, as its hello said (v30), or null. */
	wsAddr: string | null;
	/** The serving end of the session the box opens back down this connection
	 *  (duplex.ts), for this Mac's tasks to join its links (mac-link.ts). */
	back: ServerEndTransport;
}

/** What this Mac is called on a box: its pairing there, and its tasks in the
 *  box's links. Read once: the hostname follows the network the Mac is on, and the
 *  name its links were offered under must stay the one the Lead pair says. */
let label: string | undefined;
export const macLabel = () => (label ??= hostname().replace(/\.local$/, "") || "Mac");
export type BoxChange = "held" | "released" | "forgotten";

export interface HostDeps {
	/** The in-process engine — the default backend and the connections-registry db owner. */
	localEngine: Engine;
	/** Push a channel + args to every live window (main-process multi-window fan-out). */
	broadcast: (channel: string, ...args: unknown[]) => void;
}

export function createHost({ localEngine, broadcast }: HostDeps): Host {
	const db = localEngine.services.db;
	const local = localBackend(localEngine);

	// alias → backend; `null` is the always-held local engine (insertion order: local
	// first). Boxes are added on connect and removed on disconnect.
	const backends = new Map<string | null, Backend>([[null, local]]);
	// Why a box the app connected to BY ITSELF didn't come up. A connect the user
	// asked for rejects to its caller, which surfaces the message; the startup sweep
	// has no caller, so its failures used to vanish into a catch and read to the user
	// as an ordinary offline box. Keyed by alias, cleared the moment one succeeds.
	const connectFailures = new Map<string, string>();
	// Boxes the startup sweep found asleep and left alone (see below).
	// Cleared by the connect that wakes one.
	const asleep = new Set<string>();
	// One wake adapter per provider and key, so boxd's session (an hour) is reused.
	const wakers = new Map<string, WakeAdapter>();
	// Per-alias event unsubscribers, so disconnecting one box stops only its stream.
	const unbinders = new Map<string | null, () => void>();
	// Per-alias health probes (ws only) — cleared on disconnect so a dropped box
	// stops pinging a socket nobody is listening to.
	const probes = new Map<
		string,
		{ stop: () => void; check: (timeoutMs?: number) => void }
	>();
	// alias → the SystemInfo learned at handshake. A held engine's identity doesn't
	// change while it's held (its agent list can, and installAgent refreshes it), so
	// every status read answers from here instead of asking the box again. Asking was
	// the bug: `connected()` is a system:hello PER BOX on every connect/disconnect/
	// install, and an RPC never times out — so one stale box hung the whole list, and
	// with it `connect()`'s already-held path and anything awaiting it.
	const infos = new Map<string | null, SystemInfo>();
	// alias → the stand-in serving a box's last-seen board while it isn't held
	// (offline.ts). In the aggregate's list in place of the engine, never both.
	const offline = new Map<string, Backend>();
	// Boxes the user disconnected: left alone, not reconnected.
	const parked = new Set<string>();
	// SSH completes in install(). A self-update acknowledges before the engine exits,
	// so keep it visible until the next handshake, or give the user control back.
	const updates = new Map<string, ReturnType<typeof setTimeout> | null>();
	function clearUpdate(alias: string) {
		const timer = updates.get(alias);
		if (timer) clearTimeout(timer);
		updates.delete(alias);
	}
	// alias → the pending reconnect, and how many have failed in a row.
	const reconnects = new Map<string, ReturnType<typeof setTimeout>>();
	const attempts = new Map<string, number>();
	// alias → the pending re-read of its board.
	const snapshotTimers = new Map<string, ReturnType<typeof setTimeout>>();
	// alias → its raw wire, for boxLink, while it is held.
	const links = new Map<string, BoxLink>();
	const boxListeners = new Set<(alias: string, change: BoxChange) => void>();
	const tellBox = (alias: string, change: BoxChange) => {
		for (const l of boxListeners) l(alias, change);
	};
	const lockListeners = new Set<(alias: string) => void>();

	// One aggregate over a LIVE backend array: connecting pushes onto it (so the
	// learned id→engine registry survives), disconnecting rebuilds a fresh one (so a
	// gone engine's ids stop routing). Both share the same array reference.
	const backendList: Backend[] = [local];
	let agg: Aggregate<Backend> = createAggregate(backendList, local);

	function bindEvents(backend: Backend, alias: string | null): () => void {
		const offs = FORWARDED.map(({ event, channel }) =>
			backend.on(event, (payload) => {
				if (event === "accountsUpdated") {
					// Broadcast machine-tagged updates for every connected host, and keep
					// unscoped evtAccountsUpdated bound to the local fallback engine.
					broadcast(HOST_CH.evtAccountsChanged, {
						alias,
						snapshot: payload as AccountsSnapshotDTO,
					});
					if (alias === null) broadcast(channel, payload);
					return;
				}
				// A task made on a box after the board read its project (from the phone,
				// a loop, the Lead) reaches the board only through this push. Learned
				// first, so opening it reaches the box and not this Mac's engine.
				if (LEARN_FROM.has(event)) agg.learn(backend, payload);
				broadcast(channel, payload);
			}),
		);
		return () => {
			for (const off of offs) off();
		};
	}
	// Forward the local engine's events from startup; each connected box adds its own.
	unbinders.set(null, bindEvents(local, null));

	async function statusOf(backend: Backend, alias: string | null): Promise<HostStatus> {
		// The local engine is in-process — asking it can't hang, and its agent list changes
		// under us (installing a CLI on the Mac), so always ask. A BOX is asked exactly once,
		// at the handshake; `infos` serves every read after that. The fallback is unreachable
		// (connect caches before it registers the backend) but capped rather than trusting.
		if (alias !== null) {
			const cached = infos.get(alias);
			if (cached) return { mode: backend.kind, alias, info: cached };
			await refreshInfo(alias);
			const info = infos.get(alias);
			if (!info) throw new Error(`Couldn't read "${alias}" status — it stopped answering.`);
			return { mode: backend.kind, alias, info };
		}
		const info = (await backend.handle(CH.systemHello, [])) as SystemInfo;
		return { mode: backend.kind, alias, info };
	}

	/** Re-read a held box's system:hello into the cache (its agent list changed). */
	async function refreshInfo(alias: string): Promise<void> {
		const backend = backends.get(alias);
		if (!backend) return;
		try {
			const info = await withTimeout(
				backend.handle(CH.systemHello, []) as Promise<SystemInfo>,
				CONNECT_TIMEOUT_MS,
			);
			infos.set(alias, info);
		} catch {
			// Unreachable mid-refresh: keep the cached info. The probe (ws) or the wire's
			// own close (ssh) is what decides a box is gone — never a stale agent list.
		}
	}

	function connected(): Promise<HostStatus[]> {
		return Promise.all([...backends.entries()].map(([alias, b]) => statusOf(b, alias)));
	}

	function broadcastConnections(): void {
		void connected().then((list) => broadcast(HOST_CH.evtConnectionsChanged, list));
	}

	// ---- settings sync ----
	// With `client.syncEngineSettingsToBoxes` on, this Mac's `engine.*` is the
	// source of truth and every box holds a mirror: pushed as a box connects and
	// again on every change. A box still reads its own FILE, so a loop ticking
	// with no desktop attached keeps working — the mirror is what makes that
	// true. A push that fails (an engine too old to know `settings:update`, a
	// box mid-sleep) is logged and never fails the connect or the edit.
	// alias → null when its last push landed, else why it did not. Read only for
	// boxes still held, so a box that left takes its entry's meaning with it.
	const syncState = new Map<string, string | null>();
	async function pushEngineSettings(engine: EngineSettings): Promise<void> {
		await Promise.all(
			[...backends].map(async ([alias, backend]) => {
				if (alias === null) return;
				try {
					await withTimeout(
						backend.handle(CH.settingsUpdate, [{ engine }]) as Promise<unknown>,
						CONNECT_TIMEOUT_MS,
					);
					syncState.set(alias, null);
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					// The one reason we can name for the user: an engine from before
					// settings sync existed. It takes the next release, which the
					// desktop installs on a box that is behind (see connect).
					const reason = /Unknown method/.test(msg)
						? "its Ateam is older than settings sync; updates with the next release"
						: msg;
					syncState.set(alias, reason);
					console.warn(`[ateam] settings sync to "${alias}" failed:`, msg);
				}
			}),
		);
	}
	function syncReport(): Pick<SettingsResult, "syncedTo" | "syncFailed"> {
		const syncedTo: string[] = [];
		const syncFailed: { alias: string; reason: string }[] = [];
		for (const alias of backends.keys()) {
			if (alias === null) continue;
			const state = syncState.get(alias);
			if (state === null) syncedTo.push(alias);
			else if (state !== undefined) syncFailed.push({ alias, reason: state });
		}
		syncedTo.sort();
		syncFailed.sort((a, b) => a.alias.localeCompare(b.alias));
		return { syncedTo, syncFailed };
	}

	// Settings are the one call not routed by task or by the selected
	// environment. Sync on: get/update go to THIS Mac and an update fans out, so
	// the page always edits the file that wins. Sync off: they follow the
	// selected environment like everything else, and the page says so.
	async function settingsCall(method: string, args: unknown[]): Promise<SettingsResult> {
		if (!readSettings().settings.client.syncEngineSettingsToBoxes) {
			return (await agg.handle(method, args)) as SettingsResult;
		}
		const r = (await local.handle(method, args)) as SettingsResult;
		if (method === CH.settingsUpdate) await pushEngineSettings(r.settings.engine);
		return { ...r, machine: null, ...syncReport() };
	}

	// Credentials follow the same routing, with one difference in what a push
	// may do. A box can hold a key set by hand on the box, so a Mac with no key
	// never clears it on connect; only an explicit removal here does. The key
	// travels only over the box's own wire (SSH or Tailscale), to a box you
	// already run agents on.
	const credSyncState = new Map<string, string | null>();
	async function pushCredentials(patch: CredentialsPatch): Promise<void> {
		await Promise.all(
			[...backends].map(async ([alias, backend]) => {
				if (alias === null) return;
				try {
					await withTimeout(
						backend.handle(CH.credentialsUpdate, [patch]) as Promise<unknown>,
						CONNECT_TIMEOUT_MS,
					);
					credSyncState.set(alias, null);
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					const reason = /Unknown method/.test(msg)
						? "its Ateam is older than key sync; updates with the next release"
						: msg;
					credSyncState.set(alias, reason);
					console.warn(`[ateam] key sync to "${alias}" failed:`, msg);
				}
			}),
		);
	}
	async function credentialsCall(method: string, args: unknown[]): Promise<CredentialsResult> {
		if (!readSettings().settings.client.syncEngineSettingsToBoxes) {
			return (await agg.handle(method, args)) as CredentialsResult;
		}
		const r = (await local.handle(method, args)) as CredentialsResult;
		if (method === CH.credentialsUpdate) {
			const patch = args[0] as CredentialsPatch;
			// Only the keys this save touched, so saving one never clears another a
			// box holds. Each is what is in force here, so a key this Mac takes from
			// its environment reaches the boxes too; a removal is pushed as the
			// removal it was.
			const push: CredentialsPatch = {};
			if (patch.openRouterApiKey !== undefined) {
				push.openRouterApiKey = patch.openRouterApiKey?.trim()
					? (openRouterApiKey() ?? null)
					: null;
			}
			if (patch.openAiApiKey !== undefined) {
				push.openAiApiKey = patch.openAiApiKey?.trim() ? (openAiApiKey() ?? null) : null;
			}
			await pushCredentials(push);
		}
		const syncedTo: string[] = [];
		const syncFailed: { alias: string; reason: string }[] = [];
		for (const alias of backends.keys()) {
			if (alias === null) continue;
			const state = credSyncState.get(alias);
			if (state === null) syncedTo.push(alias);
			else if (state !== undefined) syncFailed.push({ alias, reason: state });
		}
		return { ...r, syncedTo: syncedTo.sort(), syncFailed };
	}

	/**
	 * Open the wire to a box. Which wire is a property of the connection, not of
	 * the call site: an ssh_config alias gets the `attach` relay over OpenSSH; a
	 * `host:port` gets a WebSocket to the box's Tailscale listener.
	 *
	 * The `ws` constructor is injected because Electron's MAIN process is Node 20
	 * (electron 34.5.8 → node 20.19.1), which has no global WebSocket — the
	 * renderer and the phone do, the main process doesn't.
	 */
	function openTransport(alias: string, wire: HostTransport | null) {
		const wired = openWire(alias, wire);
		// The box may call back down this same connection (mac-link.ts).
		const { main, back } = splitClientTransport(wired.transport);
		return { ...wired, transport: main, back };
	}

	function openWire(
		alias: string,
		wire: HostTransport | null,
	): { transport: ClientTransport; close(): void; stderr?: (ms?: number) => Promise<string> } {
		if (wire === "ws") {
			const url = endpointUrl(alias);
			if (!url) throw new Error(`"${alias}" is not a host:port endpoint`);
			return wsClientTransport(url, WebSocket as never);
		}
		if (wire === null) {
			throw new Error(
				`Unknown connection "${alias}" — add it to ~/.ssh/config, or give a Tailscale endpoint like 100.x.y.z:8787.`,
			);
		}
		// The editor and browser forwards ride the RPC child (idle forwards cost
		// nothing), so they need no lifecycle of their own — they die with it.
		return sshClientTransport(alias, [REMOTE_ATTACH], { sshFlags: boxForwardFlags(alias) });
	}

	/**
	 * Connect a box, bringing it up to THIS app's protocol first if it is behind.
	 *
	 * `healed` marks the retry that `install()` makes after upgrading a box, so a box
	 * that comes back still mismatched reports that instead of installing forever.
	 *
	 * Self-healing rather than an "update" button because the button scales the wrong
	 * way: one press per box per protocol bump, and the phone has no press to give.
	 * This is what VS Code Remote-SSH and Zed already do with their remote servers,
	 * the client's version deciding the server's, installed on connect. It fires only
	 * on a box that is BEHIND and reachable over SSH, never on the routine path.
	 */
	async function connect(
		alias: string | null,
		healed = false,
		opts: ConnectOptions = {},
	): Promise<HostStatus> {
		// local is permanent; connecting to it (or to an already-held box) is a no-op,
		// apart from saving which provider wakes it, which needs no new connection.
		if (alias === null) return statusOf(local, null);
		const existing = backends.get(alias);
		if (existing) {
			if (opts.binding !== undefined) {
				recordConnection(db, { hostAlias: alias, wake: opts.binding });
				broadcastConnections();
			}
			return statusOf(existing, alias);
		}

		// Resolve once: the same answer decides which wire to open AND what we save.
		const wire = resolveTransport(db, alias);
		const reached = await reach(alias, wire, opts);
		const { client, rpc, info } = reached;
		// Another connect to this box got there first while this one was on the
		// wire (a reconnect and a click, say). Holding both would hold the box twice
		// and leave one connection nobody can drop, so this one stands down.
		const raced = backends.get(alias);
		if (raced) {
			client.close();
			return statusOf(raced, alias);
		}
		// A locked box (v29) gives an unpaired connection nothing until it pairs:
		// with a code, this connection redeems it and this Mac keeps the token.
		if (info.pairing?.state === "needed") {
			if (!opts.code) {
				client.close();
				throw new Error(NEEDS_PAIRING);
			}
			try {
				const grant = (await withTimeout(
					rpc.call(CH.pairingRedeem, [{ code: opts.code, label: macLabel(), kind: "desktop" }]),
					CONNECT_TIMEOUT_MS,
				)) as PairingGrantDTO;
				keepBoxToken(alias, grant.token);
				// The hello said "needed": this connection is paired now.
				info.pairing = { state: "paired", device: grant.device.id };
				// Its first hello's time zone was dropped, unpaired (v44): say it again,
				// now that the box takes it. Not awaited: the connect is done, and the
				// next one says it anyway.
				const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
				void serverHandshake(rpc, grant.token, timeZone).catch(() => {});
			} catch (err) {
				client.close();
				throw err;
			}
		}
		if (info.protocolVersion !== PROTOCOL_VERSION) {
			// Upgrade it if we can, but a mismatch is no longer a refusal. Refusing was
			// safe and total: a box one release old became unusable rather than partly
			// useful, and the phone had no way to act on the advice. The version is
			// advisory (as this contract's doc always said), the client tolerates an
			// older engine's replies, and the UI says the box is skewed. What the user
			// gets is a box that mostly works and an explanation, instead of a wall.
			//
			// Upward only. A box AHEAD of this app must not be downgraded: the desktop
			// auto-updates, so the honest fix there is to let it. Upward-only is also what
			// keeps two desktops on different versions from reinstalling a shared box back
			// and forth, which is a real risk here because a box has ONE $HOME/ateam-app
			// rather than the per-version directory VS Code keys its server by.
			//
			// Packaged builds only, and that is not a nicety: install.sh serves RELEASES,
			// so the newest protocol a box can reach is the one in the latest release. A
			// dev build runs main, whose protocol is ahead of that release the moment it
			// is bumped, the normal state between releases. Healing from dev would then
			// npm-install on the box for a minute, come back on the same old protocol and
			// fail, once per box per launch, forever. The invariant that makes the heal
			// safe is that we can pin the exact release whose protocol we speak, which is
			// the same condition the ATEAM_VERSION pin needs, so the two share a gate.
			if (!healed && app.isPackaged && wire !== "ws" && info.protocolVersion < PROTOCOL_VERSION) {
				client.close();
				// A failed upgrade must not cost the connection either: come back and hold
				// the box as it is. `healed` stops this from installing twice.
				return install(alias).catch(() => connect(alias, true));
			}
		}

		connectFailures.delete(alias);
		asleep.delete(alias);
		parked.delete(alias);
		cancelReconnect(alias);
		attempts.delete(alias);
		// A Tailscale box added by its address alone takes the provider it says it runs
		// on, so a connect the user asks for can wake it rather than time out, and its
		// row is named for its machine there. Whether it sleeps is kept beside it
		// (`sleeps`), so an always-on box that doesn't answer isn't shown asleep.
		const reported =
			opts.binding === undefined && wire === "ws" && !boxWakeOf(db, alias)
				? reportedWake(info.provider)
				: null;
		recordConnection(db, {
			hostAlias: alias,
			transport: wire ?? "ssh",
			serverVersion: String(info.protocolVersion),
			engineRelease: info.release ?? null,
			agentsAvailable: info.agents,
			...(opts.binding !== undefined ? { wake: opts.binding } : reported ? { wake: reported } : {}),
			// What the box says about sleeping, when it says (an older engine doesn't).
			...(info.provider !== undefined ? { sleeps: info.provider?.sleeps ?? null } : {}),
		});
		// The remote's method set matches the local dispatcher's (same contract). An
		// engine BEHIND this app is read through tolerantRpc, which fills in what its
		// version never sent. Without it a pre-v5 box's cards crash the board on
		// `triage.bucket`, which is read on every card and in every sort.
		const backend = remoteBackend(
			tolerantRpc(rpc, info.protocolVersion),
			local.methods,
			client.close,
		);
		infos.set(alias, info); // cached before the backend is reachable — statusOf's invariant
		backends.set(alias, backend);
		if (updates.get(alias)) clearUpdate(alias);
		links.set(alias, {
			rpc,
			supportsLeadRole: info.supportsLeadRole,
			supportsMainChat: info.supportsMainChat,
			supportsMainChatControl: info.supportsMainChatControl,
			version: info.protocolVersion,
			identity: info.installationId ?? info.pairing?.device,
			supportsSharedBrowser: info.supportsSharedBrowser,
			wsAddr: info.wsAddr ?? null,
			back: client.back,
		});
		// The live aggregate now fans out to it too. If its board was being served
		// offline, the engine takes that place, and the ids already on screen with it.
		const stand = offline.get(alias);
		const at = stand ? backendList.indexOf(stand) : -1;
		if (stand && at >= 0) {
			offline.delete(alias);
			backendList.splice(at, 1, backend);
			agg.rehome(stand, backend);
		} else {
			backendList.push(backend);
		}
		const offEvents = bindEvents(backend, alias);
		const offBoard = BOARD_EVENTS.map((e) => backend.on(e, () => scheduleSnapshot(alias)));
		unbinders.set(alias, () => {
			offEvents();
			for (const off of offBoard) off();
		});
		scheduleSnapshot(alias, 0);
		// A fresh box inherits this Mac's engine settings the moment it is held.
		// Deliberately not awaited: the connect is done, and a slow push must not
		// hold the board back.
		if (readSettings().settings.client.syncEngineSettingsToBoxes) {
			void pushEngineSettings(readSettings().settings.engine);
			// Only the keys set here: a Mac without one never clears a box's.
			const keys: CredentialsPatch = {};
			const openRouter = openRouterApiKey();
			const openAi = openAiApiKey();
			if (openRouter) keys.openRouterApiKey = openRouter;
			if (openAi) keys.openAiApiKey = openAi;
			if (openRouter || openAi) void pushCredentials(keys);
		}
		// Its GitHub access, for the "needs you" dots (a token close to expiring or
		// refused). Not awaited either: one gh and GitHub call on the box.
		if (info.protocolVersion >= FEATURE_MIN_VERSION.githubAccess) void refreshGithub(alias);
		// A closed wire must take its backend WITH it. Nothing else drops a dead engine:
		// a call routed into one never settles (no per-call timeout), so it stayed on the
		// board, green, swallowing every request — the exact opposite of the promise that
		// "a box that's asleep or unreachable just shows as disconnected". Wire-agnostic
		// on purpose: the ws probe below only catches a HALF-open socket, while a real
		// close is all SSH ever gives us (the relay's ssh child exits).
		client.transport.onClose?.(() => {
			if (backends.get(alias) === backend) lose(alias);
		});
		if (wire === "ws") probes.set(alias, startHealthProbe(alias, backend, rpc));
		broadcastConnections();
		tellBox(alias, "held");
		return { mode: "remote", alias, info };
	}

	/**
	 * Open the wire and complete the handshake. For a `host:port` box a provider puts
	 * to sleep, and only when the user's action asked (`opts.wake`), wake it through
	 * the provider first: the tailnet path to a sleeping box never wakes it. A
	 * provider reports the box up before its network and engine are, so a box this
	 * woke gets WOKEN_CONNECT_MS of tries; any other box gets the one. The steps go
	 * to the renderer (evtConnectProgress), the same ones the phone shows.
	 */
	async function reach(
		alias: string,
		wire: HostTransport | null,
		opts: ConnectOptions,
	): Promise<{
		client: { transport: ClientTransport; back: ServerEndTransport; close(): void };
		rpc: RpcClient;
		info: SystemInfo;
	}> {
		// ssh's own reason for refusing (a rebuilt box's new host key, say), in words, in
		// place of the RPC's "closed" or timeout: the relay only has its stderr to say it.
		const sshReason = async (
			client: { stderr?: (ms?: number) => Promise<string> },
			err: unknown,
		): Promise<unknown> => {
			const why = client.stderr ? describeSshFailure(await client.stderr()) : null;
			return why ? new Error(why) : err;
		};
		const binding = opts.binding !== undefined ? opts.binding : boxWakeOf(db, alias);
		const narrate = wire === "ws" && opts.wake === true && binding != null;
		let steps: ConnectStep[] = [];
		const step = (f: (s: ConnectStep[]) => ConnectStep[]) => {
			steps = f(steps);
			broadcast(HOST_CH.evtConnectProgress, { alias, steps } satisfies ConnectProgressEvent);
		};
		let woke = false;
		let wakeError: string | null = null;
		const def = binding ? providerById(binding.id) : undefined;
		if (narrate && binding && def) {
			const account = secrets().load().wakeAccounts?.[def.id] ?? {};
			step((s) => beginStep(s, `Waking the box through ${def.label}`));
			const adapter =
				filled(def, "box", binding.box) && filled(def, "account", account)
					? waker(def.id, account)
					: null;
			if (!adapter) {
				wakeError = `no ${def.label} key saved on this Mac`;
				step(failActive);
			} else {
				try {
					// "running": it was up already, so there is nothing to wait for.
					woke = (await adapter.ensureAwake(binding.box)) !== "running";
				} catch (err) {
					// Still try the box: it may be up, and a key problem must not cost a
					// connection that would have worked.
					wakeError = err instanceof Error ? err.message : String(err);
					step(failActive);
				}
			}
			step((s) => beginStep(s, "Reaching Ateam on the box"));
		}
		const started = Date.now();
		const deadline = started + (woke ? WOKEN_CONNECT_MS : 0);
		let tick: ReturnType<typeof setInterval> | null = null;
		try {
			for (;;) {
				const client = openTransport(alias, wire);
				const rpc: RpcClient = createRpcClient(client.transport);
				try {
					// This Mac's token for a locked box (v29); an open box or SSH ignores it.
					// And its time zone (v44): the box reads agents' reminders in it.
					const token = boxToken(alias);
					const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
					const info = await withTimeout(serverHandshake(rpc, token, timeZone), CONNECT_TIMEOUT_MS);
					if (narrate) step(() => []);
					return { client, rpc, info };
				} catch (err) {
					client.close();
					if (Date.now() >= deadline) throw await sshReason(client, err);
				}
				if (!tick && narrate) {
					const relabel = () => step((s) => relabelActive(s, waitingLabel(Date.now() - started)));
					relabel();
					tick = setInterval(relabel, 1_000);
				}
				await new Promise((r) => setTimeout(r, WOKEN_RETRY_GAP_MS));
			}
		} catch (err) {
			if (narrate) step(failActive);
			const msg = err instanceof Error ? err.message : String(err);
			throw wakeError && def
				? new Error(`${msg}. Waking it through ${def.label} failed too: ${wakeError}`)
				: err;
		} finally {
			if (tick) clearInterval(tick);
		}
	}

	function waker(providerId: string, account: Record<string, string>): WakeAdapter | null {
		const def = providerById(providerId);
		if (!def) return null;
		const sig = `${providerId}\n${JSON.stringify(account)}`;
		let made = wakers.get(sig);
		if (!made) {
			const fresh = wakeAdapter(def, account);
			if (!fresh) return null;
			made = fresh;
			wakers.set(sig, made);
		}
		return made;
	}

	/**
	 * Keep a WebSocket honest. A half-open socket answers nothing and reports
	 * nothing, so we ask it a cheap question on a timer: one unanswered ping means
	 * the connection is gone, and we tear it down exactly as an explicit disconnect
	 * would — disposing it, dropping it from the aggregate so no call routes into a
	 * dead engine, and telling the renderer. A visible disconnect beats a board that
	 * quietly stops working.
	 */
	function startHealthProbe(
		alias: string,
		backend: Backend,
		rpc: RpcClient,
	): { stop: () => void; check: (timeoutMs?: number) => void } {
		let inFlight = false;
		let deadlineAt = 0;
		let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
		const clearDeadline = () => {
			if (deadlineTimer) {
				clearTimeout(deadlineTimer);
				deadlineTimer = null;
			}
			deadlineAt = 0;
		};
		const armDeadline = (timeoutMs: number) => {
			clearDeadline();
			deadlineAt = performance.now() + timeoutMs;
			deadlineTimer = setTimeout(() => {
				deadlineTimer = null;
				deadlineAt = 0;
				if (backends.get(alias) === backend) lose(alias);
			}, timeoutMs);
			deadlineTimer.unref?.();
		};
		const check = (timeoutMs = WS_PING_TIMEOUT_MS) => {
			if (inFlight) {
				if (performance.now() + timeoutMs < deadlineAt) armDeadline(timeoutMs);
				return;
			}
			inFlight = true;
			armDeadline(timeoutMs);
			void rpc.call(CH.systemHello).then(
				() => {
					inFlight = false;
					clearDeadline();
				},
				() => {
					inFlight = false;
					clearDeadline();
					if (backends.get(alias) === backend) lose(alias);
				},
			);
		};
		const timer = setInterval(() => check(), WS_PING_INTERVAL_MS);
		// Never hold the app open just to ping a box.
		timer.unref?.();
		const stop = () => {
			clearInterval(timer);
			clearDeadline();
		};
		return { stop, check };
	}

	function probeConnections(): void {
		for (const p of probes.values()) p.check(WS_RESUME_PING_TIMEOUT_MS);
	}

	/** The user let go of a box: drop it and leave it be until they connect again. */
	function disconnect(alias: string): void {
		if (updates.get(alias)) {
			clearUpdate(alias);
			if (!backends.has(alias)) broadcastConnections();
		}
		parked.add(alias);
		cancelReconnect(alias);
		release(alias);
	}

	/** A box left on its own (its wire closed, or it stopped answering): try it again. */
	function lose(alias: string): void {
		release(alias);
		attempts.delete(alias);
		scheduleReconnect(alias);
	}

	function release(alias: string): void {
		const backend = backends.get(alias);
		if (!backend) return; // unknown alias / already gone (null never routes here — it's not a key)
		const probe = probes.get(alias);
		if (probe) {
			probe.stop();
			probes.delete(alias);
		}
		const pending = snapshotTimers.get(alias);
		if (pending) {
			clearTimeout(pending);
			snapshotTimers.delete(alias);
		}
		unbinders.get(alias)?.();
		unbinders.delete(alias);
		backend.dispose();
		backends.delete(alias);
		infos.delete(alias);
		links.delete(alias);
		const i = backendList.indexOf(backend);
		const stand = standIn(alias);
		if (stand && i >= 0) {
			// Its cards stay where they are: the last-seen board takes the engine's
			// place, and the ids on screen route to it (and are refused) from now on.
			backendList.splice(i, 1, stand);
			agg.rehome(backend, stand);
		} else {
			if (i >= 0) backendList.splice(i, 1);
			// Rebuild so the learned registry drops the gone engine's ids (no stale routing).
			agg = createAggregate(backendList, local);
		}
		broadcastConnections();
		tellBox(alias, "released");
	}

	/** The offline stand-in for a box with a kept board, registered; null without one. */
	function standIn(alias: string): Backend | null {
		const existing = offline.get(alias);
		if (existing) return existing;
		const snap = asSnapshot(boxSnapshotOf(db, alias));
		if (!snap) return null;
		const stand = offlineBackend(snap, alias);
		offline.set(alias, stand);
		return stand;
	}

	/** Take a box's offline board off the board (it was removed). */
	function dropOffline(alias: string): void {
		const stand = offline.get(alias);
		if (!stand) return;
		offline.delete(alias);
		const i = backendList.indexOf(stand);
		if (i >= 0) backendList.splice(i, 1);
		agg = createAggregate(backendList, local);
	}

	/**
	 * Re-read a held box's board soon and keep it, for when it sleeps. Not reset by
	 * later events, so a box that never stops changing is still read every
	 * SNAPSHOT_DELAY_MS rather than never.
	 */
	function scheduleSnapshot(alias: string, delay = SNAPSHOT_DELAY_MS): void {
		if (snapshotTimers.has(alias)) return;
		const timer = setTimeout(() => {
			snapshotTimers.delete(alias);
			const backend = backends.get(alias);
			if (!backend) return;
			void withTimeout(takeSnapshot(backend), CONNECT_TIMEOUT_MS).then(
				(snap) => {
					// Only while still held by this same connection: a read that outlived
					// its box must not overwrite the board it left with.
					if (backends.get(alias) === backend) saveBoxSnapshot(db, alias, snap);
				},
				() => {}, // mid-drop or slow: the last board kept is still the best one
			);
		}, delay);
		timer.unref?.();
		snapshotTimers.set(alias, timer);
	}

	function cancelReconnect(alias: string): void {
		const timer = reconnects.get(alias);
		if (timer) clearTimeout(timer);
		reconnects.delete(alias);
	}

	function scheduleReconnect(alias: string): void {
		if (reconnects.has(alias) || parked.has(alias)) return;
		const timer = setTimeout(
			() => {
				reconnects.delete(alias);
				void reconnect(alias);
			},
			reconnectDelay(attempts.get(alias) ?? 0),
		);
		timer.unref?.();
		reconnects.set(alias, timer);
	}

	/**
	 * One try at a box the app should hold but doesn't, never waking it: dialling a
	 * sleeping box over the tailnet leaves it asleep (docs/providers/sprites.md), but
	 * an SSH connect wakes one, so an SSH box is dialled only once its provider says
	 * it's up. Without a wake the box's cards stay on the board, served offline,
	 * and this keeps trying until it answers or the user lets it go.
	 */
	async function reconnect(alias: string): Promise<void> {
		if (backends.has(alias) || parked.has(alias)) return;
		if (!listConnections(db).some((c) => c.alias === alias && c.known)) return; // removed
		attempts.set(alias, (attempts.get(alias) ?? 0) + 1);
		if (resolveTransport(db, alias) !== "ws" && (await sleepingAliases([alias])).has(alias)) {
			if (!asleep.has(alias)) {
				asleep.add(alias);
				broadcastConnections();
			}
			scheduleReconnect(alias);
			return;
		}
		try {
			await connect(alias);
		} catch (err) {
			noteFailure(alias, err);
			// A locked box waits for a code: trying again changes nothing.
			if ((err instanceof Error ? err.message : String(err)) !== NEEDS_PAIRING)
				scheduleReconnect(alias);
		}
	}

	function forget(alias: string): void {
		const pair = readSettings().settings.client.leadPair;
		if (pair && (pair.fallback === alias || (!pair.mac && pair.main === alias)))
			throw new Error("Remove the Lead fallback before forgetting a machine in the pair.");
		clearUpdate(alias);
		parked.delete(alias);
		cancelReconnect(alias);
		attempts.delete(alias);
		release(alias); // no-op if not held; drops the live engine if it is
		forgetConnection(db, alias); // clears its kept board too
		dropOffline(alias);
		connectFailures.delete(alias);
		// disconnect only broadcasts when the box was held — a never-connected row
		// changes the list too, so always tell the renderer to re-read it.
		broadcastConnections();
		tellBox(alias, "forgotten");
	}

	function failures(): Record<string, string> {
		return Object.fromEntries(connectFailures);
	}

	// The same gate the auto-heal uses: only a packaged build can pin the release
	// whose protocol it speaks, so only a packaged build can promise an upgrade
	// that actually closes the gap. See the comment in connect().
	function canUpdateBoxes(): boolean {
		return app.isPackaged;
	}

	function origins(): Record<string, string | null> {
		// Invert the aggregate's learned id→Backend registry into id→alias for the renderer.
		const byBackend = new Map<Backend, string | null>();
		for (const [alias, b] of backends) byBackend.set(b, alias);
		for (const [alias, b] of offline) byBackend.set(b, alias);
		const out: Record<string, string | null> = {};
		for (const [id, b] of agg.ownerOf) out[id] = byBackend.get(b) ?? null;
		return out;
	}

	async function install(
		dest: string,
		opts?: { wsAddr?: string; tailscale?: boolean; rerun?: boolean; browser?: boolean },
	): Promise<HostStatus> {
		// `dest` reaches ssh as an argument, where a leading "-" would make it an option,
		// and one with a space in it (a pasted `ssh mybox`) names no host ssh can reach.
		if (dest.startsWith("-") || /\s/.test(dest)) {
			throw new Error(
				`"${dest}" isn't one box: give its name in your ssh config, or user@host, on its own.`,
			);
		}
		// Already set up and held — installing again would just re-run the (idempotent)
		// script for no reason; hand back its status.
		const existing = backends.get(dest);
		if (existing && !opts?.rerun) return statusOf(existing, dest);

		const wsAddr = opts?.wsAddr?.trim();
		// A caller-supplied address is interpolated into a remote shell command, so it
		// must be EXACTLY a host:port endpoint — never anything that could break the pipe.
		if (wsAddr && !endpointUrl(wsAddr)) throw new Error(`"${wsAddr}" is not a host:port endpoint`);

		// Reuse install.sh verbatim. An explicit address is baked in. Otherwise the box's
		// OWN tailnet IP is offered as ATEAM_WS_ADDR_DEFAULT, and only when that IP is on
		// one of the box's interfaces: with Tailscale in userspace mode, as on boxd, it
		// isn't, and binding it fails. install.sh uses that default only when the box's
		// unit has no address yet, because an upgrade must never replace one that works.
		// An empty default is the same as none.
		// Pin the box to THIS app's release, the way VS Code keys its remote server to
		// the client's commit. Unpinned, the box takes `releases/latest` and drifts away
		// from the desktop the moment a newer release lands, which is the skew this whole
		// path exists to close. Packaged builds only: a dev build's version has no tag
		// behind it, and install.sh dies on a tag with no release. So a deliberate install
		// from dev takes the latest release, which is the right thing when SETTING UP a
		// box; what dev must not do is heal on connect, because that release can be behind
		// main's protocol and the upgrade is then guaranteed futile (see connect()).
		const pin = app.isPackaged ? `ATEAM_VERSION=v${app.getVersion()} ` : "";
		// --tailscale joins the box to the tailnet and opens its network port there.
		const flags = `${opts?.tailscale ? "--service --tailscale" : "--service"}${opts?.browser ? " --browser" : ""}`;
		// pipefail for the download: a curl that fails hands bash nothing, bash exits 0 on
		// an empty script, and the set-up went on to connect to an engine never installed
		// ("RPC connection closed", seen on a boxd machine whose DNS came and went). Only
		// for that pipe: the `ip | grep -q` ahead of it ends early on a match, on purpose.
		const pipeline = wsAddr
			? `set -o pipefail; curl -fsSL ${INSTALL_URL} | ${pin}ATEAM_WS_ADDR=${wsAddr} bash -s -- ${flags}`
			: // Single-quoted JS so the shell's ${tsip:+…} parameter expansion stays literal.
				"tsip=$(command -v tailscale >/dev/null 2>&1 && tailscale ip -4 2>/dev/null | head -1 || true); " +
				'[ -n "$tsip" ] && ip -4 -o addr show 2>/dev/null | grep -qF " $tsip/" || tsip=; ' +
				`set -o pipefail; curl -fsSL ${INSTALL_URL} | ${pin}` +
				'ATEAM_WS_ADDR_DEFAULT="${tsip:+$tsip:' +
				WS_DEFAULT_PORT +
				`}" bash -s -- ${flags}`;

		// The output's tail, to read ssh's own reason from if the setup fails.
		let output = "";
		// Tailscale's page for approving the box, opened once in the user's browser: it
		// is the one step of joining the tailnet that's theirs, and `tailscale up` waits
		// on it. The link is in the log too, for when the browser isn't signed in there.
		let approvalOpened = false;
		const result = await sshExec(dest, `bash -lc '${pipeline}'`, {
			// Setting a box up is often the first contact with it: see firstContactFlags.
			sshFlags: await firstContactFlags(dest),
			onData: (chunk) => {
				output = (output + chunk).slice(-8192);
				broadcast(HOST_CH.evtInstallLog, { dest, chunk } satisfies InstallLogEvent);
				const approval = opts?.tailscale && !approvalOpened && output.match(TAILSCALE_LOGIN_URL);
				if (approval) {
					approvalOpened = true;
					void shell.openExternal(approval[0]).catch(() => {});
				}
			},
		});
		if (result.code !== 0) {
			// ssh's own reason when ssh failed (255), the installer's when it stopped.
			const why = result.code === 255 ? describeSshFailure(output) : installerFailure(output);
			throw new Error(
				why
					? `Setup of "${dest}" failed: ${why}`
					: `Setup of "${dest}" failed: ssh exited ${result.code ?? "on a signal"}.`,
			);
		}

		// We just reached the box over SSH, so its transport is ssh — seed that row so
		// connect() resolves it even when `dest` is a user@host with no ssh_config entry.
		recordConnection(db, { hostAlias: dest, transport: "ssh" });
		// A box held through a rerun had its engine restarted under it, and the reconnect
		// that set off may hold the engine the service has since replaced: take a fresh
		// handshake, so what it reports (its network port) is the new engine's.
		if (opts?.rerun && backends.has(dest)) release(dest);
		return connect(dest, true);
	}

	// The encrypted provider-credentials store, created lazily (needs app to be ready).
	let secretsStore: ReturnType<typeof createSecretStore> | null = null;
	const secrets = () =>
		(secretsStore ??= createSecretStore(join(app.getPath("userData"), "provider-secrets.enc")));

	/** This Mac's device token for a locked box, by alias. */
	const boxToken = (alias: string): string | undefined => secrets().load().boxTokens?.[alias];
	const keepBoxToken = (alias: string, token: string | null) => {
		const all = { ...(secrets().load().boxTokens ?? {}) };
		if (token) all[alias] = token;
		else delete all[alias];
		secrets().save({ boxTokens: all });
	};
	/** How this Mac names itself to a box it pairs with. */

	/** A held box's own wire, on an engine that has a lock (v29). */
	function pairingWire(alias: string): RpcClient {
		const link = links.get(alias);
		if (!link) throw new Error(`Connect ${alias} first.`);
		if (!boxSupports("pairing", link.version))
			throw new Error(`Update ${alias} first: its engine can't be locked.`);
		return link.rpc;
	}

	async function pairingStatus(alias: string): Promise<PairingStatusDTO> {
		return (await pairingWire(alias).call(CH.pairingStatus)) as PairingStatusDTO;
	}

	async function pairingInvite(alias: string): Promise<PairingInviteDTO & { link: string | null }> {
		const invite = (await pairingWire(alias).call(CH.pairingInvite)) as PairingInviteDTO;
		// The phone reaches the box where other boxes do: the address it's held by, else
		// the one its hello reports (a box reached over SSH by name).
		const link = pairLinkOf(
			{ alias, wsAddr: links.get(alias)?.wsAddr ?? null, name: friendlyBoxName(alias) },
			invite.code,
		);
		return { ...invite, link };
	}

	// Pair a phone: every held box (or only `aliases`, when chosen), in one link. A
	// locked box gets a fresh code (a Mac can always ask its own box for one); an open
	// one goes in by its address, since it lets in any device that reaches it. Each box
	// is asked on its own, so one that doesn't answer leaves the others in.
	async function phonePairing(aliases?: string[]): Promise<PhonePairing> {
		const filter = aliases ? new Set(aliases) : null;
		const targets = [...links.entries()].filter(([alias]) => !filter || filter.has(alias));
		const asked = await Promise.all(
			targets.map(async ([alias, l]) => {
				try {
					const status = boxSupports("pairing", l.version)
						? ((await withTimeout(l.rpc.call(CH.pairingStatus), 10_000)) as PairingStatusDTO)
						: null;
					const invite = status?.locked
						? ((await withTimeout(l.rpc.call(CH.pairingInvite), 10_000)) as PairingInviteDTO)
						: null;
					return {
						alias,
						wsAddr: l.wsAddr,
						invite,
						devices: status?.devices.length,
					};
				} catch (err) {
					return { alias, error: err instanceof Error ? err.message : String(err) };
				}
			}),
		);
		const answered = asked.flatMap((a) => ("error" in a ? [] : [a]));
		const { link, unreachable } = phonePairLinkOf(
			answered.map((a) => ({
				alias: a.alias,
				wsAddr: a.wsAddr,
				code: a.invite?.code ?? null,
				name: friendlyBoxName(a.alias),
			})),
		);
		const codes = answered.flatMap((a) =>
			a.invite && !unreachable.includes(a.alias) ? [a.invite.expiresAt] : [],
		);
		return {
			link,
			expiresAt: codes.length ? Math.min(...codes) : null,
			boxes: asked.map((a): PhonePairingBox => {
				if ("error" in a) return { alias: a.alias, state: "failed", error: a.error };
				if (unreachable.includes(a.alias)) return { alias: a.alias, state: "noPort" };
				return a.invite
					? { alias: a.alias, state: "locked", code: a.invite.code, devices: a.devices }
					: { alias: a.alias, state: "open" };
			}),
		};
	}

	async function pairingRevoke(alias: string, id: string): Promise<PairingStatusDTO> {
		const wire = pairingWire(alias);
		const before = (await wire.call(CH.pairingStatus)) as PairingStatusDTO;
		const status = (await wire.call(CH.pairingRevoke, [{ id }])) as PairingStatusDTO;
		// This Mac unpaired itself: its token is no use any more.
		if (before.you === id) keepBoxToken(alias, null);
		return status;
	}

	async function pairingLock(alias: string): Promise<PairingStatusDTO> {
		const wire = pairingWire(alias);
		const grant = (await wire.call(CH.pairingLock, [
			{ label: macLabel(), kind: "desktop" },
		])) as PairingGrantDTO;
		keepBoxToken(alias, grant.token);
		for (const l of lockListeners) l(alias);
		return (await wire.call(CH.pairingStatus)) as PairingStatusDTO;
	}

	function secretsStatus(): SecretsStatus {
		const s = secrets().load();
		return { hetznerToken: !!s.hetznerToken, tailscaleAuthKey: !!s.tailscaleAuthKey };
	}

	function saveSecrets(patch: { hetznerToken?: string; tailscaleAuthKey?: string }): SecretsStatus {
		secrets().save(patch);
		return secretsStatus();
	}

	function wakeStatus(): WakeStatus {
		const accounts = secrets().load().wakeAccounts ?? {};
		return Object.fromEntries(
			Object.entries(accounts).map(([id, v]) => [
				id,
				Object.values(v).some((x) => x.trim() !== ""),
			]),
		);
	}

	async function saveWakeAccount(
		providerId: string,
		values: Record<string, string> | null,
	): Promise<WakeStatus> {
		const def = providerById(providerId);
		if (!def?.wake)
			throw new Error(`"${providerId}" is not a provider Ateam can wake a box through`);
		const all = { ...(secrets().load().wakeAccounts ?? {}) };
		if (values === null) {
			delete all[providerId];
		} else {
			const adapter = wakeAdapter(def, values);
			if (!adapter) throw new Error(`Ateam can't wake a box through ${def.label} yet`);
			// One signed-in call, so a key that doesn't work is reported now rather
			// than as a failed wake the next time a task starts there.
			await adapter.check();
			all[providerId] = values;
		}
		secrets().save({ wakeAccounts: all });
		wakers.clear();
		return wakeStatus();
	}

	function providerOptions(token?: string): Promise<ProviderOptions> {
		const t = (token || secrets().load().hetznerToken || "").trim();
		if (!t) throw new Error("Enter your Hetzner API token to load regions and sizes.");
		return hetznerProvider.fetchOptions(t);
	}

	// This Mac's keys and settings, whichever engine the terminal belongs to: the
	// grammar check runs in this window, not on the box.
	async function judgeGrammar(
		draft: string,
		issues: GrammarJudgeIssue[],
	): Promise<boolean[] | null> {
		if (!readSettings().settings.client.filterGrammarWithJev) return null;
		const model = currentDecisionModel();
		if (!model) return null;
		const verdicts = await askJevAboutGrammar({ model, draft, issues });
		return verdicts?.map((v) => v.keep) ?? null;
	}

	/** A DNS-label alias from a free-text box name (also the Tailscale hostname). */
	function sanitizeName(raw: string): string {
		const s = raw
			.toLowerCase()
			.replace(/[^a-z0-9-]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 63)
			.replace(/-+$/g, "");
		if (!s) throw new Error("Please give the box a name (letters, digits, or dashes).");
		return s;
	}

	async function createBox(spec: CreateBoxSpec): Promise<HostStatus> {
		const alias = sanitizeName(spec.name);
		const saved = secrets().load();
		const token = (spec.hetznerToken || saved.hetznerToken || "").trim();
		const tsKey = (spec.tailscaleAuthKey || saved.tailscaleAuthKey || "").trim();
		if (!token) throw new Error("A Hetzner API token is required.");
		// Remember whatever we used, so the next box needs no re-entry. With no key, the
		// box joins the tailnet when the user approves it (the installer's --tailscale).
		secrets().save({ hetznerToken: token, ...(tsKey ? { tailscaleAuthKey: tsKey } : {}) });

		const progress = (stage: string) =>
			broadcast(HOST_CH.evtCreateProgress, { alias, stage } satisfies CreateProgressEvent);

		progress("Generating an SSH key");
		const { publicKey, privateKeyPath } = generateBoxKey(app.getPath("userData"), alias);
		const cloudInit = buildCloudInit({
			hostname: alias,
			sshPublicKey: publicKey,
			...(tsKey ? { tailscaleAuthKey: tsKey } : {}),
		});

		const server = await hetznerProvider.createServer({
			token,
			name: alias,
			region: spec.region,
			size: spec.size,
			sshPublicKey: publicKey,
			cloudInit,
			onProgress: progress,
		});

		progress("Configuring SSH access");
		// The alias may be suffixed to dodge a pre-existing ~/.ssh/config entry, so use
		// what was actually written for every subsequent SSH (never the raw name).
		const boxAlias = writeSshConfigEntry(alias, server.publicIp, privateKeyPath);

		progress("Waiting for the box to boot");
		await waitForSsh(boxAlias);

		let status: HostStatus;
		if (tsKey) {
			progress("Joining Tailscale");
			const onTailnet = await waitForTailscale(boxAlias);
			if (!onTailnet) {
				progress(
					"Tailscale didn't come up, so the phone can't reach the box yet: installing anyway",
				);
			}
			// Reuse the streamed installer (Gap A): it derives the box's tailnet IP into
			// ATEAM_WS_ADDR (so the phone can connect) and connects on success.
			progress("Installing the engine");
			status = await install(boxAlias, { browser: spec.browser !== false });
		} else {
			// SSH answers once cloud-init has made the user, while its apt run and its
			// Tailscale install go on for most of a minute (measured on a Hetzner box,
			// 2026-11-04): the installer installing Tailscale beside them would fight
			// over apt's lock. With a key, waiting for Tailscale covers the same ground.
			progress("Waiting for the box to finish setting itself up");
			await sshExec(boxAlias, "cloud-init status --wait >/dev/null 2>&1 || true");
			// No key: the installer joins the tailnet itself, and `tailscale up` waits for
			// the user to approve the box on the page install() opens in their browser.
			progress(
				"Installing the engine and joining your tailnet: approve the box on the Tailscale page that opens in your browser, and press Connect there",
			);
			status = await install(boxAlias, { tailscale: true, browser: spec.browser !== false });
		}

		// Preinstall any requested agent CLIs (best-effort — the box is usable without
		// them, and the OAuth login is a separate step the user does after).
		for (const agentId of spec.agents ?? []) {
			progress(`Installing ${getAgent(agentId)?.label ?? agentId}`);
			try {
				await installAgent(boxAlias, agentId);
			} catch (err) {
				progress(
					`Couldn't install ${agentId}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
		return status;
	}

	async function installAgent(alias: string, agentId: string): Promise<InstallAgentResult> {
		const agent = getAgent(agentId);
		if (!agent?.install) throw new Error(`Don't know how to install "${agentId}".`);
		if (!backends.has(alias)) throw new Error(`Not connected to "${alias}".`);
		// Run the official installer in a login shell, then confirm the binary
		// resolves on either the login or interactive-login PATH (the engine
		// adopts ~/.bashrc via -ilc on startup and refresh).
		const remote = `bash -lc '${agent.install} && { command -v ${agent.bin} || DISABLE_AUTO_UPDATE=true bash -ilc "command -v ${agent.bin}" </dev/null 2>/dev/null; }'`;
		const result = await sshExec(alias, remote, {
			onData: (chunk) =>
				broadcast(HOST_CH.evtInstallLog, { dest: alias, chunk } satisfies InstallLogEvent),
		});
		if (result.code !== 0) {
			throw new Error(
				`Installing ${agent.label} on "${alias}" failed (exit ${result.code ?? "on a signal"}) — it may have installed but not landed on the login PATH.`,
			);
		}
		// The box's agent list now includes it — re-read the cached system:hello (it's what
		// statusOf serves) so the composer's env-agents update.
		await refreshInfo(alias);
		broadcastConnections();
		return { agentId, loginCommand: agent.loginCommand };
	}

	async function boxReadiness(alias: string): Promise<BoxReadiness> {
		if (!backends.has(alias)) throw new Error(`Not connected to "${alias}".`);
		const b64 = Buffer.from(READINESS_PROBE).toString("base64");
		let out = "";
		const r = await sshExec(alias, `echo ${b64} | base64 -d | bash -ls`, {
			onData: (chunk) => {
				out += chunk;
			},
		});
		if (r.code !== 0) {
			throw new Error(
				`Couldn't read "${alias}" readiness (ssh exited ${r.code ?? "on a signal"}).`,
			);
		}
		const val = (k: string) => out.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1]?.trim() ?? "";
		return {
			gh: {
				installed: val("gh_installed") === "1",
				signedIn: val("gh_signed_in") === "1",
				login: val("gh_login") || undefined,
			},
			gitName: val("git_name") || undefined,
			gitEmail: val("git_email") || undefined,
			tailscaleKeyExpiry: val("ts_key_expiry") || undefined,
		};
	}

	// GitHub access is the box's own (github-access.ts on the engine), so these go
	// straight to that box's engine rather than through the aggregate. They need the
	// box held: the caller connects (and wakes) it first, as Run on does.
	function heldBox(alias: string): Backend {
		const backend = backends.get(alias);
		if (!backend) throw new Error(`Not connected to "${alias}".`);
		return backend;
	}
	// SSH boxes reinstall this app's own release (install(), pinned, the same path
	// a connect heals with). A Tailscale box has no SSH to install over, so its
	// engine updates itself to the latest release and comes back on its own: the
	// connection drops and the usual reconnect picks the new version up.
	async function updateBox(alias: string): Promise<BoxUpdateResult> {
		if (updates.has(alias)) throw new Error("An update is already running for this box.");
		if (resolveTransport(db, alias) !== "ws") {
			if (!canUpdateBoxes()) {
				throw new Error("Only a released build of Ateam updates boxes over SSH.");
			}
			// install() hands back a box it already holds without running anything, and
			// Update is only offered on a held box, so it was a no-op. Let the box go
			// first: the installer runs, restarting the engine under it anyway, and
			// install() connects it again on the new release. A failed install holds it
			// again as it was.
			updates.set(alias, null);
			release(alias);
			try {
				await install(alias);
			} catch (err) {
				void reconnect(alias);
				throw err;
			} finally {
				clearUpdate(alias);
				broadcastConnections();
			}
			return { via: "ssh" };
		}
		const box = heldBox(alias);
		const timer = setTimeout(() => {
			clearUpdate(alias);
			broadcastConnections();
		}, 5 * 60_000);
		timer.unref();
		updates.set(alias, timer);
		broadcastConnections();
		try {
			const started = await withTimeout(
				box.handle(CH.systemUpdate, []) as Promise<BoxUpdateStarted>,
				CONNECT_TIMEOUT_MS,
			);
			return { via: "self", ...started };
		} catch (err) {
			if (updates.get(alias) === timer) clearUpdate(alias);
			broadcastConnections();
			throw err;
		}
	}

	async function phoneAccess(alias: string): Promise<HostStatus> {
		// Over SSH only: a box reached over Tailscale is on the tailnet already, and
		// the installer needs a shell on it.
		if (resolveTransport(db, alias) === "ws") {
			throw new Error(`${alias} is reached over Tailscale, so it has its network port already.`);
		}
		// The box stays held, so its board stays on screen while `tailscale up` waits for
		// the user, which can be minutes. The installer's engine restart drops the relay by
		// itself (`ateam attach` exits with the daemon) and the desktop reconnects; a run
		// that fails before that leaves the box as it was.
		return install(alias, { tailscale: true, rerun: true });
	}
	// The GitHub access each box last reported. Read once when it connects, and again
	// whenever its panel reads it or a token is connected there, so a token close to
	// expiring, or refused, marks the box without its panel open. A change has its own
	// event: "connections changed" would make the board reload every engine's
	// projects, once per box, each time Settings → Boxes reads them.
	const githubStatus = new Map<string, GithubAccessDTO>();
	function rememberGithub(alias: string, access: GithubAccessDTO): GithubAccessDTO {
		const before = githubStatus.get(alias);
		githubStatus.set(alias, access);
		if (!before || JSON.stringify(before) !== JSON.stringify(access)) {
			broadcast(HOST_CH.evtGithubChanged);
		}
		return access;
	}
	async function refreshGithub(alias: string): Promise<void> {
		try {
			await githubAccess(alias);
		} catch {
			// No dot from a box that couldn't say: its panel shows why when opened.
		}
	}
	// On the box itself (box.alwaysOn), which a Mac's settings sync never pushes, and
	// which the box then reports in hello. Its answer is kept on the held box's info,
	// so its page shows it without waiting for the next connect.
	async function setBoxAlwaysOn(alias: string, on: boolean): Promise<{ sleeps: boolean | null }> {
		const backend = heldBox(alias);
		// No provider puts it to sleep (null), or an engine too old to say (undefined):
		// nothing it would act on.
		if (!infos.get(alias)?.provider) return { sleeps: null };
		const r = (await withTimeout(
			backend.handle(CH.settingsUpdate, [{ box: { alwaysOn: on } }]) as Promise<SettingsResult>,
			CONNECT_TIMEOUT_MS,
		)) as SettingsResult;
		const sleeps = r.settings.box?.alwaysOn !== true && r.settings.engine.idleSleepMinutes > 0;
		const info = infos.get(alias);
		if (info?.provider) info.provider = { ...info.provider, sleeps };
		recordConnection(db, { hostAlias: alias, sleeps });
		broadcastConnections();
		return { sleeps };
	}

	async function dotfilesStatus(alias: string): Promise<DotfilesStatus> {
		return (await heldBox(alias).handle(CH.dotfilesStatus, [])) as DotfilesStatus;
	}
	async function prepareDotfiles(alias: string, config: DotfilesConfig): Promise<DotfilesPlan> {
		return (await heldBox(alias).handle(CH.dotfilesPrepare, [config])) as DotfilesPlan;
	}
	async function applyDotfiles(alias: string, planId: string): Promise<DotfilesStatus> {
		return (await heldBox(alias).handle(CH.dotfilesApply, [planId])) as DotfilesStatus;
	}
	async function proxyStatus(alias: string): Promise<ProxyStatus> {
		return (await heldBox(alias).handle(CH.proxyStatus, [])) as ProxyStatus;
	}
	async function updateProxy(alias: string, patch: ProxyPatch): Promise<ProxyStatus> {
		return (await heldBox(alias).handle(CH.proxyUpdate, [patch])) as ProxyStatus;
	}
	async function checkProxy(alias: string): Promise<ProxyCheck> {
		return (await heldBox(alias).handle(CH.proxyCheck, [])) as ProxyCheck;
	}
	async function githubAccess(alias: string): Promise<GithubAccessDTO> {
		const access = (await heldBox(alias).handle(CH.githubAccessStatus, [])) as GithubAccessDTO;
		return rememberGithub(alias, access);
	}
	async function connectGithub(alias: string, token: string): Promise<GithubAccessDTO> {
		const access = (await heldBox(alias).handle(CH.githubAccessConnect, [
			token,
		])) as GithubAccessDTO;
		return rememberGithub(alias, access);
	}
	function githubStatuses(): Record<string, GithubAccessDTO> {
		return Object.fromEntries(githubStatus);
	}
	async function checkGithub(alias: string, repos?: string[]): Promise<RepoAccessDTO[]> {
		return (await heldBox(alias).handle(CH.githubAccessCheck, [repos ?? null])) as RepoAccessDTO[];
	}

	function machineBackend(alias: string | null): Backend {
		return alias === null ? local : heldBox(alias);
	}
	async function accountsList(alias: string | null): Promise<AccountsSnapshotDTO> {
		return (await machineBackend(alias).handle(CH.accountsList, [])) as AccountsSnapshotDTO;
	}
	async function accountsAdd(
		alias: string | null,
		input: AddAccountInput,
	): Promise<AddAccountResult> {
		const backend = machineBackend(alias);
		const res = (await backend.handle(CH.accountsAdd, [input])) as AddAccountResult;
		// Register the login PTY so TerminalView's ptyWrite/ptyResize/ptySnapshot
		// route to the owning remote box instead of falling back to this Mac.
		agg.learn(backend, res);
		return res;
	}
	async function accountsRelogin(
		alias: string | null,
		input: ReloginAccountInput,
	): Promise<ReloginAccountResult> {
		const backend = machineBackend(alias);
		const res = (await backend.handle(CH.accountsRelogin, [input])) as ReloginAccountResult;
		agg.learn(backend, res);
		return res;
	}
	async function accountsRename(
		alias: string | null,
		input: RenameAccountInput,
	): Promise<AgentAccountDTO> {
		return (await machineBackend(alias).handle(CH.accountsRename, [input])) as AgentAccountDTO;
	}
	async function accountsRemove(alias: string | null, input: RemoveAccountInput): Promise<void> {
		await machineBackend(alias).handle(CH.accountsRemove, [input]);
	}
	async function accountsSetDefault(
		alias: string | null,
		input: SetDefaultAccountInput,
	): Promise<AccountsSnapshotDTO> {
		return (await machineBackend(alias).handle(CH.accountsSetDefault, [
			input,
		])) as AccountsSnapshotDTO;
	}
	async function accountsRefreshQuota(
		alias: string | null,
		input?: RefreshQuotaInput,
	): Promise<AccountsSnapshotDTO> {
		return (await machineBackend(alias).handle(
			CH.accountsRefreshQuota,
			input ? [input] : [],
		)) as AccountsSnapshotDTO;
	}

	async function provision(alias: string, input: { cloneUrl: string }): Promise<ProjectDTO> {
		// Provisioning targets a SPECIFIC engine — the aggregate routes by learned id,
		// but there's no id on the box yet, so call that backend's clone directly.
		// Starting a task there is the user's action that may wake it.
		await connect(alias, false, { wake: true }); // idempotent if already held
		const backend = backends.get(alias);
		if (!backend) throw new Error(`Not connected to "${alias}"`);
		return backend.handle(CH.projectsClone, [input]) as Promise<ProjectDTO>;
	}

	const router: Router = {
		methods: local.methods,
		handle: (method, args, ctx) =>
			method === CH.settingsGet || method === CH.settingsUpdate
				? settingsCall(method, args)
				: method === CH.credentialsGet || method === CH.credentialsUpdate
					? credentialsCall(method, args)
					: agg.handle(method, args, ctx),
		release: (client) => local.release?.(client),
		handleFor: (ownerId, method, args) => agg.handleFor(ownerId, method, args),
		ownerKind: (ownerId) => agg.ownerKindOf(ownerId),
	};

	// Rehydrate the board on launch. A box's tasks exist for the aggregate only while
	// its engine is HELD, and a cold start holds none — which is why creating one
	// remote task made all the others appear: that connect is what put the box back
	// into the union. So every box we've reached before (`known`) is put back on the
	// board at once from its kept board (offline.ts), then reconnected. Detached and
	// in parallel: the board must never wait on a box that's asleep, and each connect
	// broadcasts its own arrival, which swaps the live engine in under the same cards.
	//
	// Except a box that is asleep: an SSH connect wakes it, so reconnecting at
	// launch would wake every sleeping box, each for a whole idle window, just
	// because the app started. Those stay asleep until used, their cards shown from
	// the kept board, and are tried again later the same careful way (reconnect()).
	// Each provider's own CLI answers for its boxes without waking any
	// (sleepingAliases); a provider that can't answer leaves its boxes to be
	// reconnected as before.
	const known = listConnections(db).filter((c) => c.known);
	for (const c of known) {
		const stand = standIn(c.alias);
		if (stand) backendList.push(stand); // the aggregate reads this same array
	}
	void sleepingAliases(known.map((c) => c.alias)).then((sleeping) => {
		for (const c of known) {
			if (sleeping.has(c.alias)) {
				asleep.add(c.alias);
				scheduleReconnect(c.alias);
				continue;
			}
			void connect(c.alias).catch((err: unknown) => {
				noteFailure(c.alias, err);
				scheduleReconnect(c.alias);
			});
		}
		if (asleep.size > 0) broadcastConnections();
	});
	/** Why a connect nobody awaits failed, kept for the connections list to show. */
	function noteFailure(alias: string, err: unknown): void {
		// A host:port box a provider puts to sleep can't be asked whether it sleeps
		// without waking it, so it was tried instead. Not answering is what a
		// sleeping one does: show it asleep (it wakes when used), not as broken. Not a
		// box that last said it's always on: not answering is then a real failure.
		if (boxWakeOf(db, alias) && boxSleepsOf(db, alias) !== false) {
			asleep.add(alias);
			broadcastConnections();
			return;
		}
		// Unreachable, asleep, or an upgrade that didn't take. connect() already closed
		// its own transport, and the connections list still renders the box from the
		// offline cache, so leaving it disconnected is the honest outcome. The REASON,
		// though, is only known here: this is the one connect nobody awaits, so record
		// it instead of dropping it. Without that, a failed upgrade looks exactly like
		// a sleeping box, and the message explaining it dies in this catch.
		// A box that is merely BEHIND is not an error any more: connect() upgrades it
		// over SSH and comes back held, which is the only path that reaches an SSH box
		// without waiting for a user gesture.
		connectFailures.set(alias, err instanceof Error ? err.message : String(err));
		broadcastConnections();
	}

	async function editorUrl(taskId: string): Promise<{ url: string } | { needsInstall: true }> {
		// Ask the OWNING engine to have its editor up before deciding how to reach it.
		const res = (await agg.handleFor(taskId, CH.editorOpen, [taskId])) as EditorOpenResult;
		if ("needsInstall" in res) return res;
		const ep: EditorEndpointDTO = res;
		const backend = agg.ownerOf.get(taskId);
		if (!backend || backend.kind === "local") return { url: `http://127.0.0.1:${ep.port}` };
		let alias: string | null = null;
		for (const [a, b] of backends) if (b === backend) alias = a;
		if (!alias) throw new Error("This task's box is no longer connected.");
		const ws = endpointUrl(alias);
		// A ws box is reached over the tailnet, where the engine relays its loopback
		// editor (box-relay.ts), so the alias's own host is the editor's host.
		if (ws) return { url: `http://${new URL(ws).hostname}:${ep.port}` };
		// ssh: the forward was opened at connect time against the DEFAULT port; a box
		// overriding ATEAM_EDITOR_PORT would answer somewhere the tunnel doesn't reach.
		if (ep.port !== DEFAULT_EDITOR_PORT)
			throw new Error(
				`"${alias}" runs its editor on port ${ep.port}, but the ssh forward targets ${DEFAULT_EDITOR_PORT}. Unset ATEAM_EDITOR_PORT on the box.`,
			);
		return { url: `http://127.0.0.1:${editorLocalPort(alias)}` };
	}

	async function browserUrl(taskId: string, terminalId?: string): Promise<{ url: string }> {
		const backend = agg.ownerOf.get(taskId);
		if (!backend || backend.kind === "local")
			throw new Error(
				"This task runs on this Mac, so its browser is your own Chrome: use the Chrome button.",
			);
		let view = (await agg.handleFor(taskId, CH.browserView, [taskId, true, terminalId])) as
			| BrowserViewDTO
			| { host: string };
		let alias: string | null = null;
		for (const [a, b] of backends) if (b === backend) alias = a;
		if (!alias) throw new Error("This task's box is no longer connected.");
		if ("host" in view) {
			const target = view.host;
			const found = [...links].find(([name, link]) => {
				const at = linkUrlOf({ alias: name, wsAddr: link.wsAddr });
				return "url" in at && at.url === target;
			});
			if (!found)
				throw new Error(
					`Connect this Mac to the shared browser host ${target} to open its screen.`,
				);
			alias = found[0];
			view = (await found[1].rpc.call(CH.sharedBrowserView)) as BrowserViewDTO;
		}
		const ws = endpointUrl(alias);
		const base = ws
			? `http://${new URL(ws).hostname}:${view.port}`
			: `http://127.0.0.1:${browserLocalPort(alias)}`;
		return { url: browserViewUrl(base, view.password, view.controlToken) };
	}

	return {
		router,
		list: async (): Promise<HostConnection[]> =>
			listConnections(db).map((c) => ({
				...c,
				...(asleep.has(c.alias) && { asleep: true }),
				...(updates.has(c.alias) && { updating: true }),
			})),
		connect,
		disconnect,
		forget,
		connected,
		origins,
		failures,
		canUpdateBoxes,
		githubStatuses,
		editorUrl,
		browserUrl,
		provision,
		install,
		createBox,
		installAgent,
		boxReadiness,
		updateBox,
		phoneAccess,
		setBoxAlwaysOn,
		dotfilesStatus,
		prepareDotfiles,
		applyDotfiles,
		proxyStatus,
		updateProxy,
		checkProxy,
		githubAccess,
		connectGithub,
		checkGithub,
		accountsList,
		accountsAdd,
		accountsRelogin,
		accountsRename,
		accountsRemove,
		accountsSetDefault,
		accountsRefreshQuota,
		secretsStatus,
		saveSecrets,
		providerOptions,
		wakeStatus,
		saveWakeAccount,
		judgeGrammar,
		boxLink: (alias) => links.get(alias) ?? null,
		heldBoxes: () => [...links.keys()],
		probeConnections,
		pairingStatus,
		pairingInvite,
		pairingRevoke,
		pairingLock,
		phonePairing,
		onBoxChange(cb) {
			boxListeners.add(cb);
			return () => boxListeners.delete(cb);
		},
		onLocked(cb) {
			lockListeners.add(cb);
			return () => lockListeners.delete(cb);
		},
	};
}

/** Register the connection-control IPC channels against a host. Call once. */
export function registerHostIpc(host: Host): void {
	ipcMain.handle(HOST_CH.list, () => host.list());
	ipcMain.handle(HOST_CH.connect, (_e, alias: string | null, opts?: ConnectOptions) =>
		host.connect(alias, false, opts),
	);
	ipcMain.handle(HOST_CH.disconnect, (_e, alias: string) => host.disconnect(alias));
	ipcMain.handle(HOST_CH.forget, (_e, alias: string) => host.forget(alias));
	ipcMain.handle(HOST_CH.connected, () => host.connected());
	ipcMain.handle(HOST_CH.origins, () => host.origins());
	ipcMain.handle(HOST_CH.failures, () => host.failures());
	ipcMain.handle(HOST_CH.canUpdateBoxes, () => host.canUpdateBoxes());
	ipcMain.handle(HOST_CH.appRelease, () => app.getVersion());
	ipcMain.handle(HOST_CH.boxGithub, () => host.githubStatuses());
	ipcMain.handle(HOST_CH.pairingStatus, (_e, alias: string) => host.pairingStatus(String(alias)));
	ipcMain.handle(HOST_CH.pairingInvite, (_e, alias: string) => host.pairingInvite(String(alias)));
	ipcMain.handle(HOST_CH.pairingRevoke, (_e, alias: string, id: string) =>
		host.pairingRevoke(String(alias), String(id)),
	);
	ipcMain.handle(HOST_CH.pairingLock, (_e, alias: string) => host.pairingLock(String(alias)));
	ipcMain.handle(HOST_CH.phonePairing, (_e, aliases?: unknown) =>
		host.phonePairing(Array.isArray(aliases) ? aliases.map(String) : undefined),
	);
	ipcMain.handle(HOST_CH.provision, (_e, alias: string, input: { cloneUrl: string }) =>
		host.provision(alias, input),
	);
	ipcMain.handle(HOST_CH.install, (_e, dest: string, opts?: { wsAddr?: string }) =>
		host.install(dest, opts),
	);
	ipcMain.handle(HOST_CH.createBox, (_e, spec: CreateBoxSpec) => host.createBox(spec));
	ipcMain.handle(HOST_CH.installAgent, (_e, alias: string, agentId: string) =>
		host.installAgent(alias, agentId),
	);
	ipcMain.handle(HOST_CH.boxReadiness, (_e, alias: string) => host.boxReadiness(alias));
	ipcMain.handle(HOST_CH.updateBox, (_e, alias: string) => host.updateBox(alias));
	ipcMain.handle(HOST_CH.phoneAccess, (_e, alias: string) => host.phoneAccess(alias));
	ipcMain.handle(HOST_CH.boxAlwaysOn, (_e, alias: string, on: boolean) =>
		host.setBoxAlwaysOn(alias, on === true),
	);
	ipcMain.handle(HOST_CH.dotfilesStatus, (_e, alias: string) => host.dotfilesStatus(alias));
	ipcMain.handle(HOST_CH.prepareDotfiles, (_e, alias: string, config: DotfilesConfig) =>
		host.prepareDotfiles(alias, config),
	);
	ipcMain.handle(HOST_CH.applyDotfiles, (_e, alias: string, id: string) =>
		host.applyDotfiles(alias, id),
	);
	ipcMain.handle(HOST_CH.proxyStatus, (_e, alias: string) => host.proxyStatus(alias));
	ipcMain.handle(HOST_CH.updateProxy, (_e, alias: string, patch: ProxyPatch) =>
		host.updateProxy(alias, patch),
	);
	ipcMain.handle(HOST_CH.checkProxy, (_e, alias: string) => host.checkProxy(alias));
	ipcMain.handle(HOST_CH.githubAccess, (_e, alias: string) => host.githubAccess(alias));
	ipcMain.handle(HOST_CH.connectGithub, (_e, alias: string, token: string) =>
		host.connectGithub(alias, token),
	);
	ipcMain.handle(HOST_CH.checkGithub, (_e, alias: string, repos?: string[]) =>
		host.checkGithub(alias, repos),
	);
	ipcMain.handle(HOST_CH.accountsList, (_e, alias: string | null) => host.accountsList(alias));
	ipcMain.handle(HOST_CH.accountsAdd, (_e, alias: string | null, input: AddAccountInput) =>
		host.accountsAdd(alias, input),
	);
	ipcMain.handle(HOST_CH.accountsRelogin, (_e, alias: string | null, input: ReloginAccountInput) =>
		host.accountsRelogin(alias, input),
	);
	ipcMain.handle(HOST_CH.accountsRename, (_e, alias: string | null, input: RenameAccountInput) =>
		host.accountsRename(alias, input),
	);
	ipcMain.handle(HOST_CH.accountsRemove, (_e, alias: string | null, input: RemoveAccountInput) =>
		host.accountsRemove(alias, input),
	);
	ipcMain.handle(
		HOST_CH.accountsSetDefault,
		(_e, alias: string | null, input: SetDefaultAccountInput) =>
			host.accountsSetDefault(alias, input),
	);
	ipcMain.handle(
		HOST_CH.accountsRefreshQuota,
		(_e, alias: string | null, input?: RefreshQuotaInput) =>
			host.accountsRefreshQuota(alias, input),
	);
	// The user's own browser, where they are signed in to GitHub (an Electron window
	// is not). github.com pages only: the renderer never gets a general opener.
	ipcMain.handle(HOST_CH.openGithub, async (_e, url: string) => {
		const parsed = new URL(url);
		if (parsed.protocol !== "https:" || parsed.hostname !== "github.com") {
			throw new Error("Only github.com pages open from here.");
		}
		await shell.openExternal(parsed.toString());
	});
	// Where Create a box's Hetzner token and Tailscale key are made, in the user's own
	// browser, signed in there. These two consoles only.
	ipcMain.handle(HOST_CH.openConsole, async (_e, url: string) => {
		const parsed = new URL(url);
		const consoles = ["console.hetzner.com", "console.tailscale.com"];
		if (parsed.protocol !== "https:" || !consoles.includes(parsed.hostname)) {
			throw new Error("Only Hetzner's and Tailscale's consoles open from here.");
		}
		await shell.openExternal(parsed.toString());
	});
	ipcMain.handle(HOST_CH.secretsStatus, () => host.secretsStatus());
	ipcMain.handle(
		HOST_CH.saveSecrets,
		(_e, patch: { hetznerToken?: string; tailscaleAuthKey?: string }) => host.saveSecrets(patch),
	);
	ipcMain.handle(HOST_CH.providerOptions, (_e, token?: string) => host.providerOptions(token));
	ipcMain.handle(HOST_CH.wakeStatus, () => host.wakeStatus());
	ipcMain.handle(
		HOST_CH.saveWakeAccount,
		(_e, providerId: string, values: Record<string, string> | null) =>
			host.saveWakeAccount(providerId, values),
	);
	ipcMain.handle(HOST_CH.judgeGrammar, (_e, draft: string, issues: GrammarJudgeIssue[]) =>
		host.judgeGrammar(draft, issues),
	);
}
