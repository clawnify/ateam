import { describe, expect, it } from "bun:test";
import type { BoxLinkDTO } from "@ateam/protocol";
import { linkProblems } from "./machine-map-problems";

const BOX = ["tag:ateam-box"];
const blocked = (name: string, tagsHere = BOX): BoxLinkDTO => ({
	name,
	url: `ws://${name}`,
	state: "unreachable",
	reason: "it's online on your tailnet, but port 8787 doesn't answer from this box",
	cause: { kind: "blocked", port: 8787, tagsHere, tagsThere: [] },
	device: null,
});
const up = (name: string): BoxLinkDTO => ({
	name,
	url: `ws://${name}`,
	state: "connected",
	device: null,
});

function problems(
	boxes: { alias: string; links: BoxLinkDTO[] }[],
	opts: { out?: string[]; asleep?: string[] } = {},
) {
	return linkProblems({
		boxes,
		linked: (a) => !opts.out?.includes(a),
		up: (a) => !opts.asleep?.includes(a),
		title: (a) => a.replace(/:8787$/, ""),
	});
}

describe("which machine a failed link is shown on", () => {
	it("pins an untagged box the others can't reach on that box, once, with the tag to add", () => {
		const map = problems([
			{ alias: "c5s2:8787", links: [blocked("go-test:8787"), up("exe")] },
			{ alias: "exe", links: [blocked("go-test:8787"), up("c5s2:8787")] },
			{
				alias: "go-test:8787",
				links: [
					{
						name: "c5s2:8787",
						url: "ws://c5s2:8787",
						state: "refused",
						reason: "this box can't look up c5s2, a machine on your tailnet",
						cause: { kind: "lookup", host: "c5s2" },
						device: null,
					},
					up("exe"),
				],
			},
		]);
		expect(map.get("c5s2:8787")).toBeUndefined();
		expect(map.get("exe")).toBeUndefined();
		expect(map.get("go-test:8787")).toEqual([
			{
				text: "c5s2 and exe can't reach it: it's online on your tailnet, but port 8787 doesn't answer them, so your tailnet rules may block it. It has no tags and they are tag:ateam-box: tag it tag:ateam-box in Tailscale.",
				short: "No tailnet tag: others can't reach it",
				tailscale: true,
			},
			// Its own lookup failure stays on it: the fix is on that box.
			{
				text: "Can't reach c5s2: this box can't look up c5s2, a machine on your tailnet",
				short: "Can't look up c5s2",
			},
		]);
	});

	it("names one box by name, and leaves the tag out when the boxes don't share one", () => {
		const one = problems([{ alias: "c5s2", links: [blocked("go-test")] }]);
		expect(one.get("go-test")?.[0]?.text).toContain("It has no tags and c5s2 is tag:ateam-box");
		const mixed = problems([
			{ alias: "c5s2", links: [blocked("go-test")] },
			{ alias: "exe", links: [blocked("go-test", ["tag:other"])] },
		]);
		expect(mixed.get("go-test")?.[0]?.text).not.toContain("tag:");
		expect(mixed.get("go-test")?.[0]?.short).toBe("Your tailnet rules block it");
	});

	it("keeps an older box's bare reason on the box that dials, as before", () => {
		const map = problems([
			{
				alias: "c5s2",
				links: [
					{
						name: "go-test",
						url: "ws://go-test",
						state: "unreachable",
						reason: "the box timed out after 10000ms",
						device: null,
					},
				],
			},
		]);
		expect(map.get("c5s2")).toEqual([
			{ text: "Can't reach go-test: the box timed out after 10000ms" },
		]);
		expect(map.get("go-test")).toBeUndefined();
	});

	it("uses the box's words for a machine off the tailnet or a closed port", () => {
		const map = problems([
			{
				alias: "c5s2",
				links: [
					{
						name: "fe8w",
						url: "ws://fe8w",
						state: "unreachable",
						reason: "it's off your tailnet (last seen 6 days ago)",
						cause: { kind: "offline", lastSeen: "2026-12-03T16:38:04Z" },
						device: null,
					},
					{
						name: "exe",
						url: "ws://exe",
						state: "unreachable",
						reason: "it's online on your tailnet, but nothing listens on port 8787 there",
						cause: { kind: "closed", port: 8787 },
						device: null,
					},
				],
			},
		]);
		expect(map.get("fe8w")).toEqual([
			{
				text: "c5s2 can't reach it: it's off your tailnet (last seen 6 days ago).",
				short: "Off your tailnet",
				tailscale: true,
			},
		]);
		expect(map.get("exe")).toEqual([
			{
				text: "c5s2 can't reach it: it's online on your tailnet, but nothing listens on port 8787 there.",
				short: "Nothing answers on port 8787",
				tailscale: false,
			},
		]);
	});

	it("says nothing about links to a machine that's asleep, unlinked, or still connecting", () => {
		const map = problems(
			[
				{
					alias: "c5s2",
					links: [
						blocked("asleep"),
						blocked("out"),
						{ ...blocked("go-test"), state: "connecting" },
					],
				},
				{ alias: "out", links: [blocked("c5s2")] },
			],
			{ out: ["out"], asleep: ["asleep"] },
		);
		expect([...map.keys()]).toEqual([]);
	});
});
