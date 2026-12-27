// Serve one client connection: forward the engine's events as notifications and
// answer its requests through the dispatcher. Transport-agnostic — the desktop
// hands it an Electron-IPC connection, the SSH server an stdio one — so every
// client drives the identical engine + dispatcher.
import { randomUUID } from "node:crypto";
import { errorMessage } from "@ateam/git-core";
import {
	type BrowserAccess,
	CH,
	type ClientFrame,
	LEAD_CH,
	LEAD_ROLE,
	NEEDS_PAIRING,
	type PairingState,
	type ProviderReport,
	type PtyDataEvent,
	type ServerFrame,
	type SystemInfo,
} from "@ateam/protocol";
import type { Dispatcher } from "./dispatcher";
import type { Engine, EngineEventMap } from "./engine";
import type { Pairings } from "./pairing";
import type { SecretHolders } from "./secret-requests";

/**
 * The engine events every client is sent, keyed by the engine's own event map:
 * an event added there doesn't compile here until it's forwarded. A hand-kept
 * list once left taskRemoved off, so no client ever heard a box drop a task.
 */
const FORWARDED: Record<keyof EngineEventMap, true> = {
	agentQuit: true,
	taskUpdated: true,
	taskRemoved: true,
	loopsUpdated: true,
	accountsUpdated: true,
	ptyData: true,
	ptyExit: true,
};

/** All a link from another box is sent (cross-box): what its Lead follows tasks
 *  by. Never terminal output. */
const BOX_EVENTS: readonly (keyof EngineEventMap)[] = ["taskUpdated", "taskRemoved"];

/** All a link from another box may call: read the board, and list the tasks
 *  and message them as another box (peers:sendFromBox), its Lead included. Not
 *  peers:sendFromLead, which carries the user's own weight, nor answering an
 *  agent's question, which can approve a permission prompt: a box that is
 *  compromised must not speak, or approve, as the user on the boxes it links to. */
const BOX_METHODS = new Set<string>([
	LEAD_ROLE.authority,
	CH.systemHello,
	CH.projectsList,
	CH.tasksList,
	CH.tasksGet,
	CH.tasksLastReply,
	CH.peersList,
	CH.peersSendFromBox,
]);

/** What a link from another box is told when it calls anything else. */
export const BOX_REFUSED = "This action is unavailable over a box link.";

/** The server's view of a bidirectional, whole-frame message channel. */
export interface ServerTransport {
	send(frame: ServerFrame): void;
	onFrame(handler: (frame: ClientFrame) => void): void;
	/** Optional: fires when the client disconnects, so subscriptions are freed. */
	onClose?(handler: () => void): void;
	/** Optional: drop the client (a revoked device, a box that just locked). */
	close?(): void;
}

/** The box's live network connections, so revoking a device or locking the box
 *  drops the ones it shuts out at once rather than at their next reconnect. */
export class LiveConnections {
	private readonly conns = new Map<
		string,
		{
			trusted: boolean;
			device: string | null;
			close: () => void;
			browserAccess?: (access: BrowserAccess | null) => void;
		}
	>();
	add(
		id: string,
		trusted: boolean,
		close: () => void,
		browserAccess?: (access: BrowserAccess | null) => void,
	): void {
		this.conns.set(id, { trusted, device: null, close, browserAccess });
	}
	browserAccessChanged(device: string, access: BrowserAccess | null): void {
		for (const c of this.conns.values()) if (c.device === device) c.browserAccess?.(access);
	}
	pair(id: string, device: string): void {
		const c = this.conns.get(id);
		if (c) c.device = device;
	}
	remove(id: string): void {
		this.conns.delete(id);
	}
	/** Every connection of a revoked device. */
	dropDevice(device: string): void {
		for (const c of this.conns.values()) if (c.device === device) c.close();
	}
	/** Every connection that was only in because the box was open. */
	dropUnpaired(except: string): void {
		for (const [id, c] of this.conns) if (id !== except && !c.trusted && !c.device) c.close();
	}
}

/** Failed codes across every connection: past the limit, codes are refused for
 *  a while, so trying them over many connections gets nowhere. */
export class RedeemLimiter {
	private failures: number[] = [];
	constructor(
		private readonly limit = 20,
		private readonly windowMs = 10 * 60 * 1000,
		private readonly now: () => number = Date.now,
	) {}
	blocked(): boolean {
		const since = this.now() - this.windowMs;
		this.failures = this.failures.filter((t) => t > since);
		return this.failures.length >= this.limit;
	}
	fail(): void {
		this.failures.push(this.now());
	}
}

/** Messages one box link may hand this box in LINK_WINDOW_MS (cross-box). The
 *  per-sender caps (peer-messages.ts) take the sender as the other box names it,
 *  so a box that is compromised could name a new one for every message: this
 *  holds the box as a whole, by its pairing. */
export const MAX_FROM_LINK = 120;
const LINK_WINDOW_MS = 10 * 60 * 1000;

/** Messages each box link sent, across its connections. */
export class LinkLimiter {
	private readonly sent = new Map<string, number[]>();
	constructor(
		private readonly limit = MAX_FROM_LINK,
		private readonly windowMs = LINK_WINDOW_MS,
		private readonly now: () => number = Date.now,
	) {}
	/** Count one message from `link`, or false once it is over the cap. */
	take(link: string): boolean {
		const since = this.now() - this.windowMs;
		const times = (this.sent.get(link) ?? []).filter((t) => t > since);
		const ok = times.length < this.limit;
		if (ok) times.push(this.now());
		this.sent.set(link, times);
		return ok;
	}
}

/** The lock on a box's network port (pairing.ts). */
export interface PairingGuard {
	store: Pairings;
	live: LiveConnections;
	limiter: RedeemLimiter;
	/** The cap on what each box link sends (absent: no cap, as in some tests). */
	fromLinks?: LinkLimiter;
	/** Recheck idle sleep immediately when the host starts sharing. */
	onBrowserGrant?: () => void;
}

export interface ServeOptions {
	/** The configured fallback can read/control the main chat after the owner enables sharing. */
	peerChat?: (id: unknown, key: unknown, request: unknown) => Promise<unknown>;
	/** Subscribe an authorized fallback link to live LeadEvents from the main chat. */
	peerChatEvents?: (
		id: unknown,
		key: unknown,
		emit: (event: unknown) => void,
	) => Promise<(() => void) | null>;
	/** Authenticated already (SSH, a local socket): never gated. */
	trusted?: boolean;
	/** The lock; absent, the connection is never gated (the desktop's own engine, tests). */
	pairing?: PairingGuard;
	/** The box's network address, reported in hello for other boxes to link to
	 *  (v30): `<host>:<port>`, or null with no listener. Absent: not reported. */
	wsAddr?: string | null;
	/** The provider that puts this box to sleep, the box's name there and whether it
	 *  sleeps now (sleep/index.ts providerReport), reported in hello for clients to wake
	 *  it through; null on a box none does. Absent: not reported (not known yet, or tests). */
	provider?: ProviderReport | null;
	/** Which secret names each paired phone holds (v49, secret-requests.ts). */
	secretHolders?: Pick<SecretHolders, "set" | "closed">;
	/** A link from a box, whatever the connection says of itself: the Mac serving
	 *  a box back down the connection it opened (duplex.ts). It reads the board
	 *  and sends messages only, its messages are said to come from `name`, and
	 *  `limiter` caps how many it sends. */
	link?: {
		name: string;
		limiter?: LinkLimiter;
		browserCall?: (session: unknown, body: unknown) => Promise<unknown>;
		/** A box's agent or shell asking this Mac for a secret (v49, mac-secrets.ts). */
		secretRead?: (session: unknown, request: unknown) => Promise<unknown>;
	};
}

/** Wrong tokens or codes on one connection before it is dropped. */
const MAX_CONNECTION_FAILURES = 5;

const PAIRING_METHODS = new Set<string>([
	CH.sharedBrowserGrant,
	CH.pairingStatus,
	CH.pairingInvite,
	CH.pairingRedeem,
	CH.pairingRevoke,
	CH.pairingLock,
]);

/**
 * Methods served beside the dispatcher's, with events of their own (a box's
 * Lead, lead/engine-lead.ts). A connection gets those events only once it has
 * called one of the methods, so a client that never uses the extension (the
 * desktop over SSH) is never sent them.
 */
export interface RpcExtension {
	readonly methods: readonly string[];
	handle(method: string, args: unknown[], desktopDevice?: string): Promise<unknown>;
	/** Start pushing this connection the extension's events; returns the stop. */
	subscribe(send: (event: string, payload: unknown) => void): () => void;
}

/**
 * Wire an engine + dispatcher to one client connection. Returns a cleanup that
 * removes the event subscriptions — call it (or fire the transport's onClose)
 * when the client goes away, so a dropped client never leaks listeners or keeps
 * pushing into a dead channel. The engine and its PTY sessions live on.
 */
export function serveRpc(
	engine: Engine,
	dispatcher: Dispatcher,
	transport: ServerTransport,
	extensions: readonly RpcExtension[] = [],
	opts: ServeOptions = {},
): () => void {
	const supportsLeadRole = extensions.some((ext) => ext.methods.includes(LEAD_ROLE.status));
	const forward = (event: string) => (payload: unknown) =>
		transport.send({ t: "evt", event, payload });
	// A client that said it shows only some terminals (hello `ptyScoped`, v47) is
	// sent the output of the ones it asked for (pty:watch) and no others: before,
	// every terminal on a box went to every phone, which dropped what it did not
	// show. Counted, so two views of one terminal can each let go.
	let ptyScoped = false;
	const ptyWatched = new Map<string, number>();
	const forwardPtyData = (payload: unknown) => {
		if (ptyScoped && !ptyWatched.has((payload as PtyDataEvent).terminalId)) return;
		transport.send({ t: "evt", event: "ptyData", payload });
	};
	const unsubscribe: (() => void)[] = [];
	// One id per connection: the dispatcher tells viewers of the same terminal
	// apart by it (whose size the PTY follows), and forgets them when they go.
	const client = randomUUID();
	let closed = false;

	// The lock (pairing.ts). An unpaired connection to a locked box is sent no
	// events and may only say hello (with a token) or redeem a code.
	const guard = opts.pairing;
	const supportsSharedBrowser = !!guard && !!engine.services?.sharedBrowser &&
		extensions.some((ext) => ext.methods.includes(CH.sharedBrowserSelect));
	const trusted = opts.trusted === true || !guard;
	let device: string | null = null;
	let sshDesktop: string | undefined;
	let sshPhone: string | undefined;
	let admitted = trusted || !guard?.store.locked();
	let failures = 0;
	// A link from another box (cross-box): its pairing is a box's, or its hello
	// says it is one. Asking only ever narrows what a connection gets.
	let link = opts.link !== undefined;
	// The name that box goes by here, from its pairing, when it is paired: what a
	// message it hands over is said to come from, whatever the message says.
	let linkName: string | null = opts.link?.name ?? null;
	let engineSubs: (() => void)[] = [];
	const subscribeEngine = () => {
		const events = link ? BOX_EVENTS : (Object.keys(FORWARDED) as (keyof EngineEventMap)[]);
		for (const event of events)
			engineSubs.push(engine.on(event, event === "ptyData" ? forwardPtyData : forward(event)));
	};
	const subscribed = new Set<RpcExtension>();
	const subOff = new Map<RpcExtension, () => void>();
	let confirmedMainPair: string | null = null;
	let mainChatGen = 0;
	const pendingMainPairs = new Map<string, number>();
	const dropExtensionSub = (ext: RpcExtension) => {
		const off = subOff.get(ext);
		if (!off) return;
		subOff.delete(ext);
		subscribed.delete(ext);
		const idx = unsubscribe.indexOf(off);
		if (idx >= 0) unsubscribe.splice(idx, 1);
		off();
	};
	const narrow = () => {
		if (link) return;
		link = true;
		mainChatGen++;
		confirmedMainPair = null;
		pendingMainPairs.clear();
		for (const ext of [...subscribed]) {
			if (ext.methods.every((m) => !BOX_METHODS.has(m))) dropExtensionSub(ext);
		}
		if (!admitted) return;
		for (const u of engineSubs) u();
		engineSubs = [];
		subscribeEngine();
	};
	if (admitted) subscribeEngine();
	guard?.live.add(
		client,
		opts.trusted === true,
		() => transport.close?.(),
		(access) => transport.send({ t: "evt", event: "browserAccessChanged", payload: access }),
	);
	const admit = (id: string) => {
		device = id;
		guard?.live.pair(client, id);
		if (!admitted) {
			admitted = true;
			subscribeEngine();
		}
	};
	const failed = () => {
		if (++failures >= MAX_CONNECTION_FAILURES) transport.close?.();
	};
	const state = (): PairingState =>
		opts.trusted === true
			? { state: "trusted" }
			: device
				? { state: "paired", device }
				: admitted
					? { state: "open" }
					: { state: "needed" };

	const peerChatSubs = new Map<string, () => void>();
	const peerChatPending = new Map<string, { cancelled: boolean }>();
	const peerChatConfirmed = new Set<string>();
	const peerChatInFlight = new Map<string, number>();
	const dispose = () => {
		closed = true;
		opts.secretHolders?.closed(client);
		for (const u of engineSubs) u();
		for (const u of unsubscribe) u();
		for (const p of peerChatPending.values()) p.cancelled = true;
		peerChatPending.clear();
		for (const u of peerChatSubs.values()) u();
		peerChatSubs.clear();
		peerChatConfirmed.clear();
		peerChatInFlight.clear();
		dispatcher.release(client);
		guard?.live.remove(client);
	};
	const pairingCall = async (g: PairingGuard, method: string, args: unknown[]) => {
		const input = (args[0] ?? {}) as Record<string, unknown>;
		switch (method) {
			case CH.pairingRedeem: {
				if (g.limiter.blocked())
					throw new Error("Too many wrong codes. Wait a few minutes, then ask for a new one.");
				try {
					const grant = g.store.redeem(input.code, input.label, input.kind);
					if (grant.device.kind === "box") {
						narrow();
						linkName = grant.device.label;
					}
					admit(grant.device.id);
					return grant;
				} catch (e) {
					g.limiter.fail();
					failed();
					throw e;
				}
			}
			case CH.sharedBrowserGrant:
				if (!device && !opts.trusted) throw new Error(NEEDS_PAIRING);
				g.store.setBrowserAccess(input.id, input.access);
				if (typeof input.id === "string")
					g.live.browserAccessChanged(input.id, g.store.browserAccess(input.id) ?? null);
				if (input.access) g.onBrowserGrant?.();
				return g.store.status(device);
			case CH.pairingStatus:
				return g.store.status(device);
			case CH.pairingInvite:
				// On an open box a code adds nothing, and a device that paired before
				// the owner locked would keep its way in: codes come once it is locked.
				if (!g.store.locked() && opts.trusted !== true)
					throw new Error("Make the box private first: until then any device can use it.");
				return g.store.invite();
			case CH.pairingRevoke: {
				const id = String(input.id ?? "");
				if (!g.store.revoke(id)) throw new Error("That device isn't paired with this box.");
				// After this reply has gone, in case the device revoked itself.
				setTimeout(() => g.live.dropDevice(id), 0);
				return g.store.status(device === id ? null : device);
			}
			case CH.pairingLock: {
				if (g.store.locked()) throw new Error("This box is private already.");
				const grant = g.store.lock(input.label, input.kind);
				admit(grant.device.id);
				g.live.dropUnpaired(client);
				return grant;
			}
		}
		throw new Error(`Unknown method: ${method}`);
	};
	const call = async (method: string, args: unknown[]): Promise<unknown> => {
		if (method === CH.systemHello) {
			const hello = args[0] as
				| { token?: unknown; link?: unknown; timeZone?: unknown; ptyScoped?: unknown }
				| undefined;
			if (hello?.link === true) narrow();
			// Before the token admits it, so the first event it is sent is already
			// scoped. Only ever narrows: a probe that leaves it out does not undo it.
			if (hello?.ptyScoped === true) ptyScoped = true;
			const token = hello?.token;
			if (guard && opts.trusted && token !== undefined) {
				const paired = guard.store.verify(token);
				if (paired?.kind === "desktop") {
					sshDesktop = paired.id;
					guard.live.pair(client, paired.id);
				}
				if (paired?.kind === "phone") sshPhone = paired.id;
			}
			if (guard && token !== undefined && opts.trusted !== true) {
				const d = guard.store.verify(token);
				if (d?.kind === "box") {
					narrow();
					linkName = d.label;
				}
				if (d) admit(d.id);
				else if (!admitted) failed();
			}
			// The user's zone, from their own app: not from a connection the lock has
			// not let in, nor from another box, whose clock is not theirs.
			const timeZone = admitted && !link ? hello?.timeZone : undefined;
			const { installationId, ...info } = (await dispatcher.handle(
				method,
				timeZone === undefined ? [] : [{ timeZone }],
				{ client },
			)) as SystemInfo;
			return {
				...info,
				...(supportsLeadRole ? { supportsLeadRole: true } : {}),
				...(opts.peerChat && { supportsMainChat: true }),
				...(opts.peerChat && opts.peerChatEvents && { supportsMainChatControl: true }),
				...(installationId && admitted && !link ? { installationId } : {}),
				...(supportsSharedBrowser ? { supportsSharedBrowser: true } : {}),
				...(guard ? { pairing: state() } : {}),
				...(guard && link && device
					? { browserAccess: guard.store.browserAccess(device) ?? null }
					: {}),
				...(opts.wsAddr !== undefined ? { wsAddr: opts.wsAddr } : {}),
				// Not to a connection a locked box hasn't admitted: it pairs first, then asks again.
				...(opts.provider !== undefined && admitted ? { provider: opts.provider } : {}),
			};
		}
		if (guard && method === CH.pairingRedeem) return pairingCall(guard, method, args);
		if (!admitted) throw new Error(NEEDS_PAIRING);
		if (method === LEAD_ROLE.peerChat && link && !closed && opts.peerChat) {
			const pairId = typeof args[0] === "string" ? args[0] : null;
			const req = args[2] as { op?: unknown; live?: unknown } | null;
			const op = req?.op;
			if (op === "unsubscribe") {
				if (pairId) {
					const pending = peerChatPending.get(pairId);
					if (pending) {
						pending.cancelled = true;
						peerChatPending.delete(pairId);
					}
					peerChatConfirmed.delete(pairId);
					peerChatSubs.get(pairId)?.();
					peerChatSubs.delete(pairId);
				}
				return;
			}
			const tracksSub =
				!!opts.peerChatEvents &&
				!!pairId &&
				op !== "version" &&
				op !== "probe" &&
				op !== "older" &&
				!(op === "snapshot" && req?.live === false);
			if (tracksSub) peerChatInFlight.set(pairId, (peerChatInFlight.get(pairId) ?? 0) + 1);
			try {
				if (tracksSub && !peerChatSubs.has(pairId)) {
					const prev = peerChatPending.get(pairId);
					if (prev) prev.cancelled = true;
					const token = { cancelled: false };
					peerChatPending.set(pairId, token);
					let off: (() => void) | null = null;
					try {
						off = await opts.peerChatEvents!(args[0], args[1], (event) => {
							if (!closed && !token.cancelled)
								transport.send({
									t: "evt",
									event: LEAD_ROLE.mainChatEvent,
									payload: { id: pairId, event },
								});
						});
					} finally {
						if (peerChatPending.get(pairId) === token) peerChatPending.delete(pairId);
					}
					if (off) {
						if (closed || token.cancelled) off();
						else {
							const stop = () => {
								token.cancelled = true;
								off();
							};
							peerChatSubs.get(pairId)?.();
							peerChatSubs.set(pairId, stop);
						}
					}
				}
				const res = await opts.peerChat(args[0], args[1], args[2]);
				if (tracksSub && peerChatSubs.has(pairId)) peerChatConfirmed.add(pairId);
				return res;
			} finally {
				if (tracksSub) {
					const left = (peerChatInFlight.get(pairId) ?? 1) - 1;
					if (left <= 0) peerChatInFlight.delete(pairId);
					else peerChatInFlight.set(pairId, left);
					if (left <= 0 && !peerChatConfirmed.has(pairId)) {
						peerChatSubs.get(pairId)?.();
						peerChatSubs.delete(pairId);
					}
				}
			}
		}
		if (
			guard &&
			!trusted &&
			!device &&
			(method === LEAD_ROLE.configure ||
				method === LEAD_ROLE.mainChat ||
				method === LEAD_ROLE.relayKey ||
				method === LEAD_ROLE.grantRelay ||
				method === LEAD_ROLE.control)
		)
			throw new Error("Pair this device with the box to use the shared Lead chat.");
		if (method === CH.macBrowserCall && !closed && opts.link?.browserCall)
			return opts.link.browserCall(args[0], args[1]);
		if (method === CH.macSecretRead && !closed && opts.link?.secretRead)
			return opts.link.secretRead(args[0], args[1]);
		// Ateam Go's secrets (v49): only a phone paired with this private box says
		// which names it holds, or answers a request.
		if (method === CH.secretsHold || method === CH.secretsAnswer) {
			const paired = guard?.store.status(device ?? sshPhone ?? null);
			const phone =
				!link &&
				paired?.locked &&
				paired.devices.find((d) => d.id === paired.you && d.kind === "phone")?.id;
			const requests = engine.services.secrets;
			if (!phone || !requests || !opts.secretHolders)
				throw new Error("Only a phone paired with this private box can do that.");
			if (method === CH.secretsHold)
				return opts.secretHolders.set(
					phone,
					client,
					args[0],
					(args[1] as { any?: unknown } | null | undefined)?.any === true,
				);
			return requests.answer(args[0], args[1]);
		}
		if (method === CH.sharedBrowserCall) {
			const service = args[0];
			const allowed = () => {
				const access = !closed && link && device && guard?.store.browserAccess(device);
				return (
					!!access && (service === "taskwindow" || (service === "desktop" && access === "computer"))
				);
			};
			if (!allowed()) throw new Error("This box has no grant for that browser or desktop.");
			if (!engine.services.sharedBrowser)
				throw new Error("Shared browser unavailable on this host.");
			return engine.services.sharedBrowser.call(service, args[1], allowed);
		}
		if (link && !BOX_METHODS.has(method)) throw new Error(BOX_REFUSED);
		if (link && method === CH.peersSendFromBox) {
			const cap = opts.link?.limiter ?? guard?.fromLinks;
			if (cap && !cap.take(device ?? opts.link?.name ?? `connection:${client}`))
				throw new Error(
					`rate limit: at most ${MAX_FROM_LINK} messages from one box per ${LINK_WINDOW_MS / 60000} minutes`,
				);
			return dispatcher.handle(method, args, { client, linkName });
		}
		if (method === CH.ptyWatch || method === CH.ptyUnwatch) {
			// This connection's own state, so it isn't the dispatcher's. A client that
			// never scoped itself is sent every terminal anyway, and the count is
			// harmless there. An unwatch for what was never watched (the watch went
			// to a connection that has since dropped) leaves the others alone.
			const id = args[0];
			if (typeof id !== "string" || !id) throw new Error(`${method} takes a terminal id.`);
			const n = (ptyWatched.get(id) ?? 0) + (method === CH.ptyWatch ? 1 : -1);
			if (n > 0) ptyWatched.set(id, n);
			else ptyWatched.delete(id);
			return;
		}
		if (guard && PAIRING_METHODS.has(method)) return pairingCall(guard, method, args);
		const ext = extensions.find((x) => x.methods.includes(method));
		if (!ext) return dispatcher.handle(method, args, { client });
		if (method === LEAD_ROLE.mainChat) {
			const mainReq = args[1] as { op?: unknown; live?: unknown } | null;
			if (mainReq?.op === "unsubscribe") {
				const pairId = typeof args[0] === "string" ? args[0] : null;
				if (pairId) {
					mainChatGen++;
					if (confirmedMainPair === pairId) confirmedMainPair = null;
				}
				if (confirmedMainPair === null && pendingMainPairs.size === 0) dropExtensionSub(ext);
				return;
			}
			// One-shot history reads (desktop mainHistory, pagination) must not start
			// or retain a live transcript subscription on this connection.
			if (mainReq?.op === "older" || (mainReq?.op === "snapshot" && mainReq?.live === false)) {
				return ext.handle(method, args, client);
			}
		}
		// Before the call, so nothing pushed while it runs is missed (a snapshot
		// then the events after it).
		if (!subscribed.has(ext) && !closed) {
			subscribed.add(ext);
			const off = ext.subscribe((event, payload) => {
				if (event === LEAD_ROLE.mainChatEvent) {
					if (link) return;
					const id = (payload as { id?: unknown } | null)?.id;
					if (
						id !== confirmedMainPair &&
						!(typeof id === "string" && (pendingMainPairs.get(id) ?? 0) > 0)
					)
						return;
				}
				transport.send({ t: "evt", event, payload });
			});
			subOff.set(ext, off);
			unsubscribe.push(off);
		}
		if (method === LEAD_ROLE.mainChat) {
			const pairId = typeof args[0] === "string" ? args[0] : null;
			const gen = mainChatGen;
			if (pairId) pendingMainPairs.set(pairId, (pendingMainPairs.get(pairId) ?? 0) + 1);
			try {
				const res = await ext.handle(method, args, client);
				if (pairId && !link && mainChatGen === gen) confirmedMainPair = pairId;
				return res;
			} finally {
				if (pairId) {
					const left = (pendingMainPairs.get(pairId) ?? 1) - 1;
					if (left <= 0) pendingMainPairs.delete(pairId);
					else pendingMainPairs.set(pairId, left);
				}
				if (confirmedMainPair === null && pendingMainPairs.size === 0) dropExtensionSub(ext);
			}
		}
		if (method === LEAD_CH.callActive) return ext.handle(method, args, client);
		if (
			guard &&
			(method === CH.linksOffer ||
				method === CH.linksWithdraw ||
				method === CH.macBrowserSelect ||
				method === CH.linksSecrets)
		) {
			const paired = guard.store.status(device ?? sshDesktop ?? null);
			const desktop =
				paired.locked && paired.devices.find((d) => d.id === paired.you && d.kind === "desktop");
			return ext.handle(method, args, desktop ? desktop.id : undefined);
		}
		if (method === LEAD_ROLE.status && !trusted && !device) return ext.handle(method, [false]);
		return ext.handle(method, args);
	};

	transport.onFrame(async (frame) => {
		if (frame.t !== "req") return;
		try {
			const result = await call(frame.method, frame.args);
			transport.send({ t: "res", id: frame.id, ok: true, result });
		} catch (err) {
			transport.send({ t: "res", id: frame.id, ok: false, error: errorMessage(err) });
		}
	});
	transport.onClose?.(dispose);
	return dispose;
}
