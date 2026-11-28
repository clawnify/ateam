// Cross-box from the Mac (protocol v30). The Mac holds every box, so it sets up the
// links between them (packages/server/src/links.ts): with `client.crossBox` on, each
// box it holds gets a link to every other box that can be reached over the network.
//
// For a new link the Mac asks the box being reached for a one-time code
// (pairing:invite) and hands it to the box that links (links:set), which redeems it
// itself, so the token never comes through here. A box that isn't locked gives no
// code to a connection it can't trust (one over the tailnet rather than SSH): the
// link then connects as any device may, and once that box is locked and refuses
// it, a later pass pairs it. Turned off, or a box forgotten, the links go and
// their pairings on the other boxes are revoked. A box the Mac just isn't holding
// right now keeps its links: the boxes reach each other without the Mac.

import {
	type BoxLinkDTO,
	type BrowserAccess,
	boxSupports,
	CH,
	linksClient,
	withTimeout,
} from "@ateam/protocol";
import { readSettings, updateSettings } from "@ateam/server";
import { ipcMain } from "electron";
import { type CrossBoxStatusDTO, HOST_CH } from "../shared/host";
import { BrowserGrants } from "./browser-grants";
import { type CrossBoxBox, linkUrlOf, planLinks } from "./cross-box-plan";
import type { BoxLink, Host } from "./host";

/** How often the links are checked while cross-box is on: a box locked since
 *  refuses the links that weren't paired, and this pairs them. */
const RECHECK_MS = 5 * 60 * 1000;
const boxReply = <T>(reply: Promise<T>) => withTimeout(reply, 20_000, "the box");

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function startCrossBox(
	host: Host,
	dataDir: string,
	log: (line: string) => void = () => {},
): { dispose(): void } {
	const grants = new BrowserGrants(dataDir);
	const pendingHosts = () => [
		...new Set(
			grants
				.list()
				.filter((g) => g.revoking)
				.map((g) => g.host),
		),
	];
	// A second settings window may turn sharing off while the first one is granting it.
	let editing = Promise.resolve();
	function edit<T>(run: () => Promise<T>): Promise<T> {
		const next = editing.then(run);
		editing = next.then(
			() => {},
			() => {},
		);
		return next;
	}
	const flushGrants = () =>
		grants.flush(async (owner, id) => {
			const target = host.boxLink(owner);
			if (!target) return false;
			try {
				await boxReply(target.rpc.call(CH.sharedBrowserGrant, [{ id, access: null }]));
				return true;
			} catch (e) {
				log(`[cross-box] revoking browser access on ${owner}: ${message(e)}`);
				return false;
			}
		});
	const retryGrants = () => void edit(flushGrants).catch((e) => log(`[cross-box] ${message(e)}`));
	const held = (): (CrossBoxBox & { link: BoxLink })[] =>
		host.heldBoxes().flatMap((alias) => {
			const link = host.boxLink(alias);
			return link ? [{ alias, version: link.version, wsAddr: link.wsAddr, link }] : [];
		});

	const known = async (): Promise<Set<string>> =>
		new Set((await host.list()).filter((c) => c.known).map((c) => c.alias));

	const currentLinks = async (boxes: (CrossBoxBox & { link: BoxLink })[]) => {
		const current = new Map<string, BoxLinkDTO[]>();
		await Promise.all(
			boxes
				.filter((b) => boxSupports("crossBox", b.version))
				.map(async (b) => {
					const list = await boxReply(linksClient(b.link.rpc).list()).catch(() => null);
					if (list) current.set(b.alias, list);
				}),
		);
		return current;
	};

	/** A one-time code from `alias` for a new link, or null when it is open and
	 *  gives none to this Mac (the link connects as it is). */
	const codeFrom = async (alias: string): Promise<string | null> => {
		try {
			return (await host.pairingInvite(alias)).code;
		} catch (e) {
			if (/Lock the box first/.test(message(e))) return null;
			throw e;
		}
	};

	async function reconcile(): Promise<void> {
		const on = readSettings().settings.client.crossBox;
		const boxes = held();
		const current = await currentLinks(boxes);
		const { want } = planLinks({ on, held: boxes, known: await known(), current });
		const aliasOfUrl = new Map<string, string>();
		for (const b of boxes) {
			const at = linkUrlOf(b);
			if ("url" in at) aliasOfUrl.set(at.url, b.alias);
		}
		for (const box of boxes) {
			const now = current.get(box.alias);
			const next = want.get(box.alias);
			if (!now || !next) continue;
			// A link not paired yet gets a code whenever the box it reaches gives this
			// Mac one: it is locked (so the link is refused, or soon will be), or this
			// Mac reaches it over SSH. An open box that gives none is used as it is. A
			// paired link is left be, even refused: it was unpaired on that box, on
			// purpose, and stays cut until cross-box is turned off and on.
			const codes = new Map<string, string | null>();
			for (const w of next) {
				const has = now.find((c) => c.url === w.url);
				if (has?.device) continue;
				const target = aliasOfUrl.get(w.url);
				const code = target ? await codeFrom(target).catch(() => null) : null;
				if (code || !has) codes.set(w.url, code);
			}
			const same =
				codes.size === 0 &&
				now.length === next.length &&
				next.every((w) => now.some((c) => c.url === w.url && c.name === w.name));
			if (same) continue;
			try {
				await linksClient(box.link.rpc).set({
					self: box.alias,
					links: next.map((w) => ({ ...w, code: codes.get(w.url) ?? null })),
				});
			} catch (e) {
				log(`[cross-box] ${box.alias}: ${message(e)}`);
				continue;
			}
			// The pairings of links that went, or were paired again, go too.
			for (const c of now) {
				const kept = next.some((w) => w.url === c.url) && !codes.get(c.url);
				const target = aliasOfUrl.get(c.url);
				if (!kept && c.device && target) await host.pairingRevoke(target, c.device).catch(() => {});
			}
		}
	}

	// One pass at a time; a call during one asks for another after it.
	let running: Promise<void> | null = null;
	let again = false;
	const kick = (): Promise<void> => {
		if (running) {
			again = true;
			return running;
		}
		running = (async () => {
			do {
				again = false;
				await reconcile().catch((e) => log(`[cross-box] ${message(e)}`));
			} while (again);
		})().finally(() => {
			running = null;
		});
		return running;
	};

	async function status(): Promise<CrossBoxStatusDTO> {
		const on = readSettings().settings.client.crossBox;
		const boxes = held();
		const current = await currentLinks(boxes);
		const { problems } = planLinks({ on, held: boxes, known: new Set(), current });
		return {
			on,
			pendingBrowserHosts: pendingHosts(),
			leadBox: readSettings().settings.client.leadBox,
			boxes: boxes.map((b) => {
				const problem = problems.get(b.alias);
				return {
					alias: b.alias,
					sharedBrowser: boxSupports("sharedBrowser", b.version),
					...(problem ? { problem } : {}),
					links: current.get(b.alias) ?? [],
				};
			}),
		};
	}

	// The host can revoke independently even if the worker is asleep or gone.
	ipcMain.handle(HOST_CH.sharedBrowserRevoke, (_e, owner: string, id: string) =>
		edit(async () => {
			const target = host.boxLink(owner);
			if (!target) throw new Error("Connect the browser host first.");
			grants.set(owner, id, "revoking");
			const result = await boxReply(target.rpc.call(CH.sharedBrowserGrant, [{ id, access: null }]));
			grants.set(owner, id, null);
			return result;
		}),
	);
	ipcMain.handle(
		HOST_CH.sharedBrowserSet,
		(_e, worker: string, owner: string, access: BrowserAccess | null) =>
			edit(async () => {
				if (access && !readSettings().settings.client.crossBox)
					throw new Error("Turn on box links before sharing.");
				const source = host.boxLink(worker);
				const target = host.boxLink(owner);
				if (!source) throw new Error(`Connect ${worker} first.`);
				if (access !== "computer" && access !== "browser" && access !== null)
					throw new Error("Unknown browser access.");
				const links = await boxReply(linksClient(source.rpc).list());
				const link = links.find((l) => l.name === owner);
				if (!link?.device) throw new Error("Pair the boxes before sharing.");
				const id = link.device;
				if (!target && access === null) {
					grants.set(owner, id, "revoking");
					await boxReply(source.rpc.call(CH.sharedBrowserSelect, [link.url, null]));
					return status();
				}
				if (!target) throw new Error("Connect the browser host first.");
				const at = linkUrlOf({ alias: owner, wsAddr: target.wsAddr });
				if (!("url" in at) || at.url !== link.url)
					throw new Error("The browser host address changed. Refresh the box links.");
				const paired = await host.pairingStatus(owner);
				const device = paired.devices.find(
					(d) => d.id === id && d.kind === "box" && d.label === worker,
				);
				if (access && (!device || !paired.locked))
					throw new Error(`Make ${owner} private and pair it with ${worker} before sharing.`);
				if (access) {
					if (!(await host.pairingStatus(worker)).locked)
						throw new Error(`Make ${worker} private before sharing signed-in accounts with it.`);
					if (links.some((l) => l.browserAccess && l.url !== at.url))
						throw new Error("Disconnect the previous shared browser first.");
					// Check the host has an installed, reachable viewer before granting access.
					await boxReply(target.rpc.call(CH.sharedBrowserView));
				}
				// Record cleanup before either remote write. If the Mac quits midway, its
				// next connection revokes the incomplete grant. The host is authoritative.
				grants.set(owner, id, "revoking");
				try {
					await boxReply(target.rpc.call(CH.sharedBrowserGrant, [{ id, access }]));
					await boxReply(source.rpc.call(CH.sharedBrowserSelect, [at.url, access]));
					grants.set(owner, id, access ? "active" : null);
				} catch (err) {
					await flushGrants();
					throw err;
				}
				return status();
			}),
	);
	ipcMain.handle(HOST_CH.crossBoxStatus, () => status());
	ipcMain.handle(HOST_CH.crossBoxSet, (_e, on: unknown) =>
		edit(async () => {
			if (on !== true) grants.disable();
			updateSettings({ client: { crossBox: on === true } });
			await flushGrants();
			await kick();
			return status();
		}),
	);
	// A box joined or was forgotten: its links, and the others' links to it.
	const stopBoxes = host.onBoxChange((_alias, change) => {
		if (change !== "released") retryGrants();
		if (change !== "released" && readSettings().settings.client.crossBox) void kick();
	});
	// This Mac locked a box: the links to it that weren't paired are refused now.
	const stopLocks = host.onLocked(() => {
		if (readSettings().settings.client.crossBox) void kick();
	});
	const timer = setInterval(() => {
		retryGrants();
		if (readSettings().settings.client.crossBox) void kick();
	}, RECHECK_MS);
	timer.unref?.();
	retryGrants();

	return {
		dispose() {
			stopBoxes();
			stopLocks();
			clearInterval(timer);
			ipcMain.removeHandler(HOST_CH.sharedBrowserSet);
			ipcMain.removeHandler(HOST_CH.sharedBrowserRevoke);
			ipcMain.removeHandler(HOST_CH.crossBoxStatus);
			ipcMain.removeHandler(HOST_CH.crossBoxSet);
		},
	};
}
