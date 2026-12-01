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

import type { AteamDb } from "@ateam/db";
import {
	type BoxLinkDTO,
	type BrowserAccess,
	CH,
	boxSupports,
	linksClient,
	pairingClient,
	withTimeout,
} from "@ateam/protocol";
import { crossBoxChoice, readSettings, updateSettings } from "@ateam/server";
import type { CrossBoxStatusDTO } from "../shared/host";
import { BrowserGrants } from "./browser-grants";
import { type BoardLinkRemoval, CrossBoxCleanup, linkKey } from "./cross-box-cleanup";
import { type CrossBoxBox, linkUrlOf, planLinks } from "./cross-box-plan";
import type { BoxLink, Host } from "./host";

/** Retry unfinished removals and pair links to boxes locked since the last pass. */
const RECHECK_MS = 5 * 60 * 1000;
// A new link can spend ten seconds each on its hello and on redeeming its code.
const boxReply = <T>(reply: Promise<T>) => withTimeout(reply, 30_000, "the box");

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

type HeldBox = CrossBoxBox & { link: BoxLink };

export function startCrossBox(
	host: Host,
	db: AteamDb,
	dataDir: string,
	log: (line: string) => void = () => {},
) {
	const cleanup = new CrossBoxCleanup(db);
	const grants = new BrowserGrants(dataDir);
	const held = (): HeldBox[] => {
		const boxes: HeldBox[] = [];
		const seen = new Set<string>();
		for (const alias of host.heldBoxes()) {
			const link = host.boxLink(alias);
			if (!link) continue;
			const box = { alias, version: link.version, wsAddr: link.wsAddr, link };
			const at = linkUrlOf(box);
			const key = link.identity ?? ("url" in at ? at.url : alias);
			if (!seen.has(key)) boxes.push(box);
			seen.add(key);
		}
		return boxes;
	};

	const known = async (): Promise<Set<string>> =>
		new Set((await host.list()).filter((c) => c.known).map((c) => c.alias));
	/** Boxes taken out of Linked on the Settings → Boxes map. */
	const excluded = () => new Set(readSettings().settings.client.unlinked ?? []);

	const currentLinks = async (boxes: HeldBox[]) => {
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

	const invite = async (box: HeldBox): Promise<string | null> => {
		try {
			return (await boxReply(pairingClient(box.link.rpc).invite())).code;
		} catch {
			// A public box accepts an unpaired link. A temporarily unavailable
			// private box can issue a code on a later pass.
			return null;
		}
	};
	async function removeFromSource(box: HeldBox, now: BoxLinkDTO[], remove: BoxLinkDTO[]) {
		if (!remove.length) return now;
		const api = linksClient(box.link.rpc);
		if (!boxSupports("removeBoardLinks", box.version))
			return boxReply(api.set({ self: box.alias, links: now.filter((l) => !remove.includes(l)) }));
		const expected = remove.map((l) => {
			if (!l.id) throw new Error("Missing stored link ID.");
			return { id: l.id, device: l.device };
		});
		return boxReply(api.remove(expected));
	}

	// A route is only a hint. Positive link or grant identity authorizes removal.
	// Absence counts only on a box previously identified on that side of the link.
	async function removePending(
		boxes: HeldBox[],
		current: Map<string, BoxLinkDTO[]>,
		pending: BoardLinkRemoval[],
		legacy: Map<BoxLink, Set<string>>,
	): Promise<void> {
		const byKey = new Map(pending.filter((r) => !r.source_done).map((r) => [r.key, r]));
		const byDevice = new Map<string, BoardLinkRemoval>();
		const bySource = new Map<string, BoardLinkRemoval[]>();
		const byIssuer = new Map<string, BoardLinkRemoval[]>();
		for (const r of pending) {
			if (r.source_id && !r.source_done) {
				const group = bySource.get(r.source_id) ?? [];
				group.push(r);
				bySource.set(r.source_id, group);
			}
			if (r.device && !r.target_done) byDevice.set(r.device, r);
			if (r.issuer && !r.target_done) {
				const group = byIssuer.get(r.issuer) ?? [];
				group.push(r);
				byIssuer.set(r.issuer, group);
			}
		}
		await Promise.all(
			boxes.map(async (box) => {
				const { link, alias } = box;
				const now = current.get(alias);
				if (now) {
					const candidates = new Set(bySource.get(link.identity ?? "") ?? []);
					const remove = now.filter((l) => {
						const key = linkKey(l);
						if (!key) return legacy.get(link)?.has(l.url);
						const record = byKey.get(key);
						if (record) candidates.add(record);
						return !!record;
					});
					try {
						const after = await removeFromSource(box, now, remove);
						current.set(alias, after);
						const left = new Set(after.map(linkKey));
						cleanup.sourceDone([...candidates].filter((r) => !left.has(r.key)));
					} catch (e) {
						log(`[cross-box] removing links on ${alias}: ${message(e)}`);
					}
				}
				if (!byDevice.size || !boxSupports("crossBox", box.version)) return;
				const pairing = pairingClient(link.rpc);
				try {
					const { devices, locked, you } = await boxReply(pairing.status());
					const paired = new Set(devices.filter((d) => d.kind === "box").map((d) => d.id));
					const identity = link.identity ?? you;
					// A damaged pairing file is reported as locked with no devices.
					if (identity && (!locked || devices.length)) {
						for (const row of byIssuer.get(identity) ?? []) {
							if (row.device && !paired.has(row.device)) cleanup.targetDone(row);
						}
					}
					for (const device of paired) {
						const row = byDevice.get(device);
						if (!row) continue;
						try {
							if (identity) cleanup.issuer(row.key, identity);
							await boxReply(pairing.revoke(device));
							cleanup.targetDone(row);
						} catch (e) {
							log(`[cross-box] revoking a link on ${alias}: ${message(e)}`);
						}
					}
				} catch (e) {
					log(`[cross-box] reading pairings on ${alias}: ${message(e)}`);
				}
			}),
		);
		cleanup.prune();
	}

	// A replacement can reuse an address or alias. Match the issuer from hello,
	// or positively identify an older grant by its unique paired device ID.
	async function flushGrants(boxes: HeldBox[]): Promise<void> {
		const pending = grants.list().filter((g) => g.revoking);
		if (!pending.length) return;
		for (const { link, alias } of boxes) {
			const candidates = pending.filter((g) => !g.issuer || g.issuer === link.identity);
			if (!candidates.length) continue;
			try {
				const pairing = await boxReply(pairingClient(link.rpc).status());
				if (pairing.locked && !pairing.devices.length) continue;
				const devices = new Set(pairing.devices.filter((d) => d.kind === "box").map((d) => d.id));
				for (const grant of candidates) {
					if (devices.has(grant.device)) {
						if (!link.supportsSharedBrowser) continue;
						await boxReply(
							link.rpc.call(CH.sharedBrowserGrant, [{ id: grant.device, access: null }]),
						);
					} else if (!grant.issuer || grant.issuer !== link.identity) continue;
					grants.set(grant, null);
				}
			} catch (err) {
				log(`[cross-box] revoking browser access on ${alias}: ${message(err)}`);
			}
		}
	}

	async function reconcile(legacy = new Map<BoxLink, Set<string>>()): Promise<void> {
		const choice = crossBoxChoice();
		const boxes = held();
		if (choice === false) {
			cleanup.disable();
			grants.disable();
		} else if (grants.list().length) {
			const remembered = await known();
			const out = excluded();
			grants.disable(
				(g) =>
					!remembered.has(g.host) ||
					out.has(g.host) ||
					(!!g.worker && (!remembered.has(g.worker) || out.has(g.worker))),
			);
		}
		await flushGrants(boxes);
		const pending = cleanup.pending();
		if (choice !== true && !pending.length && !legacy.size) return;
		const current = await currentLinks(boxes);
		if (pending.length || legacy.size) await removePending(boxes, current, pending, legacy);
		if (choice !== true) return;
		const boxOfUrl = new Map<string, HeldBox>();
		for (const b of boxes) {
			const at = linkUrlOf(b);
			if ("url" in at) boxOfUrl.set(at.url, b);
		}
		const { want } = planLinks({
			on: true,
			held: boxes,
			known: await known(),
			current,
			excluded: excluded(),
		});
		for (const box of boxes) {
			const now = current.get(box.alias);
			const next = want.get(box.alias);
			if (!now || !next) continue;
			cleanup.observe(box.alias, box.link.identity, now);
			// A link not paired yet gets a code whenever the box it reaches gives this
			// Mac one: it is locked (so the link is refused, or soon will be), or this
			// Mac reaches it over SSH. An open box that gives none is used as it is. A
			// paired link is left be, even refused: it was unpaired on that box, on
			// purpose, and stays cut until cross-box is turned off and on.
			const codes = new Map<string, string | null>();
			for (const w of next) {
				const has = now.find((c) => c.url === w.url);
				if (has?.device) continue;
				const target = boxOfUrl.get(w.url);
				const code = target ? await invite(target) : null;
				if (code || !has) codes.set(w.url, code);
			}
			const same =
				codes.size === 0 &&
				now.length === next.length &&
				next.every((w) => now.some((c) => c.url === w.url && c.name === w.name));
			if (!same) {
				try {
					const result = await boxReply(
						linksClient(box.link.rpc).set({
							self: box.alias,
							links: next.map((w) => ({ ...w, code: codes.get(w.url) ?? null })),
						}),
					);
					cleanup.observe(box.alias, box.link.identity, result);
					cleanup.replaced(now, result);
					// A redeemed invite proves which box issued this particular device.
					for (const l of result) {
						const issuer = boxOfUrl.get(l.url)?.link.identity;
						if (
							l.device &&
							issuer &&
							codes.get(l.url) &&
							!now.some((prior) => prior.device === l.device)
						)
							cleanup.issuer(`device/${l.device}`, issuer);
					}
				} catch (e) {
					log(`[cross-box] ${box.alias}: ${message(e)}`);
				}
			}
		}
		// Devices retired by normal link reconciliation (e.g. a forgotten box).
		const removed = cleanup.pending().filter((row) => row.source_done && !row.target_done);
		if (removed.length) await removePending(boxes, current, removed, new Map());
	}

	// Preference edits and remote mutations share one queue. A reconnect during
	// a pass requests one more observation after the running pass.
	let tail = Promise.resolve();
	function enqueue<T>(operation: () => Promise<T>): Promise<T> {
		const result = tail.then(operation);
		tail = result.then(
			() => {},
			(e) => log(`[cross-box] ${message(e)}`),
		);
		return result;
	}
	let queued: Promise<void> | null = null;
	const kick = () => {
		queued ??= enqueue(async () => {
			queued = null;
			await reconcile();
		}).catch(() => {});
		return queued;
	};

	async function status(): Promise<CrossBoxStatusDTO> {
		const on = crossBoxChoice() === true;
		const boxes = held();
		const current = await currentLinks(boxes);
		const out = excluded();
		const { problems } = planLinks({ on, held: boxes, known: new Set(), current, excluded: out });
		const pending = cleanup.pending();
		const waiting = new Set<string>();
		for (const row of pending) {
			if (!row.source_done) waiting.add(row.source);
			if (!row.target_done) waiting.add(row.target);
		}
		return {
			on,
			unlinked: [...out],
			pending: pending.length,
			waiting: [...waiting],
			pendingBrowserHosts: [
				...new Set(
					grants
						.list()
						.filter((g) => g.revoking)
						.map((g) => g.host),
				),
			],
			boxes: boxes.map((b) => {
				const problem =
					problems.get(b.alias) ??
					(!current.has(b.alias) ? "Couldn’t read links from this box." : undefined);
				return {
					alias: b.alias,
					sharedBrowser: b.link.supportsSharedBrowser === true,
					...(problem ? { problem } : {}),
					links: current.get(b.alias) ?? [],
				};
			}),
		};
	}

	function set(on: boolean): Promise<CrossBoxStatusDTO> {
		const applied = enqueue(async () => {
			const pair = readSettings().settings.client.leadPair;
			if (!on && pair && !pair.mac)
				throw new Error("Remove the Lead fallback before disconnecting the two Lead boxes.");
			if (on && crossBoxChoice() === false) {
				cleanup.disable();
				grants.disable();
			}
			const boxes = held();
			const current = on ? null : await currentLinks(boxes);
			const legacy = new Map<BoxLink, Set<string>>();
			// Save the visible links before the switch moves. A failed write while
			// enabled leaves these as ordinary active records, never pending work.
			if (current && crossBoxChoice() === true)
				for (const box of boxes)
					cleanup.observe(box.alias, box.link.identity, current.get(box.alias) ?? []);
			updateSettings({ client: { crossBox: on } });
			if (current) {
				for (const box of boxes) {
					const links = current.get(box.alias) ?? [];
					cleanup.observe(box.alias, box.link.identity, links);
					const unpaired = links.filter((l) => !linkKey(l));
					if (unpaired.length) legacy.set(box.link, new Set(unpaired.map((l) => l.url)));
				}
				cleanup.disable();
			}
			await reconcile(legacy);
		});
		return applied.then(status);
	}
	/**
	 * Put a box in Linked or take it out (the Settings → Boxes map). Out, its links
	 * and the other boxes' links to it go, with their pairings and any browser it
	 * shares or uses. The first change from the map turns cross-box on and leaves
	 * out every box the map showed outside Linked, so no other box changes.
	 */
	function setLinked(alias: string, linked: boolean): Promise<CrossBoxStatusDTO> {
		const applied = enqueue(async () => {
			const client = readSettings().settings.client;
			const pair = client.leadPair;
			if (!linked && pair && !pair.mac && (pair.main === alias || pair.fallback === alias))
				throw new Error("Remove the Lead fallback before unlinking one of the two Lead boxes.");
			const choice = crossBoxChoice();
			let out = new Set(client.unlinked ?? []);
			if (choice !== true) {
				// Off, the map shows every box outside Linked, unless this Mac's link
				// is on: then the boxes not left out are linked with it, and stay in.
				if (!client.macLink) out = await known();
				if (choice === false) {
					cleanup.disable();
					grants.disable();
				}
			}
			if (linked) out.delete(alias);
			else {
				out.add(alias);
				grants.disable((g) => g.host === alias || g.worker === alias);
			}
			updateSettings({ client: { crossBox: true, unlinked: [...out] } });
			await reconcile();
		});
		return applied.then(status);
	}

	/** This Mac is about to join Linked from the map while nothing is linked: every
	 *  box stays out, as the map shows it, instead of the Mac linking with them all. */
	function holdBoxesOut(): Promise<void> {
		return enqueue(async () => {
			const choice = crossBoxChoice();
			if (choice === true || readSettings().settings.client.macLink) return;
			if (choice === false) {
				cleanup.disable();
				grants.disable();
			}
			updateSettings({ client: { crossBox: true, unlinked: [...(await known())] } });
			await reconcile();
		});
	}

	function setBrowser(worker: string, owner: string, access: BrowserAccess | null) {
		return enqueue(async () => {
			if (access && crossBoxChoice() !== true) throw new Error("Turn on box links before sharing.");
			const source = host.boxLink(worker);
			const target = host.boxLink(owner);
			if (!source) throw new Error(`Connect ${worker} first.`);
			if (access !== "computer" && access !== "browser" && access !== null)
				throw new Error("Unknown browser access.");
			const links = await boxReply(linksClient(source.rpc).list());
			const link = links.find((l) => l.name === owner);
			if (!link?.device) throw new Error("Pair the boxes before sharing.");
			const id = link.device;
			if (!access) {
				grants.set({ host: owner, worker, device: id }, "revoking");
				await flushGrants(held());
				if (source.supportsSharedBrowser)
					await boxReply(source.rpc.call(CH.sharedBrowserSelect, [link.url, null]));
				return status();
			}
			if (!target) throw new Error("Connect the browser host first.");
			if (!source.supportsSharedBrowser || !target.supportsSharedBrowser)
				throw new Error("Update both boxes before sharing a browser.");
			const at = linkUrlOf({ alias: owner, wsAddr: target.wsAddr });
			if (!("url" in at) || at.url !== link.url)
				throw new Error("The browser host address changed. Refresh the box links.");
			const paired = await boxReply(pairingClient(target.rpc).status());
			if (
				!paired.locked ||
				!paired.devices.some((d) => d.id === id && d.kind === "box" && d.label === worker)
			)
				throw new Error(`Make ${owner} private and pair it with ${worker} before sharing.`);
			if (!(await boxReply(pairingClient(source.rpc).status())).locked)
				throw new Error(`Make ${worker} private before sharing signed-in accounts with it.`);
			if (links.some((l) => l.browserAccess && l.url !== at.url))
				throw new Error("Disconnect the previous shared browser first.");
			await boxReply(target.rpc.call(CH.sharedBrowserView));
			// Record cleanup before either remote write. If the Mac quits midway, its
			// next connection revokes the incomplete grant. The host is authoritative.
			const grant = { host: owner, worker, device: id, issuer: target.identity };
			grants.set(grant, "revoking");
			try {
				await boxReply(target.rpc.call(CH.sharedBrowserGrant, [{ id, access }]));
				await boxReply(source.rpc.call(CH.sharedBrowserSelect, [at.url, access]));
				grants.set(grant, "active");
			} catch (err) {
				await flushGrants(held());
				throw err;
			}
			return status();
		});
	}

	function revokeBrowser(owner: string, id: string) {
		return enqueue(async () => {
			const grant = { host: owner, device: id };
			// The UI may have read the device just before its host disconnected.
			grants.set(grant, "revoking");
			await flushGrants(held());
			const target = host.boxLink(owner);
			if (!target || grants.list().some((g) => g.device === id))
				throw new Error(`Browser access revocation is pending. Reconnect ${owner} to finish.`);
			return boxReply(pairingClient(target.rpc).status());
		});
	}

	// A box joined or was forgotten: its links, and the others' links to it.
	const stopBoxes = host.onBoxChange((alias, change) => {
		if (change === "forgotten")
			return enqueue(async () => {
				grants.disable((g) => g.host === alias || g.worker === alias);
				// A box added again under the same name starts linked, like any new box.
				const out = readSettings().settings.client.unlinked ?? [];
				if (out.includes(alias))
					updateSettings({ client: { unlinked: out.filter((a) => a !== alias) } });
				await reconcile();
			});
		if (change !== "released") return kick();
	});
	// This Mac locked a box: the links to it that weren't paired are refused now.
	const stopLocks = host.onLocked(() => {
		if (crossBoxChoice() === true) void kick();
	});
	const timer = setInterval(kick, RECHECK_MS);
	timer.unref?.();
	if (host.heldBoxes().length || grants.list().length) void kick();

	return {
		set,
		setLinked,
		holdBoxesOut,
		setBrowser,
		revokeBrowser,
		status,
		dispose() {
			stopBoxes();
			stopLocks();
			clearInterval(timer);
		},
	};
}
