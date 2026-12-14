// Which machine on the map (MachineMap.tsx) a failed link between two boxes is
// pinned on: the one that can fix it. A box says why its link failed (BoxLinkDTO
// cause, link-diagnosis.ts on the box); when the cause is the other machine (off
// the tailnet, its tags, a closed port), every box that can't reach it is said once,
// on it. A cause on the box itself (it can't look the name up), or none (an older
// engine), stays where it was: "Can't reach <the other>" on the box that dials.

import type { BoxLinkCause, BoxLinkDTO } from "@ateam/protocol";

export const TAILSCALE_MACHINES = "https://console.tailscale.com/admin/machines";

export interface MapProblem {
	text: string;
	/** The cause first, for the one line a tile has room for; `text` otherwise. */
	short?: string;
	/** Fixed in Tailscale's admin console: the map offers its Machines page. */
	tailscale?: boolean;
}

/** "a", "a and b", "a, b and c". */
function names(list: string[]): string {
	return list.length < 2 ? (list[0] ?? "") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`;
}

type Far = Exclude<BoxLinkCause, { kind: "lookup" }>;

function onTarget(cause: Far, from: string[], tagsFrom: string[][], reason: string): MapProblem {
	const who = names(from);
	switch (cause.kind) {
		case "blocked": {
			// The tags every box that can't reach it has and it hasn't.
			const missing = (tagsFrom[0] ?? []).filter(
				(t) => tagsFrom.every((tags) => tags.includes(t)) && !cause.tagsThere.includes(t),
			);
			const them = from.length === 1 ? `${who} is` : "they are";
			const tags = missing.length
				? ` It ${cause.tagsThere.length ? `is ${cause.tagsThere.join(", ")}` : "has no tags"} and ${them} ${missing.join(", ")}: tag it ${missing.join(", ")} in Tailscale.`
				: "";
			return {
				text: `${who} can't reach it: it's online on your tailnet, but port ${cause.port} doesn't answer them, so your tailnet rules may block it.${tags}`,
				short: !missing.length
					? "Your tailnet rules block it"
					: cause.tagsThere.length
						? `Not ${missing.join(", ")}: others can't reach it`
						: "No tailnet tag: others can't reach it",
				tailscale: true,
			};
		}
		case "unlisted":
			return {
				text: `${who} can't find it on your tailnet: it's on another tailnet, or your tailnet rules hide it from them.`,
				short: "Others can't find it on your tailnet",
				tailscale: true,
			};
		case "offline":
		case "closed":
			// The box's own words name only the other machine: "it's off your tailnet
			// (last seen …)", "… nothing listens on port 8787 there".
			return {
				text: `${who} can't reach it: ${reason}.`,
				short:
					cause.kind === "offline" ? "Off your tailnet" : `Nothing answers on port ${cause.port}`,
				tailscale: cause.kind === "offline",
			};
	}
}

/**
 * The problems of the links between linked boxes, by the machine each is pinned on.
 * Only links between two linked machines this Mac has connected count: a box that
 * is asleep or down shows that as its own state.
 */
export function linkProblems(input: {
	boxes: { alias: string; links: BoxLinkDTO[] }[];
	linked: (alias: string) => boolean;
	up: (alias: string) => boolean;
	title: (alias: string) => string;
}): Map<string, MapProblem[]> {
	const { boxes, linked, up, title } = input;
	const out = new Map<string, MapProblem[]>();
	const add = (alias: string, p: MapProblem) => out.set(alias, [...(out.get(alias) ?? []), p]);
	// Far causes, grouped by the machine and kind, in the order first met.
	const far = new Map<
		string,
		{ target: string; cause: Far; reason: string; from: string[]; tags: string[][] }
	>();
	const near: [string, MapProblem][] = [];
	for (const box of boxes) {
		if (!linked(box.alias)) continue;
		for (const l of box.links) {
			if (l.state === "connected" || l.state === "connecting") continue;
			if (!linked(l.name) || !up(l.name)) continue;
			const cause = l.cause;
			if (!cause || cause.kind === "lookup") {
				near.push([
					box.alias,
					{
						text: `Can't reach ${title(l.name)}${l.reason ? `: ${l.reason}` : ""}`,
						...(cause ? { short: `Can't look up ${cause.host}` } : {}),
					},
				]);
				continue;
			}
			const key = `${l.name}\0${cause.kind}`;
			const g = far.get(key) ?? {
				target: l.name,
				cause,
				reason: l.reason ?? "",
				from: [],
				tags: [],
			};
			g.from.push(title(box.alias));
			if (cause.kind === "blocked") g.tags.push(cause.tagsHere);
			far.set(key, g);
		}
	}
	for (const g of far.values()) add(g.target, onTarget(g.cause, g.from, g.tags, g.reason));
	for (const [alias, p] of near) add(alias, p);
	return out;
}
