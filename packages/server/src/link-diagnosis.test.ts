import { describe, expect, it } from "bun:test";
import {
	cachedTailnetSelf,
	cachedTailnetStatus,
	type DiagnoseDeps,
	diagnoseLink,
	type TailnetPeer,
	type TailnetSelf,
	type TailnetStatus,
	tailnetWhois,
} from "./link-diagnosis";

const NOW = Date.parse("2026-12-09T12:00:00Z");
const TIMED_OUT = "the box timed out after 10000ms";
const CLOSED = "RPC connection closed";

const SELF: TailnetSelf = {
	ID: "self-node",
	TailscaleIPs: ["100.64.0.1"],
	Tags: ["tag:ateam-box"],
};

const PEERS: Record<string, TailnetPeer> = {
	"100.64.0.2": { StableID: "n-a", Online: true, Tags: [] },
	"100.64.0.3": { StableID: "n-b", Online: true, Tags: ["tag:ateam-box"] },
	"100.64.0.4": { StableID: "n-c", Online: false, LastSeen: "2026-12-09T09:00:00Z" },
	"100.64.0.5": { StableID: "n-d", Online: false, LastSeen: "0001-01-01T00:00:00Z" },
};

const STATUS: TailnetStatus = {
	Self: SELF,
	Peer: {
		a: { HostName: "go-test", TailscaleIPs: ["100.64.0.2"] },
		e: {
			HostName: "ateam-c5s2",
			DNSName: "ateam-c5s2.tail1.ts.net.",
			TailscaleIPs: ["100.64.0.4"],
		},
	},
};

function deps(over: Partial<DiagnoseDeps> = {}): DiagnoseDeps {
	return {
		lookup: async (host) => {
			if (host === "go-test") return "100.64.0.2";
			throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
		},
		self: async () => SELF,
		whois: async (addr) => PEERS[addr] ?? "unlisted",
		status: async () => STATUS,
		direct: () => true,
		now: () => NOW,
		...over,
	};
}

describe("why a link failed", () => {
	it("names a tailnet machine the rules block, and the tag it lacks, without reading full status", async () => {
		let fullStatusCalls = 0;
		const d = await diagnoseLink(
			"ws://go-test:8787",
			TIMED_OUT,
			deps({
				status: async () => {
					fullStatusCalls++;
					return STATUS;
				},
			}),
		);
		expect(fullStatusCalls).toBe(0);
		expect(d?.cause).toEqual({
			kind: "blocked",
			port: 8787,
			tagsHere: ["tag:ateam-box"],
			tagsThere: [],
		});
		expect(d?.reason).toBe(
			"it's online on your tailnet, but port 8787 doesn't answer from this box: your tailnet rules may not let this box reach it (this box is tag:ateam-box, and it has no tags)",
		);
	});

	it("notes Ateam may not be answering when tags don't explain the timeout", async () => {
		const d = await diagnoseLink("ws://100.64.0.3:8787", TIMED_OUT, deps());
		expect(d?.cause).toEqual({
			kind: "blocked",
			port: 8787,
			tagsHere: ["tag:ateam-box"],
			tagsThere: ["tag:ateam-box"],
		});
		expect(d?.reason).toBe(
			"it's online on your tailnet, but port 8787 doesn't answer from this box: your tailnet rules may block it, or Ateam there isn't answering",
		);
		expect(d?.reason).not.toContain("tag:");
	});

	it("says a machine is off the tailnet, with when it was last seen", async () => {
		expect(await diagnoseLink("ws://100.64.0.4:8787", TIMED_OUT, deps())).toEqual({
			reason: "it's off your tailnet (last seen 3 h ago)",
			cause: { kind: "offline", lastSeen: "2026-12-09T09:00:00Z" },
		});
		// Tailscale's zero time is no time.
		expect(await diagnoseLink("ws://100.64.0.5:8787", TIMED_OUT, deps())).toEqual({
			reason: "it's off your tailnet",
			cause: { kind: "offline" },
		});
	});

	it("says this box can't look up a tailnet machine's name, and how to fix that", async () => {
		const d = await diagnoseLink("ws://ateam-c5s2:8787", CLOSED, deps());
		expect(d).toEqual({
			reason:
				"this box can't look up ateam-c5s2, a machine on your tailnet: turn on Tailscale's DNS here (tailscale set --accept-dns)",
			cause: { kind: "lookup", host: "ateam-c5s2" },
		});
		// Full *.ts.net DNS names also count as listed on a direct box.
		const fqdn = await diagnoseLink("ws://ateam-c5s2.tail1.ts.net:8787", CLOSED, deps());
		expect(fqdn).toEqual({
			reason:
				"this box can't look up ateam-c5s2.tail1.ts.net, a machine on your tailnet: turn on Tailscale's DNS here (tailscale set --accept-dns)",
			cause: { kind: "lookup", host: "ateam-c5s2.tail1.ts.net" },
		});
		// A name Tailscale doesn't list, no Tailscale, or userspace Tailscale: no fix to offer.
		const bare = "this box can't look up the name ateam-c5s2";
		let statusOnUserspace = 0;
		for (const over of [
			{ status: async () => ({ ...STATUS, Peer: {} }) },
			{ status: async () => null },
			{
				direct: () => false,
				status: async () => {
					statusOnUserspace++;
					return STATUS;
				},
			},
		])
			expect((await diagnoseLink("ws://ateam-c5s2:8787", CLOSED, deps(over)))?.reason).toBe(bare);
		expect(statusOnUserspace).toBe(0);
	});

	it("resolves *.ts.net names from Tailscale on userspace boxes instead of blaming system DNS", async () => {
		let dnsCalls = 0;
		const userspace = deps({
			direct: () => false,
			lookup: async () => {
				dnsCalls++;
				throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
			},
		});
		const d = await diagnoseLink("ws://ateam-c5s2.tail1.ts.net:8787", TIMED_OUT, userspace);
		expect(dnsCalls).toBe(0);
		expect(d).toEqual({
			reason: "it's off your tailnet (last seen 3 h ago)",
			cause: { kind: "offline", lastSeen: "2026-12-09T09:00:00Z" },
		});
		// Unknown *.ts.net name on userspace keeps the dial's own message rather than blaming DNS.
		expect(await diagnoseLink("ws://ghost.tail1.ts.net:8787", TIMED_OUT, userspace)).toBeNull();
	});

	it("says Tailscale doesn't list an address it has no machine for", async () => {
		const d = await diagnoseLink("ws://100.64.0.9:8787", TIMED_OUT, deps());
		expect(d?.cause).toEqual({ kind: "unlisted" });
	});

	it("tells a closed port from a blocked one only when this box dials it itself", async () => {
		expect((await diagnoseLink("ws://100.64.0.3:8787", CLOSED, deps()))?.cause).toEqual({
			kind: "closed",
			port: 8787,
		});
		expect(
			await diagnoseLink("ws://100.64.0.3:8787", CLOSED, deps({ direct: () => false })),
		).toBeNull();
	});

	it("keeps the dial's own message off the tailnet, for self, without Tailscale, or on other errors", async () => {
		expect(await diagnoseLink("ws://203.0.113.5:8787", TIMED_OUT, deps())).toBeNull();
		// Self IP and self matched via StableID (e.g. non-canonical IPv6).
		expect(await diagnoseLink("ws://100.64.0.1:8787", TIMED_OUT, deps())).toBeNull();
		expect(
			await diagnoseLink(
				"ws://[fd7a:115c:a1e0::1]:8787",
				TIMED_OUT,
				deps({ whois: async () => ({ StableID: "self-node" }) }),
			),
		).toBeNull();
		expect(
			await diagnoseLink("ws://100.64.0.2:8787", TIMED_OUT, deps({ self: async () => null })),
		).toBeNull();
		expect(
			await diagnoseLink("ws://100.64.0.2:8787", TIMED_OUT, deps({ whois: async () => null })),
		).toBeNull();
		const refused = deps({
			lookup: async () => {
				throw Object.assign(new Error("boom"), { code: "ECONNREFUSED" });
			},
		});
		expect(await diagnoseLink("ws://somewhere:8787", TIMED_OUT, refused)).toBeNull();
		expect(await diagnoseLink("not a url", TIMED_OUT, deps())).toBeNull();
	});

	it("caches self status (--peers=false) and full status across a burst of failures", async () => {
		const selfArgs: string[][] = [];
		let now = 0;
		const self = cachedTailnetSelf(
			async (args) => {
				selfArgs.push(args);
				return JSON.stringify({ BackendState: "Running", Self: SELF });
			},
			10_000,
			() => now,
		);
		await Promise.all([self(), self(), self()]);
		expect(selfArgs).toEqual([["status", "--json", "--peers=false"]]);
		now = 10_000;
		expect((await self())?.Tags).toEqual(["tag:ateam-box"]);
		expect(selfArgs.length).toBe(2);

		const stopped = cachedTailnetSelf(async () =>
			JSON.stringify({ BackendState: "Stopped", Self: SELF }),
		);
		expect(await stopped()).toBeNull();

		let statusCalls = 0;
		const status = cachedTailnetStatus(
			async () => {
				statusCalls++;
				return JSON.stringify(STATUS);
			},
			10_000,
			() => now,
		);
		await Promise.all([status(), status()]);
		expect(statusCalls).toBe(1);
		const broken = cachedTailnetStatus(async () => "not json");
		expect(await broken()).toBeNull();
	});

	it("parses tailscale whois answers, peer not found, and daemon failures", async () => {
		const seenArgs: string[][] = [];
		const peer = await tailnetWhois("100.64.0.2", async (args) => {
			seenArgs.push(args);
			return {
				ok: true,
				stdout: JSON.stringify({
					Node: { StableID: "n-a", Online: true, Tags: ["tag:ateam-box"] },
				}),
				stderr: "",
			};
		});
		expect(seenArgs).toEqual([["whois", "--json", "--", "100.64.0.2"]]);
		expect(peer).toEqual({ StableID: "n-a", Online: true, Tags: ["tag:ateam-box"] });

		expect(
			await tailnetWhois("100.64.0.9", async () => ({
				ok: false,
				stdout: "",
				stderr: "peer not found\n",
			})),
		).toBe("unlisted");

		expect(
			await tailnetWhois("100.64.0.2", async () => ({
				ok: false,
				stdout: "",
				stderr: "Failed to connect to local Tailscale daemon",
			})),
		).toBeNull();

		expect(
			await tailnetWhois("100.64.0.2", async () => ({
				ok: true,
				stdout: "not json",
				stderr: "",
			})),
		).toBeNull();
	});
});
