// The links this box holds to other boxes (cross-box, protocol v30), so its
// agents list and message the tasks there and its Lead reaches them.
//
// Each link is a pairing of kind "box" on the box it reaches (pairing.ts). The Mac,
// which holds every box, sets them up (links:set): it asks the other box for a
// one-time code and hands it here, and this box redeems it on its own connection,
// so the token never leaves the two boxes. The other box then holds the link to
// task updates and to reading the board and sending messages (rpc.ts BOX_METHODS).
// On a box that isn't locked there is nothing to redeem: the link connects as any
// device may, and says it is a link, which narrows what it is sent.
//
// Kept in <data dir>/links.json, readable by the owner alone like pairings.json,
// read once at start and written on every change.
//
// A link can also run over a connection the other machine opened (attach, v40):
// the user's Mac, which no box can dial, reached back down the connection it
// holds to this box (offerExtension), and on the Mac itself the boxes it holds.
// Such a link is never stored or redialled: it lasts while its connection does.

import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	type AggregateBackend,
	type BoxLinkCause,
	type BoxLinkDTO,
	type BoxLinksSetDTO,
	type BrowserAccess,
	CH,
	type ClientTransport,
	createRpcClient,
	isLeadPair,
	isLeadRole,
	LEAD_CH,
	LEAD_CHAT_RELAY_RPC,
	LEAD_ROLE,
	type LeadPair,
	type LeadRole,
	pairingClient,
	type RemoteSenderDTO,
	type RpcClient,
	SECRET_NAME,
	type SystemInfo,
	type TaskDTO,
	withTimeout,
	wsClientTransport,
} from "@ateam/protocol";
import WebSocket from "ws";
import type { PeerRelay } from "./engine";
import type { Diagnosis } from "./link-diagnosis";
import { type PeerSearch, type PeerView, peerAddress, type SendResult } from "./peer-messages";
import type { RpcExtension } from "./rpc";
import { BROWSER_TIMEOUT, type BrowserReply, type BrowserService } from "./shared-browser";
import { needsTailscaleNc, tailscaleNc } from "./tailnet";

export const LINKS_FILE = "links.json";

/** Which Mac a link offer comes from, whatever it is called now: a Mac's hostname
 *  changes with the network it is on. Its engine's installation id, hashed, since a
 *  box is never told an installation id (rpc.ts system:hello). */
export function macLinkId(installationId: string | null | undefined): string | undefined {
	if (!installationId) return undefined;
	return createHash("sha256").update(`ateam mac link ${installationId}`).digest("hex").slice(0, 32);
}

/** A message for a task on a linked machine (deliver). */
interface LinkMessage {
	to: string;
	body: string;
	hop: number;
	from: Omit<RemoteSenderDTO, "box">;
	/** The task's id, as find gave it: `to` may be a terminal address naming it. */
	taskId?: string;
}

/** An attached link's key: the Mac's id when it sent one, else the name it gave. */
const attachKey = (name: string, id?: string) => (id ? `id:${id}` : name);

/** Waits before trying a link again; the last one repeats while it stays down. */
export const LINK_RETRY_MS: readonly number[] = [5_000, 15_000, 30_000, 60_000];

/** How many tasks the linked machines together add to one listing an agent
 *  asks for, each an equal share of it (at least one). With this machine's own
 *  PEER_SEARCH_LIMIT that is 50 tasks at most, about 30,000 characters: under
 *  what the agents take in one tool result (Claude Code saves one over 50,000
 *  characters to a file, Codex cuts one over about 12,000 tokens). */
export const LINKED_BUDGET = 25;

/** How long one call over a link may take: a box gone half-open never answers. */
export const LINK_CALL_TIMEOUT_MS = 10_000;

/** How long a box's secret request waits on the Mac: its queue, Touch ID and
 *  the command together (the Mac gives up on its own at SECRET_WAIT_MS in
 *  mac-secrets.ts, a little sooner, and says why). */
export const MAC_SECRET_TIMEOUT_MS = 135_000;

/** A secret's name as a box may ask for it (protocol). Never starts with `-`, so
 *  the Mac's command never reads it as an option. */
export { SECRET_NAME };

/** How often an attached link is asked whether it is still there. A laptop that
 *  goes to sleep closes nothing, and a box never hears from its clients unasked,
 *  so only silence says the machine is gone. */
export const LINK_PROBE_MS = 15_000;

interface StoredLink {
	browserAccess?: BrowserAccess;
	/** Last confirmed by this link, so losing it gives an unknown role. */
	leadPair?: LeadPair;
	id?: string;
	name: string;
	url: string;
	token: string | null;
	/** This link's device id on the other box, once paired there. */
	device: string | null;
}

interface LinksFile {
	heldFallback?: true;
	relayKey?: string;
	mainGrant?: { pairId: string; key: string; allowControl?: true };
	macBrowserDevice?: string;
	leadPair?: LeadPair;
	version: 1;
	/** What the Mac calls this box: how its agents are named on the others. */
	self: string | null;
	links: StoredLink[];
}

export type LinkConnector = (url: string) => { transport: ClientTransport; close(): void };

interface Live {
	opening?: Promise<void>;
	stored: StoredLink;
	supportsLeadRole?: true;
	supportsMainChat?: true;
	supportsMainChatControl?: true;
	/** Confirmed by a live LEAD_ROLE.authority / changed reply on the current rpc. */
	authorityConfirmed?: boolean;
	/** Fresh per connection to this peer, so clients resync after an upstream reconnect. */
	connectedId?: string;
	rpc: RpcClient | null;
	close: (() => void) | null;
	state: BoxLinkDTO["state"];
	reason?: string;
	/** The dial's own state and error behind the current diagnosis, so a repeat retry keeps it. */
	rawState?: "unreachable" | "refused";
	rawReason?: string;
	/** Why it failed before the other box answered, when this box could tell. */
	cause?: BoxLinkCause;
	/** A stored link's next dial; an attached link's check that it still answers. */
	timer: ReturnType<typeof setTimeout> | null;
	attempt: number;
	stopped: boolean;
	/** An attached link's connection that stopped answering: out of use, and
	 *  asked again every so often, until it answers or ends. */
	quiet: RpcClient | null;
	/** Why an attached link is out of reach once its connection ends or goes quiet. */
	away?: string;
	/** The same object for the life of the link, so the Lead's router keeps
	 *  routing a task to it across reconnects. */
	backend: AggregateBackend;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A link's socket: dialled directly, or through `tailscale nc` from a box whose
 *  Tailscale runs in userspace mode (boxd), which can't dial the tailnet itself. */
export function tailnetConnector(log: (line: string) => void): LinkConnector {
	return (url) => {
		const { hostname, port } = new URL(url);
		if (!needsTailscaleNc(hostname)) return wsClientTransport(url, WebSocket as never);
		const at = Number(port) || 80;
		const onStderr = (line: string) => log(`[ateam] tailscale nc ${hostname}:${at}: ${line}`);
		class ThroughTailscale extends WebSocket {
			constructor(address: string) {
				super(address, {
					createConnection: () => tailscaleNc(hostname, at, { onStderr }) as never,
				});
			}
		}
		return wsClientTransport(url, ThroughTailscale as never);
	};
}

export class BoxLinks implements PeerRelay {
	private readonly path: string;
	private readonly connect: LinkConnector;
	private readonly log: (line: string) => void;
	private readonly retryMs: readonly number[];
	private readonly callTimeoutMs: number;
	private readonly probeMs: number;
	private readonly diagnose: (url: string, failure: string) => Promise<Diagnosis | null>;
	private self: string | null = null;
	private macBrowserDevice?: string;
	private readonly browserMacs = new Map<string, RpcClient>();
	/** Paired Macs that read secrets for this box's sessions (v49), by device,
	 *  the latest offer last. */
	private readonly secretMacs = new Map<string, RpcClient>();
	private pair: LeadPair | null;
	private heldFallback: boolean;
	private offlineMain: string | null = null;
	private relayKey?: string;
	private mainGrant?: LinksFile["mainGrant"];
	/** Increments whenever an authority link confirms after (re)connecting. */
	private authEpoch = 0;
	// Role readers share a lightweight version check. A new link or pair never
	// inherits a previous connection’s confirmation.
	private historyProbe?: {
		rpc: RpcClient;
		pair: LeadPair;
		at: number;
		version: string | null;
		control: boolean;
		epoch: number;
		pending?: Promise<void>;
	};
	private mainProbe?: ReturnType<typeof setInterval>;
	private readonly authorityListeners = new Set<(pair: LeadPair | null) => void>();
	private readonly mainChatEventListeners = new Set<
		(payload: { id: string; event: unknown }) => void
	>();
	private readonly lives = new Map<string, Live>();
	/** The links over a connection the other machine opened, by name (attach). */
	private readonly attached = new Map<string, Live>();
	/** Which link a task lives behind, as the last listings showed. */
	private readonly where = new Map<string, Live>();
	private readonly taskListeners = new Set<(task: TaskDTO, backend: AggregateBackend) => void>();
	private readonly changeListeners = new Set<() => void>();
	private readonly browserAllowed: () => boolean;
	private readonly pairedMac: (device: string) => boolean;
	/** The links' backends, in the order they were added, for the Lead's router. */
	readonly backends: AggregateBackend[] = [];

	constructor(opts: {
		dataDir: string;
		browserAllowed?: () => boolean;
		pairedMac?: (device: string) => boolean;
		connect?: LinkConnector;
		log?: (line: string) => void;
		retryMs?: readonly number[];
		callTimeoutMs?: number;
		probeMs?: number;
		/** What this machine is called on the others, when no links:set says (the Mac). */
		self?: string;
		/** Why a dial failed (link-diagnosis.ts: the daemon's linkDiagnosis); null, or
		 *  none given, keeps the dial's own message. */
		diagnose?: (url: string, failure: string) => Promise<Diagnosis | null>;
	}) {
		this.path = join(opts.dataDir, LINKS_FILE);
		this.pairedMac = opts.pairedMac ?? (() => true);
		this.browserAllowed = opts.browserAllowed ?? (() => true);
		this.log = opts.log ?? (() => {});
		this.connect = opts.connect ?? tailnetConnector(this.log);
		this.retryMs = opts.retryMs ?? LINK_RETRY_MS;
		this.callTimeoutMs = opts.callTimeoutMs ?? LINK_CALL_TIMEOUT_MS;
		this.probeMs = opts.probeMs ?? LINK_PROBE_MS;
		this.diagnose = opts.diagnose ?? (async () => null);
		const f = this.read();
		this.macBrowserDevice = f.macBrowserDevice;
		this.pair = f.leadPair ?? null;
		this.heldFallback = !!this.pair && f.heldFallback === true;
		this.relayKey = f.relayKey;
		this.mainGrant = f.mainGrant;
		this.self = f.self ?? opts.self ?? null;
		let migrated = false;
		for (const stored of f.links) {
			if (!stored.id) {
				stored.id = randomUUID();
				migrated = true;
			}
			this.add(stored);
		}
		if (migrated) this.write();
	}

	/** Connect every stored link (the daemon's start). */
	start(): void {
		this.monitorMain();
		for (const l of this.lives.values()) void this.open(l, null);
	}

	/** Only the fallback decides, including after a restart with no desktop connected. */
	authority(): LeadRole | null {
		const pair = this.pair;
		if (!pair) return null;
		return {
			pair,
			self: pair.fallback,
			control: true,
			active: !this.heldFallback && this.mainReady(pair) ? "main" : "fallback",
			...(this.heldFallback && { held: true }),
		};
	}

	private async historyStatus(pair: LeadPair): Promise<LeadRole | null> {
		const main = this.primaryLink(pair);
		const rpc = main?.rpc;
		if (!pair.shareHistory || !rpc || !main.supportsMainChat || (!pair.mac && !this.relayKey))
			return this.authority();
		if (this.historyProbe?.rpc !== rpc || this.historyProbe.pair !== pair)
			this.historyProbe = { rpc, pair, at: 0, version: null, control: false, epoch: 0 };
		const probe = this.historyProbe;
		if (!probe.pending && Date.now() - probe.at >= 1000) {
			probe.at = Date.now();
			const checkControl = main.supportsMainChatControl === true;
			probe.pending = withTimeout(
				rpc.call(LEAD_ROLE.peerChat, [
					pair.id,
					this.relayKey,
					{ op: checkControl ? "probe" : "version" },
				]),
				this.callTimeoutMs,
				"main history",
			)
				.then(
					(value) => {
						if (checkControl && value && typeof value === "object") {
							const v = value as { version?: unknown; control?: unknown; epoch?: unknown };
							probe.version = typeof v.version === "string" ? v.version : null;
							probe.control = v.control === true;
							probe.epoch = typeof v.epoch === "number" && Number.isFinite(v.epoch) ? v.epoch : 0;
						} else {
							probe.version = typeof value === "string" ? value : null;
							probe.control = false;
							probe.epoch = 0;
						}
					},
					() => {
						probe.version = null;
						probe.control = false;
					},
				)
				.finally(() => {
					probe.pending = undefined;
				});
		}
		// An unavailable history service must never make a healthy authority
		// look disconnected. The shared probe can finish after this reply.
		if (probe.pending && (!probe.version || (pair.allowControl === true && !probe.control)))
			await withTimeout(probe.pending, 150, "main history").catch(() => {});
		const role = this.authority();
		const canControl =
			role?.active === "main" &&
			pair.allowControl === true &&
			main.supportsMainChatControl === true &&
			probe.control === true;
		return role && this.pair === pair && main.rpc === rpc && probe.version
			? {
					...role,
					relay: true,
					...(canControl && {
						relayControl: true as const,
						...(main.connectedId && {
							relaySession: probe.epoch ? `${main.connectedId}:${probe.epoch}` : main.connectedId,
						}),
					}),
					historyVersion: probe.version,
				}
			: role;
	}

	private primaryLink(pair: LeadPair): Live | undefined {
		if (!pair.mac) return [...this.lives.values()].find((l) => l.stored.name === pair.main);
		// A Mac by its id, so it stays the main under a new hostname; a pair made
		// before Macs sent one, by its name.
		if (pair.mainId) return this.attached.get(attachKey(pair.main, pair.mainId));
		// Two Macs going by that name: neither is taken for the main until the main
		// says which it is (the Mac's heal puts its id in the pair).
		const named = [...this.attached.values()].filter((l) => l.stored.name === pair.main);
		return named.length === 1 ? named[0] : undefined;
	}

	private mainReady(pair: LeadPair): boolean {
		const link = this.primaryLink(pair);
		return !!link?.rpc && (pair.mac || link.supportsLeadRole === true);
	}

	private monitorMain(): void {
		clearInterval(this.mainProbe);
		const pair = this.pair;
		// Attached Macs already have a periodic check. A dialled box normally
		// detects silence only when somebody calls it. Probe just the main box.
		if (!pair || pair.mac) return;
		this.mainProbe = setInterval(() => {
			const main = this.primaryLink(pair);
			if (main?.rpc) void this.ask(main, CH.systemHello, [], "the main Lead").catch(() => {});
		}, this.probeMs);
		this.mainProbe.unref?.();
	}

	configureLead(pair: unknown, previous: unknown): LeadRole | null {
		if (pair !== null && !isLeadPair(pair)) throw new Error("Invalid Lead pair.");
		if ((this.pair?.id ?? null) !== previous)
			throw new Error("The fallback configuration changed. Check the Lead settings again.");
		if (pair) {
			const existing = [...this.lives.values()].find((l) => isLeadPair(l.stored.leadPair));
			if (existing)
				throw new Error(
					`${existing.stored.name} already coordinates the shared Lead. Remove that fallback first.`,
				);
		}
		if (pair && (!this.mainReady(pair) || (this.self && this.self !== pair.fallback)))
			throw new Error(
				"Connect the main machine to this fallback first. Enable the Mac link for a laptop, or cross-box links for two boxes.",
			);
		const old = this.pair;
		const oldHeld = this.heldFallback;
		const oldKey = this.relayKey;
		this.pair = pair;
		if (!pair || pair.id !== old?.id) {
			this.heldFallback = false;
			this.relayKey = undefined;
		}
		this.historyProbe = undefined;
		try {
			this.write();
		} catch (error) {
			this.pair = old;
			this.heldFallback = oldHeld;
			this.relayKey = oldKey;
			throw error;
		}
		this.monitorMain();
		if (old && (!pair || pair.id !== old.id) && this.mainChatEventListeners.size > 0) {
			const prevMain = this.primaryLink(old);
			if (prevMain?.rpc && prevMain.supportsMainChatControl) {
				void prevMain.rpc
					.call(LEAD_ROLE.peerChat, [old.id, oldKey, { op: "unsubscribe" }])
					.catch(() => {});
			}
		}
		for (const cb of this.authorityListeners) cb(pair);
		return this.authority();
	}

	/** A role query on an observer takes one hop to the named fallback. A
	 * partition never promotes the observer or reuses a cached active answer. */
	async leadStatus(): Promise<LeadRole | null> {
		if (this.pair) return this.authority();
		const sources = [...this.lives.values()].filter((l) => isLeadPair(l.stored.leadPair));
		const source = sources[0];
		const pair = source?.stored.leadPair;
		if (!source || !pair) {
			this.offlineMain = null;
			return null;
		}
		const here = sources.length === 1 && !pair.mac && this.self === pair.main;
		const unknown: LeadRole = {
			self: this.self,
			pair,
			active: null,
			...(here && { control: true }),
		};
		if (here && this.offlineMain === pair.id) {
			unknown.active = "main";
			unknown.offline = true;
		}
		if (!source.rpc || !source.supportsLeadRole || sources.length !== 1) return unknown;
		try {
			const role = (await this.ask(
				source,
				LEAD_ROLE.authority,
				[],
				"the Lead fallback",
			)) as LeadRole | null;
			if (role === null) {
				this.offlineMain = null;
				return null;
			}
			if (!isLeadRole(role)) return unknown;
			if (role.pair.id !== pair.id || role.pair.fallback !== source.stored.name) return unknown;
			this.offlineMain = null;
			return { ...role, pair, self: this.self };
		} catch {
			return unknown;
		}
	}

	authorityEpoch(): number {
		return this.authEpoch;
	}

	/** Synchronous check for an already-authorized box-hosted main event stream.
	 *  Checks both the local grant AND that the fallback link still reports the
	 *  matching pair with sharing/control enabled (so removing the pair stops
	 *  streaming immediately even if grantRelay(null) was skipped). */
	matchesMainChatGrant(id: unknown, key: unknown, control = false): boolean {
		const grant = this.mainGrant;
		return (
			!!grant &&
			grant.pairId === id &&
			grant.key === key &&
			(!control || grant.allowControl === true)
		);
	}

	hasMainChatGrant(id: unknown, key: unknown, control = false): boolean {
		if (!this.matchesMainChatGrant(id, key, control)) return false;
		const sources = [...this.lives.values()].filter((l) => isLeadPair(l.stored.leadPair));
		if (sources.length !== 1) return false;
		const source = sources[0];
		if (!source?.rpc || source.authorityConfirmed !== true) return false;
		const pair = source.stored.leadPair;
		if (!pair) return false;
		return (
			pair.id === id &&
			pair.shareHistory === true &&
			(!control || pair.allowControl === true) &&
			!pair.mac &&
			this.self === pair.main
		);
	}

	/** Evaluate read, control, and active-main access in a single authority round trip. */
	async mainChatAccess(
		id: unknown,
		key: unknown,
	): Promise<{ read: boolean; control: boolean; active: boolean }> {
		const grant = this.mainGrant;
		if (!this.matchesMainChatGrant(id, key, false))
			return { read: false, control: false, active: false };
		const role = await this.leadStatus();
		if (
			!role ||
			grant !== this.mainGrant ||
			role.pair.id !== id ||
			role.pair.shareHistory !== true ||
			!role.active ||
			role.offline ||
			role.pair.mac ||
			role.self !== role.pair.main
		)
			return { read: false, control: false, active: false };
		const control = grant?.allowControl === true && role.pair.allowControl === true;
		return { read: true, control, active: role.active === "main" };
	}

	/** A box-hosted main accepts only the grant its owner's desktop installed.
	 * Role reports (visible to every linked box) never contain this key. */
	async acceptsMainChat(
		id: unknown,
		key: unknown,
		control = false,
		requireActive = false,
	): Promise<boolean> {
		if (!this.matchesMainChatGrant(id, key, control)) return false;
		const access = await this.mainChatAccess(id, key);
		return access.read && (!control || access.control) && (!requireActive || access.active);
	}

	private async controlLead(id: unknown, target: unknown) {
		if (target !== "main" && target !== "fallback") throw new Error("Choose a Lead.");
		if (!this.pair && target === "main") {
			const role = await this.leadStatus();
			if (
				role &&
				role.pair.id === id &&
				!role.pair.mac &&
				role.self === role.pair.main &&
				role.control &&
				(!role.active || role.offline)
			) {
				this.offlineMain = role.pair.id;
				return { ...role, active: "main", offline: true };
			}
		}
		const pair = this.requirePair(id);
		if (target === "main" && !this.mainReady(pair))
			throw new Error("Reconnect the main machine before handing control back.");
		const held = target === "fallback";
		if (held !== this.heldFallback) {
			this.heldFallback = held;
			try {
				this.write();
			} catch (e) {
				this.heldFallback = !held;
				throw e;
			}
			for (const cb of this.authorityListeners) cb(pair);
		}
		return this.authority();
	}

	private requirePair(id: unknown): LeadPair {
		if (!this.pair || this.pair.id !== id)
			throw new Error("The Lead pair changed. Reopen the chat.");
		return this.pair;
	}

	private forwardMainChatEvent(rpc: RpcClient, payload: unknown): void {
		const pair = this.pair;
		const p = payload as { id?: unknown; event?: unknown } | null;
		if (
			!pair ||
			!pair.shareHistory ||
			!pair.allowControl ||
			!p ||
			p.id !== pair.id ||
			p.event === undefined
		)
			return;
		const main = this.primaryLink(pair);
		if (!main || main.rpc !== rpc || !main.supportsMainChat || !main.supportsMainChatControl)
			return;
		const out = { id: pair.id, event: p.event };
		for (const cb of this.mainChatEventListeners) cb(out);
	}

	private async handleMainChat(id: unknown, arg: unknown, callerId?: string): Promise<unknown> {
		const pair = this.requirePair(id);
		const req = arg as { op?: unknown; method?: unknown; args?: unknown } | null;
		const op = req?.op;
		if (op === "rpc") {
			if (!pair.allowControl) throw new Error("Main history is read-only.");
			const isCallRelease =
				req?.method === LEAD_CH.callActive && Array.isArray(req.args) && req.args[0] === false;
			if (!isCallRelease && this.authority()?.active !== "main")
				throw new Error(
					`The Lead is now on ${pair.fallback}. Return control to ${pair.main} to send.`,
				);
			if (
				typeof req?.method !== "string" ||
				!(LEAD_CHAT_RELAY_RPC as readonly string[]).includes(req.method)
			)
				throw new Error("Unknown Lead method.");
		} else if (op !== "snapshot" && op !== "older") {
			throw new Error("Main history is read-only.");
		}
		const main = this.primaryLink(pair);
		if (
			!pair.shareHistory ||
			!main?.rpc ||
			!main.supportsMainChat ||
			(op === "rpc" && !main.supportsMainChatControl) ||
			(!pair.mac && !this.relayKey)
		)
			throw new Error("The main chat is unavailable. Reopen the active Lead.");
		if (op === "rpc") {
			// Slow chat actions (like opening an OpenAI voice session) must not mark
			// the main link silent or trigger failover: the health probe decides that.
			const timeoutMs = req?.method === LEAD_CH.callStart ? 25_000 : 15_000;
			const payload =
				callerId && req && typeof req === "object" ? { ...req, caller: callerId } : arg;
			return withTimeout(
				main.rpc.call(LEAD_ROLE.peerChat, [id, this.relayKey, payload]),
				timeoutMs,
				"the main chat",
			);
		}
		return this.ask(main, LEAD_ROLE.peerChat, [id, this.relayKey, arg], "the main chat");
	}

	/** Scoped extension for LEAD_ROLE.mainChat so live mainChatEvent frames only go
	 *  to authenticated user clients that actually opened the relayed main chat. */
	mainChatExtension(): RpcExtension {
		return {
			methods: [LEAD_ROLE.mainChat],
			handle: async (method, [id, arg], callerId) => {
				if (method === LEAD_ROLE.mainChat) return await this.handleMainChat(id, arg, callerId);
				throw new Error("Unknown Lead method.");
			},
			subscribe: (send) => {
				const cb = (payload: { id: string; event: unknown }) =>
					send(LEAD_ROLE.mainChatEvent, payload);
				this.mainChatEventListeners.add(cb);
				return () => {
					this.mainChatEventListeners.delete(cb);
					if (this.mainChatEventListeners.size === 0 && this.pair) {
						const main = this.primaryLink(this.pair);
						if (main?.rpc && main.supportsMainChatControl) {
							void main.rpc
								.call(LEAD_ROLE.peerChat, [this.pair.id, this.relayKey, { op: "unsubscribe" }])
								.catch(() => {});
						}
					}
				};
			},
		};
	}

	leadExtension(): RpcExtension {
		return {
			methods: [
				LEAD_ROLE.authority,
				LEAD_ROLE.status,
				LEAD_ROLE.configure,
				LEAD_ROLE.control,
				LEAD_ROLE.relayKey,
				LEAD_ROLE.grantRelay,
			],
			handle: async (method, [id, arg, extra]) => {
				switch (method) {
					case LEAD_ROLE.authority:
						return this.authority();
					case LEAD_ROLE.status:
						return this.pair && id !== false ? this.historyStatus(this.pair) : this.leadStatus();
					case LEAD_ROLE.configure:
						return this.configureLead(id, arg);
					case LEAD_ROLE.control:
						return this.controlLead(id, arg);
					case LEAD_ROLE.grantRelay: {
						if (
							typeof id !== "string" ||
							(arg !== null && (typeof arg !== "string" || arg.length !== 36)) ||
							(extra !== undefined && typeof extra !== "boolean")
						)
							throw new Error("Invalid main chat grant.");
						if (arg === null && this.mainGrant?.pairId !== id) return;
						const old = this.mainGrant;
						this.mainGrant =
							arg === null
								? undefined
								: { pairId: id, key: arg, ...(extra === true && { allowControl: true as const }) };
						try {
							this.write();
						} catch (e) {
							this.mainGrant = old;
							throw e;
						}
						return;
					}
					case LEAD_ROLE.relayKey:
						this.requirePair(id);
						if (!this.relayKey) {
							this.relayKey = randomUUID();
							try {
								this.write();
							} catch (e) {
								this.relayKey = undefined;
								throw e;
							}
						}
						return this.relayKey;
					default:
						throw new Error("Unknown Lead method.");
				}
			},
			subscribe: (send) => {
				const cb = (pair: LeadPair | null) => send(LEAD_ROLE.changed, pair);
				this.authorityListeners.add(cb);
				return () => this.authorityListeners.delete(cb);
			},
		};
	}

	private async watchAuthority(l: Live, rpc: RpcClient): Promise<void> {
		const remember = (pair: unknown) => {
			if (l.rpc !== rpc || l.stopped) return;
			if (pair !== null && (!isLeadPair(pair) || pair.fallback !== l.stored.name)) return;
			if (!l.authorityConfirmed) {
				l.authorityConfirmed = true;
				this.authEpoch++;
			}
			if (
				l.stored.leadPair?.id === pair?.id &&
				l.stored.leadPair?.main === pair?.main &&
				l.stored.leadPair?.mac === pair?.mac &&
				l.stored.leadPair?.mainId === pair?.mainId &&
				l.stored.leadPair?.shareHistory === pair?.shareHistory &&
				l.stored.leadPair?.allowControl === pair?.allowControl
			)
				return;
			if (pair) l.stored.leadPair = pair;
			else delete l.stored.leadPair;
			this.write();
		};
		let changed = false;
		rpc.on(LEAD_ROLE.changed, (value) => {
			changed = true;
			remember(value);
		});
		const role = (await this.ask(l, LEAD_ROLE.authority, [], "its Lead role")) as LeadRole | null;
		if (!changed && (role === null || isLeadRole(role))) remember(role?.pair ?? null);
	}

	/** links:list: every link and how it is doing. */
	status(): BoxLinkDTO[] {
		return [...this.lives.values()].map((l) => ({
			id: l.stored.id,
			name: l.stored.name,
			url: l.stored.url,
			state: l.state,
			...(l.reason ? { reason: l.reason } : {}),
			...(l.cause && (l.state === "unreachable" || l.state === "refused")
				? { cause: l.cause }
				: {}),
			device: l.stored.device,
			...(l.stored.browserAccess && { browserAccess: l.stored.browserAccess }),
		}));
	}

	defaultHost(): string | null {
		if (!this.browserAllowed()) return null;
		if (this.macBrowserDevice && !this.pairedMac(this.macBrowserDevice)) {
			this.macBrowserDevice = undefined;
			this.write();
		}
		if (this.macBrowserDevice) return `mac:${this.macBrowserDevice}`;
		return [...this.lives.values()].find((l) => l.stored.browserAccess)?.stored.url ?? null;
	}

	access(url: string): BrowserAccess | undefined {
		return this.lives.get(url)?.stored.browserAccess;
	}

	/** A host can reduce its grant or revoke it independently, including while this box is offline. */
	private restrictBrowser(l: Live, access: unknown): void {
		const current = l.stored.browserAccess;
		if (!current || (access !== null && !(access === "browser" && current === "computer"))) return;
		if (access === null) delete l.stored.browserAccess;
		else l.stored.browserAccess = "browser";
		this.write();
	}

	selectBrowser(url: unknown, access: unknown): void {
		if (access && !this.browserAllowed())
			throw new Error("Make this box private before sharing a browser.");
		const l = typeof url === "string" ? this.lives.get(url) : undefined;
		if (!l || !l.stored.device) throw new Error("Pair this box with the browser host first.");
		if (access !== null && access !== "browser" && access !== "computer")
			throw new Error("Unknown browser access.");
		if (access && this.defaultHost() && this.defaultHost() !== url)
			throw new Error("Disconnect the previous shared browser first.");
		if (access) l.stored.browserAccess = access;
		else delete l.stored.browserAccess;
		this.write();
	}

	offerBrowserMac(device: string, rpc: RpcClient): (withdraw?: boolean) => void {
		this.browserMacs.set(device, rpc);
		return (withdraw) => {
			if (this.browserMacs.get(device) !== rpc) return;
			if (withdraw && this.macBrowserDevice === device) {
				this.macBrowserDevice = undefined;
				this.write();
			}
			this.browserMacs.delete(device);
		};
	}

	/** A paired Mac reads secrets for this box while its connection lasts. */
	offerSecretMac(device: string, rpc: RpcClient): () => void {
		this.secretMacs.delete(device);
		this.secretMacs.set(device, rpc);
		return () => {
			if (this.secretMacs.get(device) === rpc) this.secretMacs.delete(device);
		};
	}

	/** Whether a linked, paired Mac offered to read secrets for this private box. */
	hasSecretMac(): boolean {
		return (
			this.browserAllowed() && [...this.secretMacs.keys()].some((device) => this.pairedMac(device))
		);
	}

	/**
	 * One secret for a session on this box, from the Mac that offered to read
	 * them (the latest, if several did). The Mac asks the user and runs its own
	 * command; this box only names the secret. Nothing here keeps the value.
	 */
	async macSecret(
		session: { taskId: string; terminalId: string },
		name: string,
		signal?: AbortSignal,
	): Promise<string> {
		if (!SECRET_NAME.test(name)) throw new Error(`"${name.slice(0, 40)}" is not a secret's name.`);
		if (!this.browserAllowed())
			throw new Error(
				"Make this box private (pair it with your Mac) before it asks the Mac for secrets.",
			);
		const offered = [...this.secretMacs].filter(([device]) => this.pairedMac(device));
		const rpc = offered.at(-1)?.[1];
		if (!rpc)
			throw new Error(
				"No Mac linked with this box reads secrets. Open Ateam on the Mac, link it with this box, and set Secrets for boxes in Settings → Boxes.",
			);
		signal?.throwIfAborted();
		const id = randomUUID();
		const cancel = () => void rpc.call(CH.macSecretRead, [session, { cancel: id }]).catch(() => {});
		signal?.addEventListener("abort", cancel, { once: true });
		try {
			const value = await withTimeout(
				rpc.call(CH.macSecretRead, [session, { id, name }]),
				MAC_SECRET_TIMEOUT_MS,
				"the Mac",
			);
			if (typeof value !== "string" || !value) throw new Error("The Mac sent no value.");
			return value;
		} catch (e) {
			// Gone quiet or timed out here: the Mac stops waiting for the user too.
			if (!signal?.aborted) cancel();
			throw e;
		} finally {
			signal?.removeEventListener("abort", cancel);
		}
	}

	selectMac(device: string, select?: boolean): boolean {
		if (!this.browserAllowed() || !this.browserMacs.has(device))
			throw new Error("Connect and pair this Mac first.");
		if (select === true && this.defaultHost() && this.defaultHost() !== `mac:${device}`)
			throw new Error("Disconnect the selected browser host first.");
		if (select !== undefined && (select || this.macBrowserDevice === device)) {
			this.macBrowserDevice = select ? device : undefined;
			this.write();
		}
		return this.macBrowserDevice === device;
	}

	async request(
		url: string,
		service: BrowserService,
		body: string,
		session?: { taskId: string; terminalId: string },
		signal?: AbortSignal,
	): Promise<BrowserReply> {
		if (!this.browserAllowed())
			throw new Error("Make this box private before using a shared browser.");
		if (url.startsWith("mac:")) {
			if (!session || service !== "taskwindow" || url !== this.defaultHost())
				throw new Error("Sharing this Mac browser is turned off.");
			const rpc = this.browserMacs.get(url.slice(4));
			if (!rpc) throw new Error("The Mac browser is offline. Open Ateam on the Mac.");
			// A Mac asleep keeps its connection open, so the call would wait out BROWSER_TIMEOUT.
			if ([...this.attached.values()].some((l) => l.quiet === rpc))
				throw new Error("The Mac stopped answering: it may be asleep or offline.");
			signal?.throwIfAborted();
			const cancel = () => {
				let message;
				try {
					message = JSON.parse(body);
				} catch {
					return;
				}
				if (message?.method !== "tools/call") return;
				const notification = JSON.stringify({
					jsonrpc: "2.0",
					method: "notifications/cancelled",
					params: { requestId: message.id },
				});
				void rpc.call(CH.macBrowserCall, [session, notification]).catch(() => {});
			};
			signal?.addEventListener("abort", cancel, { once: true });
			try {
				return await withTimeout(
					rpc.call(CH.macBrowserCall, [session, body]) as Promise<BrowserReply>,
					BROWSER_TIMEOUT,
					"the Mac browser",
				);
			} finally {
				signal?.removeEventListener("abort", cancel);
			}
		}
		const l = this.lives.get(url);
		if (
			!l?.stored.browserAccess ||
			(service === "desktop" && l.stored.browserAccess !== "computer")
		)
			throw new Error("Sharing this browser or desktop is turned off.");
		if (!l.rpc && !l.stopped && l.state !== "refused") await this.open(l, null);
		if (!l.rpc || l.stopped) {
			const hint = l.state === "unreachable" ? "Check that the host is running and reachable." : "";
			throw new Error(
				[`The browser host ${l.stored.name} is ${l.state}.`, hint, l.reason]
					.filter(Boolean)
					.join(" "),
			);
		}
		if (
			!this.browserAllowed() ||
			!l.stored.browserAccess ||
			(service === "desktop" && l.stored.browserAccess !== "computer")
		)
			throw new Error("Sharing this browser or desktop is turned off.");
		// A slow tool must never mark the board link unreachable. A lost reply does
		// not tell us whether a click landed, so a tool call is never replayed.
		try {
			return await withTimeout(
				l.rpc.call(CH.sharedBrowserCall, [service, body]) as Promise<BrowserReply>,
				BROWSER_TIMEOUT,
				"the browser host",
			);
		} catch (err) {
			const reason = message(err);
			if (/timed out|connection closed|fetch failed/i.test(reason))
				throw new Error(
					`Lost the reply from ${l.stored.name}. The action may have happened. Check the browser before trying it again.`,
				);
			throw err;
		}
	}

	/** links:set: hold exactly these links. One held already (the same url) is
	 *  kept, renamed if need be; a new one, or one given a code, pairs with that
	 *  code first. Answers once each new connection has gone one way or the other. */
	async set(input: unknown): Promise<BoxLinkDTO[]> {
		const req = parseSet(input);
		this.self = req.self;
		const want = new Map(req.links.map((w) => [w.url, w]));
		for (const [url, l] of this.lives) {
			if (want.has(url)) continue;
			this.dropStored(l);
		}
		const opening: Promise<void>[] = [];
		for (const w of req.links) {
			const held = this.lives.get(w.url);
			if (!held) {
				const l = this.add({
					id: randomUUID(),
					name: w.name,
					url: w.url,
					token: null,
					device: null,
				});
				opening.push(this.open(l, w.code ?? null));
			} else {
				held.stored.name = w.name;
				if (w.code) opening.push(this.open(held, w.code));
			}
		}
		this.write();
		await Promise.all(opening);
		this.changed();
		return this.status();
	}

	/** Remove only the stored links observed by the desktop. An old request can be
	 * retried even if a different link has since taken the same address. */
	remove(input: unknown): BoxLinkDTO[] {
		if (!Array.isArray(input)) throw new Error("Expected a list of stored links.");
		const expected = new Map<string, string | null>();
		for (const item of input) {
			if (
				!item ||
				typeof item.id !== "string" ||
				!(item.device === null || typeof item.device === "string")
			)
				throw new Error("Expected a link ID and its pairing.");
			expected.set(item.id, item.device);
		}
		const removed = [...this.lives.values()].filter(
			(l) => l.stored.id && expected.get(l.stored.id) === l.stored.device,
		);
		if (!removed.length) return this.status();
		const urls = new Set(removed.map((l) => l.stored.url));
		this.write([...this.lives.values()].filter((l) => !urls.has(l.stored.url)));
		for (const l of removed) this.dropStored(l);
		this.changed();
		return this.status();
	}

	private dropStored(l: Live): void {
		this.stop(l);
		this.lives.delete(l.stored.url);
		this.backends.splice(this.backends.indexOf(l.backend), 1);
		for (const [task, at] of this.where) if (at === l) this.where.delete(task);
	}

	/** The box a backend is, by the name the Mac gave it, or null for none. */
	nameOf(backend: AggregateBackend | undefined): string | null {
		for (const l of this.all()) if (l.backend === backend) return l.stored.name;
		return null;
	}

	/** Hold a link to the machine `name` over `rpc`, a connection that machine
	 *  opened or this one already holds: nothing is dialled or stored. Returns the
	 *  call for when that connection ends; the link then stays, out of reach for
	 *  the reason `away`, until it is attached again or dropped. A Mac that sends
	 *  its `id` (macLinkId) is held by it: back under a new name, it replaces the
	 *  link it left rather than leaving it behind out of reach. */
	attach(
		name: string,
		rpc: RpcClient,
		away: string,
		mainChat = false,
		mainChatControl = false,
		id?: string,
	): (withdraw?: boolean) => void {
		const key = attachKey(name, id);
		let l = this.attached.get(key);
		if (l && l.stored.name !== name) {
			this.drop(key);
			l = undefined;
		}
		// Its link from before it sent an id, left when that connection ended (not one
		// asleep on a connection still open, which may be another Mac of that name).
		const before = id ? this.attached.get(name) : undefined;
		if (before && !before.rpc && !before.quiet) this.drop(name);
		const fresh = !l;
		if (!l) {
			l = this.make({ name, url: `attached:${name}`, token: null, device: null });
			this.attached.set(key, l);
			this.backends.push(l.backend);
		}
		const held = l;
		held.rpc = rpc;
		held.connectedId = randomUUID();
		held.supportsMainChat = mainChat ? true : undefined;
		held.supportsMainChatControl = mainChat && mainChatControl ? true : undefined;
		held.quiet = null;
		held.away = away;
		held.state = "connected";
		held.reason = undefined;
		const off = rpc.on("taskUpdated", (task) => {
			for (const cb of this.taskListeners) cb(task as TaskDTO, held.backend);
		});
		const offChat = rpc.on(LEAD_ROLE.mainChatEvent, (payload) =>
			this.forwardMainChatEvent(rpc, payload),
		);
		// Its connection may go quiet without ending (a closed lid): ask it now and then.
		if (held.timer) clearInterval(held.timer);
		held.timer = setInterval(() => void this.check(held), this.probeMs);
		held.timer.unref?.();
		if (fresh) this.changed();
		this.log(`[ateam] linked to ${name}, over a connection already open`);
		return (withdraw = false) => {
			off();
			offChat();
			// Only the connection this link is on now: an earlier one ending late is old news.
			if (held.rpc !== rpc && held.quiet !== rpc) return;
			if (withdraw) {
				this.drop(key);
				return;
			}
			// Its Mac is back, held by its id (attach): nothing waits on this one now.
			if (!id && [...this.attached].some(([k, x]) => k !== key && x.stored.name === name)) {
				this.drop(key);
				return;
			}
			if (held.timer) clearInterval(held.timer);
			held.timer = null;
			held.rpc = null;
			held.quiet = null;
			held.state = "unreachable";
			held.reason = away;
			this.log(`[ateam] ${name} is out of reach: that connection ended`);
		};
	}

	/** Forget an attached link (its machine withdrew, or was forgotten), by the
	 *  name it was attached under, or `id:<id>` for a Mac that sent one. */
	drop(key: string): void {
		const l = this.attached.get(key);
		if (!l) return;
		this.attached.delete(key);
		if (l.timer) clearInterval(l.timer);
		l.timer = null;
		l.rpc = null;
		l.quiet = null;
		this.backends.splice(this.backends.indexOf(l.backend), 1);
		for (const [task, at] of this.where) if (at === l) this.where.delete(task);
		this.changed();
	}

	/** A linked box's task changed (what the Lead follows its tasks by). */
	onTaskUpdated(cb: (task: TaskDTO, backend: AggregateBackend) => void): () => void {
		this.taskListeners.add(cb);
		return () => this.taskListeners.delete(cb);
	}

	/** The set of links changed (one added or dropped). */
	onChange(cb: () => void): () => void {
		this.changeListeners.add(cb);
		return () => this.changeListeners.delete(cb);
	}

	dispose(): void {
		clearInterval(this.mainProbe);
		for (const l of this.all()) this.stop(l);
	}

	// ---- what this box's agents reach through (PeerRelay) ----

	active(): boolean {
		return this.lives.size > 0 || this.attached.size > 0;
	}

	async list(search: string | undefined): Promise<{
		peers: (PeerView & { box: string })[];
		more: boolean;
		unreachable: { box: string; reason: string }[];
	}> {
		const peers: (PeerView & { box: string })[] = [];
		const unreachable: { box: string; reason: string }[] = [];
		let more = false;
		const links = this.all();
		const share = Math.max(1, Math.floor(LINKED_BUDGET / Math.max(1, links.length)));
		const answers = await Promise.all(
			links.map(async (l) => {
				try {
					return { l, got: await this.peersOf(l, { search }) };
				} catch (e) {
					return { l, error: message(e) };
				}
			}),
		);
		for (const a of answers) {
			const box = a.l.stored.name;
			if (!("got" in a) || !a.got) {
				unreachable.push({ box, reason: a.error ?? "it didn't answer" });
				continue;
			}
			if (a.got.more || a.got.peers.length > share) more = true;
			// Every task it named routes a message there, listed or not. A machine on
			// this version sends its working and waiting tasks first, then the most
			// recently active (peer-messages.ts listPeers); an older one, its board as it is.
			for (const [i, p] of a.got.peers.entries()) {
				this.where.set(p.taskId, a.l);
				if (i >= share) continue;
				const { you: _you, ...view } = p;
				peers.push({ ...view, box });
			}
		}
		return { peers, more, unreachable };
	}

	async find(to: string): Promise<{ box: string; taskId: string } | { box: null; reason: string }> {
		const known = this.where.get(to);
		if (known?.rpc && this.all().includes(known)) return { box: known.stored.name, taskId: to };
		const want = to.toLowerCase();
		const hits: { l: Live; taskId: string }[] = [];
		const unreachable: string[] = [];
		await Promise.all(
			this.all().map(async (l) => {
				try {
					const got = await this.peersOf(l, { recipient: to });
					for (const p of got.peers) {
						this.where.set(p.taskId, l);
						if (p.taskId === to || p.name.toLowerCase() === want || p.branch.toLowerCase() === want)
							hits.push({ l, taskId: p.taskId });
					}
				} catch {
					unreachable.push(l.stored.name);
				}
			}),
		);
		const [hit] = hits;
		if (hits.length === 1 && hit) return { box: hit.l.stored.name, taskId: hit.taskId };
		if (hits.length > 1)
			return {
				box: null,
				reason: `"${to}" matches several tasks (${hits.map((h) => h.l.stored.name).join(", ")}); use a task id from list_peers`,
			};
		const asked = unreachable.length > 0 ? `. Couldn't ask: ${unreachable.join(", ")}` : "";
		return {
			box: null,
			reason: `no task "${to}" on this box or the boxes it links to; call list_peers for ids${asked}`,
		};
	}

	async deliver(box: string, msg: LinkMessage): Promise<SendResult> {
		// Two Macs can go by one name (each held by its id): the one the task was
		// found on (find), reachable or not, else the one connected now.
		const named = this.all().filter((x) => x.stored.name === box);
		const at = this.where.get(msg.taskId ?? peerAddress(msg.to).task);
		const l = at && named.includes(at) ? at : (named.find((x) => x.rpc) ?? named[0]);
		return this.deliverTo(l, box, msg);
	}

	private async deliverTo(l: Live | undefined, box: string, msg: LinkMessage): Promise<SendResult> {
		if (!l?.rpc)
			return { ok: false, reason: `the box ${box} can't be reached right now; try again later` };
		try {
			const res = (await this.ask(
				l,
				CH.peersSendFromBox,
				[
					{
						to: msg.to,
						body: msg.body,
						hop: msg.hop,
						from: { ...msg.from, box: this.self ?? "another box" },
					},
				],
				"the message",
			)) as SendResult;
			return { ok: res.ok, reason: `on the box ${box}: ${res.reason}` };
		} catch (e) {
			return { ok: false, reason: `the box ${box} didn't take it: ${message(e)}` };
		}
	}

	/** The Lead here messages a task on the linked box behind `backend`. It goes as
	 *  a message from this box's Lead, which that box weighs as a colleague's
	 *  request: a link never speaks with the user's own weight. */
	asLead(backend: AggregateBackend, to: string, body: string): Promise<SendResult> {
		const l = this.all().find((x) => x.backend === backend);
		if (!l) return Promise.resolve({ ok: false, reason: "that box isn't linked any more" });
		return this.deliverTo(l, l.stored.name, {
			to,
			body,
			hop: 1,
			from: { taskId: "lead", name: "Lead", agent: "Lead", lead: true },
		});
	}

	// ---- connections ----

	/** Every link: the stored ones, then the attached. */
	private all(): Live[] {
		return [...this.lives.values(), ...this.attached.values()];
	}

	private add(stored: StoredLink): Live {
		const l = this.make(stored);
		this.lives.set(stored.url, l);
		this.backends.push(l.backend);
		return l;
	}

	private make(stored: StoredLink): Live {
		const l: Live = {
			stored,
			rpc: null,
			close: null,
			state: "connecting",
			timer: null,
			attempt: 0,
			stopped: false,
			quiet: null,
			backend: {
				kind: "remote",
				handle: (method, args) => {
					if (!l.rpc) throw new Error(`The box ${l.stored.name} can't be reached right now.`);
					return this.ask(l, method, args, method);
				},
			},
		};
		return l;
	}

	/** One call over a link, capped. With no answer in time the link is taken as
	 *  gone (silent), so the calls after this one don't each wait as long too. */
	private ask(l: Live, method: string, args: unknown[], what: string): Promise<unknown> {
		const rpc = l.rpc;
		if (!rpc) return Promise.reject(new Error(l.reason ?? "not connected"));
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.silent(l, rpc);
				reject(new Error(`${what} timed out after ${this.callTimeoutMs}ms`));
			}, this.callTimeoutMs);
			rpc.call(method, args).then(
				(v) => {
					clearTimeout(timer);
					resolve(v);
				},
				(e) => {
					clearTimeout(timer);
					reject(e);
				},
			);
		});
	}

	/** A link whose connection is open but no longer answers: a machine asleep, or
	 *  one that dropped off the network without a goodbye. A stored link is closed
	 *  and dialled again, as when its connection ends. An attached one can't be
	 *  dialled, so it is set aside and asked again (check) until it answers. */
	private silent(l: Live, rpc: RpcClient): void {
		if (l.rpc !== rpc) return;
		l.rpc = null;
		l.authorityConfirmed = false;
		if ([...this.attached.values()].includes(l)) {
			l.quiet = rpc;
			l.state = "unreachable";
			l.reason = l.away;
			this.log(`[ateam] ${l.stored.name} stopped answering: out of reach until it does`);
			return;
		}
		const close = l.close;
		// Before closing, so that connection's own close finds nothing left to do.
		l.close = null;
		close?.();
		this.down(l, "unreachable", "it stopped answering");
	}

	/** Ask an attached link whether it is still there: in use, to notice a silence
	 *  before a call has to wait for it; set aside, to take it back once it answers. */
	private async check(l: Live): Promise<void> {
		const rpc = l.rpc ?? l.quiet;
		if (!rpc) return;
		try {
			await withTimeout(rpc.call(CH.systemHello), this.callTimeoutMs, "it");
		} catch {
			this.silent(l, rpc);
			return;
		}
		if (l.quiet !== rpc) return;
		l.quiet = null;
		l.rpc = rpc;
		l.connectedId = randomUUID();
		l.state = "connected";
		l.reason = undefined;
		l.rawState = undefined;
		l.rawReason = undefined;
		l.cause = undefined;
		this.log(`[ateam] ${l.stored.name} answers again`);
	}

	private async peersOf(
		l: Live,
		query: { search?: string; recipient?: string },
	): Promise<{ peers: PeerView[]; more: boolean }> {
		const got = (await this.ask(l, CH.peersList, [query], "its tasks")) as PeerView[] | PeerSearch;
		return Array.isArray(got) ? { peers: got, more: false } : got;
	}

	/** Connect (again), pairing first with `code` when the Mac handed one over. */
	private open(l: Live, code: string | null): Promise<void> {
		if (!code && l.opening) return l.opening;
		const opening = this.connectLink(l, code).finally(() => {
			if (l.opening === opening) l.opening = undefined;
		});
		l.opening = opening;
		return opening;
	}

	private async connectLink(l: Live, code: string | null): Promise<void> {
		if (l.timer) clearTimeout(l.timer);
		l.timer = null;
		l.close?.();
		l.rpc = null;
		l.state = "connecting";
		let conn: ReturnType<LinkConnector>;
		try {
			conn = this.connect(l.stored.url);
		} catch (e) {
			const raw = message(e);
			this.down(l, "unreachable", raw, true);
			return this.explain(l, raw);
		}
		const rpc = createRpcClient(conn.transport);
		rpc.on("browserAccessChanged", (access) => {
			if (l.close === conn.close && !l.stopped) this.restrictBrowser(l, access);
		});
		l.close = conn.close;
		let up = false;
		let answered = false;
		conn.transport.onClose?.(() => {
			// Only the connection this link is on now: an earlier one closing late is old news.
			if (l.close !== conn.close || l.stopped) return;
			l.rpc = null;
			if (up) this.down(l, "unreachable", "the connection dropped");
		});
		try {
			const hello = (await withTimeout(
				rpc.call(CH.systemHello, [
					{ link: true, ...(l.stored.token ? { token: l.stored.token } : {}) },
				]),
				this.callTimeoutMs,
				"the box",
			)) as SystemInfo;
			answered = true;
			if (l.close !== conn.close || l.stopped) return;
			if (code) {
				const grant = await withTimeout(
					pairingClient(rpc).redeem(code, this.self ?? "box", "box"),
					this.callTimeoutMs,
					"pairing",
				);
				l.stored.token = grant.token;
				l.stored.device = grant.device.id;
				this.write();
			} else if (hello.pairing?.state === "needed") {
				this.restrictBrowser(l, null);
				conn.close();
				return this.down(
					l,
					"refused",
					"It's private to its paired devices, and this link isn't one of them. Turning cross-box off and on again on the Mac pairs it.",
				);
			}
			if (l.close !== conn.close || l.stopped) return;
			if (!code) this.restrictBrowser(l, hello.browserAccess);
			l.rpc = rpc;
			l.connectedId = randomUUID();
			l.state = "connected";
			l.reason = undefined;
			l.rawState = undefined;
			l.rawReason = undefined;
			l.cause = undefined;
			l.attempt = 0;
			up = true;
			l.supportsLeadRole = hello.supportsLeadRole;
			l.supportsMainChat = hello.supportsMainChat;
			l.supportsMainChatControl =
				hello.supportsMainChat && hello.supportsMainChatControl ? true : undefined;
			if (l.supportsLeadRole === true)
				await this.watchAuthority(l, rpc).catch((e) =>
					this.log(`[ateam] Lead role on ${l.stored.name}: ${message(e)}`),
				);
			rpc.on("taskUpdated", (task) => {
				for (const cb of this.taskListeners) cb(task as TaskDTO, l.backend);
			});
			rpc.on(LEAD_ROLE.mainChatEvent, (payload) => this.forwardMainChatEvent(rpc, payload));
			this.log(`[ateam] linked to ${l.stored.name}`);
		} catch (e) {
			conn.close();
			if (l.close !== conn.close || l.stopped) return;
			const raw = message(e);
			this.down(l, code ? "refused" : "unreachable", raw, !answered);
			if (!answered) this.explain(l, raw);
		}
	}

	/** Find out why a dial failed and say so in place of the dial's own message, unless
	 *  the link has moved on by then (connected, dialled again, or dropped). */
	private explain(l: Live, raw: string): void {
		const { state, attempt } = l;
		void this.diagnose(l.stored.url, raw)
			.then((d) => {
				if (l.stopped || l.state !== state || l.attempt !== attempt) return;
				if (d) {
					l.reason = d.reason;
					l.cause = d.cause;
				} else {
					l.reason = raw;
					l.cause = undefined;
				}
			})
			.catch((e) => {
				if (!l.stopped && l.state === state && l.attempt === attempt) {
					l.reason = raw;
					l.cause = undefined;
				}
				this.log(`[ateam] why ${l.stored.name} is out of reach: ${message(e)}`);
			});
	}

	/** Not connected, and why; try again later unless it was dropped. */
	private down(
		l: Live,
		state: "unreachable" | "refused",
		reason: string,
		keepDiagnosis = false,
	): void {
		l.rpc = null;
		l.authorityConfirmed = false;
		const keep =
			keepDiagnosis && l.rawState === state && l.rawReason === reason && l.cause !== undefined;
		l.state = state;
		l.rawState = keepDiagnosis ? state : undefined;
		l.rawReason = keepDiagnosis ? reason : undefined;
		if (!keep) {
			l.reason = reason;
			l.cause = undefined;
		}
		if (l.stopped) return;
		const wait = this.retryMs[Math.min(l.attempt, this.retryMs.length - 1)] ?? 60_000;
		l.attempt++;
		l.timer = setTimeout(() => void this.open(l, null), wait);
		l.timer.unref?.();
	}

	private stop(l: Live): void {
		l.stopped = true;
		if (l.timer) clearTimeout(l.timer);
		l.timer = null;
		l.close?.();
		l.close = null;
		l.rpc = null;
		l.authorityConfirmed = false;
		l.quiet = null;
	}

	private changed(): void {
		for (const cb of this.changeListeners) cb();
	}

	// ---- the file ----

	private read(): LinksFile {
		const empty: LinksFile = { version: 1, self: null, links: [] };
		if (!existsSync(this.path)) return empty;
		try {
			const raw = JSON.parse(readFileSync(this.path, "utf8")) as Partial<LinksFile>;
			const links = Array.isArray(raw.links) ? raw.links.filter(isStored) : [];
			return {
				...(typeof raw.macBrowserDevice === "string" && { macBrowserDevice: raw.macBrowserDevice }),
				...(isLeadPair(raw.leadPair) ? { leadPair: raw.leadPair } : {}),
				...(raw.heldFallback === true && { heldFallback: true }),
				...(typeof raw.relayKey === "string" && { relayKey: raw.relayKey }),
				...(typeof raw.mainGrant?.pairId === "string" &&
					typeof raw.mainGrant.key === "string" && {
						mainGrant: {
							pairId: raw.mainGrant.pairId,
							key: raw.mainGrant.key,
							...(raw.mainGrant.allowControl === true && { allowControl: true as const }),
						},
					}),
				version: 1,
				self: typeof raw.self === "string" ? raw.self : null,
				links,
			};
		} catch (e) {
			this.log(`[ateam] ${LINKS_FILE} is unreadable, so this box holds no links: ${message(e)}`);
			return empty;
		}
	}

	private write(lives = [...this.lives.values()]): void {
		const f: LinksFile = {
			...(this.macBrowserDevice && { macBrowserDevice: this.macBrowserDevice }),
			...(this.pair ? { leadPair: this.pair } : {}),
			...(this.heldFallback && { heldFallback: true }),
			...(this.relayKey && { relayKey: this.relayKey }),
			...(this.mainGrant && { mainGrant: this.mainGrant }),
			version: 1,
			self: this.self,
			links: lives.map((l) => l.stored),
		};
		mkdirSync(dirname(this.path), { recursive: true });
		const tmp = `${this.path}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(f, null, 2)}\n`, { mode: 0o600 });
		renameSync(tmp, this.path);
		chmodSync(this.path, 0o600);
	}
}

/** Why a computer that offered itself isn't reached once its connection is gone. */
export const OFFER_AWAY = "Ateam isn't open on it, or it is asleep";

/**
 * links:offer and links:withdraw, on one connection (v40). The computer on the
 * other end, which no box can dial (the user's Mac), joins this box's links for
 * as long as that connection lasts: this box reaches it back down the connection
 * (`back`, duplex.ts), where it serves a link's narrow share and nothing else.
 * `close` is for when the connection ends.
 */
export function offerExtension(
	links: BoxLinks,
	back: ClientTransport,
	callTimeoutMs: number = LINK_CALL_TIMEOUT_MS,
	trusted = false,
): RpcExtension & { close(): void } {
	let rpc: RpcClient | null = null;
	let name: string | null = null;
	/** The Mac's id (macLinkId), from a Mac that sends one. */
	let id: string | undefined;
	let generation = 0;
	let dropBrowser: ((withdraw?: boolean) => void) | undefined;
	let dropSecrets: (() => void) | undefined;
	let detach: ((withdraw?: boolean) => void) | null = null;
	return {
		methods: [CH.linksOffer, CH.linksWithdraw, CH.macBrowserSelect, CH.linksSecrets],
		handle: async (method, args, desktop) => {
			if (method === CH.macBrowserSelect) {
				if (!desktop || !dropBrowser || typeof args[0] !== "boolean")
					throw new Error("Pair and link this Mac first.");
				return links.selectMac(desktop, args[0]);
			}
			// The linked Mac's secrets command was set or cleared (v49).
			if (method === CH.linksSecrets) {
				if (!desktop || !rpc || name === null || typeof args[0] !== "boolean")
					throw new Error("Pair and link this Mac first.");
				dropSecrets?.();
				dropSecrets = args[0] ? links.offerSecretMac(desktop, rpc) : undefined;
				return;
			}
			const current = ++generation;
			if (method === CH.linksWithdraw) {
				dropBrowser?.(true);
				dropBrowser = undefined;
				dropSecrets?.();
				dropSecrets = undefined;
				detach?.(true);
				detach = null;
				name = null;
				id = undefined;
				return;
			}
			const raw = (args[0] ?? {}) as {
				name?: unknown;
				id?: unknown;
				sessionBrowser?: unknown;
				secrets?: unknown;
			};
			const want = typeof raw.name === "string" ? raw.name.trim().slice(0, 100) : "";
			if (!want) throw new Error("Say what this computer is called (name).");
			// The prefix keys a Mac by its id (attachKey): a name can't take one's place.
			if (want.startsWith("id:")) throw new Error(`"${want}" can't name a computer here.`);
			const wantId =
				typeof raw.id === "string" && raw.id.trim() ? raw.id.trim().slice(0, 100) : undefined;
			if (links.status().some((l) => l.name === want))
				throw new Error(`A box linked here is called "${want}" already.`);
			rpc ??= createRpcClient(back);
			// It has to answer on the way back before anything here counts on it.
			const info = (await withTimeout(
				rpc.call(CH.systemHello),
				callTimeoutMs,
				"the computer",
			)) as SystemInfo;
			if (generation !== current) throw new Error("This link offer has ended.");
			dropBrowser?.();
			dropBrowser = undefined;
			dropSecrets?.();
			dropSecrets = undefined;
			// Withdrawn when it now says it is another machine; under a new name only,
			// attach replaces its link itself.
			detach?.(id !== wantId || (!wantId && name !== want));
			detach = links.attach(
				want,
				rpc,
				OFFER_AWAY,
				(!!desktop || trusted) && info?.supportsMainChat === true,
				(!!desktop || trusted) && info?.supportsMainChatControl === true,
				wantId,
			);
			name = want;
			id = wantId;
			// Only a Mac paired with this box, as for its Chrome: a link from an open
			// box's connection carries no desktop.
			if (desktop && raw.secrets === true) dropSecrets = links.offerSecretMac(desktop, rpc);
			if (desktop && raw.sessionBrowser === true) {
				dropBrowser = links.offerBrowserMac(desktop, rpc);
				return { browserSelected: links.selectMac(desktop) };
			}
		},
		subscribe: () => () => {},
		close: () => {
			generation++;
			dropBrowser?.();
			dropSecrets?.();
			detach?.();
			detach = null;
		},
	};
}

function isStored(v: unknown): v is StoredLink {
	if (!v || typeof v !== "object") return false;
	const o = v as Record<string, unknown>;
	return (
		typeof o.name === "string" &&
		typeof o.url === "string" &&
		(o.token === null || typeof o.token === "string") &&
		(o.device === null || typeof o.device === "string")
	);
}

/** links:set's input, checked: it comes over the network. */
function parseSet(input: unknown): BoxLinksSetDTO {
	const o = (input ?? {}) as Record<string, unknown>;
	const self = typeof o.self === "string" ? o.self.trim().slice(0, 100) : "";
	if (!self) throw new Error("Say what this box is called (self).");
	if (!Array.isArray(o.links)) throw new Error("links must be a list.");
	const links: BoxLinksSetDTO["links"] = [];
	for (const raw of o.links) {
		const w = (raw ?? {}) as Record<string, unknown>;
		const name = typeof w.name === "string" ? w.name.trim().slice(0, 100) : "";
		const url = typeof w.url === "string" ? w.url.trim() : "";
		if (!name || !/^wss?:\/\/[^\s/]+(\/\S*)?$/.test(url))
			throw new Error(`A link needs a name and a ws:// address (got "${name}", "${url}").`);
		const code = typeof w.code === "string" && w.code.trim() ? w.code.trim() : null;
		if (!links.some((x) => x.url === url)) links.push({ name, url, code });
	}
	return { self, links };
}
