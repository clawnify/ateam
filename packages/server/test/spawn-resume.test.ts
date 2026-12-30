import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AteamDb } from "@ateam/db";
import { bootstrap, repo } from "@ateam/db";
import { handoffPrompt } from "@ateam/protocol";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../../db/src/schema";
import * as effortDiscovery from "../src/agent-effort";
import { claudeLaunchSettingsJson, peerToken } from "../src/agent-setup";
import { FollowUps } from "../src/follow-ups";
import { BOARD_INSTRUCTIONS } from "../src/hooks/board-mcp";
import { ensureLoginEnv, resetLoginPathRefresh } from "../src/login-env";
import { type Services, toSessionDTO } from "../src/services";
import {
	adoptReportedConversation,
	isCodexSideThreadEvent,
	spawnAgentInTask,
} from "../src/sessions";
import { WorktreeGuard } from "../src/worktree-guard";

// Opening a stopped task auto-resumes its conversation, so a resume must be
// side-effect free on the board: the card keeps its column, status and "last
// activity" until the user actually types. Driven through the real spawn path
// with a PTY client that records instead of forking.

function createTestDb(): AteamDb {
	const sqlite = new Database(":memory:");
	sqlite.exec("PRAGMA foreign_keys = ON;");
	bootstrap(sqlite);
	return drizzle(sqlite, { schema }) as unknown as AteamDb;
}

// The merged no-bypass + statusLine settings flag every Claude conversation carries.
const guardSettings = () => `--settings '${claudeLaunchSettingsJson(services.hooksDir)}'`;

let db: AteamDb;
let services: Services;
let taskId: string;
let spawned: { command: string; cwd: string } | null;
let launches: { args: string[] }[];
const T0 = 1_700_000_000_000;

beforeEach(() => {
	db = createTestDb();
	spawned = null;
	const scratch = mkdtempSync(join(tmpdir(), "ateam-spawn-"));
	// A `.git` at its top is what makes the folder a worktree to a launch.
	mkdirSync(join(scratch, ".git"));
	launches = [];
	services = {
		db,
		pty: {
			// `args` is `["-c" | "-lc", "<agent cmd>; sh notify AgentExit; exec <shell> -l"]`.
			spawn: (o: { args: string[]; cwd: string }) => {
				expect(["-c", "-lc"]).toContain(o.args[0]);
				spawned = { command: o.args[1] ?? "", cwd: o.cwd };
				launches.push(o);
				return "pty";
			},
			has: () => false,
		},
		hooksDir: scratch,
		notifyScriptPath: join(scratch, "notify.sh"),
		peerSecret: "test-secret",
		hookPort: 0,
		followUps: new FollowUps(),
		pendingSeeds: new Map(),
		worktreeGuard: new WorktreeGuard(),
		// The launch refuses when the agent's CLI is missing (sessions.ts), and a
		// CI runner has no agent CLIs at all. Stub it: this file is about what a
		// resume does to the card, not about what is installed on the machine.
		probeAgent: async () => "present" as const,
		refreshPath: async () => false,
		// Overridden per-test. Defaults to "asked, nothing here", which is what an
		// agent with no conversation in this worktree looks like.
		latestSession: async () => ({ ok: true, id: null }),
	} as unknown as Services;
	const project = repo.upsertProject(db, {
		repoPath: "/tmp/repo",
		name: "Repo",
		defaultBranch: "main",
	});
	if (!project) throw new Error("failed to seed project");
	const task = repo.createTask(db, {
		projectId: project.id,
		name: "stopped task",
		slug: "stopped-task",
		branch: "feat/stopped",
		baseBranch: "main",
		worktreePath: scratch,
	});
	// The card as a stopped agent leaves it: parked on a question, last heard
	// from at T0.
	repo.updateTask(db, task.id, {
		column: "needs_attention",
		agentStatus: "stopped",
		lastEventAt: T0,
	});
	taskId = task.id;
});

describe("the launch line", () => {
	it("pins the shared browser at first agent launch and keeps it on resume", async () => {
		let owner = "ws://lead.test:8787";
		services.browserRoute = {
			defaultHost: () => owner,
			access: () => "computer",
			request: async () => {
				throw new Error("Launching must not dispatch a tool");
			},
		};
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "codex", prompt: "start" });
		expect(repo.getTask(db, taskId)?.browserHost).toBe(owner);
		expect(spawned?.command).toContain("/shared-browser/");
		expect(spawned?.command).toContain("/taskwindow");
		expect(spawned?.command).toContain("/desktop");
		owner = "ws://new-lead.test:8787";
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "codex", resume: true });
		expect(repo.getTask(db, taskId)?.browserHost).toBe("ws://lead.test:8787");
	});

	// A task whose agents started before its box was pointed at a shared browser had no
	// Own | Mac tabs, and every resume kept it that way.
	describe("a task older than its box's shared browser", () => {
		const MAC = "mac:lead";
		const CONVERSATION = "11111111-1111-4111-8111-111111111111";
		const launch = async (input: {
			prompt?: string;
			resume?: boolean;
			resumeSessionId?: string;
		}) => {
			const { terminalId } = await spawnAgentInTask(services, () => {}, {
				taskId,
				agentId: "codex",
				...input,
			});
			const row = repo.getSessionByTerminal(db, terminalId);
			if (!row) throw new Error("no session");
			return row;
		};
		const exit = (id: string) =>
			repo.updateSession(db, id, { status: "stopped", exitedAt: T0, exitReason: "reaped" });
		let older: Awaited<ReturnType<typeof launch>>;

		beforeEach(async () => {
			let host: string | null = null;
			services.browserRoute = {
				defaultHost: () => host,
				access: () => undefined,
				request: async () => {
					throw new Error("Launching must not dispatch a tool");
				},
			};
			older = await launch({ prompt: "start" });
			repo.updateSession(db, older.id, { agentSessionId: CONVERSATION });
			expect(spawned?.command).not.toContain("/shared-browser/");
			host = MAC;
		});

		it("can switch from its next resume, and stays on the box's browser until it does", async () => {
			repo.updateTask(db, taskId, { browserUsedAt: T0 });
			exit(older.id);
			const resumed = await launch({ resumeSessionId: CONVERSATION });
			expect(repo.getTask(db, taskId)?.browserHost).toBe(MAC);
			expect(spawned?.command).toContain("/shared-browser/");
			expect(toSessionDTO(resumed).browserRoute).toBe("own");

			exit(resumed.id);
			const again = await launch({ resumeSessionId: CONVERSATION });
			expect(toSessionDTO(again).browserRoute).toBe("own");

			// Picked Mac, and used it (session-browsers.ts clears the route then).
			repo.updateSession(db, again.id, { browserRoute: null });
			exit(again.id);
			const onMac = await launch({ resumeSessionId: CONVERSATION });
			expect(toSessionDTO(onMac).browserRoute).toBeUndefined();
		});

		it("starts on the shared browser when there is no page to stay on", async () => {
			exit(older.id);
			const resumed = await launch({ resumeSessionId: CONVERSATION });
			expect(repo.getTask(db, taskId)?.browserHost).toBe(MAC);
			expect(toSessionDTO(resumed).browserRoute).toBeUndefined();
		});

		it("gives a new conversation the shared browser, as in any other task", async () => {
			repo.updateTask(db, taskId, { browserUsedAt: T0 });
			exit(older.id);
			const fresh = await launch({ prompt: "something else" });
			expect(spawned?.command).toContain("/shared-browser/");
			expect(toSessionDTO(fresh).browserRoute).toBeUndefined();
		});

		it("follows the conversation a resume finds, not the task's newest tab", async () => {
			repo.updateTask(db, taskId, { browserUsedAt: T0 });
			exit(older.id);
			const newer = await launch({ prompt: "something else" });
			exit(newer.id);
			services.latestSession = async () => ({ ok: true, id: CONVERSATION });
			const found = await launch({ resume: true });
			expect(found.agentSessionId).toBe(CONVERSATION);
			expect(toSessionDTO(found).browserRoute).toBe("own");

			// Nothing to resume: a new conversation, whatever the last one was on.
			exit(found.id);
			services.latestSession = async () => ({ ok: true, id: null });
			expect(toSessionDTO(await launch({ resume: true })).browserRoute).toBeUndefined();
		});

		it("a conversation with no recorded tab takes the browser of one that may be it, never another's", async () => {
			repo.updateTask(db, taskId, { browserUsedAt: T0 });
			exit(older.id);
			services.latestSession = async () => ({
				ok: true,
				id: "22222222-2222-4222-8222-222222222222",
			});
			const other = await launch({ resume: true });
			expect(toSessionDTO(other).browserRoute).toBeUndefined();

			repo.updateSession(db, other.id, { agentSessionId: null, browserRoute: "own" });
			exit(other.id);
			expect(toSessionDTO(await launch({ resume: true })).browserRoute).toBe("own");
		});

		// The dispatcher restores a tab whose conversation id was never recorded this way.
		it("a restored tab with no known conversation keeps its browser only if one is found", async () => {
			repo.updateTask(db, taskId, { browserUsedAt: T0 });
			const restore = async (found: string | null) => {
				repo.updateSession(db, older.id, { agentSessionId: null });
				exit(older.id);
				services.latestSession = async () => ({ ok: true, id: found });
				const input = { taskId, agentId: "codex", resume: true };
				const { terminalId } = await spawnAgentInTask(services, () => {}, input, older.id);
				const row = repo.getSessionByTerminal(db, terminalId);
				if (!row) throw new Error("no session");
				exit(row.id);
				return toSessionDTO(row).browserRoute;
			};
			expect(await restore(null)).toBeUndefined();
			expect(await restore("22222222-2222-4222-8222-222222222222")).toBe("own");
		});

		it("waits while an agent wired to the box's browser still runs: tabs could not move it", async () => {
			services.pty.has = (terminalId) => terminalId === older.terminalId;
			await launch({ prompt: "second tab" });
			expect(repo.getTask(db, taskId)?.browserHost).toBeNull();
			expect(spawned?.command).not.toContain("/shared-browser/");
		});
	});

	it("a resume tries the shared browser again after a fallback nobody picked", async () => {
		services.browserRoute = {
			defaultHost: () => "mac:lead",
			access: () => undefined,
			request: async () => {
				throw new Error("Launching must not dispatch a tool");
			},
		};
		const route = async (browserRoute: "fallback" | "own-unavailable") => {
			const first = await spawnAgentInTask(services, () => {}, { taskId, agentId: "claude" });
			const row = repo.getSessionByTerminal(db, first.terminalId);
			if (!row) throw new Error("no session");
			repo.updateSession(db, row.id, { browserRoute, exitedAt: T0, status: "stopped" });
			const next = await spawnAgentInTask(services, () => {}, {
				taskId,
				agentId: "claude",
				resumeSessionId: row.agentSessionId ?? undefined,
			});
			return repo.getSessionByTerminal(db, next.terminalId)?.browserRoute;
		};
		expect(await route("fallback")).toBeNull();
		expect(await route("own-unavailable")).toBe("own-new");
	});

	it("resolves effort in the task worktree and applies only a supported override", async () => {
		const read = spyOn(effortDiscovery, "readAgentEffort");
		read
			.mockResolvedValueOnce({ model: "codex-model", levels: ["high", "low"] })
			.mockResolvedValueOnce({ model: "claude-model", levels: ["max", "high"] })
			.mockResolvedValueOnce(null);
		try {
			const codex = await spawnAgentInTask(services, () => {}, {
				taskId,
				agentId: "codex",
				effort: "xhigh",
			});
			const claude = await spawnAgentInTask(services, () => {}, {
				taskId,
				agentId: "claude",
				effort: "max",
			});
			const fallback = await spawnAgentInTask(services, () => {}, {
				taskId,
				agentId: "claude",
				effort: "low",
			});
			expect(read).toHaveBeenCalledWith("codex", repo.getTask(db, taskId)?.worktreePath, {
				accountKey: "default",
				accountEnv: {},
			});
			expect(codex.effort).toBe("high");
			expect(launches[0]?.args.at(-1)).toContain(`-c model_reasoning_effort='"high"'`);
			expect(claude.effort).toBe("max");
			expect(launches[1]?.args.at(-1)).toContain("--effort 'max'");
			expect(fallback.effort).toBeNull();
			expect(launches[2]?.args.at(-1)).not.toContain("--effort");
		} finally {
			read.mockRestore();
		}
	});

	it("validates model against the live list, resolves effort for that model, and falls back to default", async () => {
		const read = spyOn(effortDiscovery, "readAgentEffort");
		read
			.mockResolvedValueOnce({
				model: "gemini-4-neon",
				levels: ["low", "medium", "high", "xhigh"],
				models: [
					{
						id: "gemini-4-neon",
						label: "Gemini 4 Neon",
						levels: ["low", "medium", "high", "xhigh"],
					},
					{ id: "gemini-4-carbon", label: "Gemini 4 Carbon", levels: ["low", "medium", "high"] },
				],
			})
			.mockResolvedValueOnce({
				model: "claude-sonnet-5-5",
				levels: ["low", "high"],
				models: [{ id: "sonnet", label: "Sonnet", levels: ["low", "high"] }],
			});
		try {
			const matched = await spawnAgentInTask(services, () => {}, {
				taskId,
				agentId: "antigravity",
				model: "gemini-4-carbon",
				effort: "xhigh",
			});
			const retired = await spawnAgentInTask(services, () => {}, {
				taskId,
				agentId: "claude",
				model: "retired-model",
				effort: "high",
			});
			expect(matched.model).toBe("gemini-4-carbon");
			expect(matched.effort).toBe("high");
			expect(launches[0]?.args.at(-1)).toContain("--model 'gemini-4-carbon' --effort 'high'");
			expect(retired.model).toBeNull();
			expect(retired.effort).toBe("high");
			expect(launches[1]?.args.at(-1)).not.toContain("--model");
			expect(launches[1]?.args.at(-1)).toContain("--effort 'high'");
		} finally {
			read.mockRestore();
		}
	});

	it("reports the agent's exit before the pane falls back to a shell", async () => {
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "claude" });
		const notify = services.notifyScriptPath;
		expect(spawned?.command).toMatch(new RegExp(`; sh '${notify}' AgentExit; exec \\S+ -l$`));
	});

	it("falls back to -lc before login-env resolves and switches to -c once resolved", async () => {
		resetLoginPathRefresh();
		try {
			await spawnAgentInTask(services, () => {}, { taskId, agentId: "claude" });
			expect(launches.at(-1)?.args[0]).toBe("-lc");

			const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
			await ensureLoginEnv({
				db,
				log: () => {},
				env,
				platform: "linux",
				retryDelaysMs: [],
				probe: async () => ({ path: "/opt/bin:/usr/bin:/bin", lang: "en_US.UTF-8" }),
			});
			await spawnAgentInTask(services, () => {}, { taskId, agentId: "claude" });
			expect(launches.at(-1)?.args[0]).toBe("-c");
		} finally {
			resetLoginPathRefresh();
		}
	});
});

// Fly's Sprite image defaults Claude to bypassPermissions, which made a task
// launched with Auto off skip every check while Auto on still had auto mode's.
describe("the no-bypass guard on the launch line", () => {
	it("Auto off carries it and leaves the mode to the user's settings", async () => {
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "claude", prompt: "go" });
		expect(spawned?.command).toStartWith(`claude ${guardSettings()} --session-id `);
		expect(spawned?.command).not.toInclude("--permission-mode");
	});

	it("Auto on carries it next to auto mode", async () => {
		await spawnAgentInTask(services, () => {}, {
			taskId,
			agentId: "claude",
			prompt: "go",
			yolo: true,
		});
		expect(spawned?.command).toStartWith(`claude --permission-mode auto ${guardSettings()} `);
	});

	it("a resume carries it too", async () => {
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "claude", resume: true });
		expect(spawned?.command).toStartWith(`claude --continue ${guardSettings()}`);
	});
});

describe("spawnAgentInTask on resume", () => {
	it("`--continue` leaves column, status and last activity untouched", async () => {
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "claude", resume: true });
		const task = repo.getTask(db, taskId);
		expect(task).toMatchObject({
			column: "needs_attention",
			agentStatus: "stopped",
			lastEventAt: T0,
			agentId: "claude",
		});
	});

	it("resuming a specific conversation leaves the card where it was too", async () => {
		await spawnAgentInTask(services, () => {}, {
			taskId,
			agentId: "claude",
			resumeSessionId: "11111111-1111-4111-8111-111111111111",
		});
		const task = repo.getTask(db, taskId);
		expect(task).toMatchObject({
			column: "needs_attention",
			agentStatus: "stopped",
			lastEventAt: T0,
		});
	});

	it("a launch that carries a prompt still files the card as running", async () => {
		await spawnAgentInTask(services, () => {}, {
			taskId,
			agentId: "claude",
			prompt: "fix the bug",
		});
		const task = repo.getTask(db, taskId);
		expect(task).toMatchObject({ column: "running", agentStatus: "running", lastEventAt: T0 });
	});

	// The conversation a message was meant for would not reopen, so a new one
	// takes it (peer-messages.ts, startFresh).
	it("a stand-in is a new conversation at work, whose prompt is not what the task is about", async () => {
		const fired = { waitingReason: "Twilio approval", waitingUntil: T0, waitingFiredAt: T0 };
		repo.updateTask(db, taskId, fired);
		await spawnAgentInTask(services, () => {}, {
			taskId,
			agentId: "claude",
			prompt: "[Ateam] Message from the Lead",
			standIn: true,
		});
		expect(spawned?.command).toStartWith(`claude ${guardSettings()} --session-id `);
		const session = repo.listSessionsByTask(db, taskId)[0];
		expect(session?.agentSessionId).toBe(session?.terminalId);
		const task = repo.getTask(db, taskId);
		expect(task).toMatchObject({ column: "running", agentStatus: "running", ...fired });
		expect(task?.description).toBeNull();
	});

	// A task opened on a bare terminal has no description yet: the agent taking
	// it over must not make its handoff prompt the task's ask (or its title).
	it("a handoff prompt is not what the task is about", async () => {
		await spawnAgentInTask(services, () => {}, {
			taskId,
			agentId: "claude",
			prompt: handoffPrompt({ from: "Codex", why: "usage limit" }),
		});
		expect(spawned?.command).toContain("[Ateam handoff]");
		expect(repo.getTask(db, taskId)?.description).toBeNull();
	});

	it("a resumed session sits idle, so it doesn't hold its box awake; a prompted one runs", async () => {
		// The box's sleep control reads session rows (Engine.isWorking): a resume
		// filed as running kept the box up for as long as the idle pane lived.
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "claude", resume: true });
		await spawnAgentInTask(services, () => {}, {
			taskId,
			agentId: "claude",
			prompt: "fix the bug",
		});
		expect(repo.listOpenSessions(db).map((s) => s.status)).toEqual(["idle", "running"]);
	});
});

// OpenCode files its conversations by project, and every git worktree of a repo
// is one project to it — so `opencode --continue` in this task's worktree
// reopens whichever task in the repo ran last. A resume has to name the id.
describe("resuming an agent whose --continue reaches beyond the worktree", () => {
	it("resumes THIS worktree's newest conversation by id", async () => {
		services.latestSession = async () => ({ ok: true, id: "ses_here" });
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "opencode", resume: true });
		expect(spawned?.command).toStartWith("opencode --session 'ses_here'");
		expect(spawned?.command).not.toInclude("--continue");
	});

	it("records the id, so the next restore skips the scan", async () => {
		services.latestSession = async () => ({ ok: true, id: "ses_here" });
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "opencode", resume: true });
		expect(repo.listSessionsByTask(db, taskId)[0]).toMatchObject({
			agentSessionId: "ses_here",
		});
	});

	it("starts fresh when this worktree has no conversation yet", async () => {
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "opencode", resume: true });
		expect(spawned?.command).toStartWith("opencode;");
	});

	it("falls back to --continue when the scan itself failed", async () => {
		services.latestSession = async () => ({ ok: false, id: null });
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "opencode", resume: true });
		expect(spawned?.command).toStartWith("opencode --continue");
	});

	it("leaves an agent whose --continue is cwd-scoped alone", async () => {
		let scanned = false;
		services.latestSession = async () => {
			scanned = true;
			return { ok: true, id: "ses_here" };
		};
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "claude", resume: true });
		expect(scanned).toBe(false);
		expect(spawned?.command).toStartWith("claude --continue");
	});

	// `codex resume --last` reopened a sibling worktree's newer thread.
	it("resumes THIS worktree's Codex thread by id, not --last", async () => {
		services.latestSession = async () => ({ ok: true, id: "01a12665-here" });
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "codex", resume: true });
		// Ateam slots its `-c notify=…` hook between `codex` and the subcommand.
		expect(spawned?.command).toMatch(/^codex .* resume '01a12665-here';/);
		expect(spawned?.command).not.toInclude("--last");
	});

	it("falls back to codex resume --last when the thread index can't be read", async () => {
		services.latestSession = async () => ({ ok: false, id: null });
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "codex", resume: true });
		expect(spawned?.command).toMatch(/^codex .* resume --last;/);
	});
});

describe("spawnAgentInTask and a task parked on an outside party", () => {
	const WAIT = { waitingReason: "Twilio approval", waitingUntil: T0 + 5 * 86_400_000 };

	it("a resume keeps the wait — opening a stopped task is looking, not acting", async () => {
		repo.updateTask(db, taskId, WAIT);
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "claude", resume: true });
		expect(repo.getTask(db, taskId)).toMatchObject(WAIT);
	});

	it("a fresh launch keeps a pending wait: it is about the outside party, not the user", async () => {
		repo.updateTask(db, taskId, WAIT);
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "claude", prompt: "carry on" });
		expect(repo.getTask(db, taskId)).toMatchObject(WAIT);
	});

	it("a fresh launch ends a wait that already resurfaced, and says so", async () => {
		repo.updateTask(db, taskId, { ...WAIT, waitingFiredAt: T0 });
		const updated: string[] = [];
		await spawnAgentInTask(services, (id) => updated.push(id), {
			taskId,
			agentId: "claude",
			prompt: "carry on",
		});
		expect(repo.getTask(db, taskId)).toMatchObject({
			waitingReason: null,
			waitingUntil: null,
			waitingFiredAt: null,
		});
		expect(updated).toContain(taskId);
	});

	it("a claude launch carries the board MCP, after the prompt so nothing is swallowed", async () => {
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "claude", prompt: "hi there" });
		const command = launches[0]?.args.at(-1) ?? "";
		const mcp = command.indexOf("--mcp-config");
		expect(mcp).toBeGreaterThan(command.indexOf("'hi there'"));
		expect(command).toContain(
			"--allowedTools 'mcp__ateam_board__get_board,mcp__ateam_board__create_session,mcp__ateam_board__list_sessions,mcp__ateam_board__get_handoff,mcp__ateam_board__set_status,mcp__ateam_board__set_waiting,mcp__ateam_board__list_peers,mcp__ateam_board__send_message,mcp__ateam_board__ask_user,mcp__ateam_board__show_page,mcp__ateam_board__propose_terminal,mcp__ateam_board__read_terminal'",
		);
		// The config file names this terminal, which is how set_waiting knows whose card it is.
		const file = /--mcp-config '([^']+)'/.exec(command)?.[1] ?? "";
		const cfg = JSON.parse(readFileSync(file, "utf8"));
		const terminalId = cfg.mcpServers.ateam_board.headers["x-ateam-terminal-id"];
		expect(terminalId).toHaveLength(36);
		// ...and proves it with the terminal's own token, the one in its env.
		expect(cfg.mcpServers.ateam_board.headers["x-ateam-terminal-token"]).toBe(
			peerToken("test-secret", terminalId),
		);
	});
});

describe("Ateam's Claude mod on the launch line", () => {
	it("a claude conversation loads it from the hooks dir; codex and agent mode don't", async () => {
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "claude", prompt: "hi there" });
		expect(launches[0]?.args.at(-1)).toContain(
			`--plugin-dir '${join(services.hooksDir, "claude-mod")}'`,
		);
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "codex" });
		expect(launches[1]?.args.at(-1)).not.toContain("--plugin-dir");
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "claude", agentMode: true });
		expect(launches[2]?.args.at(-1)).not.toContain("--plugin-dir");
	});
});

describe("peer messaging on the launch line", () => {
	const envOf = () => (launches[0] as unknown as { env: NodeJS.ProcessEnv }).env;

	it("every agent's env carries its terminal token", async () => {
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "codex" });
		const env = envOf();
		expect(env.ATEAM_TERMINAL_TOKEN).toBe(peerToken("test-secret", env.ATEAM_TERMINAL_ID ?? ""));
	});

	it("codex gets the board MCP per launch, its headers read from the env", async () => {
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "codex", prompt: "go" });
		const command = launches[0]?.args.at(-1) ?? "";
		expect(command).toContain(`-c 'mcp_servers.ateam_board.url="http://127.0.0.1:0/mcp"'`);
		expect(command).toContain('"x-ateam-terminal-token"="ATEAM_TERMINAL_TOKEN"');
		expect(command).not.toContain(envOf().ATEAM_TERMINAL_TOKEN ?? "<none>");
		// Codex ignores MCP server instructions; it gets them as developer_instructions,
		// which must survive the shell and TOML quoting unescaped.
		expect(command).toContain(`-c 'developer_instructions="${BOARD_INSTRUCTIONS}"'`);
		expect(BOARD_INSTRUCTIONS).not.toMatch(/['"\\]/);
	});

	it("opencode gets the MCP server and the inbox plugin through its config env", async () => {
		await spawnAgentInTask(services, () => {}, { taskId, agentId: "opencode" });
		const cfg = JSON.parse(envOf().OPENCODE_CONFIG_CONTENT ?? "{}");
		expect(cfg.mcp.ateam_board.type).toBe("remote");
		expect(cfg.plugin.at(-1)).toContain("opencode-inbox.js");
	});

	// A peer message wakes a stopped task by resuming it WITH the message.
	it("a resume that carries a prompt is work starting, not a look", async () => {
		await spawnAgentInTask(services, () => {}, {
			taskId,
			agentId: "claude",
			resumeSessionId: "conv-1",
			prompt: "[Ateam] Message from ...",
		});
		expect(repo.getTask(db, taskId)).toMatchObject({ column: "running", agentStatus: "running" });
		expect(launches[0]?.args.at(-1)).toContain(
			`claude --resume 'conv-1' ${guardSettings()} '[Ateam] Message from ...'`,
		);
		// The task's description stays what the user started it with.
		expect(repo.getTask(db, taskId)?.description ?? null).toBeNull();
	});
});

it("discovers the installed desktop service through the actual launch path", async () => {
	services.userDataDir = services.hooksDir;
	mkdirSync(join(services.userDataDir, "browser"));
	const token = "a".repeat(64);
	writeFileSync(join(services.userDataDir, "browser", "desktop-token"), token);
	for (const agentId of ["claude", "codex", "opencode"]) {
		await spawnAgentInTask(services, () => {}, { taskId, agentId });
		const launch = launches.at(-1) as { args: string[]; env: Record<string, string> };
		expect(launch.env.ATEAM_DESKTOP_AUTH).toBe(`Bearer ${token}`);
		if (agentId === "claude") {
			const config = launch.args[1]?.match(/--mcp-config '([^']+)'/)?.[1];
			expect(config).toBeTruthy();
			const servers = JSON.parse(readFileSync(config ?? "", "utf8")).mcpServers;
			expect(servers.desktop.url).toBe("http://127.0.0.1:6080/mcp");
		} else if (agentId === "codex") {
			expect(launch.args[1]).toContain("mcp_servers.desktop.url");
			expect(launch.args[1]).toContain('matcher="mcp__(taskwindow|desktop)__.*"');
			expect(launch.args[1]).toContain("BrowserUse");
		} else
			expect(JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT ?? "{}").mcp.desktop.url).toBe(
				"http://127.0.0.1:6080/mcp",
			);
	}
});

// Codex names its own conversations, so a fresh Codex tab has no id until its
// first turn ends and notify reports one (hook-server.ts, hookSessionId).
describe("adoptReportedConversation", () => {
	const tab = (agentId: string, agentSessionId: string | null) =>
		repo.createSession(db, {
			taskId,
			agentId,
			terminalId: `term-${agentId}`,
			agentSessionId,
			cwd: "/w",
		});
	const idOf = (id: string) =>
		repo.listSessionsByTask(db, taskId).find((s) => s.id === id)?.agentSessionId ?? null;

	it("names a Codex tab after the thread it reported", () => {
		const s = tab("codex", null);
		adoptReportedConversation(db, s, "thread-1");
		expect(idOf(s.id)).toBe("thread-1");
	});

	it("keeps an id already there, whoever reports another", () => {
		const s = tab("codex", "thread-1");
		adoptReportedConversation(db, s, "thread-2");
		expect(idOf(s.id)).toBe("thread-1");
	});

	// Ateam names Claude's conversations itself (--session-id); a Claude tab
	// without one is agent mode or a --continue, which it leaves alone.
	it("leaves a harness Ateam names itself to Ateam", () => {
		const s = tab("claude", null);
		adoptReportedConversation(db, s, "sess-1");
		expect(idOf(s.id)).toBeNull();
	});

	it("does nothing without a reported id", () => {
		const s = tab("codex", null);
		adoptReportedConversation(db, s, undefined);
		expect(idOf(s.id)).toBeNull();
	});

	// A pane whose agent quit is a shell (`stopped`, pty/agent-quit.ts). A Start
	// there is an agent the user ran by hand, on a conversation of its choosing:
	// kept on the old id, a restart would kill it and reopen the one that quit.
	describe("in a pane whose agent quit", () => {
		const quit = (agentId: string, agentSessionId: string | null) => {
			const s = tab(agentId, agentSessionId);
			repo.updateSession(db, s.id, { status: "stopped" });
			return { ...s, status: "stopped" as const };
		};

		it("takes the conversation a hand-run agent's Start reports, over the old one", () => {
			const s = quit("claude", "conv-quit");
			adoptReportedConversation(db, s, "conv-by-hand", "Start");
			expect(idOf(s.id)).toBe("conv-by-hand");
		});

		it("does the same for a harness that names its own", () => {
			const s = quit("codex", "thread-quit");
			adoptReportedConversation(db, s, "thread-by-hand", "Start");
			expect(idOf(s.id)).toBe("thread-by-hand");
		});

		it("leaves the id alone for any other event, and without a reported id", () => {
			const s = quit("claude", "conv-quit");
			adoptReportedConversation(db, s, "conv-other", "Stop");
			adoptReportedConversation(db, s, undefined, "Start");
			expect(idOf(s.id)).toBe("conv-quit");
		});

		// A Start in a live agent's pane is a resume or a compaction, not a new agent.
		it("never applies to a pane whose agent is still there", () => {
			const s = tab("claude", "conv-live");
			adoptReportedConversation(db, s, "conv-other", "Start");
			expect(idOf(s.id)).toBe("conv-live");
		});
	});
});

// Seen live on Codex 0.165: notify fired for the terminal-title thread
// (`{"title":"Reply ready"}`) from the same terminal as the conversation.
describe("isCodexSideThreadEvent", () => {
	const codex = (agentSessionId: string | null) => ({ agentId: "codex", agentSessionId });
	const index = (id: string) => (id === "conv" ? true : id === "unreadable" ? null : false);

	it("drops a side thread's report, before and after the tab is named", () => {
		expect(isCodexSideThreadEvent(codex(null), "title-thread", index)).toBe(true);
		expect(isCodexSideThreadEvent(codex("conv"), "title-thread", index)).toBe(true);
	});

	it("keeps the conversation's own reports", () => {
		expect(isCodexSideThreadEvent(codex(null), "conv", index)).toBe(false);
		// Its own id is never looked up.
		expect(isCodexSideThreadEvent(codex("own"), "own", () => false)).toBe(false);
	});

	it("keeps what it cannot tell, and what is not Codex's", () => {
		expect(isCodexSideThreadEvent(codex(null), "unreadable", index)).toBe(false);
		expect(isCodexSideThreadEvent(codex(null), undefined, index)).toBe(false);
		expect(
			isCodexSideThreadEvent({ agentId: "claude", agentSessionId: null }, "x", () => false),
		).toBe(false);
	});
});
