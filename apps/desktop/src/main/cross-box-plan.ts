// Which links each box should hold for cross-box (cross-box.ts), worked out from
// what the Mac knows: pure, so it is tested on its own.

import { type BoxLinkDTO, boxSupports } from "@ateam/protocol";

export interface CrossBoxBox {
	alias: string;
	version: number;
	wsAddr: string | null;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Where the other boxes reach `box`, or why they can't. */
export function linkUrlOf(
	box: Pick<CrossBoxBox, "alias" | "wsAddr">,
): { url: string } | { problem: string } {
	// A box reached by address: the others reach it at that same address.
	if (/^(\[[0-9A-Fa-f:.]+\]|[^\s/:[\]]+):\d+$/.test(box.alias)) return { url: `ws://${box.alias}` };
	const addr = box.wsAddr;
	const at = addr ? addr.lastIndexOf(":") : -1;
	if (!addr || at <= 0)
		return {
			problem:
				"Other boxes can't reach it: it has no network port (the one Ateam Go uses). Install it with one to link it.",
		};
	const host = addr.slice(0, at);
	if (LOOPBACK.has(host))
		return {
			problem:
				"Other boxes can't reach it: its network port listens on that box alone (127.0.0.1).",
		};
	const bracketed = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
	return { url: `ws://${bracketed}${addr.slice(at)}` };
}

/** The `ateamgo://pair` link in the QR for pairing a phone with `box`: the phone
 *  reaches it where the other boxes do. Null when no other device can reach it. */
export function pairLinkOf(
	box: Pick<CrossBoxBox, "alias" | "wsAddr"> & { name?: string | null },
	code: string,
): string | null {
	return phonePairLinkOf([{ ...box, code }]).link;
}

/** A box in the phone's QR, and the code it pairs with when it's locked. */
export interface PhoneBox extends Pick<CrossBoxBox, "alias" | "wsAddr"> {
	code: string | null;
	/** Optional friendly name (shown on the phone instead of a raw IP). Omitted when
	 *  absent or identical to the box's host. */
	name?: string | null;
}

/** Friendly name from a box alias (strip `:port` on `host:port`, drop raw IPs). */
export function friendlyBoxName(alias: string): string | undefined {
	const trimmed = alias.trim();
	const bare = trimmed.replace(/:\d+$/, "");
	if (
		!bare ||
		/^(\[[0-9A-Fa-f:.]+\]|\d{1,3}(\.\d{1,3}){3}|(?=[0-9A-Fa-f:.]*:)[0-9A-Fa-f:.]+)$/.test(bare)
	) {
		return undefined;
	}
	return bare;
}

/**
 * The `ateamgo://pair` link that puts every box on a phone in one scan (Settings →
 * Boxes → Pair a phone): `b=host,port,code` per box, with no code for an open box,
 * which the phone adds by its address alone. One locked box keeps the older form
 * (`host`, `port`, `code`), which every Ateam Go that pairs can read. Optional
 * friendly names ride in separate query params (`name` or parallel `n`), which older
 * Ateam Go builds ignore. Also the boxes the phone can't reach (no network port, or
 * one only the box itself can use).
 */
export function phonePairLinkOf(boxes: PhoneBox[]): { link: string | null; unreachable: string[] } {
	const at: { host: string; port: string; code: string | null; name: string }[] = [];
	const unreachable: string[] = [];
	for (const box of boxes) {
		const url = linkUrlOf(box);
		const m = "url" in url ? /^ws:\/\/(.+):(\d+)$/.exec(url.url) : null;
		if (m?.[1] && m[2]) {
			const rawName = box.name?.trim() ?? "";
			const name = rawName && rawName.toLowerCase() !== m[1].toLowerCase() ? rawName : "";
			at.push({ host: m[1], port: m[2], code: box.code, name });
		} else unreachable.push(box.alias);
	}
	const enc = encodeURIComponent;
	const [only, ...rest] = at;
	if (!only) return { link: null, unreachable };
	if (rest.length === 0 && only.code) {
		const namePart = only.name ? `&name=${enc(only.name)}` : "";
		return {
			link: `ateamgo://pair?host=${enc(only.host)}&port=${only.port}&code=${enc(only.code)}${namePart}`,
			unreachable,
		};
	}
	const params = at.map((a) => `b=${enc(`${a.host},${a.port},${a.code ?? ""}`)}`);
	if (at.some((a) => a.name)) {
		for (const a of at) params.push(`n=${enc(a.name)}`);
	}
	return { link: `ateamgo://pair?${params.join("&")}`, unreachable };
}

/**
 * The links each held box should have. With cross-box on: one to every other held
 * box the others can reach, by its alias, and every link it has now to a box the
 * Mac isn't holding but still knows. Off: none. A box left out of Linked
 * (`excluded`, client.unlinked) has none and is no other box's link. Plus why a
 * box is left out.
 */
export function planLinks(input: {
	on: boolean;
	held: CrossBoxBox[];
	/** Every box this Mac has connected to and not forgotten. */
	known: ReadonlySet<string>;
	/** Each held box's links now (absent: it couldn't say). */
	current: ReadonlyMap<string, BoxLinkDTO[]>;
	/** Boxes the user took out of Linked on the Settings → Boxes map. */
	excluded?: ReadonlySet<string>;
}): { want: Map<string, { name: string; url: string }[]>; problems: Map<string, string> } {
	const excluded = input.excluded ?? new Set<string>();
	const want = new Map<string, { name: string; url: string }[]>();
	const problems = new Map<string, string>();
	const able: CrossBoxBox[] = [];
	for (const b of input.held) {
		if (boxSupports("crossBox", b.version)) able.push(b);
		else problems.set(b.alias, "Update it to link it with your other boxes.");
	}
	const urlOf = new Map<string, string>();
	for (const b of able) {
		const at = linkUrlOf(b);
		if ("url" in at) urlOf.set(b.alias, at.url);
		else problems.set(b.alias, at.problem);
	}
	const heldNames = new Set(input.held.map((b) => b.alias));
	for (const b of able) {
		if (!input.on || excluded.has(b.alias)) {
			want.set(b.alias, []);
			continue;
		}
		const own = urlOf.get(b.alias);
		const links: { name: string; url: string }[] = [];
		const add = (name: string, url: string) => {
			if (url !== own && !links.some((l) => l.url === url)) links.push({ name, url });
		};
		for (const other of able) {
			const url = urlOf.get(other.alias);
			if (other.alias !== b.alias && url && !excluded.has(other.alias)) add(other.alias, url);
		}
		// A box the Mac isn't holding right now: the link stays while it is known.
		for (const l of input.current.get(b.alias) ?? [])
			if (!heldNames.has(l.name) && input.known.has(l.name) && !excluded.has(l.name))
				add(l.name, l.url);
		want.set(b.alias, links);
	}
	return { want, problems };
}
