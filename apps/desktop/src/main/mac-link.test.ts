import { afterEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CH } from "@ateam/protocol";
import { type BoxLinks, type Engine, updateSettings } from "@ateam/server";
import type { BoxChange, BoxLink, Host } from "./host";
import type { MacBrowser } from "./mac-browser";
import { startMacLink } from "./mac-link";
import type { MacSecrets } from "./mac-secrets";

const dispose: (() => void)[] = [];
afterEach(() => {
	for (const stop of dispose.splice(0).reverse()) stop();
});

// A box that takes the offer and records what this Mac asks of it.
function box(browserSelected = false, identity?: string, sessions: unknown[] = []) {
	const calls: string[] = [];
	const offers: unknown[] = [];
	const link = {
		version: 42,
		identity,
		wsAddr: null,
		rpc: {
			call: async (method: string, args?: unknown[]) => {
				calls.push(method);
				if (method === CH.linksOffer || method === CH.linksSecrets) offers.push(args?.[0]);
				if (method === CH.linksOffer) return { browserSelected };
				return method === CH.ptyListForTask ? sessions : undefined;
			},
			on: () => () => {},
		},
		back: { send() {}, onFrame() {}, onClose() {} },
	} as unknown as BoxLink;
	return { link, calls, offers };
}

function fixture(browser?: MacBrowser, selected = false, secrets?: MacSecrets, recheckMs?: number) {
	const dir = mkdtempSync(join(tmpdir(), "mac-link-"));
	const previous = process.env.ATEAM_CONFIG;
	process.env.ATEAM_CONFIG = join(dir, "settings.json");
	dispose.push(() => {
		if (previous === undefined) delete process.env.ATEAM_CONFIG;
		else process.env.ATEAM_CONFIG = previous;
		rmSync(dir, { recursive: true, force: true });
	});
	const a = box(selected, "install-a");
	const b = box(selected, "install-b");
	const held = new Map([
		["a", a.link],
		["b", b.link],
	]);
	let changed: (alias: string, change: BoxChange) => void = () => {};
	const host = {
		boxLink: (alias: string) => held.get(alias) ?? null,
		heldBoxes: () => [...held.keys()],
		onBoxChange: (cb: typeof changed) => {
			changed = cb;
			return () => {};
		},
	} as unknown as Host;
	// The dispatcher only reads these when it is made; no call reaches it here.
	const engine = {
		services: {
			db: {},
			mergeQueue: {},
			loopRunner: {},
			userDataDir: dir,
			refreshPath: async () => {},
		},
		on: () => () => {},
	} as unknown as Engine;
	const attached = new Set<string>();
	const dropped: string[] = [];
	const links = {
		attach: (alias: string) => {
			attached.add(alias);
			return () => attached.delete(alias);
		},
		drop: (alias: string) => {
			attached.delete(alias);
			dropped.push(alias);
		},
	} as unknown as BoxLinks;
	updateSettings({ client: { macLink: true, unlinked: [] } });
	const mac = startMacLink(
		host,
		engine,
		links,
		"Mac",
		() => {},
		browser,
		undefined,
		undefined,
		secrets,
		recheckMs,
	);
	dispose.push(() => mac.dispose());
	const linked = () =>
		mac
			.status()
			.boxes.filter((x) => x.linked)
			.map((x) => x.alias);
	return {
		a,
		b,
		mac,
		held,
		attached,
		dropped,
		linked,
		change: (alias: string, c: BoxChange) => changed(alias, c),
	};
}

it("leaves a box taken out of Linked, keeps it out when it reconnects, and rejoins it when put back", async () => {
	const { b, mac, held, attached, dropped, linked, change } = fixture();
	await mac.refresh();
	expect(linked()).toEqual(["a", "b"]);

	updateSettings({ client: { unlinked: ["b"] } });
	await mac.refresh();
	expect(linked()).toEqual(["a"]);
	expect(b.calls).toContain(CH.linksWithdraw);
	expect(dropped).toEqual(["b"]);
	expect([...attached]).toEqual(["a"]);

	// Out of Linked, a box that connects again is not offered this Mac.
	held.delete("b");
	change("b", "released");
	const again = box();
	held.set("b", again.link);
	change("b", "held");
	await mac.refresh();
	expect(linked()).toEqual(["a"]);
	expect(again.calls).not.toContain(CH.linksOffer);

	updateSettings({ client: { unlinked: [] } });
	await mac.refresh();
	expect(linked()).toEqual(["a", "b"]);
});

// What the link tells Chrome on this Mac, call by call.
function chrome(grants: { box: string; taskId: string; terminalId: string }[] = []) {
	const told: string[] = [];
	const browser = {
		list: () => grants,
		end: (box?: string) => told.push(`end ${box ?? "all"}`),
		sessionEnded: (box: string, id: string) => told.push(`sessionEnded ${box} ${id}`),
		disconnected: (box: string) => told.push(`disconnected ${box}`),
	} as unknown as MacBrowser;
	return { browser, told };
}

it("keeps Mac Chrome grants when a box's connection drops, and ends them when the box is turned off or forgotten", async () => {
	const { browser, told } = chrome();
	const { mac, held, linked, change } = fixture(browser, true);
	await mac.refresh();
	expect(linked()).toEqual(["a", "b"]);
	expect(told).toEqual([]);

	// The connection drops and comes back: only the calls in flight end.
	held.delete("a");
	change("a", "released");
	held.set("a", box(true, "install-a").link);
	change("a", "held");
	await mac.refresh();
	expect(linked().sort()).toEqual(["a", "b"]);
	expect(told).toEqual(["disconnected a"]);

	// Another box now answers to the name: the grants were for the old one.
	told.length = 0;
	held.set("a", box(true, "install-other").link);
	change("a", "held");
	await mac.refresh();
	expect(told).toEqual(["disconnected a", "end a"]);

	// Back with Chrome on this Mac turned off for it while it was away.
	told.length = 0;
	held.set("a", box(false, "install-other").link);
	change("a", "held");
	await mac.refresh();
	expect(told).toEqual(["disconnected a", "end a"]);

	told.length = 0;
	updateSettings({ client: { unlinked: ["b"] } });
	await mac.refresh();
	expect(told).toContain("end b");

	told.length = 0;
	change("a", "forgotten");
	expect(told).toEqual(["disconnected a", "end a"]);

	told.length = 0;
	await mac.set(false);
	expect(told).toContain("end all");
});

it("ends the Mac Chrome grants of sessions that ended while their box was away", async () => {
	const grants = [
		{ box: "a", taskId: "t1", terminalId: "live" },
		{ box: "a", taskId: "t2", terminalId: "gone" },
		{ box: "b", taskId: "t3", terminalId: "other" },
	];
	const { browser, told } = chrome(grants);
	const { mac, held, change } = fixture(browser, true);
	await mac.refresh();
	told.length = 0;

	held.delete("a");
	change("a", "released");
	const running = { taskId: "t1", terminalId: "live", agentId: "claude", status: "running" };
	held.set("a", box(true, "install-a", [running]).link);
	change("a", "held");
	await mac.refresh();
	await new Promise((resolve) => setTimeout(resolve, 10));
	expect(told).toEqual(["disconnected a", "sessionEnded a gone"]);
});

it("offers to read secrets only with a command set, says when that changes, and ends a box's requests when its connection drops", async () => {
	const told: string[] = [];
	let reads = false;
	const secrets = {
		reads: () => reads,
		disconnected: (alias: string) => told.push(`disconnected ${alias}`),
	} as unknown as MacSecrets;
	const { a, b, mac, held, change } = fixture(undefined, false, secrets);
	await mac.refresh();
	expect(a.offers.at(-1)).toMatchObject({ name: "Mac", secrets: false });
	// The command is set in Settings → Boxes: every linked box hears it.
	reads = true;
	await mac.secretsChanged();
	expect(a.offers.at(-1)).toBe(true);
	expect(b.offers.at(-1)).toBe(true);
	held.delete("a");
	change("a", "released");
	expect(told).toEqual(["disconnected a"]);

	const plain = fixture();
	await plain.mac.refresh();
	expect(plain.a.offers.at(-1)).toMatchObject({ secrets: false });
});

it("tells a box the secrets command changed while it was answering the offer", async () => {
	let asked = 0;
	// Not set when the offer goes out, set by the time the box has answered.
	const secrets = { reads: () => asked++ > 0, disconnected: () => {} } as unknown as MacSecrets;
	const { a, mac } = fixture(undefined, false, secrets);
	await mac.refresh();
	expect(a.offers).toEqual([expect.objectContaining({ secrets: false }), true]);
});

// The Mac answered the box too late: that offer fails, its connection lives on.
function failOffers(link: BoxLink, times: number) {
	const answer = link.rpc.call;
	let left = times;
	link.rpc.call = (async (method: string, args?: unknown[]) => {
		const reply = await answer(method, args as never);
		if (method === CH.linksOffer && left-- > 0) throw new Error("the box timed out");
		return reply;
	}) as typeof link.rpc.call;
}
const until = async (done: () => boolean) => {
	for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(5);
};
const offersTo = (x: { calls: string[] }) => x.calls.filter((c) => c === CH.linksOffer).length;

it("offers itself again on the same connection when a box never took the offer", async () => {
	const { a, mac, held, linked, change } = fixture(undefined, false, undefined, 50);
	await mac.refresh();
	const again = box();
	let closeHandlers = 0;
	again.link.back.onClose = () => closeHandlers++;
	failOffers(again.link, 2);
	held.delete("a");
	change("a", "released");
	held.set("a", again.link);
	change("a", "held");
	const problem = () => mac.status().boxes.find((x) => x.alias === "a")?.problem;
	await until(() => !!problem());
	expect(problem()).toBe("the box timed out");
	expect(linked()).toEqual(["b"]);

	await until(() => linked().length === 2);
	expect(linked().sort()).toEqual(["a", "b"]);
	expect(problem()).toBeUndefined();
	// Once it is linked nothing is offered again.
	await Bun.sleep(120);
	expect(offersTo(again)).toBe(3);
	// Nor does each try leave a handler behind on the connection.
	expect(closeHandlers).toBe(0);
	expect(offersTo(a)).toBe(1);
});

it("links a box that reconnected while its last connection was still being offered this Mac", async () => {
	const { mac, held, linked, change } = fixture(undefined, false, undefined, 5);
	await mac.refresh();
	const stuck = box();
	let giveUp: (e: Error) => void = () => {};
	stuck.link.rpc.call = (() =>
		new Promise((_, reject) => {
			giveUp = reject;
		})) as typeof stuck.link.rpc.call;
	held.set("a", stuck.link);
	change("a", "held");
	const next = box();
	change("a", "released");
	held.set("a", next.link);
	change("a", "held");
	giveUp(new Error("RPC connection closed"));
	await until(() => linked().length === 2);
	expect(linked()).toEqual(["a", "b"]);
	expect(offersTo(next)).toBe(1);
});

it("ignores an offer that fails or is taken once the link is off, the box is let go, or the app quits", async () => {
	for (const end of ["fails", "taken"] as const)
		for (const stop of ["off", "replaced", "disposed"] as const) {
			// Long enough that no recheck tidies up behind it.
			const { mac, held, attached, change } = fixture(undefined, false, undefined, 60_000);
			await mac.refresh();
			const late = box();
			let settle = () => {};
			late.link.rpc.call = ((method: string) =>
				method === CH.linksOffer
					? new Promise((resolve, reject) => {
							settle = () =>
								end === "taken" ? resolve({}) : reject(new Error("the box timed out"));
						})
					: Promise.resolve([])) as typeof late.link.rpc.call;
			held.set("a", late.link);
			change("a", "held");
			await Bun.sleep(1);
			if (stop === "off") await mac.set(false);
			if (stop === "replaced") held.set("a", box().link);
			if (stop === "disposed") mac.dispose();
			attached.delete("a");
			settle();
			await Bun.sleep(5);
			const now = mac.status().boxes.find((x) => x.alias === "a");
			expect({
				end,
				stop,
				linked: now?.linked,
				problem: now?.problem,
				attached: attached.has("a"),
			}).toEqual({ end, stop, linked: false, problem: undefined, attached: false });
		}
});

it("stops offering when the link is turned off, the box is taken out of Linked or let go, or it needs an update", async () => {
	for (const stop of ["off", "out", "released", "old", "disposed"] as const) {
		const { mac, held, change } = fixture(undefined, false, undefined, 5);
		await mac.refresh();
		const again = box();
		failOffers(again.link, 99);
		if (stop === "old") (again.link as { version: number }).version = 30;
		held.set("a", again.link);
		change("a", "held");
		await until(() => offersTo(again) > 0 || stop === "old");
		if (stop === "off") await mac.set(false);
		if (stop === "out") {
			updateSettings({ client: { unlinked: ["a"] } });
			await mac.refresh();
		}
		if (stop === "released") {
			held.delete("a");
			change("a", "released");
		}
		if (stop === "disposed") mac.dispose();
		const before = offersTo(again);
		if (stop === "old") expect(before).toBe(0);
		await Bun.sleep(30);
		expect(offersTo(again)).toBe(before);
	}
});
