// Why a link to another box failed before it answered, in words a person can act on
// (machine-map.md, step 1). The dial itself only says "timed out" or "connection
// closed", the same for a box that's asleep, one the tailnet rules block, and one
// whose name this box can't look up. So the box asks its own resolver and Tailscale
// about the other machine: whether the name resolves, whether Tailscale lists the
// address, whether it's online, and both machines' tags.

import { execFile } from "node:child_process";
import { lookup as dnsLookup } from "node:dns/promises";
import type { BoxLinkCause } from "@ateam/protocol";
import { hasTailnetInterface, isTailnetHost, runTailscale } from "./tailnet";

/** What `tailscale status --json --peers=false` says about this box. */
export interface TailnetSelf {
	ID?: string;
	TailscaleIPs?: string[];
	Tags?: string[];
}

/** What `tailscale whois --json <ip>` says about one machine. */
export interface TailnetPeer {
	StableID?: string;
	Online?: boolean;
	LastSeen?: string;
	Tags?: string[];
}

/** One `whois` answer: the peer, `"unlisted"` when Tailscale says peer not found,
 *  or null when Tailscale couldn't be asked. */
export type TailnetWhois = TailnetPeer | "unlisted" | null;

/** What `tailscale status --json` says, only read when a name needs Tailscale's
 *  peer table (a lookup failure on a direct box, or a `*.ts.net` name on userspace). */
export interface TailnetStatus {
	Self?: TailnetSelf;
	Peer?: Record<
		string,
		{
			HostName?: string;
			DNSName?: string;
			TailscaleIPs?: string[];
		}
	>;
}

export interface DiagnoseDeps {
	/** The address `host` resolves to here; throws as node:dns does when it can't. */
	lookup(host: string): Promise<string>;
	/** This box on the tailnet (`status --peers=false`), or null without Tailscale. */
	self(): Promise<TailnetSelf | null>;
	/** One peer by tailnet IP (`whois`), `"unlisted"` when not found, or null on CLI failure. */
	whois(addr: string): Promise<TailnetWhois>;
	/** Full peer list (`status --json`), only needed when a name fails to look up. */
	status(): Promise<TailnetStatus | null>;
	/** Whether this box dials tailnet addresses itself (not through `tailscale nc`). */
	direct(): boolean;
	now(): number;
}

export interface Diagnosis {
	reason: string;
	cause: BoxLinkCause;
}

// Node says EAI_AGAIN for a name Tailscale's resolver doesn't know (checked on a box); Bun says ESERVFAIL.
const NO_NAME = new Set(["ENOTFOUND", "EAI_NONAME", "EAI_AGAIN", "EAI_FAIL", "ESERVFAIL"]);

function cached<T>(
	load: () => Promise<T>,
	ttlMs = 10_000,
	now: () => number = Date.now,
): () => Promise<T> {
	let at = Number.NEGATIVE_INFINITY;
	let last: Promise<T> | null = null;
	return () => {
		if (last && now() - at < ttlMs) return last;
		at = now();
		last = load();
		return last;
	};
}

function parseJson<T>(raw: string | null): T | null {
	if (!raw) return null;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return null;
	}
}

/** `tailscale status --json --peers=false`, read at most once per `ttlMs`. */
export function cachedTailnetSelf(
	run: (args: string[]) => Promise<string | null> = runTailscale,
	ttlMs = 10_000,
	now: () => number = Date.now,
): () => Promise<TailnetSelf | null> {
	return cached(
		async () => {
			const s = parseJson<{ BackendState?: string; Self?: TailnetSelf }>(
				await run(["status", "--json", "--peers=false"]),
			);
			if (!s || (s.BackendState && s.BackendState !== "Running")) return null;
			return s.Self ?? null;
		},
		ttlMs,
		now,
	);
}

/** `tailscale status --json`, read at most once per `ttlMs`. Only used when a name
 *  can't be looked up, where a full list is needed to match by HostName/DNSName. */
export function cachedTailnetStatus(
	run: (args: string[]) => Promise<string | null> = runTailscale,
	ttlMs = 10_000,
	now: () => number = Date.now,
): () => Promise<TailnetStatus | null> {
	return cached(async () => parseJson<TailnetStatus>(await run(["status", "--json"])), ttlMs, now);
}

function execTailscale(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		execFile("tailscale", args, { timeout: 3_000 }, (err, stdout, stderr) =>
			resolve({ ok: !err, stdout: stdout ?? "", stderr: stderr ?? "" }),
		);
	});
}

/** `tailscale whois --json -- <addr>` for a single tailnet IP. */
export async function tailnetWhois(
	addr: string,
	exec: (
		args: string[],
	) => Promise<{ ok: boolean; stdout: string; stderr: string }> = execTailscale,
): Promise<TailnetWhois> {
	const { ok, stdout, stderr } = await exec(["whois", "--json", "--", addr]);
	if (!ok) return /peer not found/i.test(stderr) ? "unlisted" : null;
	return parseJson<{ Node?: TailnetPeer }>(stdout)?.Node ?? null;
}

export function defaultDiagnoseDeps(): DiagnoseDeps {
	return {
		lookup: async (host) => (await dnsLookup(host)).address,
		self: cachedTailnetSelf(),
		whois: (addr) => tailnetWhois(addr),
		status: cachedTailnetStatus(),
		direct: () => hasTailnetInterface(),
		now: Date.now,
	};
}

/** What the daemon's links (BoxLinks) ask when a dial fails. */
export function linkDiagnosis(
	deps: DiagnoseDeps = defaultDiagnoseDeps(),
): (url: string, failure: string) => Promise<Diagnosis | null> {
	return (url, failure) => diagnoseLink(url, failure, deps);
}

/** "3 min ago", "5 h ago", "2 days ago". */
function ago(iso: string, now: number): string | null {
	const t = Date.parse(iso);
	// Tailscale writes the zero time (year 1) for a machine it has no time for.
	if (!Number.isFinite(t) || t < Date.UTC(2000, 0, 1)) return null;
	const min = Math.max(0, Math.round((now - t) / 60_000));
	if (min < 60) return `${min} min ago`;
	const h = Math.round(min / 60);
	if (h < 48) return `${h} h ago`;
	return `${Math.round(h / 24)} days ago`;
}

function matchesPeerName(peer: { HostName?: string; DNSName?: string }, host: string): boolean {
	const name = host.toLowerCase().replace(/\.$/, "");
	const dns = peer.DNSName?.toLowerCase().replace(/\.$/, "");
	return peer.HostName?.toLowerCase() === name || dns === name || dns?.split(".")[0] === name;
}

/**
 * Why the link to `url` failed with `failure` (the dial's own message), or null
 * when this box can't tell more than that message does: an address off the
 * tailnet, no Tailscale CLI, or a failure that doesn't fit what is known.
 * Reasons start in lower case: they're shown after "Can't reach <box>: ".
 */
export async function diagnoseLink(
	url: string,
	failure: string,
	deps: DiagnoseDeps,
): Promise<Diagnosis | null> {
	let host: string;
	let port: number;
	try {
		const u = new URL(url);
		host = u.hostname.replace(/^\[|\]$/g, "");
		port = Number(u.port) || (u.protocol === "wss:" || u.protocol === "https:" ? 443 : 80);
	} catch {
		return null;
	}
	const literal = /^[\d.]+$/.test(host) || host.includes(":");
	let addr = host;
	if (!literal) {
		if (!deps.direct() && isTailnetHost(host)) {
			// Userspace Tailscale (`tailscale nc`) resolves *.ts.net inside tailscaled,
			// not through system DNS, so resolve it from Tailscale's peer table instead.
			const peer = Object.values((await deps.status())?.Peer ?? {}).find((p) =>
				matchesPeerName(p, host),
			);
			const ip = peer?.TailscaleIPs?.[0];
			if (!ip) return null;
			addr = ip;
		} else {
			try {
				addr = await deps.lookup(host);
			} catch (e) {
				const code = (e as { code?: string }).code;
				if (!code || !NO_NAME.has(code)) return null;
				// Tailscale lists a machine by that name, yet this box can't look it up: its
				// DNS settings don't come from Tailscale. Userspace Tailscale (boxd) serves no
				// names to other programs, so the setting wouldn't help there.
				const listed =
					deps.direct() &&
					Object.values((await deps.status())?.Peer ?? {}).some((p) => matchesPeerName(p, host));
				return {
					reason: listed
						? `this box can't look up ${host}, a machine on your tailnet: turn on Tailscale's DNS here (tailscale set --accept-dns)`
						: `this box can't look up the name ${host}`,
					cause: { kind: "lookup", host },
				};
			}
		}
	}
	if (!isTailnetHost(addr)) return null;
	const self = await deps.self();
	if (!self || self.TailscaleIPs?.includes(addr)) return null;
	const peer = await deps.whois(addr);
	if (!peer) return null;
	if (peer === "unlisted") {
		return {
			reason: `Tailscale on this box doesn't list ${addr}: it's on another tailnet, or your tailnet rules hide it from this box`,
			cause: { kind: "unlisted" },
		};
	}
	if (self.ID && peer.StableID === self.ID) return null;
	if (!peer.Online) {
		const seen = peer.LastSeen ? ago(peer.LastSeen, deps.now()) : null;
		return {
			reason: `it's off your tailnet${seen ? ` (last seen ${seen})` : ""}`,
			cause: {
				kind: "offline",
				...(seen && peer.LastSeen ? { lastSeen: peer.LastSeen } : {}),
			},
		};
	}
	if (/timed out/i.test(failure)) {
		const tagsHere = self.Tags ?? [];
		const tagsThere = peer.Tags ?? [];
		const missing = tagsHere.filter((t) => !tagsThere.includes(t));
		const detail = missing.length
			? `your tailnet rules may not let this box reach it (this box is ${missing.join(", ")}, and it ${tagsThere.length ? `is ${tagsThere.join(", ")}` : "has no tags"})`
			: "your tailnet rules may block it, or Ateam there isn't answering";
		return {
			reason: `it's online on your tailnet, but port ${port} doesn't answer from this box: ${detail}`,
			cause: { kind: "blocked", port, tagsHere, tagsThere },
		};
	}
	// A refused connection closes at once. Through `tailscale nc` (userspace
	// Tailscale) a closed port and a blocked one may look alike, so only say it
	// when this box dials the address itself.
	if (deps.direct() && /connection closed|refused/i.test(failure))
		return {
			reason: `it's online on your tailnet, but nothing listens on port ${port} there`,
			cause: { kind: "closed", port },
		};
	return null;
}
