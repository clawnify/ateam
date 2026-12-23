import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AteamDb, bootstrap, repo } from "@ateam/db";
import type { AccountsSnapshotDTO } from "@ateam/protocol";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../../db/src/schema";
import {
	AccountManager,
	loginCommandFor,
	parseAntigravityUsage,
	parseClaudeAuthStatus,
	parseClaudeStatusLineQuota,
	parseCodexRateLimits,
	prepareAccountHome,
	resolveLaunchAccountId,
	slugifyAccountLabel,
} from "../src/accounts";
import {
	claudeLaunchSettingsJson,
	ensureNotifyScript,
	peerToken,
	readUserClaudeStatusLine,
	statusLineScriptPath,
} from "../src/agent-setup";
import { HookServer, type QuotaEvent } from "../src/hooks/hook-server";
import { claudeSource } from "../src/session-search/sources/claude";
import { codexSource } from "../src/session-search/sources/codex";

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
});

function makeDb(): AteamDb {
	const sqlite = new Database(":memory:");
	sqlite.exec("PRAGMA foreign_keys = ON;");
	bootstrap(sqlite);
	return drizzle(sqlite, { schema }) as unknown as AteamDb;
}

describe("accounts helpers & config seeding", () => {
	it("sanitizes labels into safe directory slugs", () => {
		expect(slugifyAccountLabel("Work Max 20x")).toBe("work-max-20x");
		expect(slugifyAccountLabel("../../../etc")).toBe("etc");
		expect(slugifyAccountLabel("default")).toBe("account");
		expect(slugifyAccountLabel("   ")).toBe("account");
	});

	it("selects device-auth for Codex on headless Linux and respects explicit override", () => {
		expect(loginCommandFor("claude", { platform: "linux", env: {} })).toBe("claude auth login");
		expect(loginCommandFor("codex", { platform: "darwin", env: {} })).toBe("codex login");
		expect(loginCommandFor("codex", { platform: "linux", env: {} })).toBe(
			"codex login --device-auth",
		);
		expect(loginCommandFor("codex", { platform: "linux", env: { DISPLAY: ":0" } })).toBe(
			"codex login",
		);
		expect(loginCommandFor("codex", { platform: "darwin", deviceAuth: true })).toBe(
			"codex login --device-auth",
		);
	});

	it("seeds Claude settings.json and Codex config.toml once without clobbering edits", async () => {
		const root = await makeTempDir("ateam-acct-home-");
		const hostHome = join(root, "home");
		await mkdir(join(hostHome, ".claude", "skills"), { recursive: true });
		await writeFile(join(hostHome, ".claude", "CLAUDE.md"), "# rules\n");
		await writeFile(
			join(hostHome, ".claude", "settings.json"),
			JSON.stringify({ model: "opus", statusLine: { type: "command", command: "echo hi" } }),
		);
		await mkdir(join(hostHome, ".codex", "skills"), { recursive: true });
		await writeFile(join(hostHome, ".codex", "AGENTS.md"), "# agents\n");
		await writeFile(join(hostHome, ".codex", "config.toml"), 'model = "gpt-6"\n');

		const claudeManaged = join(root, "managed", "claude", "work");
		await prepareAccountHome("claude", claudeManaged, hostHome, {});
		expect((await stat(claudeManaged)).mode & 0o777).toBe(0o700);
		expect((await lstat(join(claudeManaged, "CLAUDE.md"))).isSymbolicLink()).toBe(true);
		expect((await lstat(join(claudeManaged, "skills"))).isSymbolicLink()).toBe(true);
		// settings.json is copied (seeded), NOT symlinked.
		expect((await lstat(join(claudeManaged, "settings.json"))).isSymbolicLink()).toBe(false);
		expect(JSON.parse(await readFile(join(claudeManaged, "settings.json"), "utf8")).model).toBe(
			"opus",
		);
		// User edits per-account settings.json; a second prepareAccountHome preserves it.
		await writeFile(join(claudeManaged, "settings.json"), JSON.stringify({ model: "sonnet" }));
		await prepareAccountHome("claude", claudeManaged, hostHome, {});
		expect(JSON.parse(await readFile(join(claudeManaged, "settings.json"), "utf8")).model).toBe(
			"sonnet",
		);

		const codexManaged = join(root, "managed", "codex", "team");
		await prepareAccountHome("codex", codexManaged, hostHome, {});
		expect((await lstat(join(codexManaged, "AGENTS.md"))).isSymbolicLink()).toBe(true);
		expect(await readFile(join(codexManaged, "config.toml"), "utf8")).toBe('model = "gpt-6"\n');
		// Codex writes hook/project trust into the managed config.toml; re-prepare must not wipe it.
		await writeFile(
			join(codexManaged, "config.toml"),
			'model = "gpt-6"\n[projects."/work"]\ntrust_level = "trusted"\n',
		);
		await prepareAccountHome("codex", codexManaged, hostHome, {});
		expect(await readFile(join(codexManaged, "config.toml"), "utf8")).toContain(
			'trust_level = "trusted"',
		);
	});

	it("resolves launch account id with explicit > resume inheritance > active default", () => {
		const db = makeDb();
		repo.createAgentAccount(db, {
			id: "claude:work",
			agentId: "claude",
			label: "Work",
			dir: "/tmp/w",
			isDefault: true,
		});
		repo.createAgentAccount(db, {
			id: "claude:backup",
			agentId: "claude",
			label: "Backup",
			dir: "/tmp/b",
		});

		// Fresh launch without explicit accountId picks default managed account.
		expect(resolveLaunchAccountId(db, "claude")).toBe("claude:work");
		// null or empty requested means unspecified (still picks default managed account).
		expect(resolveLaunchAccountId(db, "claude", { requested: null })).toBe("claude:work");
		expect(resolveLaunchAccountId(db, "claude", { requested: "" })).toBe("claude:work");
		// Explicit overrides default.
		expect(resolveLaunchAccountId(db, "claude", { requested: "claude:backup" })).toBe(
			"claude:backup",
		);
		// Explicit "default" pins host default (null).
		expect(resolveLaunchAccountId(db, "claude", { requested: "default" })).toBeNull();
		// Resume inherits prior session's account (including null for system default).
		expect(
			resolveLaunchAccountId(db, "claude", { isResume: true, prior: "claude:backup" }),
		).toBe("claude:backup");
		expect(resolveLaunchAccountId(db, "claude", { isResume: true, prior: null })).toBeNull();
		// Unmanaged agent returns null.
		expect(resolveLaunchAccountId(db, "opencode")).toBeNull();
	});
});

describe("native CLI output parsers", () => {
	it("parses claude auth status JSON", () => {
		const parsed = parseClaudeAuthStatus(
			JSON.stringify({
				loggedIn: true,
				email: "dev@example.com",
				orgName: "Acme",
				planTier: "max_20x",
			}),
		);
		expect(parsed).toEqual({
			loggedIn: true,
			email: "dev@example.com",
			orgName: "Acme",
			plan: "Max 20x",
		});
	});

	it("parses Claude statusLine rate_limits payload", () => {
		const windows = parseClaudeStatusLineQuota(
			JSON.stringify({
				rate_limits: {
					five_hour: { used_percentage: 63.4, resets_at: 1798000000 },
					seven_day: { used_percentage: 18, resets_at: 1798400000 },
				},
			}),
		);
		expect(windows).toHaveLength(2);
		expect(windows![0]).toMatchObject({
			id: "five_hour",
			window: "5h",
			usedPercent: 63.4,
			resetsAt: 1798000000000,
		});
		expect(parseClaudeStatusLineQuota(JSON.stringify({ model: { id: "opus" } }))).toBeNull();
	});

	it("parses Codex app-server rateLimits payload", () => {
		const parsed = parseCodexRateLimits({
			rateLimits: {
				planType: "pro",
				primary: { usedPercent: 26, windowDurationMins: 300, resetsAt: 1799000000 },
				secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1799600000 },
				credits: { hasCredits: true, unlimited: false, balance: "14.50" },
			},
			rateLimitResetCredits: { availableCount: 2 },
		});
		expect(parsed.planType).toBe("pro");
		expect(parsed.windows).toHaveLength(2);
		expect(parsed.windows[0]).toMatchObject({ id: "primary", window: "5h", usedPercent: 26 });
		expect(parsed.windows[1]).toMatchObject({ id: "secondary", window: "weekly", usedPercent: 12 });
		expect(parsed.credits).toEqual({
			hasCredits: true,
			unlimited: false,
			balance: "14.50",
			resetCreditsAvailable: 2,
		});
	});

	it("parses Antigravity agy usage --json output", () => {
		const windows = parseAntigravityUsage(
			JSON.stringify({
				command: {
					data: {
						groups: [
							{
								name: "Gemini Models",
								buckets: [
									{
										id: "gemini-5h",
										window: "5h",
										remaining_fraction: 0.98,
										reset_time: "2026-12-22T23:12:29Z",
									},
								],
							},
							{
								name: "Claude and GPT models",
								buckets: [
									{
										id: "3p-5h",
										window: "5h",
										remaining_fraction: 1,
										disabled: true,
									},
								],
							},
						],
					},
				},
			}),
		);
		expect(windows).toHaveLength(2);
		expect(windows![0]).toMatchObject({
			id: "gemini-5h",
			window: "5h",
			usedPercent: 2,
			group: "Gemini Models",
		});
		expect(windows![1]?.disabled).toBe(true);
	});
});

describe("AccountManager lifecycle & guards", () => {
	function makeFakePty() {
		const ee = new EventEmitter();
		const spawned: Array<{ terminalId: string; env?: NodeJS.ProcessEnv; args: string[] }> = [];
		const live = new Set<string>();
		return {
			spawned,
			live,
			emitExit: (terminalId: string) => {
				live.delete(terminalId);
				ee.emit("exit", { terminalId, exitCode: 0 });
			},
			pty: {
				spawn: (opts: { terminalId: string; env?: NodeJS.ProcessEnv; args: string[] }) => {
					spawned.push(opts);
					live.add(opts.terminalId);
				},
				has: (id: string) => live.has(id),
				on: (event: "exit", cb: (e: { terminalId: string }) => void) => ee.on(event, cb),
				off: (event: "exit", cb: (e: { terminalId: string }) => void) => ee.off(event, cb),
			},
		};
	}

	it("adds, deduplicates slugs, relogins, renames, sets default, and guards removal", async () => {
		const db = makeDb();
		const root = await makeTempDir("ateam-mgr-");
		const fakePty = makeFakePty();
		const updates: AccountsSnapshotDTO[] = [];
		const mgr = new AccountManager({
			db,
			pty: fakePty.pty as never,
			accountsDir: join(root, "accounts"),
			hostHome: join(root, "home"),
			onUpdated: (snap) => updates.push(snap),
			probes: {
				claudeAuth: async () => ({
					loggedIn: true,
					email: "work@example.com",
					orgName: "Work",
					plan: "Max 20x",
				}),
				codex: async () => ({
					loggedIn: true,
					email: "codex@example.com",
					plan: "pro",
					orgName: null,
					quota: {
						planType: "pro",
						credits: null,
						windows: [
							{
								id: "primary",
								label: "session",
								window: "5h",
								usedPercent: 15,
								resetsAt: Date.now() + 3_600_000,
							},
						],
					},
				}),
				antigravity: async () => ({ windows: null }),
			},
		});

		const added1 = await mgr.add({ agentId: "claude", label: "Work" });
		const added2 = await mgr.add({ agentId: "claude", label: "Work" });
		expect(added1.account.id).toBe("claude:work");
		expect(added2.account.id).toBe("claude:work-2");
		expect(fakePty.spawned[0]?.env?.CLAUDE_CONFIG_DIR).toContain("claude/work");

		// Login PTY exit triggers auth probe and updates account row.
		fakePty.emitExit(added1.terminalId);
		await new Promise((r) => setTimeout(r, 25));
		expect(repo.getAgentAccount(db, added1.account.id)?.email).toBe("work@example.com");

		// Relogin spawns a new login PTY on the same account id.
		const relog = await mgr.relogin({ accountId: added1.account.id });
		expect(relog.account.id).toBe(added1.account.id);
		expect(relog.terminalId).not.toBe(added1.terminalId);

		// Rename & setDefault.
		expect(mgr.rename(added1.account.id, "Work Primary").label).toBe("Work Primary");
		const snap = mgr.setDefault("claude", added1.account.id);
		expect(snap.accounts.find((a) => a.id === added1.account.id)?.isDefault).toBe(true);
		expect(snap.accounts.find((a) => a.id === "default" && a.agentId === "claude")?.isDefault).toBe(
			false,
		);

		// Removal guards: live session, restorable session, and loop.
		const project = repo.upsertProject(db, { repoPath: "/tmp/r", name: "R" })!;
		const task = repo.createTask(db, {
			projectId: project.id,
			name: "t",
			slug: "t",
			branch: "t",
			baseBranch: "main",
			worktreePath: "/tmp/r/w",
		});
		const liveSess = repo.createSession(db, {
			taskId: task.id,
			agentId: "claude",
			accountId: added1.account.id,
			terminalId: "live-t",
			cwd: task.worktreePath,
		});
		fakePty.live.add("live-t");
		await expect(mgr.remove(added1.account.id)).rejects.toThrow(/running session/);

		// Mark stranded (restorable): still guarded.
		fakePty.live.delete("live-t");
		repo.updateSession(db, liveSess.id, { exitedAt: Date.now(), exitReason: "stranded" });
		await expect(mgr.remove(added1.account.id)).rejects.toThrow(/restorable tab/);

		// Clear restorable, attach a loop: still guarded.
		repo.updateSession(db, liveSess.id, { exitReason: "closed" });
		repo.ensureLoop(db, {
			id: "loop-1",
			definitionId: "loop-1",
			kind: "user",
			templateId: "agent-session",
			name: "Hourly",
			projectId: project.id,
			config: { prompt: "check", agentId: "claude", accountId: added1.account.id },
		});
		await expect(mgr.remove(added1.account.id)).rejects.toThrow(/scheduled loop/);

		// Force removal succeeds and deletes account.
		await mgr.remove(added1.account.id, { force: true });
		expect(repo.getAgentAccount(db, added1.account.id)).toBeUndefined();
		mgr.stop();
	});

	it("records Claude statusLine quota and throttles emits except on threshold crossing", () => {
		const db = makeDb();
		const project = repo.upsertProject(db, { repoPath: "/tmp/p", name: "P" })!;
		const task = repo.createTask(db, {
			projectId: project.id,
			name: "t",
			slug: "t",
			branch: "t",
			baseBranch: "main",
			worktreePath: "/tmp/p/w",
		});
		repo.createSession(db, {
			taskId: task.id,
			agentId: "claude",
			terminalId: "claude-t1",
			cwd: task.worktreePath,
		});
		let emits = 0;
		const mgr = new AccountManager({ db, onUpdated: () => emits++ });

		const body = (pct: number) =>
			JSON.stringify({ rate_limits: { five_hour: { used_percentage: pct, resets_at: 2_000_000_000 } } });

		expect(mgr.recordClaudeStatusLine("claude-t1", body(30), 10_000)).toBe(true);
		expect(emits).toBe(1);
		// Within 5s and below 80%: throttled.
		expect(mgr.recordClaudeStatusLine("claude-t1", body(35), 11_000)).toBe(true);
		expect(emits).toBe(1);
		// Crosses 80%: emitted immediately despite throttle window.
		expect(mgr.recordClaudeStatusLine("claude-t1", body(82), 12_000)).toBe(true);
		expect(emits).toBe(2);

		// Force-removed managed account: subsequent statusLine POSTs do not recreate orphan quota rows.
		repo.createSession(db, {
			taskId: task.id,
			agentId: "claude",
			accountId: "claude:deleted",
			terminalId: "claude-deleted-t2",
			cwd: task.worktreePath,
		});
		expect(mgr.recordClaudeStatusLine("claude-deleted-t2", body(40), 20_000)).toBe(false);
		expect(repo.getAccountQuota(db, "claude:claude:deleted")).toBeUndefined();
		mgr.stop();
	});

	it("preserves stored Codex account auth and identity on transient probe errors", async () => {
		const db = makeDb();
		repo.createAgentAccount(db, {
			id: "codex:team",
			agentId: "codex",
			label: "Team",
			dir: "/tmp/codex-team",
			loggedIn: true,
			email: "team@example.com",
			plan: "pro",
		});
		let failNext = false;
		const mgr = new AccountManager({
			db,
			onUpdated: () => {},
			probes: {
				claudeAuth: async () => null,
				antigravity: async () => ({ windows: null }),
				codex: async () =>
					failNext
						? {
								loggedIn: false,
								email: null,
								plan: null,
								orgName: null,
								quota: null,
								error: "app-server timed out",
							}
						: {
								loggedIn: true,
								email: "team@example.com",
								plan: "pro",
								orgName: "Acme",
								quota: {
									planType: "pro",
									credits: null,
									windows: [
										{ id: "primary", label: "session", window: "5h", usedPercent: 20, resetsAt: null },
									],
								},
							},
			},
		});
		await mgr.refresh({ agentId: "codex" });
		expect(repo.getAgentAccount(db, "codex:team")?.loggedIn).toBe(true);
		expect(repo.getAgentAccount(db, "codex:team")?.email).toBe("team@example.com");

		failNext = true;
		await mgr.refresh({ agentId: "codex" });
		// Auth, identity, and cached quota all survive the transient probe error.
		expect(repo.getAgentAccount(db, "codex:team")?.loggedIn).toBe(true);
		expect(repo.getAgentAccount(db, "codex:team")?.email).toBe("team@example.com");
		expect(repo.getAccountQuota(db, "codex:codex:team")?.error).toBeNull();
		mgr.stop();
	});
});

describe("statusline.sh tee & HookServer /hook/quota", () => {
	it("forwards stdin to the user statusLine and posts rate_limits to /hook/quota", async () => {
		const dir = await makeTempDir("ateam-sl-");
		await ensureNotifyScript(dir);
		const hooksDir = join(dir, "hooks");
		const slPath = statusLineScriptPath(hooksDir);

		// Verify claudeLaunchSettingsJson merges no-bypass + statusLine.
		const merged = JSON.parse(claudeLaunchSettingsJson(hooksDir));
		expect(merged.permissions.disableBypassPermissionsMode).toBe("disable");
		expect(merged.statusLine.type).toBe("command");
		expect(merged.statusLine.command).toContain("statusline.sh");

		// Verify readUserClaudeStatusLine reads user command and ignores our own script.
		const fakeClaudeDir = join(dir, "claude-cfg");
		await mkdir(fakeClaudeDir, { recursive: true });
		await writeFile(
			join(fakeClaudeDir, "settings.json"),
			JSON.stringify({ statusLine: { type: "command", command: "cat" } }),
		);
		expect(await readUserClaudeStatusLine(fakeClaudeDir)).toBe("cat");
		await writeFile(
			join(fakeClaudeDir, "settings.json"),
			JSON.stringify({ statusLine: { type: "command", command: `sh "${slPath}"` } }),
		);
		expect(await readUserClaudeStatusLine(fakeClaudeDir)).toBeNull();

		// Start real loopback HookServer and verify authenticated POST + unauth 401.
		const hooks = new HookServer();
		const secret = "test-secret-0123456789abcdef0123456789abcdef";
		const terminalId = "term-quota-1";
		const token = peerToken(secret, terminalId);
		hooks.setPeerInbox({
			verify: (tid, tok) => tid === terminalId && tok === token,
			wait: () => ({ result: Promise.resolve({ kind: "timeout" }), cancel: () => {} }),
			waitUser: () => ({ result: Promise.resolve({ kind: "timeout" }), cancel: () => {} }),
			ackUser: () => true,
		});
		const received: QuotaEvent[] = [];
		hooks.on("quota", (e: QuotaEvent) => received.push(e));
		const port = await hooks.start(0);
		try {
			// Unauthenticated request rejected with 401.
			const bad = await fetch(`http://127.0.0.1:${port}/hook/quota?terminalId=${terminalId}`, {
				method: "POST",
				body: "{}",
			});
			expect(bad.status).toBe(401);

			// Execute statusline.sh with a user command echoing a marker from stdin.
			const payload = JSON.stringify({
				context_window: { used_percentage: 22 },
				rate_limits: { five_hour: { used_percentage: 44, resets_at: 1800000000 } },
			});
			const child = execFile(
				"sh",
				[slPath],
				{
					env: {
						...process.env,
						ATEAM_HOOK_PORT: String(port),
						ATEAM_TERMINAL_ID: terminalId,
						ATEAM_TERMINAL_TOKEN: token,
						ATEAM_USER_STATUSLINE: `node -e 'const d = JSON.parse(require("fs").readFileSync(0,"utf8")); process.stdout.write("ctx:" + d.context_window.used_percentage);'`,
					},
					timeout: 5000,
				},
			);
			const stdout = await new Promise<string>((resolve, reject) => {
				let out = "";
				child.stdout?.on("data", (d) => (out += d.toString()));
				child.on("error", reject);
				child.on("close", () => resolve(out));
				child.stdin?.end(payload);
			});
			expect(stdout).toBe("ctx:22");

			// Wait briefly for the background curl to reach HookServer.
			const deadline = Date.now() + 2000;
			while (received.length === 0 && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 25));
			}
			expect(received).toHaveLength(1);
			expect(received[0]?.terminalId).toBe(terminalId);
			expect(parseClaudeStatusLineQuota(received[0]!.body)?.[0]?.usedPercent).toBe(44);
		} finally {
			hooks.stop();
		}
	});
});

describe("multi-root transcript sources", () => {
	it("scans Claude and Codex transcripts across multiple account roots", async () => {
		const root = await makeTempDir("ateam-multi-roots-");
		const cwd = join(root, "worktree");

		// Two Claude roots (host default + managed account).
		const cRoot1 = join(root, "claude-default", "projects");
		const cRoot2 = join(root, "claude-work", "projects");
		await mkdir(join(cRoot1, "p1"), { recursive: true });
		await mkdir(join(cRoot2, "p2"), { recursive: true });
		await writeFile(
			join(cRoot1, "p1", "sess-a.jsonl"),
			`${JSON.stringify({ type: "user", cwd, sessionId: "sess-a", message: { content: "from default account" }, timestamp: "2026-12-22T10:00:00Z" })}\n`,
		);
		await writeFile(
			join(cRoot2, "p2", "sess-b.jsonl"),
			`${JSON.stringify({ type: "user", cwd, sessionId: "sess-b", message: { content: "from work account" }, timestamp: "2026-12-22T11:00:00Z" })}\n`,
		);
		const cDigests = await claudeSource().digestsFor([cwd], [cRoot1, cRoot2]);
		expect(cDigests.map((d) => d.sessionId).sort()).toEqual(["sess-a", "sess-b"]);

		// Two Codex roots (host default + managed account).
		const xRoot1 = join(root, "codex-default", "sessions", "2026", "12", "22");
		const xRoot2 = join(root, "codex-team", "sessions", "2026", "12", "22");
		await mkdir(xRoot1, { recursive: true });
		await mkdir(xRoot2, { recursive: true });
		await writeFile(
			join(xRoot1, "rollout-1.jsonl"),
			`${JSON.stringify({ type: "session_meta", payload: { id: "codex-a", cwd, originator: "codex_cli_rs", source: "cli" } })}\n${JSON.stringify({ type: "response_item", timestamp: "2026-12-22T10:00:00Z", payload: { role: "user", content: [{ type: "input_text", text: "codex default prompt" }] } })}\n`,
		);
		await writeFile(
			join(xRoot2, "rollout-2.jsonl"),
			`${JSON.stringify({ type: "session_meta", payload: { id: "codex-b", cwd, originator: "codex_cli_rs", source: "cli" } })}\n${JSON.stringify({ type: "response_item", timestamp: "2026-12-22T11:00:00Z", payload: { role: "user", content: [{ type: "input_text", text: "codex team prompt" }] } })}\n`,
		);
		const xDigests = await codexSource().digestsFor(
			[cwd],
			[join(root, "codex-default", "sessions"), join(root, "codex-team", "sessions")],
		);
		expect(xDigests.map((d) => d.sessionId).sort()).toEqual(["codex-a", "codex-b"]);
	});
});
