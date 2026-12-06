import { afterEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CH } from "@ateam/protocol";
import { type BoxLinks, type Engine, updateSettings } from "@ateam/server";
import type { BoxChange, BoxLink, Host } from "./host";
import { startMacLink } from "./mac-link";

const dispose: (() => void)[] = [];
afterEach(() => {
	for (const stop of dispose.splice(0).reverse()) stop();
});

// A box that takes the offer and records what this Mac asks of it.
function box() {
	const calls: string[] = [];
	const link = {
		version: 42,
		wsAddr: null,
		rpc: {
			call: async (method: string) => {
				calls.push(method);
				return method === CH.linksOffer ? { browserSelected: false } : undefined;
			},
			on: () => () => {},
		},
		back: { send() {}, onFrame() {}, onClose() {} },
	} as unknown as BoxLink;
	return { link, calls };
}

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "mac-link-"));
	const previous = process.env.ATEAM_CONFIG;
	process.env.ATEAM_CONFIG = join(dir, "settings.json");
	dispose.push(() => {
		if (previous === undefined) delete process.env.ATEAM_CONFIG;
		else process.env.ATEAM_CONFIG = previous;
		rmSync(dir, { recursive: true, force: true });
	});
	const a = box();
	const b = box();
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
	const mac = startMacLink(host, engine, links, "Mac");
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
