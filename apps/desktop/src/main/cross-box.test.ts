import { afterEach, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CH,
	createRpcClient,
	pairingClient,
	serverHandshake,
	wsClientTransport,
} from "@ateam/protocol";
import {
	BoxLinks,
	crossBoxChoice,
	type Dispatcher,
	type Engine,
	serveRpc,
	updateSettings,
	wsServerTransport,
} from "@ateam/server";
import { WebSocketServer } from "ws";
import { createTestDb } from "../../../../packages/db/test/helpers/test-db";
import { Pairings } from "../../../../packages/server/src/pairing";
import { LiveConnections, RedeemLimiter } from "../../../../packages/server/src/rpc";
import { startCrossBox } from "./cross-box";
import type { BoxChange, BoxLink, Host } from "./host";

const dispose: (() => void)[] = [];
afterEach(() => {
	for (const stop of dispose.splice(0).reverse()) stop();
});

// The actual links, pairing gate, and RPC transport on two private loopback boxes.
async function box(dir: string, version = 42, browser = true) {
	const identity = randomUUID();
	const links = new BoxLinks({ dataDir: dir });
	const store = new Pairings(dir);
	const desktop = store.lock("Mac", "desktop");
	const pairing = { store, live: new LiveConnections(), limiter: new RedeemLimiter() };
	const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	dispose.push(() => {
		links.dispose();
		for (const socket of server.clients) socket.terminate();
		server.close();
	});
	const wire = (links: ReturnType<BoxLinks["status"]>) =>
		version >= 42 ? links : links.map(({ id: _, ...rest }) => rest);
	const dispatcher = {
		async handle(method: string, args: unknown[]) {
			if (method === CH.systemHello)
				return { protocolVersion: version, ...(version >= 42 && { installationId: identity }) };
			if (browser && method === CH.sharedBrowserView) return { port: 6080 };
			if (method === CH.linksList) return wire(links.status());
			if (method === CH.linksRemove && version >= 42) return links.remove(args[0]);
			if (method === CH.linksSet) return wire(await links.set(args[0]));
			throw new Error(method);
		},
		release() {},
	} as Dispatcher;
	server.on("connection", (socket) => {
		serveRpc(
			{ services: browser ? { sharedBrowser: {} } : {}, on: () => () => {} } as unknown as Engine,
			dispatcher,
			wsServerTransport(socket),
			browser
				? [
						{
							methods: [CH.sharedBrowserSelect],
							handle: async (_method, args) => links.selectBrowser(args[0], args[1]),
							subscribe: () => () => {},
						},
					]
				: [],
			{ pairing },
		);
	});
	await once(server, "listening");
	const alias = `127.0.0.1:${(server.address() as AddressInfo).port}`;
	const conn = wsClientTransport(`ws://${alias}`);
	const rpc = createRpcClient(conn.transport);
	const info = await serverHandshake(rpc, desktop.token);
	return {
		alias,
		link: {
			rpc,
			identity: info.installationId ?? undefined,
			version,
			supportsSharedBrowser: info.supportsSharedBrowser,
			wsAddr: alias,
		} as BoxLink,
		store,
		links,
	};
}

async function fixture(version = 42, browser = true) {
	const dir = mkdtempSync(join(tmpdir(), "cross-box-"));
	const previous = process.env.ATEAM_CONFIG;
	process.env.ATEAM_CONFIG = join(dir, "settings.json");
	dispose.push(() => {
		if (previous === undefined) delete process.env.ATEAM_CONFIG;
		else process.env.ATEAM_CONFIG = previous;
		rmSync(dir, { recursive: true, force: true });
	});
	const a = await box(join(dir, "a"), version);
	const b = await box(join(dir, "b"), version, browser);
	const held = new Map([a, b].map((b) => [b.alias, b.link]));
	let changed: (alias: string, change: BoxChange) => void = () => {};
	const forBox = (alias: string) => {
		const link = held.get(alias);
		if (!link) throw new Error(`Box ${alias} is offline`);
		return pairingClient(link.rpc);
	};
	const known = new Set([a.alias, b.alias]);
	const host = {
		list: async () => [...known].map((alias) => ({ alias, known: true })),
		heldBoxes: () => [...held.keys()],
		boxLink: (alias: string) => held.get(alias) ?? null,
		pairingInvite: (alias: string) => forBox(alias).invite(),
		onBoxChange: (cb: typeof changed) => {
			changed = cb;
			return () => {
				changed = () => {};
			};
		},
		onLocked: () => () => {},
	} as Host;
	const dbPath = join(dir, "desktop.sqlite");
	const db = createTestDb(dbPath);
	let desktop = startCrossBox(host, db, dir);
	dispose.push(() => desktop.dispose());
	return {
		a,
		b,
		dir,
		status: () => desktop.status(),
		share: (access: "browser" | null) => desktop.setBrowser(a.alias, b.alias, access),
		forget(alias: string) {
			known.delete(alias);
			held.delete(alias);
			return changed(alias, "forgotten");
		},
		set: (on: boolean) => desktop.set(on),
		setLinked: (alias: string, on: boolean) => desktop.setLinked(alias, on),
		hold(box: typeof a, on: boolean, alias = box.alias) {
			if (on) {
				known.add(alias);
				held.set(alias, box.link);
			} else held.delete(alias);
			return changed(alias, on ? "held" : "released");
		},
		restart() {
			desktop.dispose();
			desktop = startCrossBox(host, createTestDb(dbPath), dir);
		},
	};
}

it("finishes both halves of switch-off across restart even if the boxes never return together", async () => {
	const { a, b, hold, set, restart } = await fixture();
	await set(true);
	const [{ device: onB }] = a.links.status();
	const [{ device: onA }] = b.links.status();
	expect(onA).toBeTruthy();
	expect(onB).toBeTruthy();
	// Same label and kind, but a separate pairing: only the removed link's ID goes.
	const other = b.store.redeem(b.store.invite().code, a.alias, "box");
	await hold(b, false);
	await set(false);
	expect(a.links.status()).toEqual([]);
	expect(b.links.status()[0]?.device).toBe(onA);
	expect(a.store.status(null).devices.some((d) => d.id === onA)).toBe(false);
	await hold(a, false);
	restart();
	await hold(b, true);
	expect(b.links.status()).toEqual([]);
	expect(b.store.status(null).devices.some((d) => d.id === onB)).toBe(false);
	expect(b.store.verify(other.token)?.id).toBe(other.device.id);
	await hold(b, false);
	await hold(a, true);
	expect(a.store.status(null).devices.some((d) => d.id === onA)).toBe(false);
	expect(a.store.status(null).devices.map((d) => d.kind)).toEqual(["desktop"]);
});

it("links the boxes put in Linked on the map, and unpairs one taken out", async () => {
	const { a, b, setLinked, status, forget } = await fixture();
	// From off, the first box put in leaves every other box out: nothing links yet.
	await setLinked(a.alias, true);
	expect(crossBoxChoice()).toBe(true);
	expect((await status()).unlinked).toEqual([b.alias]);
	expect(a.links.status()).toEqual([]);
	await setLinked(b.alias, true);
	expect((await status()).unlinked).toEqual([]);
	const [{ device: onB }] = a.links.status();
	const [{ device: onA }] = b.links.status();
	expect(onA).toBeTruthy();
	expect(onB).toBeTruthy();
	// Out again: both directions go, with their pairings, and stay out on later passes.
	await setLinked(b.alias, false);
	expect((await status()).unlinked).toEqual([b.alias]);
	for (const box of [a, b]) {
		expect(box.links.status()).toEqual([]);
		expect(box.store.status(null).devices.map((d) => d.kind)).toEqual(["desktop"]);
	}
	// Forgotten, it leaves the list: added again under that name, it starts linked.
	await forget(b.alias);
	expect((await status()).unlinked).toEqual([]);
});

it("keeps links through a release while enabled, and pairs afresh after off/on while a box is away", async () => {
	const { a, b, hold, set } = await fixture();
	await set(true);
	const before = a.links.status()[0]?.device;
	const reverse = b.links.status()[0]?.device;
	expect(before).toBeTruthy();
	expect(reverse).toBeTruthy();
	await hold(b, false);
	await set(true);
	expect(a.links.status()[0]?.device).toBe(before);
	await set(false);
	await set(true);
	await hold(b, true);
	for (const box of [a, b]) expect(box.links.status()[0]?.state).toBe("connected");
	expect(a.store.status(null).devices.some((d) => d.id === reverse)).toBe(false);
	expect(a.links.status()[0]?.device).not.toBe(before);
	expect(b.store.status(null).devices.some((d) => d.id === before)).toBe(false);
	await set(false);
	for (const box of [a, b]) {
		expect(box.links.status()).toEqual([]);
		expect(box.store.status(null).devices.map((d) => d.kind)).toEqual(["desktop"]);
	}
});

it("can explicitly remove legacy links while already off and retry after a lost reply", async () => {
	const { a, b, hold, set, restart } = await fixture();
	// No desktop record yet. These links were configured before the desktop observed them.
	for (const [source, target] of [
		[a, b],
		[b, a],
	] as const) {
		await source.links.set({
			self: source.alias,
			links: [
				{ name: target.alias, url: `ws://${target.alias}`, code: target.store.invite().code },
			],
		});
	}
	const old = b.links.status()[0]?.device;
	expect(old).toBeTruthy();
	await hold(b, false);
	await hold(b, true);
	expect(b.links.status()[0]?.device).toBe(old);
	await hold(b, false);
	await set(false);
	await hold(a, false);
	// The old desktop never observed B. Explicitly include its links once it returns.
	await hold(b, true);
	// B applies the removal, but its reply never reaches the desktop.
	const call = b.link.rpc.call;
	b.link.rpc.call = async (method, args) => {
		const result = await call(method, args);
		if (method === CH.linksRemove) throw new Error("Lost reply");
		return result;
	};
	await set(false);
	expect(b.links.status()).toEqual([]);
	b.link.rpc.call = call;
	await hold(b, false);
	restart();
	// A's pairing service fails once. The next reconnect must retry the same ID.
	const callA = a.link.rpc.call;
	a.link.rpc.call = async (method, args) => {
		if (method === CH.pairingRevoke) throw new Error("Disconnected");
		return callA(method, args);
	};
	await hold(a, true);
	expect(a.store.status(null).devices.some((d) => d.id === old)).toBe(true);
	await hold(a, false);
	a.link.rpc.call = callA;
	await hold(a, true);
	expect(a.store.status(null).devices.some((d) => d.id === old)).toBe(false);
	await hold(b, true);
	expect(b.store.status(null).devices.map((d) => d.kind)).toEqual(["desktop"]);
});

it("keeps a replacement box's own links and waits for the original grant issuer", async () => {
	const { a, b, dir, hold, set, status } = await fixture();
	await set(true);
	const original = a.links.status()[0].device;
	await hold(b, false);
	await set(false);
	const replacement = await box(join(dir, "replacement"));
	await replacement.links.set({
		self: "replacement",
		links: [{ name: a.alias, url: `ws://${a.alias}`, code: a.store.invite().code }],
	});
	const own = replacement.links.status()[0];
	await hold(replacement, true, b.alias);
	expect(replacement.links.status()).toEqual([own]);
	expect(b.store.status(null).devices.some((d) => d.id === original)).toBe(true);
	expect((await status()).pending).toBeGreaterThan(0);
	await hold(b, true);
	expect(b.links.status()).toEqual([]);
	expect(b.store.status(null).devices.some((d) => d.id === original)).toBe(false);
	expect((await status()).pending).toBe(0);
});

it("an old removal through a second route leaves a newer pairing on the same box", async () => {
	const { a, b, hold, set, status } = await fixture();
	await set(true);
	await hold(b, false);
	await set(false);
	await set(true);
	await b.links.set({ self: b.alias, links: [] });
	await b.links.set({
		self: b.alias,
		links: [{ name: a.alias, url: `ws://${a.alias}`, code: a.store.invite().code }],
	});
	const fresh = b.links.status()[0].device;
	await hold(b, true, "second-route");
	await hold(b, true);
	expect(b.links.status()[0].device).toBe(fresh);
	expect(a.store.status(null).devices.some((d) => d.id === fresh)).toBe(true);
	expect((await status()).pending).toBe(0);
});

it("follows an explicit settings edit and preserves live grants if writing the switch fails", async () => {
	const { a, b, hold, set, dir } = await fixture();
	await set(true);
	const original = b.links.status()[0].device;
	const tmp = join(dir, "settings.json.tmp");
	mkdirSync(tmp);
	await expect(set(false)).rejects.toThrow();
	expect(crossBoxChoice()).toBe(true);
	await hold(a, true);
	expect(b.links.status()[0].device).toBe(original);
	expect(a.store.status(null).devices.some((d) => d.id === original)).toBe(true);
	rmSync(tmp, { recursive: true });
	updateSettings({ client: { crossBox: false } });
	await hold(a, true);
	expect(b.links.status()).toEqual([]);
	expect(a.store.status(null).devices.some((d) => d.id === original)).toBe(false);
});

it("finishes a v30 paired link without touching a replacement on its old route", async () => {
	const { a, b, dir, hold, set, status } = await fixture(30);
	await set(true);
	const original = a.links.status()[0].device;
	await hold(b, false);
	await set(false);
	const other = await box(join(dir, "other"), 30);
	await other.links.set({
		self: "other",
		links: [{ name: a.alias, url: `ws://${a.alias}`, code: a.store.invite().code }],
	});
	const keep = other.links.status()[0].device;
	await hold(other, true, b.alias);
	expect(other.links.status()[0].device).toBe(keep);
	await hold(b, true);
	expect(b.links.status()).toEqual([]);
	expect(b.store.status(null).devices.some((d) => d.id === original)).toBe(false);
	expect((await status()).pending).toBe(0);
});

it("gates browser sharing on the advertised routes even at the same protocol version", async () => {
	const { a, b, status, set, share } = await fixture(42, false);
	await set(true);
	const boxes = (await status()).boxes;
	expect(boxes.find((box) => box.alias === a.alias)?.sharedBrowser).toBe(true);
	expect(boxes.find((box) => box.alias === b.alias)?.sharedBrowser).toBe(false);
	await expect(share("browser")).rejects.toThrow("Update both boxes");
	expect(b.store.sharesBrowser()).toBe(false);
});

it("keeps an offline revoke pending across restart and alias reuse, preserving board messaging", async () => {
	const { a, b, dir, set, share, status, hold, restart } = await fixture();
	await set(true);
	await share("browser");
	const id = a.links.status()[0].device!;
	expect(b.store.browserAccess(id)).toBe("browser");
	await hold(b, false);
	await share(null);
	expect((await status()).pendingBrowserHosts).toEqual([b.alias]);
	const replacement = await box(join(dir, "replacement"));
	await hold(replacement, true, b.alias);
	restart();
	await hold(replacement, true, b.alias);
	expect((await status()).pendingBrowserHosts).toEqual([b.alias]);
	expect(b.store.browserAccess(id)).toBe("browser");
	await hold(b, true);
	expect((await status()).pendingBrowserHosts).toEqual([]);
	expect(b.store.browserAccess(id)).toBeUndefined();
	expect(a.links.status()[0].device).toBe(id);
	expect(b.store.status(null).devices.some((d) => d.id === id)).toBe(true);
});

it("retains the browser revoke when its host is forgotten and completes it over another route", async () => {
	const { a, b, set, share, status, forget, hold } = await fixture();
	await set(true);
	await share("browser");
	await forget(b.alias);
	expect((await status()).pendingBrowserHosts).toEqual([b.alias]);
	await hold(b, true, "new-route");
	expect((await status()).pendingBrowserHosts).toEqual([]);
	expect(b.store.sharesBrowser()).toBe(false);
	expect(a.links.status().some((link) => link.browserAccess)).toBe(false);
});
