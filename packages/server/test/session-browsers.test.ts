import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { repo } from "@ateam/db";
import { createTestDb } from "../../db/test/helpers/test-db";
import { toSessionDTO } from "../src/services";
import { SessionBrowsers } from "../src/session-browsers";
import { SharedBrowserHost } from "../src/shared-browser";

test("session waits, can use its own browser and can retry the preferred host without replay", async () => {
	const db = createTestDb();
	const project = repo.upsertProject(db, {
		repoPath: "/tmp/example",
		name: "Example",
		defaultBranch: "main",
	});
	assert(project);
	const task = repo.createTask(db, {
		projectId: project.id,
		name: "Example",
		slug: "example",
		branch: "example",
		baseBranch: "main",
		worktreePath: "/tmp/example",
	});
	const host = "mac:" + randomUUID();
	repo.updateTask(db, task.id, { browserHost: host });
	const terminal = randomUUID();
	const sibling = randomUUID();
	for (const terminalId of [terminal, sibling])
		repo.createSession(db, { taskId: task.id, terminalId, cwd: "/tmp/example", agentId: "codex" });
	const session = (id = terminal) => {
		const row = repo.getSessionByTerminal(db, id);
		assert(row);
		return row;
	};
	const state = (id = terminal) => toSessionDTO(session(id)).browserRoute;
	let online = false;
	let ready = false;
	// Without a browser on the box there is nothing to fall back to.
	let ownInstalled = false;
	let delayedCatalog: Promise<void> | undefined;
	let actionStatus = 200;
	const preferredCalls: string[] = [];
	const localCalls: string[] = [];
	const daemon = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			if (new URL(req.url).pathname === "/health")
				return Response.json({ extensionConnected: true });
			expect(req.headers.get("authorization")).toBe("Bearer fixture");
			const msg = await req.json();
			localCalls.push(msg.params?.name ?? msg.method);
			if (msg.method === "tools/call") expect(msg.params.arguments.sessionToken).toBe(session().id);
			return Response.json({ jsonrpc: "2.0", id: msg.id, result: {} });
		},
	});
	try {
		const browsers = new SessionBrowsers(
			db,
			{
				defaultHost: () => host,
				access: () => undefined,
				request: async (target, service, body, who) => {
					expect(target).toBe(host);
					expect(service).toBe("taskwindow");
					expect(who?.taskId).toBe(task.id);
					const msg = JSON.parse(body);
					preferredCalls.push(msg.params?.name ?? msg.method);
					if (msg.method === "tools/list" && delayedCatalog) {
						await delayedCatalog;
						return {
							status: 200,
							body: JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } }),
						};
					}
					if (msg.method === "tools/call" && actionStatus !== 200)
						return { status: actionStatus, body: "" };
					if (!online) throw new Error("The Mac browser is offline.");
					return {
						status: 200,
						body: JSON.stringify({
							jsonrpc: "2.0",
							id: msg.id,
							result:
								ready && msg.params?._meta?.["ateam/browser-ready"]
									? { _meta: { "ateam/browser-ready": true } }
									: {},
						}),
					};
				},
			},
			new SharedBrowserHost(() =>
				ownInstalled ? { url: new URL("/mcp", daemon.url).href, token: "fixture" } : undefined,
			),
			() => {},
		);
		const action = (name: string, id = terminal) =>
			browsers.call(
				id,
				"taskwindow",
				JSON.stringify({ jsonrpc: "2.0", id: 42, method: "tools/call", params: { name } }),
				new AbortController().signal,
			);
		const discover = (method: string) =>
			browsers.call(
				terminal,
				"taskwindow",
				JSON.stringify({
					jsonrpc: "2.0",
					id: 8,
					method,
					params: { protocolVersion: "2025-03-26" },
				}),
				new AbortController().signal,
			);
		expect(JSON.parse((await discover("initialize")).body).result.protocolVersion).toBe(
			"2025-03-26",
		);
		expect(
			JSON.parse((await discover("tools/list")).body).result.tools.map(
				(tool: { name: string }) => tool.name,
			),
		).toContain("navigate");
		expect(state()).toBeUndefined();
		expect(localCalls).toEqual([]);
		online = true;
		await action("tabs_list");
		expect(state()).toBeUndefined();
		online = false;
		preferredCalls.length = 0;
		expect((await action("computer")).body).toContain("Wait and retry");
		expect(state()).toBe("unavailable");
		expect(localCalls).toEqual([]);
		await expect(browsers.select("other-task", terminal, "own")).rejects.toThrow("Invalid");
		await expect(browsers.select(task.id, terminal, "preferred")).rejects.toThrow("unavailable");
		ownInstalled = true;
		await browsers.select(task.id, terminal, "own");
		expect(localCalls).toEqual(["ping"]);
		expect(state()).toBe("own");
		expect(state(sibling)).toBeUndefined();
		expect((await action("computer")).body).toContain("tabs_list");
		await action("tabs_list");
		await action("read_page");
		await expect(browsers.select(task.id, terminal, "preferred")).rejects.toThrow("unavailable");
		expect(state()).toBe("own");
		online = true;
		await action("read_page");
		await action("tabs_list", sibling);
		await expect(browsers.select(task.id, terminal, "preferred")).rejects.toThrow("Update Ateam");
		expect(state()).toBe("own");
		ready = true;
		await browsers.select(task.id, terminal, "preferred");
		expect(state()).toBe("preferred");
		expect((await action("computer")).body).toContain("tabs_list");
		await action("tabs_list");
		expect(state()).toBeUndefined();
		expect(preferredCalls).toEqual([
			"computer",
			"ping",
			"ping",
			"tabs_list",
			"ping",
			"ping",
			"tabs_list",
		]);
		expect(localCalls).toEqual(["ping", "tabs_list", "read_page", "read_page"]);
		expect(repo.getTask(db, task.id)?.browserHost).toBe(host);
		preferredCalls.length = 0;
		let releaseCatalog!: () => void;
		delayedCatalog = new Promise<void>((resolve) => {
			releaseCatalog = resolve;
		});
		const catalogs = await Promise.all(
			Array.from({ length: 100 }, (_, id) =>
				browsers.call(
					id % 2 ? terminal : sibling,
					"taskwindow",
					JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list" }),
					new AbortController().signal,
				),
			),
		);
		releaseCatalog();
		expect(preferredCalls).toEqual(["tools/list"]);
		expect(
			catalogs.every(
				(reply, id) =>
					JSON.parse(reply.body).id === id && JSON.parse(reply.body).result.tools.length > 0,
			),
		).toBe(true);
		expect(state()).toBeUndefined();
		expect(state(sibling)).toBeUndefined();
		ownInstalled = false;
		actionStatus = 403;
		expect((await action("tabs_list")).body).toContain("pairing");
		expect(state()).toBe("setup");
		ownInstalled = true;
		// An agent that quit leaves its pane open as a shell: `stopped` on a live PTY.
		repo.updateSession(db, session().id, { status: "stopped" });
		await expect(browsers.select(task.id, terminal, "own")).rejects.toThrow("no longer active");
		repo.updateSession(db, session().id, { status: "idle" });
		repo.updateSession(db, session().id, { exitedAt: Date.now() });
		await expect(browsers.select(task.id, terminal, "own")).rejects.toThrow("no longer active");
	} finally {
		daemon.stop(true);
	}
});

test("a call the agent gave up on stops holding the session, though the host never answers", async () => {
	const db = createTestDb();
	const project = repo.upsertProject(db, {
		repoPath: "/tmp/example",
		name: "Example",
		defaultBranch: "main",
	});
	assert(project);
	const task = repo.createTask(db, {
		projectId: project.id,
		name: "Example",
		slug: "example",
		branch: "example",
		baseBranch: "main",
		worktreePath: "/tmp/example",
	});
	const host = `mac:${randomUUID()}`;
	repo.updateTask(db, task.id, { browserHost: host });
	const terminal = randomUUID();
	repo.createSession(db, {
		taskId: task.id,
		terminalId: terminal,
		cwd: "/tmp/example",
		agentId: "claude",
	});
	const daemon = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async (req) => {
			if (new URL(req.url).pathname === "/health")
				return Response.json({ extensionConnected: true });
			const msg = await req.json();
			return Response.json({ jsonrpc: "2.0", id: msg.id, result: {} });
		},
	});
	try {
		// A Mac asleep with its connection still open: the call waits out BROWSER_TIMEOUT.
		const browsers = new SessionBrowsers(
			db,
			{ defaultHost: () => host, access: () => undefined, request: () => new Promise(() => {}) },
			new SharedBrowserHost(() => ({ url: new URL("/mcp", daemon.url).href, token: "fixture" })),
			() => {},
		);
		const agent = new AbortController();
		const call = browsers.call(
			terminal,
			"taskwindow",
			JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "tabs_create" },
			}),
			agent.signal,
		);
		// While the agent waits, its action must not land across a switch.
		await expect(browsers.select(task.id, terminal, "own")).rejects.toThrow("still in progress");
		// Its MCP request times out (Claude Code gives up after 60 s).
		agent.abort();
		await expect(call).rejects.toThrow();
		await browsers.select(task.id, terminal, "own");
		const row = repo.getSessionByTerminal(db, terminal);
		assert(row);
		expect(toSessionDTO(row).browserRoute).toBe("own");
	} finally {
		daemon.stop(true);
	}
});

/** One agent session whose task prefers the Mac's Chrome, on a box with its own. */
function fallbackFixture() {
	const db = createTestDb();
	const project = repo.upsertProject(db, {
		repoPath: "/tmp/example",
		name: "Example",
		defaultBranch: "main",
	});
	assert(project);
	const task = repo.createTask(db, {
		projectId: project.id,
		name: "Example",
		slug: "example",
		branch: "example",
		baseBranch: "main",
		worktreePath: "/tmp/example",
	});
	const host = `mac:${randomUUID()}`;
	repo.updateTask(db, task.id, { browserHost: host });
	const terminalId = randomUUID();
	repo.createSession(db, { taskId: task.id, terminalId, cwd: "/tmp/example", agentId: "claude" });
	/** What the Mac does with an action: null answers it, a string is why it can't. */
	const mac = {
		down: null as string | null,
		ready: true,
		calls: [] as string[],
		/** Holds its readiness check, as a Mac that is slow to answer does. */
		hang: undefined as Promise<void> | undefined,
	};
	const own = {
		up: true,
		calls: [] as string[],
		hang: undefined as Promise<void> | undefined,
		refuse: false,
	};
	const daemon = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			if (new URL(req.url).pathname === "/health")
				return Response.json({ extensionConnected: true });
			const msg = await req.json();
			const name = msg.params?.name ?? msg.method;
			own.calls.push(name);
			if (name === "navigate") await own.hang;
			return Response.json({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					...(own.refuse && { isError: true }),
					content: [{ type: "text", text: `own ${name}` }],
				},
			});
		},
	});
	const browsers = new SessionBrowsers(
		db,
		{
			defaultHost: () => host,
			access: () => undefined,
			request: async (_host, _service, body) => {
				const msg = JSON.parse(body);
				const name = msg.params?.name ?? msg.method;
				mac.calls.push(name);
				if (name === "ping") await mac.hang;
				if (name === "ping" ? !mac.ready : mac.down)
					throw new Error(mac.down ?? "The Mac browser is offline.");
				return {
					status: 200,
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: msg.id,
						result:
							name === "ping"
								? { _meta: { "ateam/browser-ready": true } }
								: { content: [{ type: "text", text: `mac ${name}` }] },
					}),
				};
			},
		},
		new SharedBrowserHost(() =>
			own.up ? { url: new URL("/mcp", daemon.url).href, token: "fixture" } : undefined,
		),
		() => {},
	);
	return {
		mac,
		own,
		select: (target: "own" | "preferred") => browsers.select(task.id, terminalId, target),
		/** An action's answer, as the text the agent reads. */
		async act(name: string, signal = new AbortController().signal) {
			const reply = await browsers.call(
				terminalId,
				"taskwindow",
				JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name } }),
				signal,
			);
			const { id, result } = JSON.parse(reply.body);
			expect(id).toBe(7);
			return {
				isError: !!result.isError,
				text: result.content.map((part: { text: string }) => part.text).join("\n"),
			};
		},
		state() {
			const row = repo.getSessionByTerminal(db, terminalId);
			assert(row);
			const { browserRoute, browserFallback } = toSessionDTO(row);
			return browserFallback ? `${browserRoute}, fallback` : browserRoute;
		},
		offline(reason = "The Mac browser is offline. Open Ateam on the Mac.") {
			mac.down = reason;
			mac.ready = false;
		},
		online() {
			mac.down = null;
			mac.ready = true;
		},
		stop: () => daemon.stop(true),
	};
}

test("an agent opening a tab while the Mac is away gets one in the box's own browser", async () => {
	const f = fallbackFixture();
	try {
		f.offline();
		const opened = await f.act("tabs_create");
		expect(opened.isError).toBe(false);
		expect(opened.text).toContain("own tabs_create");
		expect(opened.text).toContain("box’s own browser");
		expect(opened.text).toContain("Open Ateam on the Mac");
		expect(f.state()).toBe("own, fallback");
		// Its tab is known, so it works on without being told again.
		expect((await f.act("computer")).text).toBe("own computer");
		expect(f.state()).toBe("own, fallback");
		// A Mac still away costs a new tab one readiness check, no action.
		f.mac.calls.length = 0;
		expect((await f.act("tabs_create")).text).toBe("own tabs_create");
		expect(f.mac.calls).toEqual(["ping"]);
	} finally {
		f.stop();
	}
});

test("the agent hears of the move even when its first call there is refused", async () => {
	const f = fallbackFixture();
	try {
		f.offline();
		f.own.refuse = true;
		const refused = await f.act("tabs_create");
		expect(refused.isError).toBe(true);
		expect(refused.text).toContain("own tabs_create");
		expect(refused.text).toContain("box’s own browser");
		// It has no tab there yet.
		expect((await f.act("computer")).text).toContain("tabs_create");
		expect(f.own.calls).toEqual(["ping", "tabs_create"]);
	} finally {
		f.stop();
	}
});

test("a click the Mac lost is never repeated in the box's browser", async () => {
	const f = fallbackFixture();
	try {
		await f.act("tabs_create");
		f.offline("Connection closed");
		const click = await f.act("computer");
		expect(click.isError).toBe(true);
		expect(click.text).toContain("not repeated");
		expect(f.own.calls).toEqual(["ping"]);
		expect(f.state()).toBe("own, fallback");
		// The agent's next click still names the Mac's tab.
		expect((await f.act("computer")).text).toContain("tabs_list");
		expect(f.own.calls).toEqual(["ping"]);
		expect((await f.act("tabs_list")).text).toBe("own tabs_list");
		expect((await f.act("computer")).text).toBe("own computer");
	} finally {
		f.stop();
	}
});

test("a session that fell back returns to the Mac at its next new tab, not under an open page", async () => {
	const f = fallbackFixture();
	try {
		f.offline();
		await f.act("tabs_create");
		f.online();
		f.mac.calls.length = 0;
		await f.act("computer");
		await f.act("tabs_list");
		expect(f.mac.calls).toEqual([]);
		// Another action is still running on the box's browser: stay with it.
		let finish!: () => void;
		f.own.hang = new Promise((resolve) => {
			finish = resolve;
		});
		const slow = f.act("navigate");
		expect((await f.act("tabs_create")).text).toBe("own tabs_create");
		finish();
		await slow;
		const back = await f.act("tabs_create");
		expect(back.text).toContain("mac tabs_create");
		expect(back.text).toContain("available again");
		expect(f.state()).toBeUndefined();
		expect((await f.act("computer")).text).toBe("mac computer");
	} finally {
		f.stop();
	}
});

test("a hiccup on a Mac that still answers leaves the agent there; a second one moves it", async () => {
	const f = fallbackFixture();
	try {
		await f.act("tabs_create");
		f.mac.down = "The TaskWindow extension disconnected.";
		expect((await f.act("computer")).text).toContain("Wait and retry");
		expect(f.state()).toBe("unavailable");
		f.online();
		expect((await f.act("tabs_list")).text).toBe("mac tabs_list");
		expect(f.state()).toBeUndefined();
		expect(f.own.calls).toEqual(["ping"]);
		f.mac.down = "The TaskWindow extension disconnected.";
		await f.act("computer");
		expect((await f.act("tabs_list")).text).toContain("own tabs_list");
		expect(f.state()).toBe("own, fallback");
	} finally {
		f.stop();
	}
});

test("a Mac that answers but can't act leaves the agent in the box's browser after one try", async () => {
	const f = fallbackFixture();
	try {
		f.offline();
		await f.act("tabs_create");
		f.mac.ready = true;
		f.mac.calls.length = 0;
		const opened = await f.act("tabs_create");
		expect(opened.text).toContain("own tabs_create");
		expect(opened.text).not.toContain("available again");
		expect(f.mac.calls).toEqual(["ping", "tabs_create"]);
		expect(f.state()).toBe("own, fallback");
		// It never left the box's browser, so its tabs there are as they were.
		expect(opened.text).toContain("stays on the box’s own browser");
		expect(opened.text).not.toContain("Tabs from before");
		f.own.refuse = true;
		await f.act("tabs_create");
		f.own.refuse = false;
		expect((await f.act("computer")).text).toBe("own computer");
	} finally {
		f.stop();
	}
});

test("a failed return gives a session no tabs it never had on the box", async () => {
	for (const reason of [
		"The TaskWindow extension disconnected.",
		"Mac browser permission was declined or ended.",
	]) {
		const f = fallbackFixture();
		try {
			f.offline();
			await f.act("computer");
			f.mac.ready = true;
			f.mac.down = reason;
			f.own.refuse = true;
			expect((await f.act("tabs_create")).isError).toBe(true);
			f.own.refuse = false;
			// Its click still names the Mac's tab.
			expect((await f.act("computer")).text).toContain("tabs_create");
			expect(f.own.calls).not.toContain("computer");
		} finally {
			f.stop();
		}
	}
});

test("a call the agent gave up on during a readiness check moves nothing", async () => {
	const f = fallbackFixture();
	let answer!: () => void;
	const slowMac = () => {
		f.mac.hang = new Promise((resolve) => {
			answer = resolve;
		});
	};
	const giveUp = async (name: string) => {
		const agent = new AbortController();
		const call = f.act(name, agent.signal);
		while (f.mac.calls.at(-1) !== "ping") await Bun.sleep(1);
		agent.abort();
		await expect(call).rejects.toThrow();
	};
	try {
		// On the Mac: its action failed, and the check that would move it is under way.
		await f.act("tabs_create");
		f.offline();
		slowMac();
		await giveUp("computer");
		expect(f.state()).toBeUndefined();
		answer();
		await f.act("tabs_create");
		expect(f.state()).toBe("own, fallback");
		// On the box: the Mac is back, but the agent no longer waits for the new tab.
		f.online();
		slowMac();
		await giveUp("tabs_create");
		// Nothing holds the session while the Mac still thinks about it.
		await f.select("own");
		answer();
		await Bun.sleep(5);
		expect(f.state()).toBe("own");
	} finally {
		f.stop();
	}
});

test("a declined Mac and a picked Own both hold after the Mac is free again", async () => {
	const f = fallbackFixture();
	try {
		f.mac.down = "Mac browser permission was declined or ended.";
		expect((await f.act("tabs_create")).text).toContain("own tabs_create");
		expect(f.state()).toBe("own");
		f.online();
		expect((await f.act("tabs_create")).text).toBe("own tabs_create");
		await f.select("preferred");
		expect((await f.act("tabs_create")).text).toBe("mac tabs_create");
		await f.select("own");
		f.mac.calls.length = 0;
		expect((await f.act("tabs_create")).text).toBe("own tabs_create");
		expect(f.mac.calls).toEqual([]);
	} finally {
		f.stop();
	}
});

test("with neither browser the session says so, and tries the Mac first again", async () => {
	const f = fallbackFixture();
	try {
		f.offline();
		await f.act("tabs_create");
		f.own.up = false;
		expect((await f.act("computer")).isError).toBe(true);
		expect(f.state()).toBe("unavailable");
		expect((await f.act("tabs_create")).text).toContain("Preferred browser unavailable");
		f.online();
		expect((await f.act("tabs_create")).text).toBe("mac tabs_create");
		expect(f.state()).toBeUndefined();
	} finally {
		f.stop();
	}
});
