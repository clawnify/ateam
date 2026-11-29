import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { MacBrowserSession } from "../shared/host";

export interface BrowserCaller {
	taskId: string;
	terminalId: string;
}

interface Grant {
	view: MacBrowserSession;
	scope: string;
	cancel: AbortController;
	permission: Promise<boolean>;
	answer: (allow: boolean) => void;
	timer: ReturnType<typeof setTimeout>;
}

const APPROVAL_MS = 90_000;
const GRANT_MS = 60 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const discovery = new Set(["initialize", "ping", "notifications/initialized", "tools/list"]);

function taskWindowOrigin() {
	const port = Number(process.env.TASKWINDOW_PORT || 9377);
	if (!Number.isInteger(port) || port < 1 || port > 65535)
		throw new Error("Invalid local TaskWindow port.");
	return `http://127.0.0.1:${port}`;
}

export async function checkMacBrowser() {
	const res = await fetch(new URL("/health", taskWindowOrigin()), {
		redirect: "error",
		signal: AbortSignal.timeout(2500),
	}).catch(() => null);
	if (!res?.ok) throw new Error("Start TaskWindow and open Chrome on this Mac.");
	const health = (await res.json()) as {
		extensionConnected?: boolean;
		scopedSessions?: boolean;
	} | null;
	if (health?.extensionConnected !== true)
		throw new Error("Open Chrome with TaskWindow paired to your profile.");
	if (health.scopedSessions !== true)
		throw new Error(
			"Update the TaskWindow daemon and Chrome extension for session-scoped sharing.",
		);
}

async function dispatch(scope: string, body: string, signal: AbortSignal) {
	const token =
		process.env.TASKWINDOW_TOKEN ||
		(
			await readFile(
				join(process.env.TASKWINDOW_DIR || join(homedir(), ".taskwindow"), "token"),
				"utf8",
			).catch(() => "")
		).trim();
	if (!token) throw new Error("Install and pair TaskWindow on the Mac first.");
	const response = await fetch(`${taskWindowOrigin()}/mcp/session/${scope}`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
		},
		redirect: "error",
		signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
		body,
	});
	if (response.status === 404)
		throw new Error(
			"Update TaskWindow on this Mac to a version with session-scoped browser access.",
		);
	return { status: response.status, body: await response.text() };
}

/** Mac-local authority. The renderer sees decision IDs, never the browser capability.
 * Each call captures its grant object, so Stop followed by Allow cannot revive it. */
export class MacBrowser {
	private readonly grants = new Map<string, Grant>();

	constructor(
		private readonly changed: (request?: MacBrowserSession) => void,
		private readonly available: () => boolean,
		private readonly send = dispatch,
	) {}

	list() {
		return [...this.grants.values()].map((g) => ({ ...g.view }));
	}

	private remove(g: Grant) {
		this.grants.delete(g.view.id);
		clearTimeout(g.timer);
		g.cancel.abort();
		g.answer(false);
		this.changed();
	}

	end(box?: string, terminalId?: string) {
		for (const g of this.grants.values()) {
			if ((!box || g.view.box === box) && (!terminalId || g.view.terminalId === terminalId))
				this.remove(g);
		}
	}

	decide(id: string, allow: boolean) {
		const g = this.grants.get(id);
		if (!g) throw new Error("This browser request has ended.");
		if (!allow) return this.remove(g);
		if (g.view.state !== "pending" || !this.available() || Date.now() >= g.view.expiresAt)
			throw new Error("This browser request is no longer awaiting approval.");
		clearTimeout(g.timer);
		g.view.state = "allowed";
		g.view.expiresAt = Date.now() + GRANT_MS;
		g.timer = setTimeout(() => this.remove(g), GRANT_MS);
		g.answer(true);
		this.changed();
	}

	private request(box: string, caller: BrowserCaller, task: string): Grant {
		for (const g of this.grants.values()) {
			if (
				g.view.box === box &&
				g.view.taskId === caller.taskId &&
				g.view.terminalId === caller.terminalId
			) {
				if (Date.now() < g.view.expiresAt) return g;
				this.remove(g);
			}
		}
		if (this.grants.size >= 32) throw new Error("Too many Mac browser sessions are open.");
		let answer!: (allow: boolean) => void;
		const permission = new Promise<boolean>((resolve) => {
			answer = resolve;
		});
		task = task.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 160);
		const g: Grant = {
			view: {
				id: randomUUID(),
				...caller,
				box,
				task,
				state: "pending",
				expiresAt: Date.now() + APPROVAL_MS,
			},
			scope: randomUUID(),
			cancel: new AbortController(),
			permission,
			answer,
			timer: setTimeout(() => this.remove(g), APPROVAL_MS),
		};
		this.grants.set(g.view.id, g);
		this.changed(g.view);
		return g;
	}

	async call(
		box: string,
		identity: unknown,
		raw: unknown,
		verify: (who: BrowserCaller) => Promise<string>,
		linked: () => boolean,
	) {
		const who = identity as Partial<BrowserCaller> | null;
		if (
			!who ||
			typeof who.taskId !== "string" ||
			!UUID.test(who.taskId) ||
			typeof who.terminalId !== "string" ||
			!UUID.test(who.terminalId) ||
			typeof raw !== "string" ||
			Buffer.byteLength(raw) > 1024 * 1024
		)
			throw new Error("Invalid Mac browser request.");
		const caller = { taskId: who.taskId, terminalId: who.terminalId };
		const msg = JSON.parse(raw);
		if (
			!msg ||
			msg.jsonrpc !== "2.0" ||
			(!discovery.has(msg.method) && msg.method !== "tools/call")
		)
			throw new Error("Unknown Mac browser operation.");
		if (!linked() || !this.available()) throw new Error("Mac browser access is unavailable.");
		// Discovery runs before an agent has even asked to browse. The scoped
		// endpoint only returns metadata here; a JSON-RPC batch is never accepted.
		if (discovery.has(msg.method)) return this.send(randomUUID(), raw, AbortSignal.timeout(15_000));
		const task = await verify(caller);
		if (!linked() || !this.available()) throw new Error("Mac browser access ended.");
		const g = this.request(box, caller, task);
		const waited = g.view.state === "pending";
		if (!(await g.permission)) throw new Error("Mac browser permission was declined or ended.");
		if (waited) await verify(caller);
		if (!linked() || !this.available() || g.cancel.signal.aborted || Date.now() >= g.view.expiresAt)
			throw new Error("Mac browser access ended.");
		const reply = await this.send(g.scope, raw, g.cancel.signal);
		if (g.cancel.signal.aborted || !linked() || !this.available() || Date.now() >= g.view.expiresAt)
			throw new Error("Mac browser access ended.");
		return reply;
	}
}
