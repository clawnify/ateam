import { EventEmitter } from "node:events";
import http from "node:http";
import { describeMergeResult, type MergeEnqueueDTO } from "@ateam/protocol";
import { type BrowserReply, type BrowserService, MAX_BROWSER_BYTES } from "../shared-browser";
import { LIMIT_EVENT, parseLimitHook } from "../usage-limits";
import { type BoardHandlers, dispatchMcp } from "./board-mcp";

export type { BoardHandlers };

export interface HookEvent {
	terminalId: string;
	eventType: string;
	sessionId?: string;
	/** Stop: the agent's final message of the turn, when its hook sent one. */
	lastAssistantMessage?: string;
	/** UserReply: what the user typed. */
	prompt?: string;
}

export interface QuotaEvent {
	terminalId: string;
	body: string;
}

/** Longest text kept from a hook body; a turn's closing message is well inside it. */
const MAX_HOOK_TEXT = 20_000;

/**
 * The text a hook's JSON input carries, by agent: Claude Code and Codex hooks
 * send `last_assistant_message` on Stop and `prompt` on UserPromptSubmit (both
 * documented schemas); Codex's `notify` program sends the hyphenated
 * `last-assistant-message` and `input-messages`. Anything else, or a body that
 * is not JSON, yields nothing, and the event is exactly what it was before.
 */
export function hookText(body: string): Pick<HookEvent, "lastAssistantMessage" | "prompt"> {
	if (!body) return {};
	let raw: unknown;
	try {
		raw = JSON.parse(body);
	} catch {
		return {};
	}
	if (!raw || typeof raw !== "object") return {};
	const o = raw as Record<string, unknown>;
	const str = (v: unknown) =>
		typeof v === "string" && v.trim() ? v.slice(0, MAX_HOOK_TEXT) : undefined;
	const inputs = o["input-messages"];
	const lastInput = Array.isArray(inputs) ? inputs[inputs.length - 1] : undefined;
	const out: Pick<HookEvent, "lastAssistantMessage" | "prompt"> = {};
	const last = str(o.last_assistant_message) ?? str(o["last-assistant-message"]);
	const prompt = str(o.prompt) ?? str(lastInput);
	if (last) out.lastAssistantMessage = last;
	if (prompt) out.prompt = prompt;
	return out;
}

/**
 * The conversation id a hook's JSON input carries: `session_id` in the hook
 * schema Claude Code and Codex share, `thread-id` in Codex's `notify` payload
 * (the field list in the Codex 0.165 binary: agent-turn-complete, thread-id,
 * turn-id, cwd, client, input-messages, last-assistant-message). Codex names
 * its own conversations, and in a worktree whose hooks it has not been asked to
 * trust its turn-end `notify` is the only thing it reports, so this is how
 * Ateam learns which conversation a Codex tab holds.
 */
export function hookSessionId(body: string): string | undefined {
	if (!body) return undefined;
	let raw: unknown;
	try {
		raw = JSON.parse(body);
	} catch {
		return undefined;
	}
	if (!raw || typeof raw !== "object") return undefined;
	const o = raw as Record<string, unknown>;
	const id = o.session_id ?? o["thread-id"];
	return typeof id === "string" && id.trim() ? id.trim() : undefined;
}

/** An agent asked to merge (via the `gh` shim) — routed into the merge queue. */
export interface MergeRequestEvent {
	terminalId: string;
	strategy?: string;
	/** The pull request named on the command line: a number, URL or branch. */
	pr?: string;
	/** Top of the git checkout the command was typed in. */
	worktree?: string;
}

/**
 * Runs an agent's merge request through the queue and resolves with its
 * outcome, or null when it is not the queue's to merge: the terminal belongs to
 * no task, or the command means another pull request than the task's own (the
 * shim then falls back to the real `gh`).
 */
export type MergeHandler = (e: MergeRequestEvent) => Promise<MergeEnqueueDTO | null>;

/**
 * Asks whether a finished turn should be continued with a follow-up prompt.
 * Returning text turns the agent's own `Stop` into another turn; returning
 * undefined lets it stop. Consuming is the resolver's job (see `FollowUps`).
 */
export type FollowUpResolver = (terminalId: string, eventType: string) => string | undefined;

/**
 * Asks whether a turn that is starting (the user's prompt, notify.sh's
 * UserReply) should carry a note for the agent: news it was not woken for, such
 * as what the user did with its proposals (proposals.ts). Consuming is the
 * resolver's job.
 */
export type TurnNoteResolver = (terminalId: string) => string | undefined;

/**
 * The peer inbox behind `/inbox/wait` (see peer-messages.ts): token checks and
 * the long-poll a listener holds open. `/inbox/user/*` is the Claude mod's: the
 * user's own words, leased until it acks them.
 */
export interface PeerInboxHandlers {
	verify(terminalId: string, token: string): boolean;
	/** A Shell tab's token for `/secret/` (agent-setup secretToken). */
	verifySecret?(terminalId: string, token: string): boolean;
	wait(
		terminalId: string,
		conversationId?: string,
		generation?: number,
		openCode?: "idle" | "busy" | "home",
	): {
		result: Promise<
			| { kind: "message"; text: string; deliveryId?: string; messageId?: string }
			| { kind: "timeout" }
			| { kind: "superseded" }
			| { kind: "gone" }
		>;
		cancel: () => void;
	};
	waitUser(terminalId: string): {
		result: Promise<
			| { kind: "message"; deliveryId: string; text: string }
			| { kind: "timeout" }
			| { kind: "superseded" }
			| { kind: "gone" }
		>;
		cancel: () => void;
	};
	ackUser(terminalId: string, deliveryId: string, entered: boolean, drop?: string): boolean;
}

/** Claude Code's PermissionRequest hook, held open until someone decides
 *  (permissions.ts). A null decision tells the hook to leave it to the terminal. */
export type PermissionHandler = (req: {
	terminalId: string;
	toolName: string;
	toolInput: Record<string, unknown>;
	suggestions: unknown[];
}) => { result: Promise<unknown | null>; cancel: () => void };

/** Antigravity's ask_question dialog opening, and closing (antigravity-questions.ts). */
export interface QuestionHandlers {
	opened(req: { terminalId: string; sessionId?: string; toolInput: Record<string, unknown> }): void;
	/** The result the model should read instead of the dialog's own, when there is one. */
	closed(req: { terminalId: string; sessionId?: string }): string | null;
}

/** Only localhost origins may reach the MCP endpoint (DNS-rebinding guard). */
const LOCAL_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;

/** How long a busy saved hook port is retried before a new one is picked. */
const PREFERRED_RETRY_MS = 5_000;
const PREFERRED_RETRY_EVERY_MS = 250;
/**
 * Where a new hook port is picked: below both macOS's ephemeral range
 * (49152-65535) and Linux's default one (32768-60999), so another program's
 * listen(0) on 127.0.0.1 is never handed the port while the app is down.
 * (On macOS that is the only kind of use that blocks this bind: an outgoing
 * connection or a 0.0.0.0 listener on the same port does not.)
 */
export const FRESH_PORT_MIN = 20_000;
export const FRESH_PORT_MAX = 32_767;
const FRESH_PORT_PICKS = 10;

export interface HookServerStartOptions {
	/** Where the "saved port given up" line goes. Defaults to console.log. */
	log?: (line: string) => void;
	/** How long a busy saved port is retried. Tests shorten it. */
	retryForMs?: number;
}

/**
 * Tiny localhost HTTP server that agent hooks ping to report lifecycle events.
 * GET /hook/complete?terminalId=&eventType=&sessionId= → emits "hook".
 * GET /merge/request?terminalId=&strategy=&pr=&worktree= → answers once the merge
 *   settles: 200 merged, 409 not merged (the body says why), 404 not the task's
 *   own pull request, so not the queue's to merge.
 * GET-with-query is trivial to emit from a shell hook with no JSON escaping.
 */
type BrowserRelay = (
	terminalId: string,
	service: BrowserService,
	body: string,
	signal: AbortSignal,
) => Promise<BrowserReply>;
/** One run of `ateam secret` from a session on this box (secret-requests.ts): the
 *  value, or that it waits for your approval. */
type SecretRelay = (
	terminalId: string,
	name: string,
	signal: AbortSignal,
) => Promise<{ value: string } | { waiting: string }>;
export class HookServer extends EventEmitter {
	private server?: http.Server;
	private board?: BoardHandlers;
	private followUp?: FollowUpResolver;
	private turnNote?: TurnNoteResolver;
	private merge?: MergeHandler;
	private inbox?: PeerInboxHandlers;
	private permission?: PermissionHandler;
	private questions?: QuestionHandlers;
	private browserRelay?: BrowserRelay;
	setBrowserRelay(handler: BrowserRelay): void {
		this.browserRelay = handler;
	}
	private secretRelay?: SecretRelay;
	/** Wire `ateam secret` (`/secret/<terminalId>`) to the devices that answer it. */
	setSecretRelay(handler: SecretRelay): void {
		this.secretRelay = handler;
	}
	port = 0;

	/** Wire Claude's permission prompts to the clients (`/hook/permission`). */
	setPermissionHandler(handler: PermissionHandler): void {
		this.permission = handler;
	}

	/** Wire Antigravity's question dialog to the clients (`/hook/question`). */
	setQuestionHandlers(handlers: QuestionHandlers): void {
		this.questions = handlers;
	}

	/** Wire the peer inbox (token checks + `/inbox/wait`). */
	setPeerInbox(handlers: PeerInboxHandlers): void {
		this.inbox = handlers;
	}

	/** Wire the Board Organizer's request/response tool handlers. */
	setBoardHandlers(handlers: BoardHandlers): void {
		this.board = handlers;
	}

	/** Wire the merge queue behind the gh shim's `/merge/request`. */
	setMergeHandler(handler: MergeHandler): void {
		this.merge = handler;
	}

	/** Wire the one-shot follow-up lookup consulted at every turn end. */
	setFollowUpResolver(resolve: FollowUpResolver): void {
		this.followUp = resolve;
	}

	/** Wire the note a starting turn carries in (`additionalContext`). */
	setTurnNoteResolver(resolve: TurnNoteResolver): void {
		this.turnNote = resolve;
	}

	async start(preferred?: number, opts: HookServerStartOptions = {}): Promise<number> {
		this.server = http.createServer((req, res) => {
			const json = (status: number, body: unknown) => {
				res.writeHead(status, { "content-type": "application/json" });
				res.end(JSON.stringify(body));
			};
			try {
				const url = new URL(req.url ?? "/", "http://127.0.0.1");

				const browser = /^\/shared-browser\/([a-f0-9-]{36})\/(taskwindow|desktop)$/.exec(
					url.pathname,
				);
				if (browser) {
					if (req.method !== "POST") return json(405, { error: "POST required" });
					const [, terminalId, service] = browser;
					if (
						!terminalId ||
						!this.browserRelay ||
						(req.headers.origin && !LOCAL_ORIGIN.test(req.headers.origin)) ||
						!req.headers.authorization?.startsWith("Bearer ") ||
						!this.inbox?.verify(terminalId, req.headers.authorization.slice(7))
					)
						return json(403, { error: "Unauthorized browser request" });
					const relay = this.browserRelay;
					const caller = new AbortController();
					res.once("close", () => {
						if (!res.writableEnded) caller.abort();
					});
					void (async () => {
						const chunks: Buffer[] = [];
						let size = 0;
						for await (const chunk of req) {
							size += chunk.length;
							if (size > MAX_BROWSER_BYTES)
								return json(413, { error: "Browser request too large" });
							chunks.push(chunk);
						}
						const result = await relay(
							terminalId,
							service as BrowserService,
							Buffer.concat(chunks).toString("utf8"),
							caller.signal,
						);
						res.writeHead(result.status, { "content-type": "application/json" });
						res.end(result.body);
					})().catch((err) =>
						json(502, { error: err instanceof Error ? err.message : "Browser request failed" }),
					);
					return;
				}

				// `ateam secret NAME` from a session on this box: its own token (an
				// agent's peer token, or a Shell tab's secretToken, agent-setup), the
				// name in the body, the value in the answer (never logged).
				const secret = /^\/secret\/([a-f0-9-]{36})$/.exec(url.pathname);
				if (secret) {
					if (req.method !== "POST") return json(405, { error: "POST required" });
					const [, terminalId] = secret;
					const token = req.headers.authorization?.startsWith("Bearer ")
						? req.headers.authorization.slice(7)
						: "";
					if (
						!terminalId ||
						(req.headers.origin && !LOCAL_ORIGIN.test(req.headers.origin)) ||
						!token ||
						!(
							this.inbox?.verify(terminalId, token) || this.inbox?.verifySecret?.(terminalId, token)
						)
					)
						return json(403, { error: "This terminal can't ask for secrets." });
					const relay = this.secretRelay;
					if (!relay)
						return json(503, { error: "This machine doesn't ask your devices for secrets." });
					const caller = new AbortController();
					res.once("close", () => {
						if (!res.writableEnded) caller.abort();
					});
					void (async () => {
						let body = "";
						for await (const chunk of req) {
							body += chunk;
							if (body.length > 4096) return json(413, { error: "Request too large" });
						}
						let name: unknown;
						try {
							name = (JSON.parse(body) as { name?: unknown } | null)?.name;
						} catch {}
						if (typeof name !== "string") return json(400, { error: "Say which secret (name)." });
						const answer = await relay(terminalId, name, caller.signal);
						// 202: asked, not answered yet; run it again once approved.
						json("value" in answer ? 200 : 202, answer);
					})().catch((err) => {
						if (!res.headersSent)
							json(502, { error: err instanceof Error ? err.message : "No value came." });
					});
					return;
				}

				// MCP endpoint (Streamable HTTP). Both the organizer loop and a
				// task's own session reach the board tools here; the caller's
				// terminal id (header) is what distinguishes a self-move.
				if (url.pathname === "/mcp") {
					if (req.method !== "POST") {
						res.writeHead(405);
						res.end();
						return;
					}
					const origin = req.headers.origin;
					if (origin && !LOCAL_ORIGIN.test(origin)) {
						res.writeHead(403);
						res.end();
						return;
					}
					if (!this.board) return json(503, { error: "board handlers not ready" });
					const board = this.board;
					const callerTerminalId =
						(req.headers["x-ateam-terminal-id"] as string | undefined) || undefined;
					const token = (req.headers["x-ateam-terminal-token"] as string | undefined) ?? "";
					const callerVerified = Boolean(
						callerTerminalId && token && this.inbox?.verify(callerTerminalId, token),
					);
					// The terminal's agent has the board tools: any request with its own
					// token proves it (board-connections.ts).
					if (callerVerified) this.emit("boardRequest", callerTerminalId);
					let body = "";
					req.on("data", (c) => {
						body += c;
						if (body.length > 1_000_000) req.destroy();
					});
					req.on("end", () => {
						let msg: unknown;
						try {
							msg = JSON.parse(body);
						} catch {
							return json(400, {
								jsonrpc: "2.0",
								id: null,
								error: { code: -32700, message: "parse error" },
							});
						}
						dispatchMcp(msg as Parameters<typeof dispatchMcp>[0], board, {
							callerTerminalId,
							callerVerified,
						})
							.then((reply) => {
								if (reply.kind === "accepted") {
									res.writeHead(202);
									res.end();
								} else {
									json(200, reply.body);
								}
							})
							.catch((e) =>
								json(500, {
									jsonrpc: "2.0",
									id: null,
									error: { code: -32603, message: String(e) },
								}),
							);
					});
					return;
				}

				// Claude's PermissionRequest hook (permission.sh) asking for a decision.
				// 200 + the decision JSON: print it to Claude. 204: no decision, the
				// terminal's own prompt stands. 401: wrong token. The token gate keeps
				// anything else on this machine from putting a fake prompt in front of
				// the user.
				if (req.method === "POST" && url.pathname === "/hook/permission") {
					const terminalId = url.searchParams.get("terminalId") ?? "";
					const token = (req.headers["x-ateam-terminal-token"] as string | undefined) ?? "";
					if (!this.permission || !this.inbox) {
						res.writeHead(204);
						res.end();
						return;
					}
					if (!terminalId || !token || !this.inbox.verify(terminalId, token)) {
						res.writeHead(401);
						res.end();
						return;
					}
					const permission = this.permission;
					let body = "";
					req.on("data", (c) => {
						body += c;
						if (body.length > 1_000_000) req.destroy();
					});
					req.on("end", () => {
						let input: Record<string, unknown> = {};
						try {
							input = JSON.parse(body) as Record<string, unknown>;
						} catch {
							/* no usable request: nothing to show */
						}
						if (typeof input.tool_name !== "string") {
							res.writeHead(204);
							res.end();
							return;
						}
						const { result, cancel } = permission({
							terminalId,
							toolName: input.tool_name,
							toolInput: (input.tool_input as Record<string, unknown>) ?? {},
							suggestions: Array.isArray(input.permission_suggestions)
								? input.permission_suggestions
								: [],
						});
						// The hook's own timeout (or Claude ending the session) closes the
						// connection: drop the card with it. A terminal answer does not;
						// the engine sees the agent move on (PermissionBridge.settle).
						res.on("close", cancel);
						result.then((decision) => {
							if (res.writableEnded || res.destroyed) return;
							if (decision) json(200, decision);
							else {
								res.writeHead(204);
								res.end();
							}
						});
					});
					return;
				}

				// Antigravity's hooks around ask_question (antigravity-hook.cjs), which
				// hold nothing: ?event=opened files the cards, 204. ?event=closed gets
				// 200 { result } when Ateam gave the answer, 204 when the terminal did.
				// Token-gated for the same reason as /hook/permission.
				if (req.method === "POST" && url.pathname === "/hook/question") {
					const terminalId = url.searchParams.get("terminalId") ?? "";
					const token = (req.headers["x-ateam-terminal-token"] as string | undefined) ?? "";
					if (!terminalId || !token || !this.inbox?.verify(terminalId, token)) {
						res.writeHead(401);
						res.end();
						return;
					}
					const event = url.searchParams.get("event");
					let body = "";
					req.on("data", (c) => {
						body += c;
						if (body.length > 1_000_000) req.destroy();
					});
					req.on("end", () => {
						const sessionId = hookSessionId(body);
						let result: string | null = null;
						if (event === "closed")
							result = this.questions?.closed({ terminalId, sessionId }) ?? null;
						else if (event === "opened") {
							let toolInput: Record<string, unknown> = {};
							try {
								toolInput = JSON.parse(body).tool_input ?? {};
							} catch {
								/* no usable question: the task still needs the user */
							}
							this.questions?.opened({ terminalId, sessionId, toolInput });
						}
						if (result !== null) return json(200, { result });
						res.writeHead(204);
						res.end();
					});
					return;
				}

				// A peer-message listener (Claude's inbox.sh, OpenCode's plugin)
				// waiting for this terminal's messages. 200 + text: deliver it.
				// 204: the window passed, ask again. 409: a newer listener took
				// over. 410: the terminal is gone. 401: wrong token.
				if (req.method === "GET" && url.pathname === "/inbox/wait") {
					const terminalId = url.searchParams.get("terminalId") ?? "";
					const token = (req.headers["x-ateam-terminal-token"] as string | undefined) ?? "";
					if (!this.inbox) return json(503, { error: "inbox not ready" });
					if (!terminalId || !token || !this.inbox.verify(terminalId, token)) {
						res.writeHead(401);
						res.end();
						return;
					}
					const state = url.searchParams.get("state");
					const { result, cancel } = this.inbox.wait(
						terminalId,
						url.searchParams.get("conversationId") ?? undefined,
						Number(url.searchParams.get("generation")) || undefined,
						state === "idle" || state === "busy" || state === "home" ? state : undefined,
					);
					res.on("close", cancel);
					result.then((o) => {
						if (res.writableEnded || res.destroyed) return;
						if (o.kind === "message") {
							if (o.deliveryId)
								return json(200, {
									deliveryId: o.deliveryId,
									messageId: o.messageId,
									text: o.text,
								});
							res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
							res.end(o.text);
						} else {
							res.writeHead(o.kind === "timeout" ? 204 : o.kind === "superseded" ? 409 : 410);
							res.end();
						}
					});
					return;
				}

				// The Claude mod (agent-setup): the user's own words for this
				// terminal, which it submits as the user's prompt. Same answers as
				// /inbox/wait, the 200 a JSON { deliveryId, text } it then acks with
				// POST /inbox/user/ack?deliveryId=&entered=1|0, with &drop= Claude's
				// reason when it dropped the prompt (204, or 404 for a lease this
				// terminal does not hold).
				if (url.pathname === "/inbox/user/wait" || url.pathname === "/inbox/user/ack") {
					const terminalId = url.searchParams.get("terminalId") ?? "";
					const token = (req.headers["x-ateam-terminal-token"] as string | undefined) ?? "";
					if (!this.inbox) return json(503, { error: "inbox not ready" });
					if (!terminalId || !token || !this.inbox.verify(terminalId, token)) {
						res.writeHead(401);
						res.end();
						return;
					}
					if (req.method === "POST" && url.pathname === "/inbox/user/ack") {
						const deliveryId = url.searchParams.get("deliveryId") ?? "";
						const entered = url.searchParams.get("entered") === "1";
						const drop = url.searchParams.get("drop") ?? undefined;
						res.writeHead(this.inbox.ackUser(terminalId, deliveryId, entered, drop) ? 204 : 404);
						res.end();
						return;
					}
					if (req.method === "GET" && url.pathname === "/inbox/user/wait") {
						const { result, cancel } = this.inbox.waitUser(terminalId);
						res.on("close", cancel);
						result.then((o) => {
							if (res.writableEnded || res.destroyed) return;
							if (o.kind === "message") {
								json(200, { deliveryId: o.deliveryId, text: o.text });
							} else {
								res.writeHead(o.kind === "timeout" ? 204 : o.kind === "superseded" ? 409 : 410);
								res.end();
							}
						});
						return;
					}
				}

				// Board tools as plain GET (debug / non-MCP clients). The MCP
				// endpoint above is the path agents actually use.
				if (req.method === "GET" && url.pathname === "/board/get") {
					if (!this.board) return json(503, { error: "board handlers not ready" });
					this.board
						.get()
						.then((view) => json(200, view))
						.catch((e) => json(500, { error: String(e) }));
					return;
				}
				if (req.method === "GET" && url.pathname === "/board/set-status") {
					const taskId = url.searchParams.get("taskId") ?? "";
					const to = url.searchParams.get("to") ?? "";
					const reason = url.searchParams.get("reason") ?? undefined;
					const callerTerminalId = url.searchParams.get("terminalId") ?? undefined;
					if (!this.board) return json(503, { error: "board handlers not ready" });
					if (!taskId || !to) return json(400, { ok: false, reason: "taskId and to required" });
					this.board
						.setStatus({ taskId, to, reason, callerTerminalId })
						.then((r) => json(200, r))
						.catch((e) => json(500, { ok: false, reason: String(e) }));
					return;
				}
				// Claude Code's statusLine tee (statusline.sh) posting live `rate_limits` JSON.
				if (req.method === "POST" && url.pathname === "/hook/quota") {
					if (req.headers.origin && !LOCAL_ORIGIN.test(req.headers.origin)) {
						res.writeHead(403);
						res.end();
						return;
					}
					const terminalId = url.searchParams.get("terminalId") ?? "";
					const token = (req.headers["x-ateam-terminal-token"] as string | undefined) ?? "";
					if (!terminalId || !token || !this.inbox?.verify(terminalId, token)) {
						res.writeHead(401);
						res.end();
						return;
					}
					const chunks: Buffer[] = [];
					let size = 0;
					let tooBig = false;
					req.on("data", (c: Buffer | string) => {
						if (tooBig) return;
						const buf = typeof c === "string" ? Buffer.from(c) : c;
						size += buf.length;
						if (size > 32_768) {
							tooBig = true;
							chunks.length = 0;
							return;
						}
						chunks.push(buf);
					});
					req.on("end", () => {
						if (tooBig) {
							res.writeHead(413);
							res.end();
							return;
						}
						const body = Buffer.concat(chunks).toString("utf8");
						if (body) this.emit("quota", { terminalId, body } satisfies QuotaEvent);
						res.writeHead(204);
						res.end();
					});
					return;
				}
				// GET from every hook; POST, with the hook's own JSON input as the
				// body, from the two that carry text (see notify.sh).
				if ((req.method === "GET" || req.method === "POST") && url.pathname === "/hook/complete") {
					const complete = (body: string) => {
						const terminalId = url.searchParams.get("terminalId") ?? "";
						const eventType = url.searchParams.get("eventType") ?? "";
						// notify.sh's query param is empty in every hook environment
						// (repo.findTerminalByAgentSessionId); the body carries the id.
						const sessionId = url.searchParams.get("sessionId") || hookSessionId(body);
						if (terminalId && eventType) {
							if (eventType === LIMIT_EVENT) {
								const limit = parseLimitHook(body);
								if (limit.matched) {
									this.emit("hook", {
										terminalId,
										eventType,
										sessionId,
										...(limit.message ? { lastAssistantMessage: limit.message } : {}),
									} satisfies HookEvent);
								}
							} else {
								this.emit("hook", {
									terminalId,
									eventType,
									sessionId,
									...hookText(body),
								} satisfies HookEvent);
							}
						}
						// A turn that ends with a follow-up armed continues instead of
						// stopping: this body IS the agent's Stop-hook output, echoed
						// straight back by notify.sh. Every other request keeps the
						// empty 204 it has always returned, so a session without a
						// follow-up behaves exactly as before.
						const followUp = terminalId ? this.followUp?.(terminalId, eventType) : undefined;
						if (followUp) {
							return json(200, { decision: "block", reason: followUp });
						}
						// A turn the user's prompt starts can carry a note in, which
						// UserPromptSubmit's output schema (Claude Code's, and Codex's,
						// which shares it) adds to the model's context with the prompt.
						const note =
							terminalId && eventType === "UserReply" ? this.turnNote?.(terminalId) : undefined;
						if (note) {
							return json(200, {
								hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: note },
							});
						}
						res.writeHead(204);
						res.end();
					};
					if (req.method === "GET") return complete("");
					let body = "";
					let tooBig = false;
					req.on("data", (c) => {
						if (tooBig) return;
						body += c;
						// A turn's text, not a transcript. Past this the text is
						// dropped and the event still lands, bodiless.
						if (body.length > 1_000_000) {
							tooBig = true;
							body = "";
						}
					});
					req.on("end", () => complete(body));
					return;
				}
				if (req.method === "GET" && url.pathname === "/merge/request") {
					const terminalId = url.searchParams.get("terminalId") ?? "";
					const strategy = url.searchParams.get("strategy") || undefined;
					const pr = url.searchParams.get("pr") || undefined;
					const worktree = url.searchParams.get("worktree") || undefined;
					if (!terminalId) {
						res.writeHead(400);
						res.end();
						return;
					}
					if (!this.merge) {
						res.writeHead(503);
						res.end();
						return;
					}
					// Held open until the merge settles, so the agent that asked reads
					// the real outcome (conflicts included) instead of "queued".
					const text = (status: number, body: string) => {
						res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
						res.end(`${body}\n`);
					};
					this.merge({ terminalId, strategy, pr, worktree }).then(
						(r) => {
							if (!r) {
								return text(
									404,
									"Ateam: the queue merges only this task's own pull request. Passing the command to gh as typed.",
								);
							}
							text(r.ok ? 200 : 409, describeMergeResult(r));
						},
						(err) =>
							text(500, `Ateam: merge failed: ${err instanceof Error ? err.message : String(err)}`),
					);
					return;
				}
				res.writeHead(404);
				res.end();
			} catch {
				res.writeHead(400);
				res.end();
			}
		});

		/** Resolves null once bound, or the bind error. */
		const tryListen = (port: number) =>
			new Promise<NodeJS.ErrnoException | null>((resolve) => {
				const srv = this.server;
				if (!srv) return resolve(new Error("hook server is gone"));
				const onError = (err: NodeJS.ErrnoException) => {
					srv.removeListener("listening", onListening);
					resolve(err);
				};
				const onListening = () => {
					srv.removeListener("error", onError);
					resolve(null);
				};
				srv.once("error", onError);
				srv.once("listening", onListening);
				srv.listen(port, "127.0.0.1");
			});

		// Agents read the port once, at launch (ATEAM_HOOK_PORT and the board MCP
		// URL), so the port saved by the previous run is the only one an agent that
		// outlived the restart can reach. Keep it whenever it is free, even when it
		// sits inside the ephemeral range. If it is busy, retry for a while: during
		// an update relaunch the quitting instance can still hold it (#400).
		const hasPreferred = !!preferred && preferred > 0;
		let preferredErr: NodeJS.ErrnoException | null = null;
		if (hasPreferred) {
			const deadline = Date.now() + (opts.retryForMs ?? PREFERRED_RETRY_MS);
			preferredErr = await tryListen(preferred);
			while (preferredErr?.code === "EADDRINUSE" && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, PREFERRED_RETRY_EVERY_MS));
				preferredErr = await tryListen(preferred);
			}
		}

		// A new port (first run, or the saved one stayed busy) comes from below
		// the ephemeral ranges (see FRESH_PORT_MIN). listen(0) is the last resort.
		if (!hasPreferred || preferredErr) {
			let err: NodeJS.ErrnoException | null = new Error("not tried");
			for (let i = 0; err && i < FRESH_PORT_PICKS; i++) {
				const span = FRESH_PORT_MAX - FRESH_PORT_MIN + 1;
				err = await tryListen(FRESH_PORT_MIN + Math.floor(Math.random() * span));
			}
			if (err) err = await tryListen(0);
			if (err) throw new Error(`hook server could not bind to a port: ${err.message}`);
		}

		const addr = this.server.address();
		this.port = typeof addr === "object" && addr ? addr.port : 0;
		if (preferredErr) {
			const log = opts.log ?? ((line: string) => console.log(line));
			log(
				`[ateam] hook port ${preferred} given up (${preferredErr.code ?? preferredErr.message}); now on ${this.port}. Agents started before this restart can't reach Ateam until they are restarted.`,
			);
		}
		return this.port;
	}

	stop(): void {
		this.server?.close();
	}
}
