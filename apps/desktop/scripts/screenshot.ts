#!/usr/bin/env bun
// Capture a screenshot (and optional DOM measurement) of the built desktop
// renderer on Linux using headless Chrome + CDP, without needing macOS native
// addons (better-sqlite3 / node-pty).
//
// Prerequisite: `electron-vite build` in apps/desktop (produces out/renderer).
// Usage:
//   bun apps/desktop/scripts/screenshot.ts [--out /tmp/ateam.png] [--theme dark|light|classic] [--view board|lead|loops] [--width 1400] [--height 900] [--measure /path/to/measure.js]

import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";

const args = process.argv.slice(2);
const flag = (name: string, fallback: string) => {
	const i = args.indexOf(name);
	return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const outPath = resolve(flag("--out", "/tmp/ateam-dev.png"));
const theme = flag("--theme", "dark");
const view = flag("--view", "board");
const width = Number(flag("--width", "1400"));
const height = Number(flag("--height", "900"));
const measurePath = flag("--measure", "");

const rendererDir = resolve(import.meta.dir, "../out/renderer");
const indexPath = join(rendererDir, "index.html");
if (!existsSync(indexPath)) {
	console.error(`Missing ${indexPath}. Run electron-vite build in apps/desktop first.`);
	process.exit(1);
}

const chromeCandidates = [
	process.env.CHROME_BIN,
	"/usr/bin/google-chrome",
	"/usr/bin/google-chrome-stable",
	"/usr/bin/chromium",
	"/usr/bin/chromium-browser",
].filter((p): p is string => Boolean(p && existsSync(p)));

const chromeBin = chromeCandidates[0];
if (!chromeBin) {
	console.error("No Chrome/Chromium binary found. Set CHROME_BIN or install google-chrome.");
	process.exit(1);
}

// Preload stub injected before the renderer bundle runs. Covers the window.*
// bridges that App.tsx reads on mount, with safe defaults for everything else.
const preloadScript = `(() => {
  const noop = () => {};
  const subscribe = () => noop;
  const empty = async () => [];
  const now = Date.now();
  const projects = [
    { id: "ateam", name: "ateam", githubOwner: "clawnify", githubName: "ateam", repoPath: "/repos/ateam", color: "#81a1c1" },
    { id: "clawnify", name: "clawnify", githubOwner: "clawnify", githubName: "clawnify", repoPath: "/repos/clawnify", color: "#70b489" },
  ];
  const tasks = [
    { id: "t1", projectId: "ateam", name: "Align desktop header and sidebar", branch: "align-desktop-header", column: "running", agentAlive: true, agentId: "claude", lastEventAt: now - 30_000, triage: { bucket: "active", done: false, reason: "Working" } },
    { id: "t2", projectId: "ateam", name: "Lower project switcher below menu bar", branch: "lower-project-switcher", column: "needs_attention", agentAlive: false, agentId: "codex", lastEventAt: now - 420_000, triage: { bucket: "active", done: false, reason: "Needs review" } },
    { id: "t3", projectId: "ateam", name: "Pin TaskWindow 0.2.22 on boxes", branch: "pin-taskwindow", column: "review", agentAlive: false, agentId: "claude", prNumber: 646, lastEventAt: now - 1_800_000, triage: { bucket: "active", done: false, reason: "PR ready" } },
    { id: "t4", projectId: "clawnify", name: "Dashboard layout audit", branch: "dashboard-layout-audit", column: "review", agentAlive: false, agentId: "claude", lastEventAt: now - 3_600_000, triage: { bucket: "active", done: false, reason: "Review" } },
  ];
  const loops = [
    { id: "l1", projectId: "ateam", title: "Nightly CI triage", cron: "0 7 * * *", runs: 12, enabled: true, taskId: null },
  ];
  const fallbackProxy = (target) => new Proxy(target, {
    get(obj, prop) {
      if (prop in obj) return obj[prop];
      if (typeof prop === "string" && prop.startsWith("on")) return subscribe;
      return async () => null;
    },
  });
  window.ateamTheme = {
    saved: () => ${JSON.stringify(theme)},
    set: async () => {},
    firstRun: async () => false,
    onChange: subscribe,
  };
  document.documentElement.dataset.theme = ${JSON.stringify(theme)};
  window.ateamPins = { read: async () => ({ tasks: [], grids: {} }), onChange: subscribe };
  window.ateamHost = fallbackProxy({
    origins: async () => ({}),
    connected: async () => [],
    list: empty,
    failures: async () => ({}),
    canUpdateBoxes: async () => false,
    appRelease: async () => "0.1.100",
    boxGithub: empty,
    macBrowserSessions: empty,
    crossBoxStatus: async () => ({ enabled: false, links: [] }),
    macLinkStatus: async () => ({ enabled: false }),
    onConnectionsChanged: subscribe,
    onGithubChanged: subscribe,
    onConnectProgress: subscribe,
    onMacBrowserSessions: subscribe,
  });
  window.ateamLead = fallbackProxy({
    home: async () => ({ box: null, connected: true, canReact: true, canCall: true }),
    snapshot: async () => ({ items: [], busy: false }),
    onHome: subscribe,
    onEvent: subscribe,
  });
  window.ateam = {
    window: { boundProjectId: () => null, openProject: noop },
    projects: fallbackProxy({
      list: async () => projects,
      issues: async () => ({ issues: [], syncedAt: null, error: null }),
      remoteUrl: async () => null,
    }),
    tasks: fallbackProxy({
      list: async (id) => tasks.filter((t) => t.projectId === id),
      listArchived: empty,
      pages: empty,
      markRead: async () => {},
      onOpenTask: subscribe,
    }),
    loops: fallbackProxy({ list: async (id) => (id ? loops.filter((l) => l.projectId === id) : loops), onUpdated: subscribe }),
    agents: fallbackProxy({ list: async () => [{ id: "claude", name: "Claude Code", installed: true }], effort: async () => null }),
    pty: fallbackProxy({ listForTask: empty, listRestorable: empty, onExit: subscribe, onData: subscribe, write: noop, resize: noop }),
    events: fallbackProxy({ onTaskUpdated: subscribe, onTaskRemoved: subscribe, onProjectUpdated: subscribe }),
    git: fallbackProxy({ diff: async () => ({ files: [], additions: 0, deletions: 0 }), status: async () => ({}) }),
    settings: fallbackProxy({ get: async () => ({ settings: { client: { pinnedSkills: [] }, engine: { loopsPaused: false } } }) }),
    skills: fallbackProxy({ list: empty }),
    browser: fallbackProxy({ view: async () => ({ url: "about:blank" }) }),
    utils: fallbackProxy({}),
  };
})();`;

const MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".wasm": "application/wasm",
	".svg": "image/svg+xml",
	".png": "image/png",
};

const rawHtml = await readFile(indexPath, "utf8");
const patchedHtml = rawHtml.replace("<head>", `<head><script>${preloadScript}</script>`);

const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	async fetch(req) {
		const url = new URL(req.url);
		if (url.pathname === "/" || url.pathname === "/index.html") {
			return new Response(patchedHtml, { headers: { "content-type": MIME[".html"] } });
		}
		const filePath = resolve(rendererDir, url.pathname.replace(/^\/+/, ""));
		if (!filePath.startsWith(rendererDir) || !existsSync(filePath)) {
			return new Response("Not found", { status: 404 });
		}
		return new Response(Bun.file(filePath), {
			headers: { "content-type": MIME[extname(filePath)] ?? "application/octet-stream" },
		});
	},
});

const userDataDir = await mkdtemp(join(tmpdir(), "ateam-shot-"));
const chrome = Bun.spawn(
	[
		chromeBin,
		"--headless=new",
		"--no-sandbox",
		"--disable-gpu",
		"--disable-dev-shm-usage",
		"--remote-debugging-port=0",
		`--user-data-dir=${userDataDir}`,
		`--window-size=${width},${height}`,
		"about:blank",
	],
	{ stdout: "pipe", stderr: "pipe" },
);

async function readDevToolsUrl(stream: ReadableStream<Uint8Array>): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buf = "";
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), 10_000);
	});
	try {
		for (;;) {
			const result = await Promise.race([reader.read(), timeout]);
			if (result === "timeout" || result.done) break;
			buf += decoder.decode(result.value, { stream: true });
			const match = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
			if (match) return match[1];
		}
		throw new Error(`Chrome did not print DevTools URL within 10s. Stderr:\n${buf}`);
	} finally {
		if (timer) clearTimeout(timer);
		reader.releaseLock();
	}
}

class CdpClient {
	private ws: WebSocket;
	private nextId = 1;
	private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

	constructor(url: string) {
		this.ws = new WebSocket(url);
		this.ws.onmessage = (ev) => {
			const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message: string } };
			if (msg.id && this.pending.has(msg.id)) {
				const { resolve, reject } = this.pending.get(msg.id)!;
				this.pending.delete(msg.id);
				if (msg.error) reject(new Error(msg.error.message));
				else resolve(msg.result);
			}
		};
	}

	async open() {
		if (this.ws.readyState === WebSocket.OPEN) return;
		await new Promise<void>((res, rej) => {
			this.ws.onopen = () => res();
			this.ws.onerror = () => rej(new Error("CDP WebSocket error"));
		});
	}

	send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
			this.ws.send(JSON.stringify({ id, method, params }));
		});
	}

	close() {
		this.ws.close();
	}
}

try {
	const browserWsUrl = await readDevToolsUrl(chrome.stderr);
	const httpPort = new URL(browserWsUrl).port;
	const targets = (await fetch(`http://127.0.0.1:${httpPort}/json/list`).then((r) => r.json())) as Array<{
		type: string;
		webSocketDebuggerUrl?: string;
	}>;
	const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
	if (!pageTarget?.webSocketDebuggerUrl) throw new Error("No page target found");

	const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
	await cdp.open();
	try {
		await cdp.send("Page.enable");
		await cdp.send("Runtime.enable");
		await cdp.send("Emulation.setDeviceMetricsOverride", {
			width,
			height,
			deviceScaleFactor: 2,
			mobile: false,
		});
		await cdp.send("Page.navigate", { url: `http://127.0.0.1:${server.port}/` });

		// Wait until the sidebar and project switcher mount.
		const deadline = Date.now() + 10_000;
		let ready = false;
		while (Date.now() < deadline) {
			const res = await cdp.send<{ result?: { value?: boolean } }>("Runtime.evaluate", {
				expression: `Boolean(document.querySelector(".project-switcher") && document.querySelector(".topbar"))`,
				returnByValue: true,
			});
			if (res.result?.value) {
				ready = true;
				break;
			}
			await Bun.sleep(100);
		}
		if (!ready) throw new Error("Timed out waiting for renderer to mount");

		const viewSelector = view === "loops" ? ".loops" : view === "lead" ? ".lead-head" : ".board";
		if (view !== "lead") {
			const tabLabel = view === "loops" ? "Loops" : "Board";
			await cdp.send("Runtime.evaluate", {
				expression: `(() => { const el = [...document.querySelectorAll(".tab")].find((t) => t.textContent?.trim() === ${JSON.stringify(tabLabel)}); el?.click(); })()`,
			});
		}

		// Verify the requested view actually rendered before saving the PNG.
		const viewDeadline = Date.now() + 5_000;
		let viewReady = false;
		while (Date.now() < viewDeadline) {
			const res = await cdp.send<{ result?: { value?: boolean } }>("Runtime.evaluate", {
				expression: `Boolean(document.querySelector(${JSON.stringify(viewSelector)}))`,
				returnByValue: true,
			});
			if (res.result?.value) {
				viewReady = true;
				break;
			}
			await Bun.sleep(100);
		}
		if (!viewReady) throw new Error(`Timed out waiting for view "${view}" (${viewSelector}) to render`);
		await Bun.sleep(150);

		const shot = await cdp.send<{ data: string }>("Page.captureScreenshot", { format: "png" });
		await writeFile(outPath, Buffer.from(shot.data, "base64"));
		console.log(`Saved screenshot: ${outPath}`);

		if (measurePath) {
			const measureCode = await readFile(resolve(measurePath), "utf8");
			const measured = await cdp.send<{ result?: { value?: string }; exceptionDetails?: { text: string } }>(
				"Runtime.evaluate",
				{ expression: measureCode, returnByValue: true },
			);
			if (measured.exceptionDetails) {
				throw new Error(`measure.js failed: ${measured.exceptionDetails.text}`);
			}
			console.log("MEASURE_JSON_START");
			console.log(measured.result?.value ?? "");
			console.log("MEASURE_JSON_END");
		}
	} finally {
		cdp.close();
	}
} finally {
	chrome.kill();
	server.stop(true);
	await rm(userDataDir, { recursive: true, force: true });
}
