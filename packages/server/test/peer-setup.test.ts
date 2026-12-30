import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	buildAgentEnv,
	codexBoardMcpArgs,
	codexHookArgs,
	customOpenCodeTuiConfig,
	ensureBoardMcpConfig,
	ensureClaudeHooks,
	ensureNotifyScript,
	ensurePeerSecret,
	INBOX_HOOK_TIMEOUT_S,
	opencodeConfigContent,
	peerToken,
	removeAteamCodexHooks,
	verifyPeerToken,
} from "../src/agent-setup";

/**
 * The shipped listener scripts and per-launch config: the REAL inbox.sh
 * Claude's asyncRewake hook runs, against a stub `/inbox/wait`, so these are
 * assertions about the file on disk, not a reimplementation of it.
 */

let dir: string;
let notifyPath: string;
let server: ReturnType<typeof Bun.serve>;
/** Status codes the stub answers in order; the last one repeats. */
let answers: { status: number; body?: string }[] = [];
let seen: { terminalId: string | null; token: string | null }[] = [];

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "ateam-peer-"));
	// A `.git` at its top is what makes the folder a worktree to a launch.
	await mkdir(join(dir, ".git"));
	notifyPath = await ensureNotifyScript(dir);
	server = Bun.serve({
		port: 0,
		fetch(req) {
			const url = new URL(req.url);
			seen.push({
				terminalId: url.searchParams.get("terminalId"),
				token: req.headers.get("x-ateam-terminal-token"),
			});
			const a = answers.length > 1 ? answers.shift() : answers[0];
			return new Response(a?.body ?? null, { status: a?.status ?? 410 });
		},
	});
});

afterAll(async () => {
	server.stop(true);
	await rm(dir, { recursive: true, force: true });
});

async function runInbox(env: Record<string, string> = {}) {
	seen = [];
	const proc = Bun.spawn(["sh", join(dir, "hooks", "inbox.sh")], {
		env: {
			...process.env,
			ATEAM_HOOK_PORT: String(server.port),
			ATEAM_TERMINAL_ID: "term-1",
			ATEAM_TERMINAL_TOKEN: "tok",
			...env,
		},
		stdin: new TextEncoder().encode('{"hook_event_name":"Stop"}'),
		stdout: "pipe",
		stderr: "pipe",
	});
	const code = await proc.exited;
	return { code, stderr: await new Response(proc.stderr).text() };
}

describe("Ateam's Claude mod", () => {
	test("is written beside the hooks, a plugin whose module submits as the user", async () => {
		const mod = join(dir, "hooks", "claude-mod");
		const manifest = JSON.parse(await readFile(join(mod, ".claude-plugin", "plugin.json"), "utf8"));
		expect(manifest.name).toBe("ateam-inbox");
		const hooks = JSON.parse(await readFile(join(mod, "hooks", "hooks.json"), "utf8"));
		expect(hooks.modules).toEqual(["./register.js"]);
		const module = await readFile(join(mod, "hooks", "register.js"), "utf8");
		expect(module).toContain("asUser: true");
		expect(module).toContain("/inbox/user");
	});

	/** The shipped module, run against a stand-in `$`: `batches` waiting in the
	 *  inbox (d1, d2, ...), whose submits settle when the test says so. */
	async function runMod({
		batches = 1,
		abort,
	}: {
		batches?: number;
		abort?: (args: { turnId: string }) => Promise<void>;
	} = {}) {
		const file = join(dir, "hooks", "claude-mod", "hooks", "register.js");
		// A copy per run: the module keeps its state for as long as it is loaded.
		const copy = join(dir, `mod-${crypto.randomUUID()}.mjs`);
		await writeFile(copy, await readFile(file, "utf8"));
		// biome-ignore lint/suspicious/noExplicitAny: Claude Code's hook signatures.
		const hooks: Record<string, (...args: any[]) => any> = {};
		// biome-ignore lint/suspicious/noExplicitAny: as above.
		(await import(copy)).register((name: string, hook: any) => {
			hooks[name] = hook;
		});
		const aborted: string[] = [];
		const acks: string[] = [];
		const submits: { resolve: (r: { drop?: string }) => void; reject: (e: Error) => void }[] = [];
		let handed = 0;
		const $ = {
			env: { get: async () => "1" },
			clock: { after: (_ms: number, next: () => void) => void setTimeout(next, 0) },
			http: {
				fetch: async (url: string) => {
					if (url.includes("/ack?")) {
						acks.push(url);
						return { status: 204 };
					}
					if (handed === batches) return new Promise(() => {});
					handed++;
					return { status: 200, text: JSON.stringify({ deliveryId: `d${handed}`, text: "yes" }) };
				},
			},
			prompt: {
				submit: () =>
					new Promise((resolve, reject) => {
						submits.push({ resolve, reject });
					}),
			},
			turn: {
				abort:
					abort ??
					(async ({ turnId }: { turnId: string }) => {
						aborted.push(turnId);
					}),
			},
		};
		/** One request to the model, returning what reached Claude Code. */
		const step = async (e: { turnId: string; index: number; agentId?: string }) => {
			const hook = hooks["turn.step"];
			if (!hook) throw new Error("no turn.step hook");
			const chunks: string[] = [];
			const next = async function* () {
				yield "reply";
			};
			for await (const c of hook($, e, next)) chunks.push(c);
			return chunks;
		};
		const tick = () => new Promise((r) => setTimeout(r, 5));
		const start = async () => {
			await hooks["session.start"]?.($, {}, async () => {});
			await tick();
		};
		return {
			step,
			start,
			aborted,
			acks,
			settle: async (n: number, r: { drop?: string } | Error) => {
				if (r instanceof Error) submits[n]?.reject(r);
				else submits[n]?.resolve(r);
				await tick();
			},
		};
	}

	test("ends the running turn at its next step for a waiting prompt", async () => {
		const mod = await runMod();
		expect(await mod.step({ turnId: "t1", index: 1 })).toEqual(["reply"]);
		expect(mod.aborted).toEqual([]);

		await mod.start();
		// A subagent's step is not the main turn's.
		await mod.step({ turnId: "sub", index: 3, agentId: "a1" });
		// A first step may be the prompt's own turn, not acked yet: ending it
		// would leave the user's words unanswered.
		await mod.step({ turnId: "t2", index: 0 });
		expect(mod.aborted).toEqual([]);
		await mod.step({ turnId: "t1", index: 2 });
		expect(mod.aborted).toEqual(["t1"]);

		await mod.settle(0, {});
		expect(mod.acks.at(-1)).toContain("entered=1");
		await mod.step({ turnId: "t2", index: 1 });
		expect(mod.aborted).toEqual(["t1"]);
	});

	test("a prompt Claude dropped or refused ends no later turn", async () => {
		for (const outcome of [{ drop: "the session was stopped" }, new Error("refused")]) {
			const mod = await runMod();
			await mod.start();
			await mod.settle(0, outcome);
			expect(mod.acks.at(-1)).toContain("entered=0");
			await mod.step({ turnId: "t1", index: 1 });
			expect(mod.aborted).toEqual([]);
		}
	});

	test("a prompt that never settles ends one turn, not every turn after it", async () => {
		const mod = await runMod();
		await mod.start();
		await mod.step({ turnId: "t1", index: 1 });
		await mod.step({ turnId: "t2", index: 1 });
		await mod.step({ turnId: "t2", index: 2 });
		expect(mod.aborted).toEqual(["t1"]);
	});

	test("two waiting prompts end the turn once, and both are acked", async () => {
		const mod = await runMod({ batches: 2 });
		await mod.start();
		await mod.step({ turnId: "t1", index: 1 });
		await mod.settle(0, {});
		await mod.settle(1, {});
		await mod.step({ turnId: "t2", index: 1 });
		expect(mod.aborted).toEqual(["t1"]);
		expect(mod.acks.map((u) => /deliveryId=(\w+)&entered=(\d)/.exec(u)?.slice(1))).toEqual([
			["d1", "1"],
			["d2", "1"],
		]);
	});

	test("the turn goes on when Claude refuses to end it, and the next step tries again", async () => {
		const tried: string[] = [];
		const mod = await runMod({
			abort: async ({ turnId }) => {
				tried.push(turnId);
				if (tried.length === 1) throw new Error("not the running turn");
			},
		});
		await mod.start();
		expect(await mod.step({ turnId: "t1", index: 1 })).toEqual(["reply"]);
		await mod.step({ turnId: "t1", index: 2 });
		await mod.step({ turnId: "t2", index: 1 });
		expect(tried).toEqual(["t1", "t1"]);
	});

	// Every running Claude task watches this folder and reloads the mod on a change.
	test("an unchanged rewrite leaves the files alone", async () => {
		const file = join(dir, "hooks", "claude-mod", "hooks", "register.js");
		const before = (await stat(file)).mtimeMs;
		await new Promise((r) => setTimeout(r, 20));
		await ensureNotifyScript(dir);
		expect((await stat(file)).mtimeMs).toBe(before);
	});
});

describe("inbox.sh (Claude's asyncRewake listener)", () => {
	test("a message wakes the agent: exit 2 with the text on stderr", async () => {
		answers = [{ status: 200, body: "[Ateam] Message from ...\n\nrebase on main" }];
		const r = await runInbox();
		expect(r.code).toBe(2);
		expect(r.stderr).toContain("rebase on main");
		expect(seen[0]).toEqual({ terminalId: "term-1", token: "tok" });
	});

	test("an empty window asks again, then delivers", async () => {
		answers = [{ status: 204 }, { status: 204 }, { status: 200, body: "hi" }];
		const r = await runInbox();
		expect(r.code).toBe(2);
		expect(seen).toHaveLength(3);
	});

	test("replaced, gone or refused ends quietly without waking anything", async () => {
		for (const status of [409, 410, 401]) {
			answers = [{ status }];
			expect((await runInbox()).code).toBe(0);
		}
	});

	test("does nothing outside an Ateam terminal", async () => {
		answers = [{ status: 200, body: "x" }];
		const r = await runInbox({ ATEAM_TERMINAL_TOKEN: "" });
		expect(r.code).toBe(0);
		expect(seen).toHaveLength(0);
	});
});

describe("peer tokens", () => {
	test("the secret persists, owner-only, and tokens verify per terminal", async () => {
		const secret = await ensurePeerSecret(dir);
		expect(await ensurePeerSecret(dir)).toBe(secret);
		expect((await stat(join(dir, "hooks", "peer-secret"))).mode & 0o777).toBe(0o600);
		const t = peerToken(secret, "term-1");
		expect(verifyPeerToken(secret, "term-1", t)).toBe(true);
		expect(verifyPeerToken(secret, "term-2", t)).toBe(false);
		expect(verifyPeerToken(secret, "term-1", "short")).toBe(false);
	});

	test("Claude's MCP config carries the token and is owner-only", async () => {
		const file = await ensureBoardMcpConfig({
			hooksDir: join(dir, "hooks"),
			hookPort: 1234,
			terminalId: "term-1",
			token: "tok",
		});
		const cfg = JSON.parse(await readFile(file, "utf8"));
		expect(cfg.mcpServers.ateam_board.headers).toEqual({
			"x-ateam-terminal-id": "term-1",
			"x-ateam-terminal-token": "tok",
		});
		expect((await stat(file)).mode & 0o777).toBe(0o600);
	});
});

describe("per-launch agent config", () => {
	test("every agent receives the box browser without writing user-level configuration", async () => {
		const taskwindow = { url: "http://127.0.0.1:9377/mcp", token: "a".repeat(32) };
		const desktop = { url: "http://127.0.0.1:6080/mcp", token: "b".repeat(64) };
		const hooksDir = join(dir, "browser-hooks");
		const file = await ensureBoardMcpConfig({
			hooksDir,
			hookPort: 1234,
			terminalId: "browser",
			taskwindow,
			desktop,
		});
		const claude = JSON.parse(await readFile(file, "utf8"));
		expect(claude.mcpServers.taskwindow.headers.Authorization).toBe(`Bearer ${taskwindow.token}`);
		expect(claude.mcpServers.ateam_board).toBeDefined();
		expect(claude.mcpServers.desktop.headers.Authorization).toBe(`Bearer ${desktop.token}`);
		expect((await stat(file)).mode & 0o777).toBe(0o600);

		const args = codexBoardMcpArgs(1234, desktop, taskwindow);
		const proc = Bun.spawn(["sh", "-c", `printf '%s\\0' ${args}`], { stdout: "pipe" });
		const argv = (await new Response(proc.stdout).text()).split("\0").filter(Boolean);
		expect(await proc.exited).toBe(0);
		const parsed = Bun.TOML.parse(argv.filter((_v, i) => argv[i - 1] === "-c").join("\n")) as {
			mcp_servers: { taskwindow: { url: string; env_http_headers: { Authorization: string } } };
		};
		expect(parsed.mcp_servers.taskwindow.url).toBe(taskwindow.url);
		expect(parsed.mcp_servers.taskwindow.env_http_headers.Authorization).toBe(
			"ATEAM_TASKWINDOW_AUTH",
		);
		expect(args).not.toContain(taskwindow.token);
		expect(args).toContain("mcp_servers.desktop.url");

		const env = buildAgentEnv({
			taskwindow,
			desktop,
			hooksDir,
			hookPort: 1234,
			terminalId: "browser",
			agentId: "opencode",
		});
		expect(env.ATEAM_TASKWINDOW_AUTH).toBe(`Bearer ${taskwindow.token}`);
		const opencode = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}");
		expect(opencode.mcp.taskwindow).toEqual({
			type: "remote",
			url: taskwindow.url,
			headers: { Authorization: "{env:ATEAM_TASKWINDOW_AUTH}" },
		});
		expect(opencode.mcp.ateam_board).toBeDefined();
		expect(codexBoardMcpArgs(1234)).not.toContain("mcp_servers.taskwindow");
	});

	test("Claude gets the inbox listener at SessionStart and Stop, once", async () => {
		const wt = join(dir, "wt");
		await ensureClaudeHooks(wt, notifyPath);
		await ensureClaudeHooks(wt, notifyPath);
		const s = JSON.parse(await readFile(join(wt, ".claude", "settings.local.json"), "utf8"));
		for (const event of ["SessionStart", "Stop"]) {
			const inbox = s.hooks[event]
				.flatMap((e: { hooks: unknown[] }) => e.hooks)
				.filter((h: { command: string }) => h.command.includes("inbox.sh"));
			expect(inbox).toHaveLength(1);
			expect(inbox[0].asyncRewake).toBe(true);
			expect(inbox[0].timeout).toBe(INBOX_HOOK_TIMEOUT_S);
		}
	});

	test("the inbox listener outlives Claude's 600 s hook default, under Bun's timer limit", () => {
		expect(INBOX_HOOK_TIMEOUT_S).toBeGreaterThan(24 * 60 * 60);
		expect(INBOX_HOOK_TIMEOUT_S * 1000).toBeLessThan(2 ** 31 - 1);
	});

	test("a worktree set up before the listener's timeout gains it, still once", async () => {
		const wt = join(dir, "wt-inbox-old");
		const file = join(wt, ".claude", "settings.local.json");
		await mkdir(dirname(file), { recursive: true });
		const inbox = `sh ${JSON.stringify(join(dirname(notifyPath), "inbox.sh"))}`;
		const entry = () => [{ hooks: [{ type: "command", command: inbox, asyncRewake: true }] }];
		await writeFile(file, JSON.stringify({ hooks: { SessionStart: entry(), Stop: entry() } }));
		await ensureClaudeHooks(wt, notifyPath);
		const s = JSON.parse(await readFile(file, "utf8"));
		for (const event of ["SessionStart", "Stop"]) {
			const listeners = s.hooks[event]
				.flatMap((e: { hooks: unknown[] }) => e.hooks)
				.filter((h: { command: string }) => h.command.includes("inbox.sh"));
			expect(listeners).toEqual([
				{ type: "command", command: inbox, asyncRewake: true, timeout: INBOX_HOOK_TIMEOUT_S },
			]);
		}
	});

	test("Claude reports browser tool calls as BrowserUse, once, beside Working", async () => {
		const wt = join(dir, "wt");
		await ensureClaudeHooks(wt, notifyPath);
		await ensureClaudeHooks(wt, notifyPath);
		const s = JSON.parse(await readFile(join(wt, ".claude", "settings.local.json"), "utf8"));
		const pre = s.hooks.PreToolUse as { matcher?: string; hooks: { command: string }[] }[];
		const browser = pre.filter((e) => e.hooks.some((h) => h.command.endsWith(" BrowserUse")));
		expect(browser).toEqual([
			{ matcher: "mcp__(taskwindow|desktop)__.*", hooks: [expect.anything()] },
		]);
		// Every tool call still reports Working, browser calls included.
		expect(
			pre.filter((e) => !e.matcher && e.hooks.some((h) => h.command.endsWith(" Working"))),
		).toHaveLength(1);
	});

	test("a worktree set up before the browser hook gains it", async () => {
		const wt = join(dir, "wt-old");
		const file = join(wt, ".claude", "settings.local.json");
		await mkdir(dirname(file), { recursive: true });
		const old = {
			hooks: {
				PreToolUse: [{ hooks: [{ type: "command", command: `sh "${notifyPath}" Working` }] }],
			},
		};
		await writeFile(file, JSON.stringify(old));
		await ensureClaudeHooks(wt, notifyPath);
		const s = JSON.parse(await readFile(file, "utf8"));
		expect(s.hooks.PreToolUse.map((e: { matcher?: string }) => e.matcher ?? null)).toEqual([
			null,
			"mcp__(taskwindow|desktop)__.*",
		]);
	});

	test("OpenCode's config adds the plugin and server over the user's own", () => {
		const hooksDir = "/Users/x/Library/Application Support/Ateam/hooks";
		const cfg = JSON.parse(
			opencodeConfigContent({
				hookPort: 4321,
				hooksDir,
				existing: JSON.stringify({
					plugin: ["mine"],
					mcp: { other: { type: "local" } },
					model: "m",
				}),
			}),
		);
		expect(cfg.model).toBe("m");
		expect(cfg.mcp.other).toEqual({ type: "local" });
		expect(cfg.mcp.ateam_board.url).toBe("http://127.0.0.1:4321/mcp");
		expect(cfg.mcp.ateam_board.headers["x-ateam-terminal-token"]).toBe(
			"{env:ATEAM_TERMINAL_TOKEN}",
		);
		expect(cfg.plugin[0]).toBe("mine");
		// The space in "Application Support" must survive as a file URL.
		expect(fileURLToPath(cfg.plugin[1])).toBe(join(hooksDir, "opencode-inbox.js"));
	});
});

test("installed desktop control is configured for every task agent without granting viewer takeover", async () => {
	const { buildAgentEnv, codexBoardMcpArgs } = await import("../src/agent-setup");
	const desktop = { url: "http://127.0.0.1:6080/mcp", token: "agent-only-secret" };
	const opts = {
		desktop,
		hooksDir: join(dir, "hooks"),
		hookPort: 1234,
		terminalId: "desktop-test",
	};
	const file = await ensureBoardMcpConfig(opts);
	const claude = JSON.parse(await readFile(file, "utf8"));
	expect(claude.mcpServers.desktop).toEqual({
		type: "http",
		url: desktop.url,
		headers: { Authorization: "Bearer agent-only-secret" },
	});
	const codex = codexBoardMcpArgs(1234, desktop);
	expect(codex).toContain('mcp_servers.desktop.url="http://127.0.0.1:6080/mcp"');
	expect(codex).toContain('"Authorization"="ATEAM_DESKTOP_AUTH"');
	expect(codex).not.toContain(desktop.token);
	const env = buildAgentEnv({ ...opts, agentId: "opencode" });
	expect(env.ATEAM_DESKTOP_AUTH).toBe("Bearer agent-only-secret");
	expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}").mcp.desktop).toEqual({
		type: "remote",
		url: desktop.url,
		headers: { Authorization: "{env:ATEAM_DESKTOP_AUTH}" },
	});
	expect(codexBoardMcpArgs(1234)).not.toContain("mcp_servers.desktop");
});

test("an existing browser-only hook is upgraded in place", async () => {
	const wt = join(dir, "browser-hook-upgrade");
	const file = join(wt, ".claude", "settings.local.json");
	await mkdir(dirname(file), { recursive: true });
	await writeFile(
		file,
		JSON.stringify({
			hooks: {
				PreToolUse: [
					{
						matcher: "mcp__taskwindow__.*",
						hooks: [{ type: "command", command: `sh "${notifyPath}" BrowserUse` }],
					},
				],
			},
		}),
	);
	await ensureClaudeHooks(wt, notifyPath);
	const s = JSON.parse(await readFile(file, "utf8"));
	const browser = s.hooks.PreToolUse.filter((e: { hooks: { command: string }[] }) =>
		e.hooks.some((h) => h.command.endsWith(" BrowserUse")),
	);
	expect(browser).toHaveLength(1);
	expect(browser[0].matcher).toBe("mcp__(taskwindow|desktop)__.*");
});

test("the explicit OpenCode TUI config keeps relative plugins and file references", async () => {
	const file = join(dir, "custom-tui.jsonc");
	await writeFile(
		file,
		'{ // keep settings\n "theme": "{file:theme}", "tui":{"plugin": [["./local.js", {"active":true}]],"attention":{"sounds":{"done":"sounds/done.wav","error":"file:///opt/sounds/error.wav"}}}, }',
	);
	const result = await customOpenCodeTuiConfig(join(dir, "hooks"), file);
	const config = JSON.parse(await readFile(result, "utf8"));
	expect(config.attention.sounds.error).toBe("file:///opt/sounds/error.wav");
	expect(await customOpenCodeTuiConfig(join(dir, "unwritable-missing-parent"), file)).toBe(file);
	expect(config.attention.sounds.done).toBe(join(dir, "sounds/done.wav"));
	expect(config.theme).toBe("{file:" + join(dir, "theme") + "}");
	expect(fileURLToPath(config.plugin[0][0])).toBe(join(dir, "local.js"));
	expect(config.plugin[0][1].active).toBe(true);
	expect(fileURLToPath(config.plugin[1])).toBe(join(dir, "hooks/opencode-tui/inbox.mjs"));
});

test("the TUI checks the visible route before submitting a leased message", async () => {
	const probe = join(dir, "opencode-picker-probe.mjs");
	await writeFile(
		probe,
		`
		import plugin from "./hooks/opencode-tui/inbox.mjs";
		const route = { current: { name: "session", params: { sessionID: "first" } } };
		const delivered = [], receipts = [], requests = [];
		let tick, dispose;
		globalThis.setInterval = fn => { tick = fn; };
		globalThis.fetch = async (url) => {
			if (url.pathname.endsWith("/ack")) {
				receipts.push(url.searchParams.get("entered"));
				return new Response(null, {status:204});
			}
			return new Promise(resolve => requests.push({url, resolve}));
		};
		const lifecycle = { signal: new AbortController().signal, onDispose: fn => { dispose = fn; } };
		await plugin.tui({route, state:{session:{get: id => id === "child" ? {parentID:"first"} : {id}, status:()=>({type:"idle"})}}, lifecycle,
			client:{session:{message: async () => ({response:{status:404}}), promptAsync: async ({sessionID}) => { delivered.push(sessionID); return {}; }}}});
		const reply = (id) => Response.json({deliveryId:id, messageId:"msg_abc", text:"test"});
		if (requests[0].url.searchParams.get("conversationId") !== "first") throw Error("missing initial selection");
		route.current.params.sessionID = "second";
		requests[0].resolve(reply("stale"));
		await new Promise(resolve => setTimeout(resolve, 0));
		route.current.params.sessionID = "child";
		tick();
		if (requests[1].url.searchParams.get("conversationId") || requests[1].url.searchParams.get("state") !== "busy") throw Error("inspected subagent adopted");
		route.current.params.sessionID = "second";
		const pending = tick();
		if (requests[2].url.searchParams.get("conversationId") !== "second") throw Error("picker switch missed");
		requests[2].resolve(reply("current"));
		await pending;
		dispose();
		console.log(JSON.stringify({delivered, receipts}));
	`,
	);
	const child = Bun.spawn([process.execPath, probe], {
		env: {
			...process.env,
			ATEAM_HOOK_PORT: "1",
			ATEAM_TERMINAL_ID: "pane",
			ATEAM_TERMINAL_TOKEN: "test",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	expect(await child.exited).toBe(0);
	expect(JSON.parse(await new Response(child.stdout).text())).toEqual({
		delivered: ["second"],
		receipts: ["0", "1"],
	});
});

test("OpenCode desktop and browser calls send BrowserUse through the shipped plugin", async () => {
	const file = join(dir, "hooks", "opencode-inbox.js");
	const source = await readFile(file, "utf8");
	// Run the real emitted plugin in an isolated process: its inbox exits on 410.
	// The stub records the desktop notification separately from the inbox request.
	const paths: string[] = [];
	const endpoint = Bun.serve({
		port: 0,
		fetch: (req) => {
			paths.push(new URL(req.url).pathname + new URL(req.url).search);
			return new Response(null, { status: 410 });
		},
	});
	try {
		const probe = join(dir, "opencode-desktop-probe.mjs");
		await writeFile(
			probe,
			source +
				'\nconst hooks=await AteamInbox({client:{}}); await hooks["tool.execute.before"]({tool:"desktop_computer"}); await hooks["tool.execute.before"]({tool:"taskwindow_navigate"}); await hooks["tool.execute.before"]({tool:"bash"});',
		);
		const child = Bun.spawn([process.execPath, probe], {
			env: {
				...process.env,
				ATEAM_HOOK_PORT: String(endpoint.port),
				ATEAM_TERMINAL_ID: "desktop-term",
				ATEAM_TERMINAL_TOKEN: "test",
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(await child.exited).toBe(0);
		expect(paths.filter((p) => p.includes("eventType=BrowserUse"))).toEqual([
			"/hook/complete?terminalId=desktop-term&eventType=BrowserUse",
			"/hook/complete?terminalId=desktop-term&eventType=BrowserUse",
		]);
	} finally {
		endpoint.stop(true);
	}
});

// Codex 0.165 loads a worktree's `.codex/hooks.json` only in a folder the user
// trusted, and asks again for every new worktree path; hooks given with `-c`
// are trusted once per machine (agent-setup, codexHookArgs).
describe("Codex hooks on the launch line", () => {
	/** What a real shell hands Codex: the `-c` values, split as `sh` splits them. */
	async function argv(args: string): Promise<string[]> {
		const proc = Bun.spawn(["sh", "-c", `printf '%s\\0' ${args}`], { stdout: "pipe" });
		const out = await new Response(proc.stdout).text();
		await proc.exited;
		return out.split("\0").filter(Boolean);
	}

	test("each event runs notify.sh, as TOML Codex parses, whatever the path holds", async () => {
		const path = "/Users/o'neil/Library/Application Support/ateam/hooks/notify.sh";
		const values = (await argv(codexHookArgs(path))).filter((a) => a !== "-c");
		const parsed = Object.fromEntries(
			values.map((v) => {
				const eq = v.indexOf("=");
				const key = v.slice(0, eq).replace(/^hooks\./, "");
				return [key, (Bun.TOML.parse(`v = ${v.slice(eq + 1)}`) as { v: unknown }).v];
			}),
		);
		const hook = (event: string) => [
			{ hooks: [{ type: "command", command: `sh ${JSON.stringify(path)} ${event}` }] },
		];
		expect(parsed).toEqual({
			SessionStart: hook("Start"),
			Stop: hook("Stop"),
			PermissionRequest: hook("PermissionRequest"),
			PreToolUse: [
				...hook("Working"),
				{
					matcher: "mcp__(taskwindow|desktop)__.*",
					hooks: [{ type: "command", command: `sh ${JSON.stringify(path)} BrowserUse` }],
				},
			],
			UserPromptSubmit: hook("UserReply"),
			PostModelRequest: hook("Limit"),
		});
	});

	// Codex keys a hook's trust on its hash: any change asks every machine again.
	test("the commands never change between launches", () => {
		expect(codexHookArgs("/h/notify.sh")).toBe(codexHookArgs("/h/notify.sh"));
	});
});

describe("removeAteamCodexHooks", () => {
	const ours = (event: string) => ({
		hooks: [
			{
				type: "command",
				command: `sh "/Users/x/Library/Application Support/ateam/hooks/notify.sh" ${event}`,
			},
		],
	});

	test("removes a file and folder that held only Ateam's hooks", async () => {
		const wt = join(dir, "codex-only-ours");
		await mkdir(join(wt, ".codex"), { recursive: true });
		await writeFile(
			join(wt, ".codex", "hooks.json"),
			JSON.stringify({ hooks: { SessionStart: [ours("Start")], Stop: [ours("Stop")] } }),
		);
		await removeAteamCodexHooks(wt);
		expect(await stat(join(wt, ".codex")).catch(() => null)).toBeNull();
	});

	test("keeps the repo's own hooks and settings", async () => {
		const wt = join(dir, "codex-mixed");
		await mkdir(join(wt, ".codex"), { recursive: true });
		const theirs = { hooks: [{ type: "command", command: "sh ./scripts/notify.sh Stop" }] };
		await writeFile(
			join(wt, ".codex", "hooks.json"),
			JSON.stringify({
				description: "repo hooks",
				hooks: {
					Stop: [theirs, ours("Stop")],
					PreToolUse: [ours("Working"), { ...ours("BrowserUse"), matcher: "mcp__desktop__.*" }],
				},
			}),
		);
		await removeAteamCodexHooks(wt);
		const left = JSON.parse(await readFile(join(wt, ".codex", "hooks.json"), "utf8"));
		expect(left).toEqual({ description: "repo hooks", hooks: { Stop: [theirs] } });
	});

	test("leaves a folder with other files in it, and no file at all", async () => {
		const wt = join(dir, "codex-folder-kept");
		await mkdir(join(wt, ".codex"), { recursive: true });
		await writeFile(join(wt, ".codex", "config.toml"), "model = 'x'\n");
		await writeFile(
			join(wt, ".codex", "hooks.json"),
			JSON.stringify({ hooks: { Stop: [ours("Stop")] } }),
		);
		await removeAteamCodexHooks(wt);
		expect(await stat(join(wt, ".codex", "hooks.json")).catch(() => null)).toBeNull();
		expect(await readFile(join(wt, ".codex", "config.toml"), "utf8")).toBe("model = 'x'\n");
		await removeAteamCodexHooks(join(dir, "no-such-worktree"));
	});
});
