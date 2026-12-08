// The two fixed MCP services on the browser host. Only MCP JSON crosses the link.
// The daemon credentials and the interactive viewer stay on the host.
import { setTimeout as delay } from "node:timers/promises";
import { desktopMcpConfig, type TaskWindowMcpConfig, taskwindowMcpConfig } from "./browser";

export type BrowserService = "taskwindow" | "desktop";
export interface BrowserReply {
	status: number;
	body: string;
}
export interface BrowserRoute {
	defaultHost(): string | null;
	access(host: string): "computer" | "browser" | undefined;
	request(
		host: string,
		service: BrowserService,
		body: string,
		session?: { taskId: string; terminalId: string },
		signal?: AbortSignal,
	): Promise<BrowserReply>;
}

export const MAX_BROWSER_BYTES = 50 * 1024 * 1024;
export const BROWSER_TIMEOUT = 240_000;

export class SharedBrowserHost {
	private pending = 0;
	lastUse = 0;

	constructor(
		private readonly configFor: (service: BrowserService) => TaskWindowMcpConfig | undefined,
	) {}

	static onBox(dataDir: string): SharedBrowserHost {
		return new SharedBrowserHost((service) =>
			service === "taskwindow" ? taskwindowMcpConfig(dataDir) : desktopMcpConfig(dataDir),
		);
	}

	get working(): boolean {
		return this.pending > 0;
	}

	async call(
		service: unknown,
		body: unknown,
		allowed: () => boolean,
		signal?: AbortSignal,
	): Promise<BrowserReply> {
		if (service !== "desktop" && service !== "taskwindow")
			throw new Error("Unknown browser service.");
		if (typeof body !== "string" || Buffer.byteLength(body) > MAX_BROWSER_BYTES)
			throw new Error("Invalid browser request size.");
		const msg = JSON.parse(body);
		if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string")
			throw new Error("Invalid MCP request.");
		const config = this.configFor(service);
		if (!config) throw new Error("Install the browser on the shared host first.");
		const active = msg.method === "tools/call";
		if (active) {
			this.pending++;
			this.lastUse = Date.now();
		}
		try {
			// A wake can complete before the services are listening. Probe readiness
			// without sending a tool action, then dispatch the original exactly once.
			const health = new URL("/health", config.url);
			const until = Date.now() + 20_000;
			for (;;) {
				signal?.throwIfAborted();
				const probe = await fetch(health, {
					signal: AbortSignal.timeout(1500),
					redirect: "error",
				}).catch(() => null);
				if (probe?.ok) {
					const state = (await probe.json().catch(() => null)) as {
						extensionConnected?: boolean;
					} | null;
					if (service === "desktop" || state?.extensionConnected === true) break;
				}
				if (Date.now() >= until)
					throw new Error("The shared browser host is awake but its service is not ready.");
				await delay(500);
			}
			if (!allowed()) throw new Error("Shared browser access was revoked or disconnected.");
			const res = await fetch(config.url, {
				method: "POST",
				headers: {
					authorization: `Bearer ${config.token}`,
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
				},
				body,
				redirect: "error",
				signal: AbortSignal.any([
					AbortSignal.timeout(BROWSER_TIMEOUT - 25_000),
					...(signal ? [signal] : []),
				]),
			});
			return { status: res.status, body: await res.text() };
		} finally {
			if (active) {
				this.pending--;
				this.lastUse = Date.now();
			}
		}
	}
}
