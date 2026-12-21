// Links between boxes (cross-box): a box linking to another through the real
// gate (serveRpc, with a pairing store) over an in-memory pipe.
import { describe, expect, it } from "bun:test";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CH,
	type ClientFrame,
	type ClientTransport,
	createRpcClient,
	isLeadPair,
	LEAD_CH,
	LEAD_ROLE,
	linksClient,
	PROTOCOL_VERSION,
	type RpcClient,
	type ServerFrame,
	splitClientTransport,
	splitServerTransport,
	wsClientTransport,
} from "@ateam/protocol";
import { WebSocketServer } from "ws";
import type { Dispatcher } from "./dispatcher";
import type { Engine } from "./engine";
import { sharedMainChat } from "./lead/shared-chat";
import {
	BoxLinks,
	LINKED_BUDGET,
	LINKS_FILE,
	type LinkConnector,
	macLinkId,
	OFFER_AWAY,
	offerExtension,
} from "./links";
import { Pairings } from "./pairing";
import {
	BOX_REFUSED,
	LinkLimiter,
	LiveConnections,
	type PairingGuard,
	RedeemLimiter,
	type RpcExtension,
	type ServeOptions,
	type ServerTransport,
	serveRpc,
} from "./rpc";
import { wsServerTransport } from "./transport/ws";

const dir = () => mkdtempSync(join(tmpdir(), "links-"));
const tick = () => new Promise((r) => setTimeout(r, 2));

/** A box: its tasks for peers:list, and the messages peers:sendFromBox brought. */
function fakeBox(tasks: { taskId: string; name: string; branch: string }[]) {
	const listeners = new Map<string, Set<(p: unknown) => void>>();
	const engine = {
		services: {
			sharedBrowser: { call: async (service: string) => ({ status: 200, body: service }) },
		},
		on: (event: string, l: (p: unknown) => void) => {
			const set = listeners.get(event) ?? new Set();
			set.add(l);
			listeners.set(event, set);
			return () => set.delete(l);
		},
	} as unknown as Engine;
	const received: unknown[] = [];
	// The name each message's link goes by here, as the gate passed it on.
	const via: (string | null | undefined)[] = [];
	const dispatcher = {
		handle: async (method: string, args: unknown[], ctx?: { linkName?: string | null }) => {
			if (method === CH.systemHello) return { protocolVersion: 30, agents: [] };
			if (method === CH.peersList)
				return tasks.map((t) => ({
					...t,
					project: "Repo",
					repo: "owner/repo",
					agent: "claude",
					state: "idle",
					column: "in_progress",
					description: null,
					summary: null,
				}));
			if (method === CH.peersSendFromBox) {
				received.push(args[0]);
				via.push(ctx?.linkName);
				return { ok: true, reason: "sent." };
			}
			return `did ${method}`;
		},
		release: () => {},
	} as unknown as Dispatcher;
	const guard: PairingGuard = {
		store: new Pairings(dir()),
		live: new LiveConnections(),
		limiter: new RedeemLimiter(),
	};
	const emit = (event: string, payload: unknown) => {
		for (const l of listeners.get(event) ?? []) l(payload);
	};
	return { engine, dispatcher, guard, received, via, emit };
}

/** A client and the box's gate, joined in memory. */
function pipe(
	box: ReturnType<typeof fakeBox>,
	extensions: RpcExtension[] = [],
	options: ServeOptions = {},
): ReturnType<LinkConnector> {
	let toServer: ((f: ClientFrame) => void) | null = null;
	let toClient: ((f: ServerFrame) => void) | null = null;
	const onClose: (() => void)[] = [];
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		for (const h of onClose) h();
	};
	const server: ServerTransport = {
		send: (f) => {
			if (!closed) queueMicrotask(() => toClient?.(f));
		},
		onFrame: (h) => {
			toServer = h;
		},
		onClose: (h) => {
			onClose.push(h);
		},
		close,
	};
	serveRpc(box.engine, box.dispatcher, server, extensions, { pairing: box.guard, ...options });
	const transport: ClientTransport = {
		send: (f) => {
			if (!closed) queueMicrotask(() => toServer?.(f));
		},
		onFrame: (h) => {
			toClient = h;
		},
		onClose: (h) => {
			onClose.push(h);
		},
	};
	return { transport, close };
}

function linksTo(boxes: Record<string, ReturnType<typeof fakeBox> | "down">, d = dir()) {
	return new BoxLinks({
		dataDir: d,
		connect: (url) => {
			const box = boxes[url];
			if (!box || box === "down") throw new Error("connection refused");
			return pipe(box);
		},
		retryMs: [60_000],
		callTimeoutMs: 500,
	});
}

const BETA = "ws://100.64.0.2:8787";
const GAMMA = "ws://100.64.0.3:8787";

describe("links to other boxes", () => {
	it("resolves a recipient absent from the default list by ID and by exact name", async () => {
		for (const to of ["t-merged", "Video carousel"]) {
			const box = fakeBox([]);
			const handle = box.dispatcher.handle.bind(box.dispatcher);
			box.dispatcher.handle = async (method, args, ctx) => {
				if (method === CH.peersList && (args[0] as { recipient?: string })?.recipient === to)
					return [{ taskId: "t-merged", name: "Video carousel", branch: "feat/video" }];
				return handle(method, args, ctx);
			};
			const links = linksTo({ [BETA]: box });
			try {
				await links.set({ self: "alpha", links: [{ name: "beta", url: BETA }] });
				expect((await links.list(undefined)).peers).toEqual([]);
				expect(await links.find(to)).toEqual({ box: "beta", taskId: "t-merged" });
			} finally {
				links.dispose();
			}
		}
	});

	it("link to an open box, list its tasks with their box, and deliver naming this box", async () => {
		const beta = fakeBox([{ taskId: "t-api", name: "api", branch: "feat/api" }]);
		const links = linksTo({ [BETA]: beta });
		const status = await links.set({ self: "alpha", links: [{ name: "beta", url: BETA }] });
		expect(status).toEqual([
			{ id: expect.any(String), name: "beta", url: BETA, state: "connected", device: null },
		]);
		expect(links.active()).toBe(true);

		const listed = await links.list(undefined);
		expect(listed.unreachable).toEqual([]);
		expect(listed.peers).toHaveLength(1);
		expect(listed.peers[0]).toMatchObject({ taskId: "t-api", name: "api", box: "beta" });

		expect(await links.find("API")).toEqual({ box: "beta", taskId: "t-api" });
		expect(await links.find("feat/api")).toEqual({ box: "beta", taskId: "t-api" });
		expect((await links.find("nobody")).box).toBeNull();

		const sent = await links.deliver("beta", {
			to: "tab:t-api:term-api",
			body: "please rebase",
			hop: 3,
			from: { taskId: "t-here", name: "web", agent: "Claude Code 2", terminalId: "term-web" },
		});
		expect(sent).toEqual({ ok: true, reason: "on the box beta: sent." });
		expect(beta.received).toEqual([
			{
				to: "tab:t-api:term-api",
				body: "please rebase",
				hop: 3,
				from: {
					taskId: "t-here",
					name: "web",
					agent: "Claude Code 2",
					terminalId: "term-web",
					box: "alpha",
				},
			},
		]);
		// The Lead here: as this box's Lead, which beta weighs as a colleague.
		const [backend] = links.backends;
		expect(await links.asLead(backend as never, "t-api", "pause")).toEqual({
			ok: true,
			reason: "on the box beta: sent.",
		});
		expect(beta.received.at(-1)).toEqual({
			to: "t-api",
			body: "pause",
			hop: 1,
			from: { taskId: "lead", name: "Lead", agent: "Lead", lead: true, box: "alpha" },
		});
		links.dispose();
	});

	it("pairs with the code the Mac handed over, and keeps the token for the next start", async () => {
		const beta = fakeBox([]);
		beta.guard.store.lock("Mac", "desktop");
		const { code } = beta.guard.store.invite();
		const d = dir();
		const links = linksTo({ [BETA]: beta }, d);
		const [linked] = await links.set({ self: "alpha", links: [{ name: "beta", url: BETA, code }] });
		expect(linked?.state).toBe("connected");
		expect(linked?.device).toEqual(expect.any(String));
		const devices = beta.guard.store.status(null).devices;
		expect(devices.find((x) => x.id === linked?.device)).toMatchObject({
			label: "alpha",
			kind: "box",
		});
		const file = join(d, LINKS_FILE);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(readFileSync(file, "utf8")).toContain('"token"');
		links.dispose();

		// The box restarts: the link comes back on its token, no code needed.
		const again = linksTo({ [BETA]: beta }, d);
		again.start();
		for (let i = 0; i < 50 && again.status()[0]?.state !== "connected"; i++) await tick();
		expect(again.status()[0]).toMatchObject({ name: "beta", state: "connected" });
		again.dispose();
	});

	it("checks the paired worker’s current browser grant for every request", async () => {
		const host = fakeBox([]);
		host.guard.store.lock("Mac", "desktop");
		const d = dir();
		const links = linksTo({ [BETA]: host }, d);
		try {
			const [link] = await links.set({
				self: "worker",
				links: [{ name: "lead", url: BETA, code: host.guard.store.invite().code }],
			});
			links.selectBrowser(BETA, "computer");
			expect(linksTo({ [BETA]: host }, d).defaultHost()).toBe(BETA);
			await expect(links.request(BETA, "taskwindow", "{}")).rejects.toThrow("no grant");
			host.guard.store.setBrowserAccess(link?.device, "browser");
			expect(await links.request(BETA, "taskwindow", "{}")).toEqual({
				status: 200,
				body: "taskwindow",
			});
			await expect(links.request(BETA, "desktop", "{}")).rejects.toThrow("no grant");
			host.guard.store.setBrowserAccess(link?.device, "computer");
			expect(await links.request(BETA, "desktop", "{}")).toEqual({ status: 200, body: "desktop" });
			host.guard.store.setBrowserAccess(link?.device, null);
			await expect(links.request(BETA, "desktop", "{}")).rejects.toThrow("no grant");
			await expect(links.request(BETA, "taskwindow", "{}")).rejects.toThrow("no grant");
			links.selectBrowser(BETA, null);
			expect(links.defaultHost()).toBeNull();
		} finally {
			links.dispose();
		}
	});

	it("keeps the chosen browser when its host is offline and reconnects after it returns", async () => {
		const host = fakeBox([]);
		host.guard.store.lock("Mac", "desktop");
		const boxes: Record<string, typeof host | "down"> = { [BETA]: host };
		const dataDir = dir();
		const setup = linksTo(boxes, dataDir);
		try {
			const [link] = await setup.set({
				self: "alpha",
				links: [{ name: "lead", url: BETA, code: host.guard.store.invite().code }],
			});
			host.guard.store.setBrowserAccess(link?.device, "browser");
			setup.selectBrowser(BETA, "browser");
		} finally {
			setup.dispose();
		}
		boxes[BETA] = "down";
		const links = linksTo(boxes, dataDir);
		try {
			await expect(links.request(BETA, "taskwindow", "{}")).rejects.toThrow(
				"running and reachable",
			);
			expect(links.defaultHost()).toBe(BETA);
			boxes[BETA] = host;
			expect(await links.request(BETA, "taskwindow", "{}")).toEqual({
				status: 200,
				body: "taskwindow",
			});
		} finally {
			links.dispose();
		}
	});

	it("adopts host-side revocation live and after reconnect; new tasks use their own browser", async () => {
		const host = fakeBox([]);
		const owner = host.guard.store.lock("Mac", "desktop");
		const mac = pipe(host);
		const rpc = createRpcClient(mac.transport);
		await rpc.call(CH.systemHello, [{ token: owner.token }]);
		const dataDir = dir();
		let links = linksTo({ [BETA]: host }, dataDir);
		try {
			const [link] = await links.set({
				self: "alpha",
				links: [{ name: "lead", url: BETA, code: host.guard.store.invite().code }],
			});
			const grant = (access: string | null) =>
				rpc.call(CH.sharedBrowserGrant, [{ id: link?.device, access }]);
			await grant("computer");
			links.selectBrowser(BETA, "computer");
			await grant("browser");
			expect(links.access(BETA)).toBe("browser");
			await grant(null);
			expect(links.defaultHost()).toBeNull();
			await grant("browser");
			expect(links.defaultHost()).toBeNull();
			links.selectBrowser(BETA, "browser");
			links.dispose();
			await grant(null);
			links = linksTo({ [BETA]: host }, dataDir);
			links.start();
			for (let i = 0; i < 50 && links.status()[0]?.state !== "connected"; i++) await tick();
			expect(links.status()[0]?.state).toBe("connected");
			expect(links.defaultHost()).toBeNull();
		} finally {
			mac.close();
			links.dispose();
		}
	});

	it("is refused by a locked box it isn't paired with, rather than read as down", async () => {
		const beta = fakeBox([]);
		beta.guard.store.lock("Mac", "desktop");
		const links = linksTo({ [BETA]: beta });
		const [link] = await links.set({ self: "alpha", links: [{ name: "beta", url: BETA }] });
		expect(link?.state).toBe("refused");
		expect(link?.reason).toContain("cross-box");
		links.dispose();
	});

	it("says why a link failed when the box can tell, until it connects", async () => {
		const boxes: Record<string, ReturnType<typeof fakeBox> | "down"> = { [BETA]: "down" };
		const failures: string[] = [];
		const links = new BoxLinks({
			dataDir: dir(),
			connect: (url) => {
				const box = boxes[url];
				if (!box || box === "down") throw new Error("connection refused");
				return pipe(box);
			},
			retryMs: [60],
			callTimeoutMs: 500,
			diagnose: async (url, failure) => {
				failures.push(failure);
				return url === BETA
					? { reason: "it's off your tailnet", cause: { kind: "offline" } }
					: null;
			},
		});
		try {
			await links.set({ self: "alpha", links: [{ name: "beta", url: BETA }] });
			await new Promise((r) => setTimeout(r, 10));
			expect(failures[0]).toBe("connection refused");
			expect(links.status()[0]).toMatchObject({
				state: "unreachable",
				reason: "it's off your tailnet",
				cause: { kind: "offline" },
			});
			// A repeat failure with the same raw error keeps the prior diagnosis until the new one resolves,
			// and reverts to the raw error if the new diagnosis returns null.
			let releaseDiag = () => {};
			const secondDiag = new Promise<void>((r) => {
				releaseDiag = r;
			});
			let diagCalls = 0;
			const retryLinks = new BoxLinks({
				dataDir: dir(),
				connect: () => {
					throw new Error("connection refused");
				},
				retryMs: [30, 500],
				callTimeoutMs: 500,
				diagnose: async () => {
					const n = ++diagCalls;
					if (n === 1) return { reason: "it's off your tailnet", cause: { kind: "offline" } };
					if (n === 2) {
						await secondDiag;
						return null;
					}
					return null;
				},
			});
			try {
				await retryLinks.set({ self: "alpha", links: [{ name: "beta", url: BETA }] });
				await new Promise((r) => setTimeout(r, 10));
				expect(diagCalls).toBe(1);
				expect(retryLinks.status()[0]?.cause).toEqual({ kind: "offline" });
				// Wait for the second attempt (at 30ms) to fail while its diagnosis is still pending.
				await new Promise((r) => setTimeout(r, 40));
				expect(diagCalls).toBe(2);
				expect(retryLinks.status()[0]).toMatchObject({
					state: "unreachable",
					reason: "it's off your tailnet",
					cause: { kind: "offline" },
				});
				// Releasing the second diagnosis (which returns null) reverts to the raw error.
				releaseDiag();
				await new Promise((r) => setTimeout(r, 10));
				expect(retryLinks.status()[0]?.reason).toBe("connection refused");
				expect(retryLinks.status()[0]?.cause).toBeUndefined();
			} finally {
				releaseDiag();
				retryLinks.dispose();
			}
			boxes[BETA] = fakeBox([]);
			await new Promise((r) => setTimeout(r, 150));
			const [now] = links.status();
			expect(now?.state).toBe("connected");
			expect(now?.reason).toBeUndefined();
			expect(now?.cause).toBeUndefined();
		} finally {
			links.dispose();
		}
	});

	it("reports a box it can't reach, while the others still answer", async () => {
		const beta = fakeBox([{ taskId: "t-api", name: "api", branch: "feat/api" }]);
		const links = linksTo({ [BETA]: beta, [GAMMA]: "down" });
		await links.set({
			self: "alpha",
			links: [
				{ name: "beta", url: BETA },
				{ name: "gamma", url: GAMMA },
			],
		});
		const listed = await links.list(undefined);
		expect(listed.peers.map((p) => p.box)).toEqual(["beta"]);
		expect(listed.unreachable).toEqual([{ box: "gamma", reason: "connection refused" }]);
		const missing = await links.find("nobody");
		expect(missing.box === null && missing.reason).toContain("Couldn't ask: gamma");
		expect(
			await links.deliver("gamma", {
				to: "x",
				body: "hi",
				hop: 1,
				from: { taskId: "a", name: "b", agent: "c" },
			}),
		).toMatchObject({ ok: false });
		links.dispose();
	});

	it("migrates unpaired stored links and ignores a delayed removal after the address is reused", async () => {
		const d = dir();
		const file = join(d, LINKS_FILE);
		writeFileSync(
			file,
			JSON.stringify({
				version: 1,
				self: "alpha",
				links: [{ name: "beta", url: BETA, device: null, token: null }],
			}),
		);
		const first = linksTo({ [BETA]: "down" }, d);
		const [original] = first.status();
		if (!original) throw new Error("Missing migrated link");
		expect(original.id).toEqual(expect.any(String));
		first.dispose();
		const next = linksTo({ [BETA]: "down" }, d);
		expect(next.status()[0]?.id).toBe(original.id);
		expect(next.remove([{ id: original.id, device: "different-grant" }])).toHaveLength(1);
		expect(next.remove([original])).toEqual([]);
		const [fresh] = await next.set({ self: "alpha", links: [{ name: "beta", url: BETA }] });
		if (!fresh) throw new Error("Missing replacement link");
		expect(fresh.id).not.toBe(original.id);
		expect(next.remove([original])).toEqual([fresh]);
		expect(JSON.parse(readFileSync(file, "utf8")).links[0].id).toBe(fresh.id);
		next.dispose();
	});

	it("drops a link that is no longer wanted", async () => {
		const beta = fakeBox([]);
		const links = linksTo({ [BETA]: beta });
		await links.set({ self: "alpha", links: [{ name: "beta", url: BETA }] });
		expect(await links.set({ self: "alpha", links: [] })).toEqual([]);
		expect(links.active()).toBe(false);
		expect(links.backends).toEqual([]);
		links.dispose();
	});

	it("refuses links:set input it can't use", async () => {
		const links = linksTo({});
		await expect(links.set({ links: [] })).rejects.toThrow("self");
		await expect(
			links.set({ self: "alpha", links: [{ name: "beta", url: "http://evil" }] }),
		).rejects.toThrow("ws://");
		links.dispose();
	});
});

/** A Mac holding a box over one connection, wired as the daemon and the desktop
 *  wire it: the box's gate with the offer on it (cli.ts serveClient), and on the
 *  way back the Mac's own, narrowed to a link (mac-link.ts). */
function macHolding(
	box: ReturnType<typeof fakeBox>,
	boxLinks: BoxLinks,
	mac: ReturnType<typeof fakeBox>,
	limiter?: LinkLimiter,
	browserCall?: (session: unknown, body: unknown) => Promise<unknown>,
	secretRead?: (session: unknown, request: unknown) => Promise<unknown>,
) {
	let toServer: ((f: ClientFrame) => void) | null = null;
	let toClient: ((f: ServerFrame) => void) | null = null;
	const onClose: (() => void)[] = [];
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		for (const h of onClose) h();
	};
	const server: ServerTransport = {
		send: (f) => {
			if (!closed) queueMicrotask(() => toClient?.(f));
		},
		onFrame: (h) => {
			toServer = h;
		},
		onClose: (h) => {
			onClose.push(h);
		},
		close,
	};
	const client: ClientTransport = {
		send: (f) => {
			if (!closed) queueMicrotask(() => toServer?.(f));
		},
		onFrame: (h) => {
			toClient = h;
		},
		onClose: (h) => {
			onClose.push(h);
		},
	};
	const boxEnd = splitServerTransport(server);
	const offer = offerExtension(boxLinks, boxEnd.back, 500);
	server.onClose?.(() => offer.close());
	serveRpc(box.engine, box.dispatcher, boxEnd.main, [offer], { pairing: box.guard });
	const macEnd = splitClientTransport(client);
	serveRpc(mac.engine, mac.dispatcher, macEnd.back, [], {
		link: { name: "the-box", limiter, browserCall, secretRead },
	});
	return { rpc: createRpcClient(macEnd.main), close };
}

const MAC_TASK = { taskId: "m-1", name: "design", branch: "feat/design" };
const message = (n: number) => ({
	to: "m-1",
	body: `note ${n}`,
	hop: 1,
	from: { taskId: "t-here", name: "web", agent: "Claude Code" },
});

describe("the Mac in a box's links", () => {
	it("routes only the authenticated session's browser to the paired desktop that selected it", async () => {
		const box = fakeBox([]);
		const links = linksTo({}, dir());
		const desktop = box.guard.store.lock("Mac", "desktop");
		const mac = fakeBox([]);
		const seen: unknown[] = [];
		const held = macHolding(box, links, mac, undefined, async (who, body) => {
			seen.push(who);
			return { status: 200, body };
		});
		const session = { taskId: "task", terminalId: "terminal" };
		const target = "mac:" + desktop.device.id;
		try {
			await expect(held.rpc.call(CH.macBrowserSelect, [true])).rejects.toThrow();
			await held.rpc.call(CH.systemHello, [{ token: desktop.token }]);
			expect(
				await held.rpc.call(CH.linksOffer, [{ name: "Studio", sessionBrowser: true }]),
			).toEqual({ browserSelected: false });
			await held.rpc.call(CH.macBrowserSelect, [true]);
			expect(links.defaultHost()).toBe(target);
			expect(await links.request(target, "taskwindow", "tool", session)).toEqual({
				status: 200,
				body: "tool",
			});
			await expect(links.request(target, "desktop", "tool", session)).rejects.toThrow();
			await expect(links.request(target, "taskwindow", "tool")).rejects.toThrow();
			await held.rpc.call(CH.macBrowserSelect, [false]);
			await expect(links.request(target, "taskwindow", "tool", session)).rejects.toThrow();
			expect(seen).toEqual([session]);
			await held.rpc.call(CH.macBrowserSelect, [true]);
			held.close();
			await expect(links.request(target, "taskwindow", "tool", session)).rejects.toThrow("offline");
		} finally {
			held.close();
			links.dispose();
		}
	});
	it("asks the paired Mac that offered for a session's secret, and tells it when the asker leaves", async () => {
		const box = fakeBox([]);
		const links = linksTo({}, dir());
		const desktop = box.guard.store.lock("Mac", "desktop");
		const seen: unknown[][] = [];
		let hold: (() => void) | null = null;
		const held = macHolding(box, links, fakeBox([]), undefined, undefined, async (who, req) => {
			seen.push([who, req]);
			if ((req as { name?: string }).name === "SLOW")
				await new Promise<void>((resolve) => {
					hold = resolve;
				});
			return "value";
		});
		const session = { taskId: "task", terminalId: "terminal" };
		try {
			await held.rpc.call(CH.systemHello, [{ token: desktop.token }]);
			// Linked, but no secrets offered: nothing to ask.
			await held.rpc.call(CH.linksOffer, [{ name: "Studio" }]);
			await expect(links.macSecret(session, "API_KEY")).rejects.toThrow("No Mac");
			await held.rpc.call(CH.linksOffer, [{ name: "Studio", secrets: true }]);
			expect(await links.macSecret(session, "API_KEY")).toBe("value");
			expect(seen[0]?.[0]).toEqual(session);
			expect(seen[0]?.[1]).toMatchObject({ name: "API_KEY", id: expect.any(String) });
			await expect(links.macSecret(session, "-rf")).rejects.toThrow("not a secret's name");

			const gone = new AbortController();
			const slow = links.macSecret(session, "SLOW", gone.signal);
			while (!hold) await Bun.sleep(1);
			gone.abort();
			(hold as () => void)();
			await slow.catch(() => {});
			await Bun.sleep(10);
			const id = (seen.at(-2)?.[1] as { id: string }).id;
			expect(seen.at(-1)).toEqual([session, { cancel: id }]);

			// Its command cleared on the Mac, then set again.
			await held.rpc.call(CH.linksSecrets, [false]);
			expect(links.hasSecretMac()).toBe(false);
			await expect(links.macSecret(session, "API_KEY")).rejects.toThrow("No Mac");
			await held.rpc.call(CH.linksSecrets, [true]);
			expect(links.hasSecretMac()).toBe(true);

			await held.rpc.call(CH.linksWithdraw, []);
			await expect(links.macSecret(session, "API_KEY")).rejects.toThrow("No Mac");
			// No longer linked: nothing to turn on.
			await expect(held.rpc.call(CH.linksSecrets, [true])).rejects.toThrow("link this Mac first");
		} finally {
			held.close();
			links.dispose();
		}
	});
	it("asks no Mac for secrets from an open box, or over a connection with no paired desktop", async () => {
		const open = new BoxLinks({ dataDir: dir(), browserAllowed: () => false, retryMs: [60_000] });
		const session = { taskId: "task", terminalId: "terminal" };
		await expect(open.macSecret(session, "API_KEY")).rejects.toThrow("Make this box private");
		open.dispose();
		const box = fakeBox([]);
		const links = linksTo({}, dir());
		box.guard.store.lock("Mac", "desktop");
		const held = macHolding(box, links, fakeBox([]), undefined, undefined, async () => "value");
		try {
			// No hello with the desktop's token: the connection carries no desktop.
			await held.rpc.call(CH.linksOffer, [{ name: "Studio", secrets: true }]).catch(() => {});
			await expect(links.macSecret(session, "API_KEY")).rejects.toThrow("No Mac");
		} finally {
			held.close();
			links.dispose();
		}
	});
	it("is reached back down the connection it opened, and never stored", async () => {
		const d = dir();
		const boxLinks = linksTo({}, d);
		const mac = fakeBox([MAC_TASK]);
		const held = macHolding(fakeBox([]), boxLinks, mac);
		expect(boxLinks.active()).toBe(false);
		await linksClient(held.rpc).offer("studio-mac");

		expect(boxLinks.active()).toBe(true);
		const listed = await boxLinks.list(undefined);
		expect(listed.unreachable).toEqual([]);
		expect(listed.peers[0]).toMatchObject({ taskId: "m-1", name: "design", box: "studio-mac" });
		expect(await boxLinks.find("feat/design")).toEqual({ box: "studio-mac", taskId: "m-1" });
		expect(boxLinks.nameOf(boxLinks.backends[0])).toBe("studio-mac");

		expect(await boxLinks.deliver("studio-mac", message(1))).toEqual({
			ok: true,
			reason: "on the box studio-mac: sent.",
		});
		// Named by what the Mac calls the box, whatever the message says of itself.
		expect(mac.via).toEqual(["the-box"]);

		// Nothing to redial or to carry over a restart, and links:list is the stored links.
		expect(boxLinks.status()).toEqual([]);
		expect(existsSync(join(d, LINKS_FILE))).toBe(false);
		boxLinks.dispose();
	});

	it("gives the box a link's share and no more, though the box never said it was one", async () => {
		const boxLinks = linksTo({});
		const mac = fakeBox([MAC_TASK]);
		const held = macHolding(fakeBox([]), boxLinks, mac);
		await linksClient(held.rpc).offer("studio-mac");
		const toMac = boxLinks.backends[0];

		expect(await toMac?.handle(CH.tasksList, ["p-1"])).toBe(`did ${CH.tasksList}`);
		for (const method of [
			CH.tasksRemove,
			CH.tasksAnswerQuestion,
			CH.peersSendFromLead,
			LEAD_ROLE.mainChat,
			LEAD_ROLE.control,
			LEAD_ROLE.relayKey,
			LEAD_ROLE.grantRelay,
			"pty:write",
		])
			await expect(toMac?.handle(method, [{}])).rejects.toThrow(BOX_REFUSED);
		boxLinks.dispose();
	});

	it("caps what the box sends the Mac", async () => {
		const boxLinks = linksTo({});
		const mac = fakeBox([MAC_TASK]);
		const held = macHolding(fakeBox([]), boxLinks, mac, new LinkLimiter(2, 60_000));
		await linksClient(held.rpc).offer("studio-mac");

		expect((await boxLinks.deliver("studio-mac", message(1))).ok).toBe(true);
		expect((await boxLinks.deliver("studio-mac", message(2))).ok).toBe(true);
		const third = await boxLinks.deliver("studio-mac", message(3));
		expect(third.ok).toBe(false);
		expect(third.reason).toContain("rate limit");
		expect(mac.received).toHaveLength(2);
		boxLinks.dispose();
	});

	it("stays listed, out of reach, once its connection ends, and comes back on the next", async () => {
		const boxLinks = linksTo({});
		const mac = fakeBox([MAC_TASK]);
		const box = fakeBox([]);
		const first = macHolding(box, boxLinks, mac);
		await linksClient(first.rpc).offer("studio-mac");
		const [backend] = boxLinks.backends;
		first.close();

		const away = await boxLinks.list(undefined);
		expect(away.peers).toEqual([]);
		expect(away.unreachable).toEqual([{ box: "studio-mac", reason: OFFER_AWAY }]);
		const lost = await boxLinks.find("m-1");
		expect(lost.box === null && lost.reason).toContain("Couldn't ask: studio-mac");
		expect((await boxLinks.deliver("studio-mac", message(1))).ok).toBe(false);

		const second = macHolding(box, boxLinks, mac);
		await linksClient(second.rpc).offer("studio-mac");
		expect((await boxLinks.list(undefined)).peers.map((p) => p.box)).toEqual(["studio-mac"]);
		// The same backend, so a Lead's router keeps routing its tasks to it.
		expect(boxLinks.backends).toEqual([backend as never]);
		// The first connection ending late is old news.
		first.close();
		expect((await boxLinks.list(undefined)).unreachable).toEqual([]);
		boxLinks.dispose();
	});

	it("is left alone by links:set, and goes when it withdraws", async () => {
		const beta = fakeBox([{ taskId: "t-api", name: "api", branch: "feat/api" }]);
		const boxLinks = linksTo({ [BETA]: beta });
		const held = macHolding(fakeBox([]), boxLinks, fakeBox([MAC_TASK]));
		await linksClient(held.rpc).offer("studio-mac");

		await boxLinks.set({ self: "alpha", links: [{ name: "beta", url: BETA }] });
		await boxLinks.set({ self: "alpha", links: [] });
		expect((await boxLinks.list(undefined)).peers.map((p) => p.box)).toEqual(["studio-mac"]);

		await linksClient(held.rpc).withdraw();
		expect(boxLinks.active()).toBe(false);
		expect(boxLinks.backends).toEqual([]);
		boxLinks.dispose();
	});

	it("refuses an offer under a linked box's name, or under none", async () => {
		const boxLinks = linksTo({ [BETA]: fakeBox([]) });
		await boxLinks.set({ self: "alpha", links: [{ name: "beta", url: BETA }] });
		const held = macHolding(fakeBox([]), boxLinks, fakeBox([]));
		await expect(linksClient(held.rpc).offer("beta")).rejects.toThrow("already");
		await expect(linksClient(held.rpc).offer("  ")).rejects.toThrow("name");
		boxLinks.dispose();
	});

	it("is not taken from a computer that doesn't answer on the way back", async () => {
		const boxLinks = linksTo({});
		// An end that calls links:offer and serves nothing back.
		const pair = pipeWith(fakeBox([]), boxLinks);
		await expect(linksClient(createRpcClient(pair.transport)).offer("ghost")).rejects.toThrow(
			"timed out",
		);
		expect(boxLinks.active()).toBe(false);
		boxLinks.dispose();
	});
});

/** A client on a box's gate with the offer on it, serving nothing back. */
function pipeWith(box: ReturnType<typeof fakeBox>, boxLinks: BoxLinks): ReturnType<LinkConnector> {
	let toServer: ((f: ClientFrame) => void) | null = null;
	let toClient: ((f: ServerFrame) => void) | null = null;
	const server: ServerTransport = {
		send: (f) => queueMicrotask(() => toClient?.(f)),
		onFrame: (h) => {
			toServer = h;
		},
	};
	const boxEnd = splitServerTransport(server);
	serveRpc(box.engine, box.dispatcher, boxEnd.main, [offerExtension(boxLinks, boxEnd.back, 50)], {
		pairing: box.guard,
	});
	return {
		transport: {
			send: (f) => queueMicrotask(() => toServer?.(f)),
			onFrame: (h) => {
				toClient = h;
			},
		},
		close: () => {},
	};
}

describe("the boxes a Mac holds, as its own engine's links", () => {
	it("lists and messages a held box's tasks over the Mac's own connection, which stays whole", async () => {
		const box = fakeBox([{ taskId: "t-api", name: "api", branch: "feat/api" }]);
		const rpc = createRpcClient(pipe(box).transport);
		const macLinks = new BoxLinks({ dataDir: dir(), self: "studio-mac", callTimeoutMs: 500 });
		expect(macLinks.active()).toBe(false);
		const detach = macLinks.attach("box-a", rpc, "this Mac isn't connected to it right now");

		expect((await macLinks.list(undefined)).peers[0]).toMatchObject({
			taskId: "t-api",
			box: "box-a",
		});
		expect(await macLinks.deliver("box-a", { ...message(1), to: "t-api" })).toMatchObject({
			ok: true,
		});
		expect(box.received.at(-1)).toMatchObject({ from: { box: "studio-mac", name: "web" } });
		// Attaching never narrows the connection the desktop drives the box with.
		expect(await rpc.call(CH.tasksRemove, [{}])).toBe(`did ${CH.tasksRemove}`);

		detach();
		expect((await macLinks.list(undefined)).unreachable).toEqual([
			{ box: "box-a", reason: "this Mac isn't connected to it right now" },
		]);
		macLinks.drop("box-a");
		expect(macLinks.active()).toBe(false);
		macLinks.dispose();
	});
});

describe("a link whose machine went quiet without closing", () => {
	// A laptop with its lid shut, or a box put to sleep: the connection stays
	// open and nothing on it answers.
	const never = new Promise<never>(() => {});

	it("takes an attached one as out of reach after one wait, and back when it answers", async () => {
		let asleep = false;
		const rpc = {
			call: (method: string) =>
				asleep
					? never
					: Promise.resolve(method === CH.peersList ? [{ ...MAC_TASK, project: "Repo" }] : {}),
			on: () => () => {},
		} as unknown as RpcClient;
		const links = new BoxLinks({ dataDir: dir(), callTimeoutMs: 200, probeMs: 20 });
		links.attach("studio-mac", rpc, OFFER_AWAY);
		expect((await links.list(undefined)).peers).toHaveLength(1);

		asleep = true;
		// The first to ask waits for it, once.
		expect((await links.list(undefined)).unreachable).toHaveLength(1);
		// Nobody after that does, and they are told why.
		const started = Date.now();
		expect(await links.list(undefined)).toEqual({
			peers: [],
			more: false,
			unreachable: [{ box: "studio-mac", reason: OFFER_AWAY }],
		});
		expect((await links.deliver("studio-mac", message(1))).ok).toBe(false);
		expect(() => links.backends[0]?.handle(CH.tasksList, ["p"])).toThrow("can't be reached");
		expect(Date.now() - started).toBeLessThan(100);

		// It wakes on the same connection: the check takes it back by itself.
		asleep = false;
		for (let i = 0; i < 200 && (await links.list(undefined)).peers.length === 0; i++) await tick();
		expect((await links.list(undefined)).unreachable).toEqual([]);
		links.dispose();
	});

	it("notices an attached one by its check, before anyone has to wait for it", async () => {
		let asleep = false;
		const rpc = {
			call: () => (asleep ? never : Promise.resolve([])),
			on: () => () => {},
		} as unknown as RpcClient;
		const links = new BoxLinks({ dataDir: dir(), callTimeoutMs: 40, probeMs: 10 });
		links.attach("studio-mac", rpc, OFFER_AWAY);
		asleep = true;
		// Nobody calls: the check alone finds it silent.
		await new Promise((r) => setTimeout(r, 150));
		const started = Date.now();
		expect((await links.list(undefined)).unreachable).toEqual([
			{ box: "studio-mac", reason: OFFER_AWAY },
		]);
		expect(Date.now() - started).toBeLessThan(30);
		links.dispose();
	});

	it("refuses a browser call to a Mac gone quiet at once, rather than after BROWSER_TIMEOUT", async () => {
		let asleep = false;
		const rpc = {
			call: () => (asleep ? never : Promise.resolve({ status: 200, body: "ok" })),
			on: () => () => {},
		} as unknown as RpcClient;
		const links = new BoxLinks({ dataDir: dir(), callTimeoutMs: 40, probeMs: 10 });
		links.attach("studio-mac", rpc, OFFER_AWAY);
		links.offerBrowserMac("device", rpc);
		links.selectMac("device", true);
		const session = { taskId: "task", terminalId: "terminal" };
		expect(await links.request("mac:device", "taskwindow", "{}", session)).toEqual({
			status: 200,
			body: "ok",
		});
		asleep = true;
		await new Promise((r) => setTimeout(r, 150));
		const started = Date.now();
		await expect(links.request("mac:device", "taskwindow", "{}", session)).rejects.toThrow(
			"stopped answering",
		);
		// Well under BROWSER_TIMEOUT, with room for a loaded CI runner.
		expect(Date.now() - started).toBeLessThan(1000);
		links.dispose();
	});

	it("drops a stored one and dials it again, so a sleeping box is waited for once", async () => {
		const beta = fakeBox([{ taskId: "t-api", name: "api", branch: "feat/api" }]);
		const answer = beta.dispatcher.handle.bind(beta.dispatcher);
		let asleep = false;
		beta.dispatcher.handle = ((method: string, args: unknown[]) =>
			asleep ? never : answer(method, args)) as never;
		const links = linksTo({ [BETA]: beta });
		await links.set({ self: "alpha", links: [{ name: "beta", url: BETA }] });
		expect((await links.list(undefined)).peers).toHaveLength(1);

		asleep = true;
		expect((await links.list(undefined)).unreachable).toHaveLength(1);
		expect(links.status()[0]).toMatchObject({
			state: "unreachable",
			reason: "it stopped answering",
		});
		const started = Date.now();
		expect((await links.list(undefined)).unreachable).toEqual([
			{ box: "beta", reason: "it stopped answering" },
		]);
		expect(Date.now() - started).toBeLessThan(100);
		links.dispose();
	});
});

describe("a linked machine with a big board", () => {
	const many = (prefix: string, n: number) =>
		Array.from({ length: n }, (_, i) => ({
			taskId: `${prefix}-${i}`,
			name: `${prefix} ${i}`,
			branch: `${prefix}/${i}`,
		}));

	it("adds only its share to a listing, and a task it left out is still messaged", async () => {
		const beta = fakeBox(many("beta", 120));
		const links = linksTo({ [BETA]: beta });
		await links.set({ self: "alpha", links: [{ name: "beta", url: BETA }] });

		const listed = await links.list(undefined);
		expect(listed.peers).toHaveLength(LINKED_BUDGET);
		expect(listed.peers[0]?.taskId).toBe("beta-0");
		expect(listed.more).toBe(true);

		// Messages find their task in the machine's whole list, not in what was shown.
		expect(await links.find("beta-119")).toEqual({ box: "beta", taskId: "beta-119" });
		expect(await links.find("beta/118")).toEqual({ box: "beta", taskId: "beta-118" });
		expect(await links.deliver("beta", { ...message(1), to: "beta-119" })).toMatchObject({
			ok: true,
		});
		links.dispose();
	});

	it("splits the budget between linked machines", async () => {
		const beta = fakeBox(many("beta", 80));
		const gamma = fakeBox(many("gamma", 80));
		const links = linksTo({ [BETA]: beta, [GAMMA]: gamma });
		await links.set({
			self: "alpha",
			links: [
				{ name: "beta", url: BETA },
				{ name: "gamma", url: GAMMA },
			],
		});
		const listed = await links.list(undefined);
		const share = Math.floor(LINKED_BUDGET / 2);
		expect(listed.peers.filter((p) => p.box === "beta")).toHaveLength(share);
		expect(listed.peers.filter((p) => p.box === "gamma")).toHaveLength(share);
		expect(listed.more).toBe(true);
		links.dispose();
	});

	it("says nothing was left out when every machine fits", async () => {
		const beta = fakeBox(many("beta", 3));
		const links = linksTo({ [BETA]: beta });
		await links.set({ self: "alpha", links: [{ name: "beta", url: BETA }] });
		expect(await links.list(undefined)).toMatchObject({ more: false, unreachable: [] });
		links.dispose();
	});
});

describe("the active Lead on paired machines", () => {
	it("discovers the role extension per connection even when engines report the same protocol", async () => {
		const box = fakeBox([]);
		const answer = box.dispatcher.handle.bind(box.dispatcher);
		const methods: string[] = [];
		box.dispatcher.handle = async (method, args, ctx) => {
			methods.push(method);
			return method === CH.systemHello
				? { protocolVersion: 42, agents: [] }
				: answer(method, args, ctx);
		};
		const main = new BoxLinks({ dataDir: dir() });
		const fallback = new BoxLinks({ dataDir: dir(), connect: () => pipe(box) });
		const pair = { id: "pair", mac: false, main: "main", fallback: "fallback" };
		try {
			const plain = pipe(box);
			const supported = pipe(box, [main.leadExtension()]);
			try {
				const hello = { protocolVersion: 42, agents: [] };
				expect(await createRpcClient(plain.transport).call(CH.systemHello)).toMatchObject(hello);
				expect(await createRpcClient(supported.transport).call(CH.systemHello)).toMatchObject({
					...hello,
					supportsLeadRole: true,
				});
			} finally {
				plain.close();
				supported.close();
			}
			await fallback.set({ self: "fallback", links: [{ name: "main", url: BETA }] });
			expect(methods).not.toContain(LEAD_ROLE.authority);
			expect(() => fallback.configureLead(pair, null)).toThrow("Connect the main");
		} finally {
			fallback.dispose();
			main.dispose();
		}
	});
	it("probes a box serving as main even when nobody is listing its tasks", async () => {
		const main = fakeBox([]);
		const mainLinks = new BoxLinks({ dataDir: dir() });
		const answer = main.dispatcher.handle.bind(main.dispatcher);
		let quiet = false;
		main.dispatcher.handle = (method, args, ctx) =>
			quiet ? new Promise(() => {}) : answer(method, args, ctx);
		const fallback = new BoxLinks({
			dataDir: dir(),
			connect: () => pipe(main, [mainLinks.leadExtension()]),
			callTimeoutMs: 50,
			probeMs: 10,
			retryMs: [15],
		});
		const pair = { id: "box-pair", main: "main", fallback: "fallback", mac: false };
		try {
			await fallback.set({ self: "fallback", links: [{ name: "main", url: BETA }] });
			expect(fallback.configureLead(pair, null)?.active).toBe("main");
			quiet = true;
			for (let i = 0; i < 200 && fallback.authority()?.active === "main"; i++) await tick();
			expect(fallback.authority()?.active).toBe("fallback");
			quiet = false;
			for (let i = 0; i < 200 && fallback.authority()?.active === "fallback"; i++) await tick();
			expect(fallback.authority()?.active).toBe("main");
		} finally {
			fallback.dispose();
			mainLinks.dispose();
		}
	});
	it("shares a box main with its configured fallback and reconciles explicit offline control", async () => {
		const a = fakeBox([]),
			b = fakeBox([]);
		let disconnect: (() => void) | undefined;
		let connected = true;
		const main: BoxLinks = new BoxLinks({
			dataDir: dir(),
			retryMs: [5],
			connect: () => {
				if (!connected) throw new Error("offline");
				const connection = pipe(b, [fallback.leadExtension()]);
				disconnect = connection.close;
				return connection;
			},
		});
		const fallback: BoxLinks = new BoxLinks({
			dataDir: dir(),
			connect: () =>
				pipe(a, [main.leadExtension()], {
					peerChat: async (id, key, request) => {
						if (!(await main.acceptsMainChat(id, key))) throw new Error("No grant");
						return (request as { op: string }).op === "version" ? "revision" : "history";
					},
				}),
		});
		const pair = {
			id: "boxes",
			main: "main",
			fallback: "fallback",
			mac: false,
			shareHistory: true as const,
		};
		const f = fallback.leadExtension(),
			fc = fallback.mainChatExtension(),
			m = main.leadExtension();
		try {
			await main.set({ self: "main", links: [{ name: "fallback", url: GAMMA }] });
			await fallback.set({ self: "fallback", links: [{ name: "main", url: BETA }] });
			fallback.configureLead(pair, null);
			await tick();
			const key = await f.handle(LEAD_ROLE.relayKey, [pair.id]);
			expect(await f.handle(LEAD_ROLE.status, [])).not.toHaveProperty("relay");
			await expect(fc.handle(LEAD_ROLE.mainChat, [pair.id, { op: "snapshot" }])).rejects.toThrow(
				"No grant",
			);
			await m.handle(LEAD_ROLE.grantRelay, [pair.id, key]);
			// An earlier denied version check is cached for one second.
			await Bun.sleep(1010);
			expect(await f.handle(LEAD_ROLE.status, [])).toMatchObject({
				relay: true,
				historyVersion: "revision",
			});
			expect(await f.handle(LEAD_ROLE.status, [])).not.toHaveProperty("relayControl");
			expect(await fc.handle(LEAD_ROLE.mainChat, [pair.id, { op: "snapshot" }])).toBe("history");
			// Local grant without allowControl stays read-only even if the fallback claims allowControl.
			fallback.configureLead({ ...pair, allowControl: true }, pair.id);
			await tick();
			expect(await main.mainChatAccess(pair.id, key)).toEqual({
				read: true,
				control: false,
				active: true,
			});
			expect(await main.acceptsMainChat(pair.id, key, false)).toBe(true);
			expect(await main.acceptsMainChat(pair.id, key, true)).toBe(false);
			expect(main.hasMainChatGrant(pair.id, key, true)).toBe(false);
			// Explicit control grant from the owner's desktop enables control on the main box.
			await m.handle(LEAD_ROLE.grantRelay, [pair.id, key, true]);
			expect(await main.mainChatAccess(pair.id, key)).toEqual({
				read: true,
				control: true,
				active: true,
			});
			expect(await main.acceptsMainChat(pair.id, key, true)).toBe(true);
			expect(main.hasMainChatGrant(pair.id, key, true)).toBe(true);
			expect(await main.acceptsMainChat(pair.id, "unrelated")).toBe(false);
			await f.handle(LEAD_ROLE.control, [pair.id, "fallback"]);
			expect(await main.mainChatAccess(pair.id, key)).toEqual({
				read: true,
				control: true,
				active: false,
			});
			expect(await main.acceptsMainChat(pair.id, key, true, true)).toBe(false);
			expect(await main.acceptsMainChat(pair.id, key, true, false)).toBe(true);
			expect(await fc.handle(LEAD_ROLE.mainChat, [pair.id, { op: "older" }])).toBe("history");
			connected = false;
			disconnect?.();
			expect(await main.leadStatus()).toMatchObject({ active: null });
			// Dropping the authority connection invalidates live main-chat event streaming immediately.
			expect(main.hasMainChatGrant(pair.id, key, true)).toBe(false);
			await m.handle(LEAD_ROLE.control, [pair.id, "main"]);
			expect(await main.leadStatus()).toMatchObject({ active: "main", offline: true });
			expect(await main.acceptsMainChat(pair.id, key)).toBe(false);
			connected = true;
			for (let i = 0; i < 100 && main.status()[0]?.state !== "connected"; i++) await tick();
			expect(await main.leadStatus()).toMatchObject({ active: "fallback" });
			await f.handle(LEAD_ROLE.control, [pair.id, "main"]);
			// Removing the pair on the fallback invalidates hasMainChatGrant even if grantRelay(null) is skipped.
			fallback.configureLead(null, pair.id);
			await tick();
			expect(main.hasMainChatGrant(pair.id, key, true)).toBe(false);
			await m.handle(LEAD_ROLE.grantRelay, [pair.id, null]);
			expect(await main.acceptsMainChat(pair.id, key)).toBe(false);
		} finally {
			main.dispose();
			fallback.dispose();
		}
	});

	it("reports an open but silent laptop, failback, and loss of the fallback over WebSockets", async () => {
		const dataDir = dir();
		const fallback = new BoxLinks({ dataDir, probeMs: 15, callTimeoutMs: 80 });
		const box = fakeBox([]);
		const answer = box.dispatcher.handle.bind(box.dispatcher);
		box.dispatcher.handle = async (m, args, ctx) =>
			m === CH.systemHello
				? { protocolVersion: PROTOCOL_VERSION, agents: [] }
				: answer(m, args, ctx);
		const desktopGrant = box.guard.store.lock("Laptop", "desktop");
		const phoneCode = box.guard.store.invite().code;
		const observerCode = box.guard.store.invite().code;
		const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
		await once(server, "listening");
		const addr = server.address();
		if (!addr || typeof addr === "string") throw Error("Missing test port");
		const url = `ws://127.0.0.1:${addr.port}`;
		server.on("connection", (socket) => {
			const t = wsServerTransport(socket);
			const { main, back } = splitServerTransport(t);
			const offer = offerExtension(fallback, back);
			t.onClose?.(() => offer.close());
			serveRpc(
				box.engine,
				box.dispatcher,
				main,
				[offer, fallback.leadExtension(), fallback.mainChatExtension()],
				{
					pairing: box.guard,
				},
			);
		});
		const desktop = wsClientTransport(url);
		const phone = wsClientTransport(url);
		const observerDir = dir();
		const observer = new BoxLinks({
			dataDir: observerDir,
			connect: (url) => wsClientTransport(url),
			retryMs: [60_000],
		});
		const client = createRpcClient(phone.transport);
		const { main, back } = splitClientTransport(desktop.transport);
		const rpc = createRpcClient(main);
		const pair = {
			id: "test-pair",
			main: "laptop",
			fallback: "fallback",
			mac: true,
			shareHistory: true as const,
		};
		let asleep = false;
		const mac = fakeBox([]);
		const dispatch = mac.dispatcher.handle.bind(mac.dispatcher);
		mac.dispatcher.handle = (m, args, ctx) =>
			asleep ? new Promise(() => {}) : dispatch(m, args, ctx);
		const shared = sharedMainChat();
		const texts = ["from the main"];
		serveRpc(mac.engine, mac.dispatcher, back, [], {
			link: { name: "fallback", limiter: new LinkLimiter() },
			peerChat: async (id, _key, request) => {
				if (id !== pair.id) throw new Error("Wrong pair");
				return shared.handle(
					{
						snapshot: () => ({
							busy: false,
							auto: false,
							draft: "",
							items: texts.map((text, i) => ({ kind: "user", id: String(i), text, at: i })),
						}),
						older: () => ({ items: [], more: false }),
					},
					request,
				);
			},
		});
		try {
			await rpc.call(CH.systemHello, [{ token: desktopGrant.token }]);
			await client.call(CH.pairingRedeem, [{ code: phoneCode, label: "phone", kind: "phone" }]);
			await observer.set({
				self: "observer",
				links: [{ name: "fallback", url, code: observerCode }],
			});
			await linksClient(rpc).offer("laptop");
			expect(await observer.leadStatus()).toBeNull();
			await rpc.call(LEAD_ROLE.configure, [{ ...pair, shareHistory: undefined }, null]);
			expect(await client.call(LEAD_ROLE.status)).not.toHaveProperty("relay");
			await rpc.call(LEAD_ROLE.configure, [pair, pair.id]);
			expect(await client.call(LEAD_ROLE.status)).toMatchObject({
				control: true,
				relay: true,
				pair,
				self: "fallback",
				active: "main",
			});
			expect(await client.call(LEAD_ROLE.status)).not.toHaveProperty("relayControl");
			expect(await observer.leadStatus()).toMatchObject({ pair, self: "observer", active: "main" });
			const mainChat = (request: unknown) => client.call(LEAD_ROLE.mainChat, [pair.id, request]);
			expect(
				await mainChat({ op: "send", text: "from the phone" }).catch((e) => e.message),
			).toContain("read-only");
			const first = (await mainChat({ op: "snapshot", count: 20 })) as { version: string };
			expect(first).toMatchObject({ snapshot: { items: [{ text: "from the main" }] } });
			expect(await mainChat({ op: "snapshot", count: 20, version: first.version })).toMatchObject({
				snapshot: null,
			});
			expect(await mainChat({ op: "reset" }).catch((e) => e.message)).toContain("read-only");
			await client.call(LEAD_ROLE.control, [pair.id, "fallback"]);
			expect((await observer.leadStatus())?.active).toBe("fallback");
			expect(await mainChat({ op: "snapshot" })).toMatchObject({
				snapshot: { items: [{ text: "from the main" }] },
			});
			expect(await mainChat({ op: "send", text: "late" }).catch((e) => e.message)).toContain(
				"read-only",
			);
			expect(
				await client.call(LEAD_ROLE.control, ["old-pair", "main"]).catch((e) => e.message),
			).toContain("changed");
			const held = new BoxLinks({ dataDir });
			const detach = held.attach(pair.main, rpc, "gone");
			expect(held.authority()).toMatchObject({ active: "fallback", held: true });
			detach();
			held.dispose();
			await rpc.call(LEAD_ROLE.control, [pair.id, "main"]);
			expect(await mainChat({ op: "older", before: "0" })).toEqual({ items: [], more: false });
			expect(texts).toEqual(["from the main"]);
			expect(() =>
				observer.configureLead({ ...pair, id: "another", fallback: "observer" }, null),
			).toThrow("already coordinates");
			asleep = true;
			const until = async (active: string) => {
				for (let i = 0; i < 100; i++) {
					if ((await observer.leadStatus())?.active === active) return;
					await new Promise((r) => setTimeout(r, 10));
				}
				throw Error(`Did not see ${active}`);
			};
			await until("fallback");
			expect(await client.call(LEAD_ROLE.status)).toMatchObject({ active: "fallback" });
			// A restarted daemon knows the pair even with the Mac still away.
			const restarted = new BoxLinks({ dataDir });
			expect(restarted.authority()).toEqual({
				pair,
				self: "fallback",
				active: "fallback",
				control: true,
			});
			restarted.dispose();
			asleep = false;
			await until("main");
			expect(await client.call(LEAD_ROLE.status)).toMatchObject({ active: "main" });
			expect(() => fallback.configureLead(null, "obsolete")).toThrow("changed");
			for (const socket of server.clients) socket.close();
			await onceClosed();
			expect(await observer.leadStatus()).toEqual({ pair, self: "observer", active: null });
			const offline = new BoxLinks({ dataDir: observerDir });
			expect(await offline.leadStatus()).toEqual({ pair, self: "observer", active: null });
			offline.dispose();
		} finally {
			desktop.close();
			phone.close();
			observer.dispose();
			fallback.dispose();
			for (const socket of server.clients) socket.terminate();
			server.close();
		}
		async function onceClosed() {
			for (let i = 0; i < 100 && observer.status()[0]?.state === "connected"; i++) await tick();
		}
	});

	it("relays full main Lead control and live events through the fallback while keeping non-subscribers isolated", async () => {
		const dataDir = dir();
		const fallback = new BoxLinks({ dataDir, probeMs: 15, callTimeoutMs: 200 });
		const box = fakeBox([]);
		const answer = box.dispatcher.handle.bind(box.dispatcher);
		box.dispatcher.handle = async (m, args, ctx) =>
			m === CH.systemHello
				? { protocolVersion: PROTOCOL_VERSION, agents: [] }
				: answer(m, args, ctx);
		const desktopGrant = box.guard.store.lock("Laptop", "desktop");
		const phoneCode = box.guard.store.invite().code;
		const bystanderCode = box.guard.store.invite().code;
		const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
		await once(server, "listening");
		const addr = server.address();
		if (!addr || typeof addr === "string") throw Error("Missing test port");
		const url = `ws://127.0.0.1:${addr.port}`;
		server.on("connection", (socket) => {
			const t = wsServerTransport(socket);
			const { main, back } = splitServerTransport(t);
			const offer = offerExtension(fallback, back);
			t.onClose?.(() => offer.close());
			serveRpc(
				box.engine,
				box.dispatcher,
				main,
				[offer, fallback.leadExtension(), fallback.mainChatExtension()],
				{ pairing: box.guard },
			);
		});
		const desktop = wsClientTransport(url);
		const phone = wsClientTransport(url);
		const bystander = wsClientTransport(url);
		const { main: toBox, back } = splitClientTransport(desktop.transport);
		const rpc = createRpcClient(toBox);
		const client = createRpcClient(phone.transport);
		const quietClient = createRpcClient(bystander.transport);
		const pair = {
			id: "mac-control",
			main: "laptop",
			fallback: "fallback",
			mac: true,
			shareHistory: true as const,
			allowControl: true as const,
		};
		const mac = fakeBox([]);
		const shared = sharedMainChat();
		const texts: string[] = [];
		const calls: boolean[] = [];
		let mainAllowsControl = false;
		const listeners = new Set<(event: unknown) => void>();
		const emitMain = (event: unknown) => {
			shared.changed();
			for (const l of listeners) l(event);
		};
		serveRpc(mac.engine, mac.dispatcher, back, [], {
			link: { name: "fallback", limiter: new LinkLimiter() },
			peerChat: async (id, _key, request) => {
				if (id !== pair.id) throw new Error("Wrong pair");
				return shared.handle(
					{
						snapshot: () => ({
							busy: false,
							auto: false,
							draft: "",
							items: texts.map((text, i) => ({ kind: "user", id: String(i), text, at: i })),
						}),
						older: () => ({ items: [], more: false }),
						...(mainAllowsControl && {
							rpc: (method, args) => {
								if (method === LEAD_CH.send) {
									const text = String(args[0] ?? "");
									texts.push(text);
									emitMain({ type: "delta", text: `reply:${text}` });
									return;
								}
								if (method === LEAD_CH.callActive) {
									calls.push(args[0] === true);
									return;
								}
								throw new Error(`Unexpected method ${method}`);
							},
						}),
					},
					request,
				);
			},
			peerChatEvents: async (id, _key, emit) => {
				if (id !== pair.id) return null;
				listeners.add(emit);
				return () => listeners.delete(emit);
			},
		});
		try {
			await rpc.call(CH.systemHello, [{ token: desktopGrant.token }]);
			await client.call(CH.pairingRedeem, [{ code: phoneCode, label: "phone", kind: "phone" }]);
			await quietClient.call(CH.pairingRedeem, [
				{ code: bystanderCode, label: "bystander", kind: "phone" },
			]);
			await linksClient(rpc).offer("laptop");
			// Existing read-only shareHistory pair stays read-only until allowControl is granted.
			await rpc.call(LEAD_ROLE.configure, [{ ...pair, allowControl: undefined }, null]);
			expect(await client.call(LEAD_ROLE.status)).toMatchObject({
				control: true,
				relay: true,
				active: "main",
			});
			expect(await client.call(LEAD_ROLE.status)).not.toHaveProperty("relayControl");
			await expect(
				client.call(LEAD_ROLE.mainChat, [
					pair.id,
					{ op: "rpc", method: LEAD_CH.send, args: ["before consent"] },
				]),
			).rejects.toThrow("read-only");

			// Granting allowControl on fallback alone still stays read-only until main's probe confirms control.
			await rpc.call(LEAD_ROLE.configure, [pair, pair.id]);
			expect(await client.call(LEAD_ROLE.status)).not.toHaveProperty("relayControl");
			// Status probes must not start an upstream transcript stream before any client opens mainChat.
			expect(listeners.size).toBe(0);

			// Once main confirms control, the next probe advertises relayControl + relaySession.
			mainAllowsControl = true;
			await Bun.sleep(1010);
			const grantedStatus = (await client.call(LEAD_ROLE.status)) as {
				relayControl?: boolean;
				relaySession?: string;
			};
			expect(grantedStatus).toMatchObject({
				control: true,
				relay: true,
				relayControl: true,
				active: "main",
			});
			expect(typeof grantedStatus.relaySession).toBe("string");
			expect(listeners.size).toBe(0);
			// Bystander checks status only, never calls LEAD_ROLE.mainChat.
			expect(await quietClient.call(LEAD_ROLE.status)).toMatchObject({ relayControl: true });

			const phoneEvents: unknown[] = [];
			const bystanderEvents: unknown[] = [];
			client.on(LEAD_ROLE.mainChatEvent, (p) => phoneEvents.push(p));
			quietClient.on(LEAD_ROLE.mainChatEvent, (p) => bystanderEvents.push(p));

			// A rejected mainChat request for a stale pair ID must not subscribe the client to the active pair.
			await expect(
				quietClient.call(LEAD_ROLE.mainChat, ["stale-pair", { op: "snapshot", count: 20 }]),
			).rejects.toThrow("changed");

			// Opening mainChat subscribes the phone, then sending triggers a live event from Mac -> Fallback -> Phone.
			await client.call(LEAD_ROLE.mainChat, [pair.id, { op: "snapshot", count: 20 }]);
			await client.call(LEAD_ROLE.mainChat, [
				pair.id,
				{ op: "rpc", method: LEAD_CH.send, args: ["hello from phone"] },
			]);
			for (let i = 0; i < 50 && phoneEvents.length === 0; i++) await tick();
			expect(texts).toEqual(["hello from phone"]);
			expect(phoneEvents).toEqual([
				{ id: pair.id, event: { type: "delta", text: "reply:hello from phone" } },
			]);
			expect(bystanderEvents).toEqual([]);

			// Machine-wide Chat settings / Auto and unbounded RPC reads are outside the relay.
			for (const blocked of [LEAD_CH.updateSettings, LEAD_CH.setAuto, LEAD_CH.snapshot]) {
				await expect(
					client.call(LEAD_ROLE.mainChat, [pair.id, { op: "rpc", method: blocked, args: [] }]),
				).rejects.toThrow("Unknown Lead method");
			}

			// Handing control to fallback refuses relayed writes while still allowing callActive(false) cleanup and history reads.
			await client.call(LEAD_ROLE.control, [pair.id, "fallback"]);
			expect(await client.call(LEAD_ROLE.status)).not.toHaveProperty("relayControl");
			await expect(
				client.call(LEAD_ROLE.mainChat, [
					pair.id,
					{ op: "rpc", method: LEAD_CH.send, args: ["blocked"] },
				]),
			).rejects.toThrow("Return control to laptop");
			await expect(
				client.call(LEAD_ROLE.mainChat, [
					pair.id,
					{ op: "rpc", method: LEAD_CH.callActive, args: [true] },
				]),
			).rejects.toThrow("Return control to laptop");
			await client.call(LEAD_ROLE.mainChat, [
				pair.id,
				{ op: "rpc", method: LEAD_CH.callActive, args: [false] },
			]);
			expect(calls).toEqual([false]);
			expect(
				await client.call(LEAD_ROLE.mainChat, [pair.id, { op: "snapshot", count: 20 }]),
			).toMatchObject({ snapshot: { items: [{ text: "hello from phone" }] } });
			expect(listeners.size).toBe(1);
			// Closing the real viewer releases the upstream subscription even while the
			// rejected bystander client remains connected.
			phone.close();
			for (let i = 0; i < 50 && listeners.size > 0; i++) await tick();
			expect(listeners.size).toBe(0);
		} finally {
			desktop.close();
			phone.close();
			bystander.close();
			fallback.dispose();
			for (const socket of server.clients) socket.terminate();
			server.close();
		}
	});
});

describe("a Mac known by its id, whatever its hostname", () => {
	const answering = () =>
		({
			call: (method: string) => Promise.resolve(method === CH.peersList ? [] : {}),
			on: () => () => {},
		}) as unknown as RpcClient;
	const names = (links: BoxLinks) => links.backends.map((b) => links.nameOf(b));

	it("keeps a Mac back under a new hostname as the Lead's main, with no old link left", () => {
		const links = new BoxLinks({ dataDir: dir() });
		const pair = {
			id: "pair",
			mac: true,
			main: "studio-mac-2.home",
			mainId: "mac-1",
			fallback: "fallback",
		};
		try {
			const gone = links.attach(pair.main, answering(), OFFER_AWAY, false, false, "mac-1");
			expect(links.configureLead(pair, null)?.active).toBe("main");
			// The app quits on one network; the connection ends without a goodbye.
			gone();
			expect(links.authority()?.active).toBe("fallback");
			// It opens on another, where the hostname is different.
			links.attach("Studio-Mac", answering(), OFFER_AWAY, false, false, "mac-1");
			expect(links.authority()?.active).toBe("main");
			expect(names(links)).toEqual(["Studio-Mac"]);
		} finally {
			links.dispose();
		}
	});

	it("tells two Macs with one name apart", () => {
		const links = new BoxLinks({ dataDir: dir() });
		const pair = { id: "pair", mac: true, main: "Studio-Mac", mainId: "mac-a", fallback: "fb" };
		try {
			const a = links.attach("Studio-Mac", answering(), OFFER_AWAY, false, false, "mac-a");
			links.attach("Studio-Mac", answering(), OFFER_AWAY, false, false, "mac-b");
			expect(names(links)).toEqual(["Studio-Mac", "Studio-Mac"]);
			expect(links.configureLead(pair, null)?.active).toBe("main");
			// The other Mac answering to the same name doesn't stand in for the main.
			a();
			expect(links.authority()?.active).toBe("fallback");
		} finally {
			links.dispose();
		}
	});

	it("sends to the Mac a task is on, and by name to the one connected", async () => {
		const links = new BoxLinks({ dataDir: dir() });
		const sent: string[] = [];
		const recording = (who: string) =>
			({
				call: (method: string) => {
					if (method === CH.peersSendFromBox) sent.push(who);
					return Promise.resolve(method === CH.peersSendFromBox ? { ok: true, reason: "ok" } : {});
				},
				on: () => () => {},
			}) as unknown as RpcClient;
		try {
			const a = links.attach("Studio-Mac", recording("a"), OFFER_AWAY, false, false, "mac-a");
			links.attach("Studio-Mac", recording("b"), OFFER_AWAY, false, false, "mac-b");
			const [onA, onB] = links.backends;
			if (!onA || !onB) throw new Error("both Macs are linked");
			await links.asLead(onB, "t-1", "from the Lead");
			await links.asLead(onA, "t-2", "from the Lead");
			expect(sent).toEqual(["b", "a"]);
			a();
			expect((await links.deliver("Studio-Mac", message(1))).ok).toBe(true);
			expect(sent).toEqual(["b", "a", "b"]);
		} finally {
			links.dispose();
		}
	});

	it("sends an agent's message to the Mac its task was found on", async () => {
		const links = new BoxLinks({ dataDir: dir() });
		const sent: string[] = [];
		const holding = (who: string, tasks: unknown[]) =>
			({
				call: (method: string) => {
					if (method === CH.peersSendFromBox) sent.push(who);
					if (method === CH.peersList) return Promise.resolve(tasks);
					return Promise.resolve(method === CH.peersSendFromBox ? { ok: true, reason: "ok" } : {});
				},
				on: () => () => {},
			}) as unknown as RpcClient;
		try {
			links.attach("Studio-Mac", holding("a", []), OFFER_AWAY, false, false, "mac-a");
			const b = links.attach(
				"Studio-Mac",
				holding("b", [MAC_TASK]),
				OFFER_AWAY,
				false,
				false,
				"mac-b",
			);
			const found = await links.find(MAC_TASK.taskId);
			expect(found).toEqual({ box: "Studio-Mac", taskId: MAC_TASK.taskId });
			expect((await links.deliver("Studio-Mac", message(1))).ok).toBe(true);
			// To a terminal by the task's name, with the id find gave.
			const tab = { ...message(2), to: `tab:${MAC_TASK.branch}:term-1`, taskId: MAC_TASK.taskId };
			expect((await links.deliver("Studio-Mac", tab)).ok).toBe(true);
			expect(sent).toEqual(["b", "b"]);
			// Its Mac gone: said so, not handed to the other one.
			b();
			expect((await links.deliver("Studio-Mac", message(3))).reason).toContain("can't be reached");
			expect(sent).toEqual(["b", "b"]);
		} finally {
			links.dispose();
		}
	});

	it("takes neither of two Macs with the main's name for an old pair's main", () => {
		const links = new BoxLinks({ dataDir: dir() });
		const pair = { id: "pair", mac: true, main: "Studio-Mac", fallback: "fb" };
		try {
			links.attach("Studio-Mac", answering(), OFFER_AWAY, false, false, "mac-a");
			expect(links.configureLead(pair, null)?.active).toBe("main");
			const other = links.attach("Studio-Mac", answering(), OFFER_AWAY, false, false, "mac-b");
			expect(links.authority()?.active).toBe("fallback");
			// The main says which it is.
			expect(links.configureLead({ ...pair, mainId: "mac-a" }, pair.id)?.active).toBe("main");
			other();
			expect(links.authority()?.active).toBe("main");
		} finally {
			links.dispose();
		}
	});

	it("drops a Mac's link from before its id once that connection ends", () => {
		const links = new BoxLinks({ dataDir: dir() });
		try {
			// Still open (a Mac asleep keeps it), so the Mac's return by id leaves it be.
			const before = links.attach("Studio-Mac", answering(), OFFER_AWAY);
			links.attach("Studio-Mac", answering(), OFFER_AWAY, false, false, "mac-1");
			expect(names(links)).toEqual(["Studio-Mac", "Studio-Mac"]);
			before();
			expect(names(links)).toEqual(["Studio-Mac"]);
		} finally {
			links.dispose();
		}
	});

	it("finds the main by name in a pair made before Macs sent an id, until the Mac heals it", () => {
		const dataDir = dir();
		const links = new BoxLinks({ dataDir });
		const pair = { id: "pair", mac: true, main: "studio-mac-2.home", fallback: "fb" };
		try {
			const gone = links.attach(pair.main, answering(), OFFER_AWAY);
			expect(links.configureLead(pair, null)?.active).toBe("main");
			gone();
			// Back on another network under its new hostname: the old pair can't find it.
			links.attach("Studio-Mac", answering(), OFFER_AWAY, false, false, "mac-1");
			expect(links.authority()?.active).toBe("fallback");
			// The Mac's heal (lead/index.ts healPair): its name and id, under the same pair id.
			const healed = { ...pair, main: "Studio-Mac", mainId: "mac-1" };
			expect(links.configureLead(healed, pair.id)?.active).toBe("main");
			// Kept across a restart of the box's engine.
			const restarted = new BoxLinks({ dataDir });
			expect(restarted.authority()?.pair).toEqual(healed);
			restarted.dispose();
		} finally {
			links.dispose();
		}
	});

	it("replaces a Mac's old link when it offers again under a new name", async () => {
		const boxLinks = linksTo({});
		const first = macHolding(fakeBox([]), boxLinks, fakeBox([]));
		await first.rpc.call(CH.linksOffer, [{ name: "studio-mac-2.home", id: "mac-1" }]);
		expect(names(boxLinks)).toEqual(["studio-mac-2.home"]);
		first.close();
		const second = macHolding(fakeBox([]), boxLinks, fakeBox([]));
		await second.rpc.call(CH.linksOffer, [{ name: "Studio-Mac", id: "mac-1" }]);
		expect(names(boxLinks)).toEqual(["Studio-Mac"]);
		// A name can't stand in for its id.
		const third = macHolding(fakeBox([]), boxLinks, fakeBox([]));
		await expect(third.rpc.call(CH.linksOffer, [{ name: "id:mac-1" }])).rejects.toThrow(
			"can't name",
		);
		expect(names(boxLinks)).toEqual(["Studio-Mac"]);
		third.close();
		second.close();
		boxLinks.dispose();
	});

	it("hashes the installation id, and keeps an id for a Mac main only", () => {
		const id = macLinkId("0123456789abcdef");
		expect(id).toMatch(/^[0-9a-f]{32}$/);
		expect(id).not.toContain("0123456789abcdef");
		expect(macLinkId(null)).toBeUndefined();
		const pair = { id: "p", main: "m", fallback: "f" };
		expect(isLeadPair({ ...pair, mac: true, mainId: id })).toBe(true);
		expect(isLeadPair({ ...pair, mac: false, mainId: id })).toBe(false);
		expect(isLeadPair({ ...pair, mac: true, mainId: "" })).toBe(false);
	});
});
