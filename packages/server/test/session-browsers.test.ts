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
			new SharedBrowserHost(() => ({ url: new URL("/mcp", daemon.url).href, token: "fixture" })),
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
		actionStatus = 403;
		expect((await action("tabs_list")).body).toContain("pairing");
		expect(state()).toBe("setup");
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
