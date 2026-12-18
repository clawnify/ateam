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
	connection: string;
	cancel: AbortController;
	permission: Promise<boolean>;
	answer: (allow: boolean) => void;
	timer: ReturnType<typeof setTimeout>;
}

const APPROVAL_MS = 90_000;
const GRANT_MS = 60 * 60_000;
// Task sessions whose TaskWindow scope is remembered; past this the oldest is
// forgotten (its next grant starts a new tab group).
const MAX_SCOPES = 256;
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
		scopedConnectionId?: string;
	} | null;
	if (health?.extensionConnected !== true)
		throw new Error("Open Chrome with TaskWindow paired to your profile.");
	if (
		health.scopedSessions !== true ||
		!health.scopedConnectionId ||
		!UUID.test(health.scopedConnectionId)
	)
		throw new Error(
			"Update the TaskWindow daemon and Chrome extension for session-scoped sharing.",
		);
	return health.scopedConnectionId;
}

async function dispatch(scope: string, body: string, signal: AbortSignal, connection?: string) {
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
			...(connection && { "x-taskwindow-connection": connection }),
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
 * Each call captures its grant object, so Stop followed by Allow cannot revive it.
 * A task session keeps one TaskWindow scope across its grants, so a new Allow
 * finds the tab group it already had instead of opening another. */
export class MacBrowser {
	private readonly grants = new Map<string, Grant>();
	private readonly scopes = new Map<string, string>();
	private readonly calls = new Map<
		string,
		{ box: string; terminalId: string; cancel: AbortController }
	>();

	constructor(
		private readonly changed: (request?: MacBrowserSession) => void,
		private readonly available: () => boolean,
		private readonly send = dispatch,
		private readonly connection = checkMacBrowser,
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
		for (const op of this.calls.values()) {
			if ((!box || op.box === box) && (!terminalId || op.terminalId === terminalId))
				op.cancel.abort();
		}
		for (const g of this.grants.values()) {
			if ((!box || g.view.box === box) && (!terminalId || g.view.terminalId === terminalId))
				this.remove(g);
		}
	}

	/** The task session is over: its grant ends and its tab group is not handed out again. */
	sessionEnded(box: string, terminalId: string) {
		this.end(box, terminalId);
		for (const key of this.scopes.keys()) {
			const [b, , t] = JSON.parse(key) as string[];
			if (b === box && t === terminalId) this.scopes.delete(key);
		}
	}

	/** The box's connection ended. Its calls in flight end; grants and waiting
	 * requests stay, and the box's next connection carries on with them. */
	disconnected(box: string) {
		for (const op of this.calls.values()) if (op.box === box) op.cancel.abort();
	}

	private scopeFor(box: string, caller: BrowserCaller) {
		const key = JSON.stringify([box, caller.taskId, caller.terminalId]);
		const scope = this.scopes.get(key) ?? randomUUID();
		// Last used goes last, so the first key is the one to forget.
		this.scopes.delete(key);
		this.scopes.set(key, scope);
		if (this.scopes.size > MAX_SCOPES) {
			const live = new Set([...this.grants.values()].map((g) => g.scope));
			for (const [other, held] of this.scopes) {
				if (other === key || live.has(held)) continue;
				this.scopes.delete(other);
				break;
			}
		}
		return scope;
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

	private request(box: string, caller: BrowserCaller, task: string, connection: string): Grant {
		for (const g of this.grants.values()) {
			if (
				g.view.box === box &&
				g.view.taskId === caller.taskId &&
				g.view.terminalId === caller.terminalId
			) {
				if (Date.now() < g.view.expiresAt && connection === g.connection) return g;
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
			scope: this.scopeFor(box, caller),
			connection,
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
		if (msg?.jsonrpc === "2.0" && msg.method === "notifications/cancelled") {
			const key = JSON.stringify([box, caller.taskId, caller.terminalId, msg.params?.requestId]);
			this.calls.get(key)?.cancel.abort();
			return { status: 202, body: "" };
		}
		if (
			!msg ||
			msg.jsonrpc !== "2.0" ||
			(!discovery.has(msg.method) && msg.method !== "tools/call")
		)
			throw new Error("Unknown Mac browser operation.");
		if (!linked() || !this.available()) throw new Error("Mac browser access is unavailable.");
		// Discovery runs before an agent has even asked to browse. The scoped
		// endpoint only returns metadata here; a JSON-RPC batch is never accepted.
		if (msg.method === "ping" && msg.params?._meta?.["ateam/browser-ready"] === true) {
			await this.connection();
			const reply = await this.send(randomUUID(), raw, AbortSignal.timeout(8000));
			if (reply.status !== 200) return reply;
			const answer = JSON.parse(reply.body);
			if (answer.id === msg.id && answer.result && !answer.error) {
				answer.result._meta = { ...answer.result._meta, "ateam/browser-ready": true };
				return { status: 200, body: JSON.stringify(answer) };
			}
			return reply;
		}
		if (discovery.has(msg.method)) return this.send(randomUUID(), raw, AbortSignal.timeout(15_000));
		if (typeof msg.id !== "string" && typeof msg.id !== "number")
			throw new Error("Missing browser request ID.");
		const key = JSON.stringify([box, caller.taskId, caller.terminalId, msg.id]);
		if (this.calls.has(key)) throw new Error("Browser request already in flight.");
		if (this.calls.size >= 64) throw new Error("Too many browser requests in flight.");
		const cancel = new AbortController();
		this.calls.set(key, { box, terminalId: caller.terminalId, cancel });
		try {
			const [task, connection] = await Promise.all([verify(caller), this.connection()]);
			cancel.signal.throwIfAborted();
			if (!linked() || !this.available()) throw new Error("Mac browser access ended.");
			// A request stays up for its whole approval window even when the call
			// that raised it gives up (an agent's MCP client may stop waiting first):
			// the agent's retry waits on the same request, and an Allow still counts.
			const g = this.request(box, caller, task, connection);
			if (g.view.state === "pending") {
				const stopped = new Promise<boolean>((resolve) => {
					cancel.signal.addEventListener("abort", () => resolve(false), { once: true });
				});
				if (!(await Promise.race([g.permission, stopped])))
					throw new Error("Mac browser permission was declined or ended.");
				await verify(caller);
			}
			const signal = AbortSignal.any([cancel.signal, g.cancel.signal]);
			const ended = () =>
				signal.aborted || !linked() || !this.available() || Date.now() >= g.view.expiresAt;
			if (ended()) throw new Error("Mac browser access ended.");
			const reply = await this.send(g.scope, raw, signal, connection);
			if (reply.status === 409 && this.grants.has(g.view.id)) this.remove(g);
			if (ended()) throw new Error("Mac browser access ended.");
			return reply;
		} finally {
			this.calls.delete(key);
		}
	}
}
