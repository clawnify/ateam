import { type AgentSession, type AteamDb, repo } from "@ateam/db";
import { runsAgent, withTimeout } from "@ateam/protocol";
import { dispatchMcpTools, type JsonRpcMessage } from "./hooks/board-mcp";
import type {
	BrowserReply,
	BrowserRoute,
	BrowserService,
	SharedBrowserHost,
} from "./shared-browser";
import catalog from "./taskwindow-scoped-catalog.json";

const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
const macReadinessPing = JSON.stringify({
	jsonrpc: "2.0",
	id: 1,
	method: "ping",
	params: { _meta: { "ateam/browser-ready": true } },
});
const metadata = new Set(["initialize", "notifications/initialized", "tools/list", "ping"]);

function toolError(id: unknown, text: string): BrowserReply {
	return {
		status: 200,
		body: JSON.stringify({
			jsonrpc: "2.0",
			id,
			result: { isError: true, content: [{ type: "text", text }] },
		}),
	};
}

/** Settles with `work`, or rejects once the agent stops waiting. A host that never
 *  answers (a Mac asleep with its connection open) would otherwise hold the session
 *  busy for BROWSER_TIMEOUT, refusing Retry and Use own browser all that time. */
function whileWaited<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<T>((resolve, reject) => {
		const stop = () => reject(signal.reason);
		signal.addEventListener("abort", stop, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
	});
}

function isOwn(session: AgentSession) {
	return (
		session.browserRoute === "own" ||
		session.browserRoute === "own-new" ||
		session.browserRoute === "own-unavailable"
	);
}

async function offlineDiscovery(msg: JsonRpcMessage, host: string): Promise<BrowserReply> {
	const tools = host.startsWith("mac:")
		? catalog.tools
		: catalog.tools.map((tool) => ({
				...tool,
				inputSchema: {
					...tool.inputSchema,
					properties: {
						...tool.inputSchema.properties,
						sessionToken: { type: "string", description: "Session token returned by tabs_create." },
					},
				},
			}));
	const discovery = await dispatchMcpTools(msg, {
		info: { name: "taskwindow", version: "0.2.21" },
		tools,
		instructions:
			"If the browser is unavailable, wait before retrying. After switching browsers, inspect its tabs before continuing.",
		call: async () => null,
	});
	return discovery.kind === "accepted"
		? { status: 202, body: "" }
		: { status: 200, body: JSON.stringify(discovery.body) };
}

/** The task keeps its preferred host. Only this live terminal can be switched.
 * Changing profiles is exclusive with dispatch so an action the agent still waits on cannot
 * land across a switch. One it gave up on no longer counts: its result reaches nobody. */
export class SessionBrowsers {
	private readonly busy = new Map<string, number>();
	private readonly switching = new Set<string>();
	private readonly catalogs = new Map<string, Promise<BrowserReply>>();

	constructor(
		private readonly db: AteamDb,
		private readonly route: BrowserRoute,
		private readonly local: SharedBrowserHost,
		private readonly notify: (taskId: string) => void,
	) {}

	private current(terminalId: string) {
		const session = repo.getSessionByTerminal(this.db, terminalId);
		const host = session && repo.getTask(this.db, session.taskId)?.browserHost;
		if (!host || session.exitedAt != null || !runsAgent(session) || session.exitReason != null)
			throw new Error("This browser session is no longer active.");
		return { session, host };
	}

	private update(session: AgentSession, state: AgentSession["browserRoute"]) {
		if (session.browserRoute === state) return;
		const latest = repo.getSessionByTerminal(this.db, session.terminalId);
		if (!latest || latest.browserRoute !== session.browserRoute) return;
		repo.updateSession(this.db, session.id, { browserRoute: state });
		this.notify(session.taskId);
	}

	async select(taskId: string, terminalId: string, target: unknown) {
		const { session, host } = this.current(terminalId);
		if (session.taskId !== taskId || (target !== "own" && target !== "preferred"))
			throw new Error("Invalid browser selection for this session.");
		if (this.switching.has(terminalId) || this.busy.has(terminalId))
			throw new Error("A browser request is still in progress. Wait and retry in a moment.");
		this.switching.add(terminalId);
		try {
			const request =
				target === "own"
					? this.local.call("taskwindow", ping, () => true)
					: this.route.request(
							host,
							"taskwindow",
							host.startsWith("mac:") ? macReadinessPing : ping,
							{ taskId, terminalId },
						);
			const probe = await withTimeout(request, 8000, "browser readiness check");
			if (probe.status === 401 || probe.status === 403)
				throw new Error("Check TaskWindow pairing on the browser host.");
			const response = probe.status === 200 && JSON.parse(probe.body);
			if (!response || response.id !== 1 || !response.result || response.error)
				throw new Error("The browser did not answer the readiness check.");
			if (
				target === "preferred" &&
				host.startsWith("mac:") &&
				response.result._meta?.["ateam/browser-ready"] !== true
			)
				throw new Error("Update Ateam on the Mac so it can confirm Chrome is connected.");
			this.current(terminalId);
			this.update(session, target === "own" ? "own-new" : "preferred-new");
		} catch (error) {
			throw new Error(
				`${target === "own" ? "Box" : "Preferred"} browser unavailable. Wait and retry in a bit. ${error instanceof Error ? error.message : error}`,
			);
		} finally {
			this.switching.delete(terminalId);
		}
	}

	async call(terminalId: string, service: BrowserService, body: string, signal: AbortSignal) {
		const { session, host } = this.current(terminalId);
		signal.throwIfAborted();
		if (this.switching.has(terminalId))
			throw new Error("Switching browser. Wait and retry in a moment.");
		const own = isOwn(session);
		const msg = JSON.parse(body);
		const action = msg?.method === "tools/call";
		if (own && service === "desktop")
			throw new Error("Using the box browser. Desktop control is unavailable in this mode.");
		const needsContext = session.browserRoute && session.browserRoute !== "own";
		if (
			service === "taskwindow" &&
			action &&
			needsContext &&
			msg.params?.name !== "tabs_list" &&
			msg.params?.name !== "tabs_create"
		) {
			const reason =
				session.browserRoute === "setup"
					? "Check browser sharing and TaskWindow pairing on the host."
					: session.browserRoute === "unavailable" || session.browserRoute === "own-unavailable"
						? "Browser unavailable. Wait and retry in a bit."
						: `This session switched to the ${own ? "box" : "preferred"} browser.`;
			return toolError(
				msg.id,
				reason +
					" List the browser’s tabs with tabs_list or open a fresh tab with tabs_create before continuing.",
			);
		}
		const send = (payload: string, requestSignal?: AbortSignal) =>
			own
				? this.local.call(
						service,
						payload,
						() => !requestSignal?.aborted && this.current(terminalId).session.id === session.id,
						requestSignal,
					)
				: this.route.request(
						host,
						service,
						payload,
						{ taskId: session.taskId, terminalId },
						requestSignal,
					);
		if (service === "taskwindow" && msg?.jsonrpc === "2.0" && metadata.has(msg.method)) {
			const discoveryHost = own ? "own" : host;
			if (msg.method !== "tools/list") return offlineDiscovery(msg, discoveryHost);
			// Share only the unparameterized catalog. Each client gets its own JSON-RPC id.
			const common = msg.id != null && !Object.keys(msg.params ?? {}).length;
			let pending = common ? this.catalogs.get(discoveryHost) : undefined;
			if (!pending) {
				pending = common
					? send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }))
					: send(body, signal);
				if (common) {
					this.catalogs.set(discoveryHost, pending);
					const clear = () => this.catalogs.delete(discoveryHost);
					void pending.then(clear, clear);
				}
			}
			try {
				const reply = await withTimeout(pending, 1800, "browser discovery");
				if (reply.status === 200) {
					const answer = JSON.parse(reply.body);
					if (Array.isArray(answer.result?.tools)) {
						return { status: 200, body: JSON.stringify({ ...answer, id: msg.id }) };
					}
				}
			} catch {
				signal.throwIfAborted();
			}
			// A metadata deadline says nothing about whether an action can reach Chrome.
			return offlineDiscovery(msg, discoveryHost);
		}
		this.busy.set(terminalId, (this.busy.get(terminalId) ?? 0) + 1);
		try {
			// Scoped Mac tool schemas omit TaskWindow's sessionToken. Give calls on
			// the box a consistent local group even with those schemas cached in the CLI.
			if (own && action && msg.params) {
				msg.params.arguments = { ...msg.params.arguments, sessionToken: session.id };
			}
			const reply = await whileWaited(
				send(own && action ? JSON.stringify(msg) : body, signal),
				signal,
			);
			if (service === "taskwindow" && (reply.status === 401 || reply.status === 403))
				throw new Error("Check TaskWindow pairing on the browser host.");
			if (service === "taskwindow" && (reply.status === 409 || reply.status >= 500))
				throw new Error(`Browser service returned HTTP ${reply.status}.`);
			if (action && service === "taskwindow" && reply.status === 200) {
				const result = JSON.parse(reply.body).result;
				if (
					result?.isError &&
					result.content?.some((part: { text?: string }) =>
						/^Error: TaskWindow extension (disconnected|is not connected)/.test(part.text ?? ""),
					)
				)
					throw new Error("The TaskWindow extension disconnected.");
				if (result && !result.isError) this.update(session, own ? "own" : null);
			}
			return reply;
		} catch (error) {
			if (service !== "taskwindow" || signal.aborted) throw error;
			const reason = error instanceof Error ? error.message : String(error);
			if (/permission was declined|unknown mac browser operation|invalid .*request/i.test(reason))
				throw error;
			const setup =
				/turned off|make this box private|pairing|install the browser|update TaskWindow/i.test(
					reason,
				);
			this.update(session, own ? "own-unavailable" : setup ? "setup" : "unavailable");
			const text = setup
				? reason
				: `${own ? "Box" : "Preferred"} browser unavailable. Wait and retry in a bit. ${reason}`;
			if (action)
				return toolError(
					msg.id,
					text + " Check the browser before repeating an action whose result is uncertain.",
				);
			throw new Error(text);
		} finally {
			const count = (this.busy.get(terminalId) ?? 1) - 1;
			if (count) this.busy.set(terminalId, count);
			else this.busy.delete(terminalId);
		}
	}
}
