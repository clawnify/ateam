import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { BinaryPresence } from "@ateam/agents";
import { type AteamDb, repo } from "@ateam/db";
import { gitFor } from "@ateam/git-core";
import {
	CH,
	createAggregate,
	TASK_REMOVING_ERROR,
	type TaskDTO,
	taskGlyphs,
} from "@ateam/protocol";
// Reuse the db package's in-memory bun:sqlite test db (better-sqlite3 can't load
// under Bun). Cross-package test helper — the DRY source of a test AteamDb.
import { createTestDb } from "../../db/test/helpers/test-db";
// Same cross-package pattern: a real git repo, because createTask really runs git.
import { commitFile, makeTempRepoPair } from "../../git-core/test/helpers/temp-repo";
import { createDispatcher } from "../src/dispatcher";
import type { Engine } from "../src/engine";
import { PageFiles } from "../src/page-files";
import { applyShowPage } from "../src/pages";
import { answerQuestion, applyAskUser } from "../src/questions";
import { taskSessionAgents } from "../src/services";
import { ResumeInFlightError, spawnAgentInTask } from "../src/sessions";
import { WorktreeGuard } from "../src/worktree-guard";

// A minimal fake Engine: a real in-memory db for the DB-backed handlers, stubs
// for the pieces those handlers don't touch, and a spy on taskUpdated so we can
// assert the extraction still emits it.
function makeEngine(db: AteamDb, agentPresence: BinaryPresence = "present") {
	const taskUpdated: string[] = [];
	const spawned: { terminalId: string; args?: string[] }[] = [];
	const engine = {
		services: {
			db,
			pty: {
				// Like the real client (pty-client.ts): live from the moment it spawns.
				has: (id: string) => spawned.some((s) => s.terminalId === id),
				kill() {},
				write() {},
				resize() {},
				spawn(o: { terminalId: string; args?: string[] }) {
					spawned.push(o);
				},
			},
			followUps: { arm() {}, discard() {} },
			pendingSeeds: new Map(),
			worktreeGuard: new WorktreeGuard(),
			waits: { arm() {} },
			hooks: {},
			mergeQueue: {},
			loopRunner: { describe: () => [] },
			userDataDir: "/tmp",
			// A folder of its own: deleting a task sweeps it.
			pageFiles: new PageFiles(join(tmpdir(), "ateam-dispatcher-test-page-files")),
			hooksDir: "/tmp/hooks",
			notifyScriptPath: "/tmp/notify.sh",
			peerSecret: "test-secret",
			hookPort: 0,
			// A launch refuses when the agent's CLI is missing (sessions.ts). Stub
			// it: these tests are about what the dispatcher does with a tab, not
			// about which agents happen to be installed on the machine running
			// them — a CI runner has none.
			probeAgent: async () => agentPresence,
			// Same rationale, and it also mutates process.env: the real one runs an
			// interactive login shell and adopts whatever PATH it reports, which
			// would leak out of this test into every one that shells out after it.
			refreshPath: async () => false,
		},
		on: () => () => {},
		ptyReady: () => Promise.resolve(),
		sendTaskUpdated: (id: string) => taskUpdated.push(id),
		sendTaskRemoved: () => {},
		sendLoopsUpdated: () => {},
	} as unknown as Engine;
	return { engine, taskUpdated, spawned };
}

describe("createDispatcher", () => {
	it("keeps the time zone an app says hello with, and ignores one it can't read", async () => {
		const db = createTestDb();
		const d = createDispatcher(makeEngine(db).engine);
		expect(repo.getSettings(db).userTimeZone).toBeNull();
		await d.handle(CH.systemHello, [{ timeZone: "Europe/Amsterdam" }]);
		expect(repo.getSettings(db).userTimeZone).toBe("Europe/Amsterdam");
		// A hello without one (a ping, an older app, another box) leaves it be.
		await d.handle(CH.systemHello, []);
		await d.handle(CH.systemHello, [{ timeZone: "Mars/Olympus" }]);
		await d.handle(CH.systemHello, [{ timeZone: 42 }]);
		expect(repo.getSettings(db).userTimeZone).toBe("Europe/Amsterdam");
	});

	it("exposes engine methods but not the client-native ones", () => {
		const { engine } = makeEngine(createTestDb());
		const d = createDispatcher(engine);
		// Representative engine methods are routed…
		expect(d.methods).toContain(CH.tasksList);
		expect(d.methods).toContain(CH.tasksRunTerminalProposal);
		expect(d.methods).toContain(CH.tasksDismissTerminalProposal);
		expect(d.methods).toContain(CH.gitCommit);
		expect(d.methods).toContain(CH.ptyWrite);
		// …and the Electron-only handlers are NOT (they live in the desktop shell).
		expect(d.methods).not.toContain(CH.projectsPick);
		expect(d.methods).not.toContain(CH.utilAttachImages);
		expect(d.methods).not.toContain(CH.utilAttachClipboardImage);
	});

	it("lists artifact metadata and reads the requested page, with legacy latest fallback", async () => {
		const db = createTestDb();
		const { engine } = makeEngine(db);
		const dispatcher = createDispatcher(engine);
		const project = repo.upsertProject(db, { repoPath: "/tmp/pages", name: "pages" });
		if (!project) throw new Error("seed");
		const task = repo.createTask(db, {
			projectId: project.id,
			name: "pages",
			slug: "pages",
			branch: "pages",
			baseBranch: "main",
			worktreePath: "/tmp/pages/task",
		});
		repo.setTaskPage(db, task.id, { id: "one", title: "One", at: 1 }, "first");
		repo.setTaskPage(db, task.id, { id: "two", title: "Two", at: 2 }, "second");
		expect(await dispatcher.handle(CH.tasksPages, [task.id])).toEqual([
			{ id: "one", title: "One", at: 1 },
			{ id: "two", title: "Two", at: 2 },
		]);
		expect(await dispatcher.handle(CH.tasksPage, [task.id, "one"])).toMatchObject({
			id: "one",
			html: "first",
		});
		expect(await dispatcher.handle(CH.tasksPage, [task.id])).toMatchObject({
			id: "two",
			html: "second",
		});
		expect(await dispatcher.handle(CH.tasksPage, [task.id, "missing"])).toBeNull();
	});

	it("serves a page's files as main asks for them, and only through the page's task", async () => {
		const db = createTestDb();
		const dir = await mkdtemp(join(tmpdir(), "ateam-dispatch-page-files-"));
		try {
			const { engine } = makeEngine(db);
			const pageFiles = new PageFiles(join(dir, "page-files"));
			engine.services.pageFiles = pageFiles;
			const dispatcher = createDispatcher(engine);
			const project = repo.upsertProject(db, { repoPath: "/tmp/pages", name: "pages" });
			if (!project) throw new Error("seed");
			const seed = (name: string) =>
				repo.createTask(db, {
					projectId: project.id,
					name,
					slug: name,
					branch: name,
					baseBranch: "main",
					worktreePath: `/tmp/pages/${name}`,
				});
			const task = seed("pages");
			const other = seed("other");
			await writeFile(join(dir, "rows.json"), '{"n":3}');
			const res = await applyShowPage(
				db,
				{
					taskId: task.id,
					html: "x",
					files: [{ path: "rows.json", from: join(dir, "rows.json") }],
				},
				() => {},
				Date.now(),
				pageFiles,
			);
			expect(res.ok).toBe(true);
			const pageId = repo.getTask(db, task.id)?.page?.id as string;
			const got = await dispatcher.handle(CH.tasksPageFile, [task.id, pageId, "rows.json"]);
			expect(Buffer.from(got as string, "base64").toString()).toBe('{"n":3}');
			expect(await dispatcher.handle(CH.tasksPageFile, [other.id, pageId, "rows.json"])).toBeNull();
			expect(await dispatcher.handle(CH.tasksPageFile, [task.id, pageId, "../x"])).toBeNull();

			// Deleting the project (and with it the task) frees its files.
			await dispatcher.handle(CH.projectsRemove, [project.id]);
			await Bun.sleep(50);
			expect(existsSync(join(dir, "page-files", pageId))).toBe(false);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("frees a question page's files when its question is answered or dismissed", async () => {
		const db = createTestDb();
		const dir = await mkdtemp(join(tmpdir(), "ateam-dispatch-question-files-"));
		try {
			const { engine } = makeEngine(db);
			const pageFiles = new PageFiles(join(dir, "page-files"));
			engine.services.pageFiles = pageFiles;
			// The engine's own door (engine.ts), without the peers behind it.
			engine.answerQuestion = async (req) =>
				answerQuestion(
					db,
					() => ({ ok: true, reason: "sent" }),
					req,
					() => {},
				);
			const dispatcher = createDispatcher(engine);
			const project = repo.upsertProject(db, { repoPath: "/tmp/qpages", name: "qpages" });
			if (!project) throw new Error("seed");
			const task = repo.createTask(db, {
				projectId: project.id,
				name: "qpages",
				slug: "qpages",
				branch: "qpages",
				baseBranch: "main",
				worktreePath: "/tmp/qpages/qpages",
			});
			await writeFile(join(dir, "rows.json"), '{"n":3}');
			for (const answer of ["A", null]) {
				const asked = await applyAskUser(
					db,
					{
						taskId: task.id,
						text: "Which?",
						options: ["A", "B"],
						page: "<p>x</p>",
						pageFiles: [{ path: "rows.json", from: join(dir, "rows.json") }],
					},
					() => {},
					Date.now(),
					pageFiles,
				);
				expect(asked.ok).toBe(true);
				const q = repo.getTask(db, task.id)?.question;
				const folder = join(dir, "page-files", q?.pageId as string);
				expect(existsSync(folder)).toBe(true);
				await dispatcher.handle(CH.tasksAnswerQuestion, [
					{ taskId: task.id, questionId: q?.id, answer },
				]);
				await Bun.sleep(50);
				expect(existsSync(folder)).toBe(false);
			}
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("tells main when a page's files were removed to keep the pages within their budget", async () => {
		const db = createTestDb();
		const dir = await mkdtemp(join(tmpdir(), "ateam-dispatch-page-budget-"));
		try {
			const { engine } = makeEngine(db);
			const pageFiles = new PageFiles(join(dir, "page-files"), 15); // one 10-byte page fits
			engine.services.pageFiles = pageFiles;
			const dispatcher = createDispatcher(engine);
			const project = repo.upsertProject(db, { repoPath: "/tmp/budget", name: "budget" });
			if (!project) throw new Error("seed");
			const task = repo.createTask(db, {
				projectId: project.id,
				name: "budget",
				slug: "budget",
				branch: "budget",
				baseBranch: "main",
				worktreePath: "/tmp/budget/budget",
			});
			await writeFile(join(dir, "rows.json"), "0123456789");
			const ids: string[] = [];
			for (const at of [100, 200]) {
				const res = await applyShowPage(
					db,
					{
						taskId: task.id,
						html: `p${at}`,
						files: [{ path: "rows.json", from: join(dir, "rows.json") }],
					},
					() => {},
					at,
					pageFiles,
				);
				expect(res.ok).toBe(true);
				ids.push(repo.getTask(db, task.id)?.page?.id as string);
			}
			await pageFiles.trim((id) => repo.getSavedPageMeta(db, id)?.page.at);
			const [old, current] = await Promise.all(
				ids.map((id) => dispatcher.handle(CH.tasksPage, [task.id, id])),
			);
			expect(old).toMatchObject({ html: "p100", filesRemoved: true });
			expect(current).toMatchObject({ html: "p200" });
			expect((current as { filesRemoved?: boolean }).filesRemoved).toBeUndefined();
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	// Mission Control listens for taskUpdated rather than polling every task's
	// sessions, so a session that doesn't announce itself is invisible to other
	// windows and to the phone. The agent spawn always broadcast; the shell spawn
	// silently didn't.
	it("broadcasts taskUpdated when a shell session is spawned", async () => {
		const db = createTestDb();
		const { engine, taskUpdated } = makeEngine(db);
		const d = createDispatcher(engine);

		const project = repo.upsertProject(db, { repoPath: "/r/b", name: "B", defaultBranch: "main" });
		const task = repo.createTask(db, {
			projectId: project!.id,
			name: "open a shell",
			slug: "open-a-shell",
			branch: "open-a-shell",
			baseBranch: "main",
			worktreePath: "/r/b/.ateam/worktrees/open-a-shell",
		});

		const spawned = (await d.handle(CH.ptySpawnShell, [{ taskId: task.id }])) as {
			terminalId: string;
		};
		expect(spawned.terminalId).toBeTruthy();
		expect(taskUpdated).toContain(task.id);
	});

	// The card is created before its worktree finishes seeding, and it renders
	// `agentId ? <AgentIcon> : taskIcon(name)`. spawnAgentInTask only writes
	// agentId once seeding is done, so a null here is a keyword-guessed icon
	// (Sparkles / GitBranch) on screen that later flips to the real agent — a
	// flicker the user sees for the whole seed. The composer already knows the
	// answer, so the row carries it from the start.
	it("records the composer's agent on the task, so the card never guesses an icon", async () => {
		const tmp = await makeTempRepoPair();
		try {
			const db = createTestDb();
			const { engine } = makeEngine(db);
			const d = createDispatcher(engine);
			const project = repo.upsertProject(db, {
				repoPath: tmp.work,
				name: "seeded",
				defaultBranch: "main",
			});

			const task = (await d.handle(CH.tasksCreate, [
				{ projectId: project!.id, name: "look into the flake", agentId: "codex" },
			])) as { id: string; agentId: string | null };

			expect(task.agentId).toBe("codex");
			expect(repo.getTask(db, task.id)?.agentId).toBe("codex");
		} finally {
			await tmp.cleanup();
		}
	});

	// A task created without an explicit agent still stores null rather than a
	// guess — the icon falls back to the name-derived one, which is correct when
	// nothing has been chosen (e.g. a loop tick that picks its agent later).
	it("leaves agentId null when no agent was chosen", async () => {
		const tmp = await makeTempRepoPair();
		try {
			const db = createTestDb();
			const { engine } = makeEngine(db);
			const d = createDispatcher(engine);
			const project = repo.upsertProject(db, {
				repoPath: tmp.work,
				name: "unseeded",
				defaultBranch: "main",
			});

			const task = (await d.handle(CH.tasksCreate, [
				{ projectId: project!.id, name: "no agent yet" },
			])) as { agentId: string | null };

			expect(task.agentId).toBeNull();
		} finally {
			await tmp.cleanup();
		}
	});

	// The card must say "still preparing" while dependencies copy in, or the wait
	// is invisible and the app looks like it ignored the click — which is exactly
	// how this was reported. The flag is derived from the in-flight seed map and
	// never stored, so a crash mid-seed cannot strand a task as preparing.
	it("reports preparing while a seed is in flight, and not after", async () => {
		const db = createTestDb();
		const { engine } = makeEngine(db);
		const d = createDispatcher(engine);
		const project = repo.upsertProject(db, {
			repoPath: "/r/p",
			name: "P",
			defaultBranch: "main",
		});
		const task = repo.createTask(db, {
			projectId: project!.id,
			name: "seeding now",
			slug: "seeding-now",
			branch: "seeding-now",
			baseBranch: "main",
			worktreePath: "/r/p/.ateam/worktrees/seeding-now",
		});

		const seeds = engine.services.pendingSeeds;
		let release!: () => void;
		seeds.set(
			task.id,
			new Promise<void>((r) => {
				release = r;
			}),
		);

		const during = (await d.handle(CH.tasksList, [project!.id])) as { preparing: boolean }[];
		expect(during[0]?.preparing).toBe(true);

		release();
		seeds.delete(task.id);

		const after = (await d.handle(CH.tasksList, [project!.id])) as { preparing: boolean }[];
		expect(after[0]?.preparing).toBe(false);
	});

	// The delete's own kill is what brings a writer back: an open task panel sees
	// its agent exit and auto-resumes it, and that launch wrote
	// `.claude/settings.local.json` into the worktree while git was unlinking it.
	// git's last rmdir then failed with "Directory not empty", the row survived,
	// and the resumed agent ran on in a directory no task owned.
	it("refuses the auto-resume a delete's kill triggers, so the worktree really goes", async () => {
		const tmp = await makeTempRepoPair();
		try {
			const db = createTestDb();
			const { engine, spawned } = makeEngine(db);
			const services = engine.services as unknown as Record<string, unknown>;
			services.latestSession = async () => ({ ok: false });
			const d = createDispatcher(engine);
			const project = repo.upsertProject(db, {
				repoPath: tmp.work,
				name: "doomed",
				defaultBranch: "main",
			});
			const task = (await d.handle(CH.tasksCreate, [
				{ projectId: project!.id, name: "delete me while open", agentId: "claude" },
			])) as { id: string };
			await Promise.all(engine.services.pendingSeeds.values());
			await d.handle(CH.ptySpawnAgent, [{ taskId: task.id, agentId: "claude" }]);
			const worktree = repo.getTask(db, task.id)!.worktreePath;

			// Stand-in for the panel: every kill is answered with a resume.
			const resumes: Promise<unknown>[] = [];
			(services.pty as { kill: () => void }).kill = () => {
				resumes.push(
					d.handle(CH.ptySpawnAgent, [{ taskId: task.id, agentId: "claude", resume: true }]).then(
						() => "launched",
						(e: Error) => e.message,
					),
				);
			};
			const launchesBefore = spawned.length;

			await d.handle(CH.tasksRemove, [{ id: task.id, deleteBranch: true, force: true }]);

			expect(resumes).toHaveLength(1);
			expect(await resumes[0]).toBe(TASK_REMOVING_ERROR);
			expect(existsSync(worktree)).toBe(false);
			expect(spawned.length).toBe(launchesBefore);
			expect(repo.getTask(db, task.id)).toBeUndefined();
		} finally {
			await tmp.cleanup();
		}
	});

	// A delete git refuses (a dirty tree without force) must not leave the task
	// locked: the desktop asks "Force delete?" and the user may say no.
	it("lets a task launch again after a delete that git refused", async () => {
		const tmp = await makeTempRepoPair();
		try {
			const db = createTestDb();
			const { engine } = makeEngine(db);
			const d = createDispatcher(engine);
			const project = repo.upsertProject(db, {
				repoPath: tmp.work,
				name: "kept",
				defaultBranch: "main",
			});
			const task = (await d.handle(CH.tasksCreate, [
				{ projectId: project!.id, name: "keep me after all" },
			])) as { id: string };
			await Promise.all(engine.services.pendingSeeds.values());
			await d.handle(CH.ptySpawnShell, [{ taskId: task.id }]);
			await Bun.write(join(repo.getTask(db, task.id)!.worktreePath, "dirty.txt"), "wip");

			await expect(d.handle(CH.tasksRemove, [{ id: task.id }])).rejects.toThrow();

			const again = (await d.handle(CH.ptySpawnShell, [{ taskId: task.id }])) as {
				terminalId: string;
			};
			expect(again.terminalId).toBeTruthy();
		} finally {
			await tmp.cleanup();
		}
	});

	// The sidebar's park/unpark. The agent's path (the MCP tool) shares
	// applySetWaiting; this covers the RPC shape and the null-clears contract.
	it("tasks:setWaiting parks a task and null clears it, broadcasting both", async () => {
		const db = createTestDb();
		const { engine, taskUpdated } = makeEngine(db);
		const d = createDispatcher(engine);
		const project = repo.upsertProject(db, { repoPath: "/r/w", name: "W", defaultBranch: "main" });
		const task = repo.createTask(db, {
			projectId: project!.id,
			name: "wait on twilio",
			slug: "wait-on-twilio",
			branch: "wait-on-twilio",
			baseBranch: "main",
			worktreePath: "/r/w/.ateam/worktrees/wait-on-twilio",
		});
		const until = Date.now() + 5 * 86_400_000;
		const parked = (await d.handle(CH.tasksSetWaiting, [
			task.id,
			{ reason: "Twilio approval", until },
		])) as { waitingReason: string | null; waitingUntil: number | null };
		expect(parked).toMatchObject({ waitingReason: "Twilio approval", waitingUntil: until });
		expect(taskUpdated).toEqual([task.id]);

		await expect(d.handle(CH.tasksSetWaiting, [task.id, { reason: "", until }])).rejects.toThrow(
			/waiting for/,
		);

		const cleared = (await d.handle(CH.tasksSetWaiting, [task.id, null])) as {
			waitingUntil: number | null;
		};
		expect(cleared.waitingUntil).toBeNull();
		expect(taskUpdated).toEqual([task.id, task.id]);
	});

	// End-to-end against two real dispatchers: a box task's wait must reach the
	// box's engine instead of falling back to the Mac's ("Task not found").
	it("tasks:setWaiting routes through createAggregate to the box that owns the task", async () => {
		const localDb = createTestDb();
		const boxDb = createTestDb();
		const localDisp = createDispatcher(makeEngine(localDb).engine);
		const box = makeEngine(boxDb);
		const boxDisp = createDispatcher(box.engine);
		const project = repo.upsertProject(boxDb, {
			repoPath: "/home/ateam/elevenlabs",
			name: "ElevenLabs",
			defaultBranch: "main",
		});
		if (!project) throw new Error("expected project");
		const task = repo.createTask(boxDb, {
			projectId: project.id,
			name: "elevenlabs task",
			slug: "elevenlabs-task",
			branch: "elevenlabs-task",
			baseBranch: "main",
			worktreePath: "/home/ateam/elevenlabs/.ateam/worktrees/elevenlabs-task",
		});
		const localBackend = {
			kind: "local" as const,
			handle: (m: string, a: unknown[]) => localDisp.handle(m, a),
		};
		const boxBackend = {
			kind: "remote" as const,
			handle: (m: string, a: unknown[]) => boxDisp.handle(m, a),
		};
		const agg = createAggregate([localBackend, boxBackend], localBackend);
		await agg.handle(CH.projectsList, []);
		await agg.handle(CH.tasksList, [project.id]);

		const until = Date.now() + 3_600_000;
		const parked = (await agg.handle(CH.tasksSetWaiting, [
			task.id,
			{ reason: "ElevenLabs reply", until },
		])) as { waitingReason: string | null; waitingUntil: number | null };
		expect(parked).toMatchObject({ waitingReason: "ElevenLabs reply", waitingUntil: until });
		expect(repo.getTask(boxDb, task.id)?.waitingReason).toBe("ElevenLabs reply");
		expect(box.taskUpdated).toEqual([task.id]);

		const cleared = (await agg.handle(CH.tasksSetWaiting, [task.id, null])) as {
			waitingUntil: number | null;
		};
		expect(cleared.waitingUntil).toBeNull();
		expect(repo.getTask(boxDb, task.id)?.waitingUntil).toBeNull();
		expect(box.taskUpdated).toEqual([task.id, task.id]);
	});

	// --- tabs a restart took away ---------------------------------------------

	// The bug this exists for: a laptop restart kills the PTY daemon, and every
	// tab but one was simply gone. Restoring has to bring back the SAME
	// conversation, not the newest one in the worktree — which is all
	// `claude --continue` can reach, and all the app could do before.
	it("restores a stranded tab into a new terminal on the same conversation", async () => {
		const dir = await mkdtemp(join(tmpdir(), "ateam-restore-"));
		// A `.git` at its top is what makes the folder a worktree to a launch.
		await mkdir(join(dir, ".git"));
		try {
			const db = createTestDb();
			const { engine, spawned } = makeEngine(db);
			const d = createDispatcher(engine);
			const project = repo.upsertProject(db, { repoPath: dir, name: "R", defaultBranch: "main" });
			const task = repo.createTask(db, {
				projectId: project!.id,
				name: "restore me",
				slug: "restore-me",
				branch: "restore-me",
				baseBranch: "main",
				worktreePath: dir,
			});
			const dead = repo.createSession(db, {
				taskId: task.id,
				agentId: "claude",
				terminalId: "term-dead",
				agentSessionId: "conv-1",
				cwd: dir,
			});
			repo.updateSession(db, dead.id, { exitedAt: 1, exitReason: "stranded" });

			const listed = (await d.handle(CH.ptyListRestorable, [task.id])) as Array<{
				terminalId: string;
			}>;
			expect(listed.map((x) => x.terminalId)).toEqual(["term-dead"]);

			const back = (await d.handle(CH.ptyRestoreSession, [
				{ taskId: task.id, terminalId: "term-dead" },
			])) as { terminalId: string };

			// A new terminal, still pointed at the conversation the old tab held.
			expect(back.terminalId).not.toBe("term-dead");
			expect(repo.getSessionByTerminal(db, back.terminalId)?.agentSessionId).toBe("conv-1");
			expect(spawned.at(-1)?.args?.join(" ")).toContain("claude --resume 'conv-1'");
			// …and it is no longer offered, so it cannot be restored twice.
			expect(await d.handle(CH.ptyListRestorable, [task.id])).toEqual([]);
			expect(repo.getSessionByTerminal(db, "term-dead")?.exitReason).toBe("restored");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	// The other ending that owes the tab back: the app reclaimed an idle agent's
	// process to free memory. The user must not be able to tell the difference —
	// the same strip, the same conversation, resumed by id.
	it("restores a reaped tab into a new terminal on the same conversation", async () => {
		const dir = await mkdtemp(join(tmpdir(), "ateam-reaped-"));
		// A `.git` at its top is what makes the folder a worktree to a launch.
		await mkdir(join(dir, ".git"));
		try {
			const db = createTestDb();
			const { engine, spawned } = makeEngine(db);
			const d = createDispatcher(engine);
			const project = repo.upsertProject(db, { repoPath: dir, name: "R", defaultBranch: "main" });
			const task = repo.createTask(db, {
				projectId: project!.id,
				name: "reap me",
				slug: "reap-me",
				branch: "reap-me",
				baseBranch: "main",
				worktreePath: dir,
			});
			const reaped = repo.createSession(db, {
				taskId: task.id,
				agentId: "claude",
				terminalId: "term-reaped",
				agentSessionId: "conv-9",
				cwd: dir,
			});
			repo.updateSession(db, reaped.id, { startedAt: 1, exitedAt: 2, exitReason: "reaped" });
			await d.handle(CH.ptySpawnShell, [{ taskId: task.id }]);
			const listedTask = async () => {
				const [row] = (await d.handle(CH.tasksList, [task.projectId])) as TaskDTO[];
				if (!row) throw new Error("task missing from board");
				return row;
			};
			const sleeping = await listedTask();
			expect(sleeping.agentIds).toEqual(["shell"]);
			expect(taskGlyphs(sleeping)).toEqual(["claude", "shell"]);

			const listed = (await d.handle(CH.ptyListRestorable, [task.id])) as Array<{
				terminalId: string;
			}>;
			expect(listed.map((x) => x.terminalId)).toEqual(["term-reaped"]);

			// Fail hook setup after the CLI probe succeeds, then retry the same tab.
			const hooksDir = join(dir, ".claude");
			await writeFile(hooksDir, "occupied");
			await expect(
				d.handle(CH.ptyRestoreSession, [{ taskId: task.id, terminalId: "term-reaped" }]),
			).rejects.toThrow();
			expect(repo.listRestorableSessions(db, task.id).map((s) => s.id)).toEqual([reaped.id]);
			expect(repo.listSessionsByTask(db, task.id)).toHaveLength(2);
			await rm(hooksDir);

			const back = (await d.handle(CH.ptyRestoreSession, [
				{ taskId: task.id, terminalId: "term-reaped" },
			])) as { terminalId: string };

			expect(back.terminalId).not.toBe("term-reaped");
			expect(spawned.at(-1)?.args?.join(" ")).toContain("claude --resume 'conv-9'");
			expect(await d.handle(CH.ptyListRestorable, [task.id])).toEqual([]);
			expect(repo.getSessionByTerminal(db, "term-reaped")?.exitReason).toBe("restored");
			expect(taskGlyphs(await listedTask()).toSorted()).toEqual(["claude", "shell"]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	// Two windows on the same task both auto-restore, or you double-click: the
	// conversation is already back, so hand over the tab it is in.
	it("hands back the existing tab when the conversation is already restored", async () => {
		const db = createTestDb();
		const { engine } = makeEngine(db);
		// This engine reports the second session as live.
		(engine.services as unknown as { pty: { has: (t: string) => boolean } }).pty.has = (t) =>
			t === "term-back";
		const d = createDispatcher(engine);
		const project = repo.upsertProject(db, { repoPath: "/r/e", name: "E" });
		const task = repo.createTask(db, {
			projectId: project!.id,
			name: "t",
			slug: "t",
			branch: "t",
			baseBranch: "main",
			worktreePath: "/r/e/wt",
		});
		const dead = repo.createSession(db, {
			taskId: task.id,
			agentId: "claude",
			terminalId: "term-dead",
			agentSessionId: "conv-1",
			cwd: "/r/e/wt",
		});
		repo.updateSession(db, dead.id, { exitedAt: 1, exitReason: "restored" });
		repo.createSession(db, {
			taskId: task.id,
			agentId: "claude",
			terminalId: "term-back",
			agentSessionId: "conv-1",
			cwd: "/r/e/wt",
		});

		expect(
			await d.handle(CH.ptyRestoreSession, [{ taskId: task.id, terminalId: "term-dead" }]),
		).toEqual({ terminalId: "term-back" });
	});

	// Two launchers deciding at once to bring one conversation back: the peer
	// messenger relaunching the agent it just stopped to hand it a message, and
	// the panel auto-restoring the tab that agent left. A launch spends its first
	// ~200ms in probes before its terminal is live, so a check for a live
	// terminal lets both through, and two agents end up on one transcript.
	describe("one conversation comes back once", () => {
		// Every launch is held in its first probe until `release`.
		async function racing() {
			const dir = await mkdtemp(join(tmpdir(), "ateam-race-"));
			// A `.git` at its top is what makes the folder a worktree to a launch.
			await mkdir(join(dir, ".git"));
			const db = createTestDb();
			const { engine, spawned } = makeEngine(db);
			let release!: () => void;
			const gate = new Promise<void>((r) => {
				release = r;
			});
			(engine.services as unknown as { probeAgent: () => Promise<BinaryPresence> }).probeAgent =
				async () => {
					await gate;
					return "present";
				};
			const d = createDispatcher(engine);
			const project = repo.upsertProject(db, { repoPath: dir, name: "R", defaultBranch: "main" });
			const task = repo.createTask(db, {
				projectId: project!.id,
				name: "race",
				slug: "race",
				branch: "race",
				baseBranch: "main",
				worktreePath: dir,
			});
			const reaped = repo.createSession(db, {
				taskId: task.id,
				agentId: "claude",
				terminalId: "term-reaped",
				agentSessionId: "conv-9",
				cwd: dir,
			});
			repo.updateSession(db, reaped.id, { exitedAt: 1, exitReason: "reaped" });
			const openSessions = () =>
				repo
					.listSessionsByTask(db, task.id)
					.filter((s) => s.exitedAt == null)
					.map((s) => s.terminalId);
			const message = () =>
				spawnAgentInTask(engine.services, () => {}, {
					taskId: task.id,
					agentId: "claude",
					resumeSessionId: "conv-9",
					prompt: "[Ateam] Message from another agent.",
				});
			const restore = () =>
				d.handle(CH.ptyRestoreSession, [
					{ taskId: task.id, terminalId: "term-reaped" },
				]) as Promise<{
					terminalId: string;
				}>;
			// Release first: a failing test must not leave launches held open.
			const cleanup = () => {
				release();
				return rm(dir, { recursive: true, force: true });
			};
			return { db, reaped, spawned, release, openSessions, message, restore, cleanup };
		}

		it("a restore joins the message launch already bringing it back", async () => {
			const r = await racing();
			try {
				const launched = r.message();
				// The launch writes its session row before its terminal is up, and
				// that write retires the tab it picks up. A restore landing then
				// must still join it, not refuse a tab that "is not restorable".
				repo.updateSession(r.db, r.reaped.id, { exitReason: "restored" });
				const restored = r.restore();
				r.release();
				const [a, b] = await Promise.all([launched, restored]);
				expect(b).toEqual(a);
				expect(r.spawned).toHaveLength(1);
				expect(r.openSessions()).toEqual([a.terminalId]);
			} finally {
				await r.cleanup();
			}
		});

		it("two restores of one tab at once open one terminal", async () => {
			const r = await racing();
			try {
				const first = r.restore();
				const second = r.restore();
				r.release();
				const [a, b] = await Promise.all([first, second]);
				expect(b).toEqual(a);
				expect(r.spawned).toHaveLength(1);
				expect(r.openSessions()).toEqual([a.terminalId]);
			} finally {
				await r.cleanup();
			}
		});

		it("a message launch leaves its work to a restore already under way", async () => {
			const r = await racing();
			try {
				const restored = r.restore();
				// Let the restore get past its checks and into its launch.
				await Bun.sleep(0);
				// Waits for the restore, then is refused rather than handed its tab:
				// the restore carries no prompt, so taking its tab would drop the
				// message. It stays pending for the new tab.
				const message = r.message();
				r.release();
				await expect(message).rejects.toBeInstanceOf(ResumeInFlightError);
				const back = await restored;
				expect(r.spawned).toHaveLength(1);
				expect(r.openSessions()).toEqual([back.terminalId]);
			} finally {
				await r.cleanup();
			}
		});
	});

	// The 2026-11-06 incident. A Codex task's first agent names its own
	// conversation and had not been heard naming it, so the messenger's restart
	// and the panel's restore of the tab it left both asked for "the newest
	// conversation here" (resume: true), which no id-keyed guard can see coming.
	// Two Codex processes came up on one thread 196ms apart.
	describe("one Codex conversation comes back once, named or not", () => {
		async function racingCodex() {
			const dir = await mkdtemp(join(tmpdir(), "ateam-race-codex-"));
			// A `.git` at its top is what makes the folder a worktree to a launch.
			await mkdir(join(dir, ".git"));
			const db = createTestDb();
			const { engine, spawned } = makeEngine(db);
			let release!: () => void;
			const gate = new Promise<void>((r) => {
				release = r;
			});
			const services = engine.services as unknown as {
				probeAgent: () => Promise<BinaryPresence>;
				latestSession: () => Promise<{ ok: true; id: string }>;
			};
			services.probeAgent = async () => {
				await gate;
				return "present";
			};
			// What Codex's own index says is the newest thread in this worktree.
			services.latestSession = async () => ({ ok: true, id: "thread-1" });
			const d = createDispatcher(engine);
			const project = repo.upsertProject(db, { repoPath: dir, name: "R", defaultBranch: "main" });
			const task = repo.createTask(db, {
				projectId: project!.id,
				name: "race",
				slug: "race",
				branch: "race",
				baseBranch: "main",
				worktreePath: dir,
			});
			const reapedTab = (terminalId: string, agentSessionId: string | null) => {
				const s = repo.createSession(db, {
					taskId: task.id,
					agentId: "codex",
					terminalId,
					agentSessionId,
					cwd: dir,
				});
				repo.updateSession(db, s.id, { exitedAt: 1, exitReason: "reaped" });
			};
			reapedTab("term-reaped", null);
			const updates: string[][] = [];
			engine.sendTaskUpdated = (id) => {
				const sessions = taskSessionAgents(db, engine.services.pty, id);
				updates.push(taskGlyphs({ agentId: "codex", ...sessions }));
			};
			const openSessions = () =>
				repo
					.listSessionsByTask(db, task.id)
					.filter((s) => s.exitedAt == null)
					.map((s) => s.terminalId);
			// engine.ts's messenger launch, for a task whose last session has no id.
			const message = () =>
				spawnAgentInTask(engine.services, () => {}, {
					taskId: task.id,
					agentId: "codex",
					resume: true,
					prompt: "[Ateam] Message from another agent.",
				});
			const restore = (terminalId = "term-reaped") =>
				d.handle(CH.ptyRestoreSession, [{ taskId: task.id, terminalId }]) as Promise<{
					terminalId: string;
				}>;
			const cleanup = () => {
				release();
				return rm(dir, { recursive: true, force: true });
			};
			return { reapedTab, spawned, release, openSessions, message, restore, cleanup, updates };
		}

		it("publishes one replacement icon when restoring a tab with no saved conversation ID", async () => {
			const r = await racingCodex();
			try {
				r.release();
				await r.restore();
				expect(r.updates).toEqual([["codex"]]);
			} finally {
				await r.cleanup();
			}
		});

		it("a restore gets the tab the message launch just opened", async () => {
			const r = await racingCodex();
			try {
				const launched = r.message();
				const restored = r.restore();
				r.release();
				const [a, b] = await Promise.all([launched, restored]);
				expect(b).toEqual(a);
				expect(r.spawned).toHaveLength(1);
				expect(r.spawned[0]?.args?.join(" ")).toContain("resume 'thread-1'");
				expect(r.openSessions()).toEqual([a.terminalId]);
			} finally {
				await r.cleanup();
			}
		});

		it("a message launch behind a restore keeps its work for that tab", async () => {
			const r = await racingCodex();
			try {
				const restored = r.restore();
				await Bun.sleep(0);
				const message = r.message();
				r.release();
				await expect(message).rejects.toBeInstanceOf(ResumeInFlightError);
				const back = await restored;
				expect(r.spawned).toHaveLength(1);
				expect(r.openSessions()).toEqual([back.terminalId]);
			} finally {
				await r.cleanup();
			}
		});

		// One caller knows the id (a tab whose Stop named it), the other only asks
		// for the newest conversation: they still meet once the scan answers.
		it("a resume by id and a resume of the newest meet on the same thread", async () => {
			const r = await racingCodex();
			try {
				r.reapedTab("term-named", "thread-1");
				const launched = r.message();
				const restored = r.restore("term-named");
				r.release();
				const [a, b] = await Promise.all([launched, restored]);
				expect(b).toEqual(a);
				expect(r.spawned).toHaveLength(1);
			} finally {
				await r.cleanup();
			}
		});
	});

	// `restored` is a one-way door: the strip lists `stranded`/`reaped` and
	// nothing else. So it must not be stamped until the replacement tab is
	// actually up — otherwise a launch that fails (the agent's CLI is gone from
	// this machine) retires the conversation with nothing to show for it, and
	// there is no second chance to bring it back.
	it("keeps a tab restorable when the relaunch fails", async () => {
		const db = createTestDb();
		const { engine, spawned } = makeEngine(db, "absent");
		const d = createDispatcher(engine);
		const project = repo.upsertProject(db, { repoPath: "/r/m", name: "M" });
		const task = repo.createTask(db, {
			projectId: project!.id,
			name: "t",
			slug: "t",
			branch: "t",
			baseBranch: "main",
			worktreePath: "/r/m/wt",
		});
		const dead = repo.createSession(db, {
			taskId: task.id,
			agentId: "opencode",
			terminalId: "term-dead",
			agentSessionId: "conv-1",
			cwd: "/r/m/wt",
		});
		repo.updateSession(db, dead.id, { exitedAt: 1, exitReason: "stranded" });

		await expect(
			d.handle(CH.ptyRestoreSession, [{ taskId: task.id, terminalId: "term-dead" }]),
		).rejects.toThrow(/not on PATH/);

		expect(spawned).toHaveLength(0);
		expect(repo.getSessionByTerminal(db, "term-dead")?.exitReason).toBe("stranded");
		// Still on the strip: install the agent, click again, get the tab back.
		expect(
			((await d.handle(CH.ptyListRestorable, [task.id])) as { terminalId: string }[]).map(
				(x) => x.terminalId,
			),
		).toEqual(["term-dead"]);
	});

	it("refuses to restore a tab that was closed on purpose", async () => {
		const db = createTestDb();
		const { engine } = makeEngine(db);
		const d = createDispatcher(engine);
		const project = repo.upsertProject(db, { repoPath: "/r/c", name: "C" });
		const task = repo.createTask(db, {
			projectId: project!.id,
			name: "t",
			slug: "t",
			branch: "t",
			baseBranch: "main",
			worktreePath: "/r/c/wt",
		});
		const s = repo.createSession(db, {
			taskId: task.id,
			agentId: "claude",
			terminalId: "term-closed",
			cwd: "/r/c/wt",
		});
		repo.updateSession(db, s.id, { exitedAt: 1, exitReason: "closed" });

		expect(
			d.handle(CH.ptyRestoreSession, [{ taskId: task.id, terminalId: "term-closed" }]),
		).rejects.toThrow(/not restorable/);
	});

	// Closing a tab is the one ending that means "I am done with this". The
	// engine reads this stamp back instead of guessing why a PTY went away.
	it("marks a killed session closed, so a restart cannot offer it back", async () => {
		const db = createTestDb();
		const { engine } = makeEngine(db);
		const d = createDispatcher(engine);
		const project = repo.upsertProject(db, { repoPath: "/r/d", name: "D" });
		const task = repo.createTask(db, {
			projectId: project!.id,
			name: "t",
			slug: "t",
			branch: "t",
			baseBranch: "main",
			worktreePath: "/r/d/wt",
		});
		repo.createSession(db, {
			taskId: task.id,
			agentId: "claude",
			terminalId: "term-1",
			cwd: "/r/d/wt",
		});

		await d.handle(CH.ptyKill, ["term-1"]);
		expect(repo.getSessionByTerminal(db, "term-1")?.exitReason).toBe("closed");
	});

	it("throws on an unknown method", () => {
		const { engine } = makeEngine(createTestDb());
		const d = createDispatcher(engine);
		expect(d.handle("does:not-exist", [])).rejects.toThrow(/Unknown method/);
	});

	it("lists tasks and moves a card, emitting taskUpdated", async () => {
		const db = createTestDb();
		const { engine, taskUpdated } = makeEngine(db);
		const d = createDispatcher(engine);

		const project = repo.upsertProject(db, { repoPath: "/r/a", name: "A", defaultBranch: "main" });
		const task = repo.createTask(db, {
			projectId: project!.id,
			name: "do a thing",
			slug: "do-a-thing",
			branch: "do-a-thing",
			baseBranch: "main",
			worktreePath: "/r/a/.ateam/worktrees/do-a-thing",
		});

		const listed = (await d.handle(CH.tasksList, [project!.id])) as Array<{ id: string }>;
		expect(listed.map((t) => t.id)).toEqual([task.id]);

		const moved = (await d.handle(CH.tasksSetColumn, [task.id, "review"])) as { column: string };
		expect(moved.column).toBe("review");
		// The extracted handler must still broadcast the move.
		expect(taskUpdated).toContain(task.id);
		// …and it persisted.
		expect(repo.getTask(db, task.id)?.column).toBe("review");
	});

	it("leaves archived tasks out of the list, lists them apart, and brings one back", async () => {
		const db = createTestDb();
		const { engine, taskUpdated } = makeEngine(db);
		const d = createDispatcher(engine);
		const project = repo.upsertProject(db, { repoPath: "/r/a", name: "A", defaultBranch: "main" });
		const make = (name: string) =>
			repo.createTask(db, {
				projectId: project!.id,
				name,
				slug: name,
				branch: name,
				baseBranch: "main",
				worktreePath: `/r/a/.ateam/worktrees/${name}`,
			});
		const kept = make("kept");
		const shelved = make("shelved");

		const archived = (await d.handle(CH.tasksSetArchived, [shelved.id, true])) as {
			archivedAt: number | null;
		};
		expect(archived.archivedAt).not.toBeNull();
		// The engine turns this into a removal for an archived task (sendTaskUpdated).
		expect(taskUpdated).toContain(shelved.id);

		const listed = (await d.handle(CH.tasksList, [project!.id])) as Array<{ id: string }>;
		expect(listed.map((t) => t.id)).toEqual([kept.id]);
		const shelf = (await d.handle(CH.tasksListArchived, [project!.id])) as Array<{ id: string }>;
		expect(shelf.map((t) => t.id)).toEqual([shelved.id]);
		// Cleanup still weighs it: idle worktrees are what it reclaims.
		const candidates = (await d.handle(CH.tasksCleanupCandidates, [project!.id])) as Array<{
			task: { id: string };
		}>;
		expect(candidates.map((c) => c.task.id).sort()).toEqual([kept.id, shelved.id].sort());

		await d.handle(CH.tasksSetArchived, [shelved.id, false]);
		const after = (await d.handle(CH.tasksList, [project!.id])) as Array<{ id: string }>;
		expect(after.map((t) => t.id).sort()).toEqual([kept.id, shelved.id].sort());
		expect(await d.handle(CH.tasksListArchived, [project!.id])).toEqual([]);
	});

	it("registers no project rows for an empty db", async () => {
		const { engine } = makeEngine(createTestDb());
		const d = createDispatcher(engine);
		expect(await d.handle(CH.projectsList, [])).toEqual([]);
	});

	// The phone's "New project" git-inits an empty folder and registers it BEFORE
	// anything is cloned into it, so the row is born with no GitHub identity — and
	// that identity is the only thing that merges this repo's copies across engines
	// into one board card. Listing must repair it, or the board shows the repo twice
	// forever. Repairing must NOT reorder the sidebar, which sorts on lastOpenedAt.
	it("repairs a project's GitHub identity on list without touching lastOpenedAt", async () => {
		const dir = await mkdtemp(join(tmpdir(), "ateam-identity-"));
		try {
			const db = createTestDb();
			const { engine } = makeEngine(db);
			const d = createDispatcher(engine);

			const older = (await d.handle(CH.projectsRegister, [join(dir, "older"), { init: true }])) as {
				id: string;
			};
			const project = (await d.handle(CH.projectsRegister, [
				join(dir, "repo"),
				{ init: true },
			])) as { id: string; githubOwner: string | null };
			// Born identity-less: `git init` alone has no origin to read one from.
			expect(project.githubOwner).toBeNull();
			const openedAt = repo.getProject(db, project.id)?.lastOpenedAt;

			// …and now the repo is cloned in, which is when origin appears.
			await gitFor(join(dir, "repo")).addRemote(
				"origin",
				"https://github.com/Clawnify/TaskWindow.git",
			);

			const listed = (await d.handle(CH.projectsList, [])) as Array<{
				id: string;
				githubOwner: string | null;
				githubName: string | null;
			}>;
			const healed = listed.find((p) => p.id === project.id);
			expect(healed?.githubOwner).toBe("Clawnify");
			expect(healed?.githubName).toBe("TaskWindow");
			// Persisted, so every later list agrees…
			expect(repo.getProject(db, project.id)?.githubName).toBe("TaskWindow");
			// …and the repair is invisible to the sidebar's ordering.
			expect(repo.getProject(db, project.id)?.lastOpenedAt).toBe(openedAt!);
			expect(listed.map((p) => p.id)).toEqual([project.id, older.id]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	// Cleanup used to hide everything its rule rejected, so an unmerged or busy
	// worktree was simply not offered. The list is now the whole project and the
	// rule only advises — that is the difference this asserts.
	it("offers every task for cleanup, flagging only the sweep-safe ones", async () => {
		const db = createTestDb();
		const { engine } = makeEngine(db);
		// One live terminal, so "merged but the agent is still in it" is real.
		(engine.services.pty as unknown as { has: (id: string) => boolean }).has = (id) =>
			id === "live-term";
		const d = createDispatcher(engine);

		const project = repo.upsertProject(db, { repoPath: "/r/c", name: "C", defaultBranch: "main" });
		const mk = (name: string) =>
			repo.createTask(db, {
				projectId: project!.id,
				name,
				slug: name,
				branch: name,
				baseBranch: "main",
				// Nonexistent path: the git probe is guarded and reads a vanished
				// worktree as clean, which is the behaviour we want asserted here.
				worktreePath: `/r/c/.ateam/worktrees/${name}`,
			});

		const ongoing = mk("ongoing"); // todo, no PR → not merged
		const swept = mk("swept");
		repo.updateTask(db, swept.id, { column: "merged", prNumber: 7, prState: "merged" });
		const busy = mk("busy");
		repo.updateTask(db, busy.id, { column: "merged", prState: "merged" });
		repo.createSession(db, {
			taskId: busy.id,
			agentId: "claude",
			terminalId: "live-term",
			cwd: "/r/c",
		});

		const list = (await d.handle(CH.tasksCleanupCandidates, [project!.id])) as Array<{
			task: { id: string; prState: string | null; prNumber: number | null };
			recommended: boolean;
			reason: string;
			terminalId: string | null;
		}>;

		// Every task is listed — nothing is filtered out of the decision any more.
		expect(list.map((c) => c.task.id).sort()).toEqual([ongoing.id, swept.id, busy.id].sort());

		const by = (id: string) => list.find((c) => c.task.id === id)!;
		expect(by(swept.id).recommended).toBe(true);
		expect(by(ongoing.id)).toMatchObject({ recommended: false, reason: "not merged" });
		expect(by(busy.id)).toMatchObject({ recommended: false, reason: "agent still active" });
		// The live PTY rides along so the dialog can show the conversation.
		expect(by(busy.id).terminalId).toBe("live-term");
		expect(by(ongoing.id).terminalId).toBeNull();
		// The factors the user decides on come from the task itself.
		expect(by(swept.id).task.prNumber).toBe(7);
		expect(by(swept.id).task.prState).toBe("merged");
	});

	// The row's "N changed" came from the stored git snapshot, which a probe of a
	// vanished folder never updates (and which also counts committed differences
	// from main), while `recommended` reads `git status` live. So a recommended
	// row could claim 210 changes. Where the verdict looked at the tree, the row
	// must carry the same count.
	it("gives each merged row the change count the verdict saw, not a stale snapshot", async () => {
		const dir = await mkdtemp(join(tmpdir(), "ateam-cleanup-count-"));
		try {
			const db = createTestDb();
			const { engine } = makeEngine(db);
			const d = createDispatcher(engine);
			const project = repo.upsertProject(db, { repoPath: dir, name: "D", defaultBranch: "main" });
			const stale = { ahead: 3, behind: 0, dirty: 210, updatedAt: 1 };
			const mk = (name: string, worktreePath: string, dirty: number) => {
				const t = repo.createTask(db, {
					projectId: project!.id,
					name,
					slug: name,
					branch: name,
					baseBranch: "main",
					worktreePath,
				});
				repo.updateTask(db, t.id, {
					column: "merged",
					prState: "merged",
					gitStatus: { ...stale, dirty },
				});
				return t;
			};
			const vanished = mk("vanished", join(dir, "gone"), 210);
			// The project folder is a repo with work of its own, and a task folder
			// inside it is a plain folder again (its worktree removed, a tool's
			// settings file written back). Its verdict must not count the project's.
			await gitFor(dir).raw(["init", "-q"]);
			await Bun.write(join(dir, "project-only.txt"), "p");
			const strandedTree = join(dir, "stranded");
			await Bun.write(join(strandedTree, ".claude", "settings.local.json"), "{}");
			const stranded = mk("stranded", strandedTree, 5);
			const cleanTree = join(dir, "clean");
			await gitFor(dir).raw(["init", "-q", cleanTree]);
			const clean = mk("clean", cleanTree, 2);
			const dirtyTree = join(dir, "dirty");
			await gitFor(dir).raw(["init", "-q", dirtyTree]);
			await Bun.write(join(dirtyTree, "a.txt"), "a");
			await Bun.write(join(dirtyTree, "b.txt"), "b");
			const dirty = mk("dirty", dirtyTree, 0);

			const list = (await d.handle(CH.tasksCleanupCandidates, [project!.id])) as Array<{
				task: { id: string; gitStatus: { dirty: number } | null };
				recommended: boolean;
				reason: string;
			}>;
			const by = (id: string) => list.find((c) => c.task.id === id)!;

			// Folder already gone: nothing to lose, and no count to show.
			expect(by(vanished.id)).toMatchObject({
				recommended: true,
				reason: "merged, worktree folder already gone",
			});
			expect(by(vanished.id).task.gitStatus).toBeNull();
			// Folder there but no longer a worktree: as gone, said as such.
			expect(by(stranded.id)).toMatchObject({
				recommended: true,
				reason: "merged, folder is no longer a git worktree",
			});
			expect(by(stranded.id).task.gitStatus).toBeNull();
			// On disk and clean: the stored 2 gives way to what git status says.
			expect(by(clean.id).recommended).toBe(true);
			expect(by(clean.id).task.gitStatus?.dirty).toBe(0);
			// On disk and dirty: the count is the real one, and the reason says it.
			expect(by(dirty.id)).toMatchObject({
				recommended: false,
				reason: "2 uncommitted/untracked changes",
			});
			expect(by(dirty.id).task.gitStatus?.dirty).toBe(2);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	// A brand-new project from a client with no native folder dialog (the phone): the
	// folder doesn't exist yet, so register+init must create it before git-initing.
	it("creates the folder and inits a repo when registering a brand-new project", async () => {
		const { engine } = makeEngine(createTestDb());
		const d = createDispatcher(engine);
		const base = await mkdtemp(join(tmpdir(), "ateam-newproj-"));
		const path = join(base, "fresh-project"); // does not exist yet
		expect(existsSync(path)).toBe(false);
		try {
			const project = (await d.handle(CH.projectsRegister, [path, { init: true }])) as {
				name: string;
			};
			expect(existsSync(join(path, ".git"))).toBe(true); // created AND git-inited
			expect(project.name).toBe("fresh-project");
		} finally {
			await rm(base, { recursive: true, force: true });
		}
	});

	// A conflicted rebase, a hook that rejects the commit, a merge that fails after
	// absorbing the base: each throws but can leave the tree changed. The card's diff
	// and git status must still be re-read, or they show the state from before.
	it("refreshes a task's git status even when commit, update or merge fails", async () => {
		const db = createTestDb();
		const { engine } = makeEngine(db);
		const refreshed: { id: string; force?: boolean }[] = [];
		const wired = engine as unknown as {
			worktreeSweep: unknown;
			services: { mergeQueue: unknown };
		};
		wired.worktreeSweep = {
			refresh: async (id: string, opts?: { force?: boolean }) => {
				refreshed.push({ id, force: opts?.force });
				return null;
			},
		};
		wired.services.mergeQueue = {
			enqueue: async () => {
				throw new Error("merge failed after absorbing the base");
			},
		};
		const d = createDispatcher(engine);
		const project = repo.upsertProject(db, {
			repoPath: "/r/never-exists",
			name: "N",
			defaultBranch: "main",
		});
		if (!project) throw new Error("project was not created");
		const task = repo.createTask(db, {
			projectId: project.id,
			name: "fails",
			slug: "fails",
			branch: "fails",
			baseBranch: "main",
			// No such folder: commit and update both throw from git.
			worktreePath: "/r/never-exists/.ateam/worktrees/fails",
		});

		for (const [channel, args] of [
			[CH.gitCommit, [task.id, "msg"]],
			[CH.gitUpdate, [task.id]],
			[CH.gitMerge, [task.id, "squash"]],
		] as const) {
			refreshed.length = 0;
			await expect(d.handle(channel, [...args])).rejects.toThrow();
			expect(refreshed).toEqual([{ id: task.id, force: true }]);
		}
	});

	// Push used to send HEAD to the branch the task began with, so a second branch
	// cut in the same worktree landed on the first one's pull request.
	it("pushes the branch checked out, not the one the task began with", async () => {
		const tmp = await makeTempRepoPair();
		try {
			const db = createTestDb();
			const { engine } = makeEngine(db);
			(engine as unknown as { worktreeSweep: unknown }).worktreeSweep = { refresh: async () => null };
			const project = repo.upsertProject(db, {
				repoPath: tmp.work,
				name: "P",
				defaultBranch: "main",
			});
			if (!project) throw new Error("project was not created");
			const task = repo.createTask(db, {
				projectId: project.id,
				name: "first",
				slug: "first",
				branch: "first",
				baseBranch: "main",
				worktreePath: tmp.work,
			});
			const onOrigin = async (branch: string) =>
				(await tmp.git.raw(["ls-remote", "origin", `refs/heads/${branch}`])).split("\t")[0];
			const d = createDispatcher(engine);

			await tmp.git.checkoutLocalBranch("first");
			const first = await commitFile(tmp.work, "one.txt", "1\n", "first");
			await d.handle(CH.gitPush, [task.id]);
			await tmp.git.checkoutLocalBranch("second");
			const second = await commitFile(tmp.work, "two.txt", "2\n", "second");
			await d.handle(CH.gitPush, [task.id]);

			expect(await onOrigin("first")).toBe(first);
			expect(await onOrigin("second")).toBe(second);
		} finally {
			await tmp.cleanup();
		}
	});
});

// One terminal, two clients (the desktop and the phone on a box). Each serveRpc
// connection passes its own client id; the dispatcher must let the PTY follow
// the client in use rather than whichever reported its size last.
describe("pty sizing across clients", () => {
	function makeSpyEngine() {
		const calls: string[] = [];
		const engine = {
			services: {
				db: createTestDb(),
				pty: {
					has: () => true,
					write: (id: string, data: string) => calls.push(`write ${id} ${data}`),
					resize: (id: string, c: number, r: number) => calls.push(`resize ${id} ${c}x${r}`),
				},
				followUps: { arm() {}, discard() {} },
				pendingSeeds: new Map(),
				worktreeGuard: new WorktreeGuard(),
				hooks: {},
				mergeQueue: {},
				loopRunner: { describe: () => [] },
				probeAgent: async () => "present",
				refreshPath: async () => false,
			},
			on: () => () => {},
			ptyReady: () => Promise.resolve(),
			sendTaskUpdated: () => {},
			sendLoopsUpdated: () => {},
		} as unknown as Engine;
		return { engine, calls };
	}

	it("a second viewer's size is held back until it types, then restored on return", async () => {
		const { engine, calls } = makeSpyEngine();
		const d = createDispatcher(engine);
		const desk = { client: "desk" };
		const phone = { client: "phone" };
		await d.handle(CH.ptyResize, ["t", 200, 50], desk);
		await d.handle(CH.ptyResize, ["t", 40, 20], phone);
		expect(calls).toEqual(["resize t 200x50"]);
		// Typing on the phone applies its size before the keystroke lands.
		await d.handle(CH.ptyWrite, ["t", "y"], phone);
		expect(calls.slice(1)).toEqual(["resize t 40x20", "write t y"]);
		// Typing on the desktop takes it back, no window resize needed.
		await d.handle(CH.ptyWrite, ["t", "z"], desk);
		expect(calls.slice(3)).toEqual(["resize t 200x50", "write t z"]);
	});

	it("a disconnected owner releases the size; a call with no context still works", async () => {
		const { engine, calls } = makeSpyEngine();
		const d = createDispatcher(engine);
		await d.handle(CH.ptyResize, ["t", 200, 50], { client: "desk" });
		await d.handle(CH.ptyResize, ["t", 40, 20], { client: "phone" });
		d.release("desk");
		await d.handle(CH.ptyResize, ["t", 40, 21], { client: "phone" });
		expect(calls).toEqual(["resize t 200x50", "resize t 40x21"]);
		// No context (an older caller): one anonymous viewer, last writer wins.
		const e = makeSpyEngine();
		const d2 = createDispatcher(e.engine);
		await d2.handle(CH.ptyResize, ["t", 10, 10]);
		await d2.handle(CH.ptyResize, ["t", 11, 11]);
		await d2.handle(CH.ptyWrite, ["t", "k"]);
		expect(e.calls).toEqual(["resize t 10x10", "resize t 11x11", "write t k"]);
	});

	it("loops:delete archives the loop's task when a move asks, and only then", async () => {
		const db = createTestDb();
		const { engine, taskUpdated } = makeEngine(db);
		(engine.services as unknown as { loopRunner: unknown }).loopRunner = {
			describe: () => [],
			deleteUserLoop: (id: string) => {
				repo.deleteLoop(db, id);
				return [];
			},
		};
		const d = createDispatcher(engine);
		const project = repo.upsertProject(db, { repoPath: "/r/m", name: "M", defaultBranch: "main" });
		const seed = (n: string) => {
			const task = repo.createTask(db, {
				projectId: project!.id,
				name: n,
				slug: n,
				branch: n,
				baseBranch: "main",
				worktreePath: `/r/m/.ateam/worktrees/${n}`,
			});
			repo.ensureLoop(db, {
				id: `loop-${n}`,
				definitionId: `loop-${n}`,
				scopeKey: null,
				kind: "user",
				templateId: "agent-session",
				name: n,
				projectId: project!.id,
				config: { prompt: "p", taskId: task.id },
				enabled: true,
			});
			return task.id;
		};
		const moved = seed("moved");
		const deleted = seed("deleted");

		await d.handle(CH.loopsDelete, ["loop-moved", { archiveTask: true }]);
		expect(repo.getTask(db, moved)?.archivedAt).toBeNumber();
		expect(taskUpdated).toEqual([moved]);

		// A plain delete, as the Loops panel's trash button sends it (and as an
		// RPC carries a missing option: null), leaves the task as it was.
		await d.handle(CH.loopsDelete, ["loop-deleted", null]);
		expect(repo.getTask(db, deleted)?.archivedAt ?? null).toBeNull();
		expect(repo.getLoop(db, "loop-deleted")).toBeUndefined();
	});

	describe("loop schedules", () => {
		const update = (input: Record<string, unknown>) =>
			createDispatcher(makeEngine(createTestDb()).engine).handle(CH.loopsUpdate, [
				{ id: "l1", ...input },
			]);

		it("rejects an interval under a minute", async () => {
			await expect(update({ intervalMs: 30_000 })).rejects.toThrow("at least 1 minute");
		});
		it("rejects an interval and a calendar together", async () => {
			await expect(
				update({ intervalMs: 60_000, cron: "0 9 * * *", timeZone: "UTC" }),
			).rejects.toThrow("not both");
		});
		it("rejects a calendar without a zone, a bad zone, or a bad pattern", async () => {
			await expect(update({ cron: "0 9 * * *" })).rejects.toThrow("time zone");
			await expect(update({ cron: "0 9 * * *", timeZone: "Mars/Olympus" })).rejects.toThrow(
				"Invalid schedule",
			);
			await expect(update({ cron: "every morning", timeZone: "UTC" })).rejects.toThrow(
				"Invalid schedule",
			);
			await expect(update({ cron: "* * * * * *", timeZone: "UTC" })).rejects.toThrow(
				"Invalid schedule",
			);
		});
		it("rejects a calendar that never comes round", async () => {
			await expect(update({ cron: "0 9 31 2 *", timeZone: "UTC" })).rejects.toThrow("never runs");
		});
	});
});

it("creates one linked worktree for concurrent issue starts and finds it after reopening the dispatcher", async () => {
	const tmp = await makeTempRepoPair();
	const db = createTestDb();
	const { engine, spawned } = makeEngine(db);
	try {
		const project = repo.upsertProject(db, {
			repoPath: tmp.work,
			name: "R",
			defaultBranch: "main",
			githubOwner: "Acme",
			githubName: "Repo",
		})!;
		const input = {
			projectId: project.id,
			name: "Fix issue",
			issueNumber: 42,
			description: "The issue details",
			agentId: "claude",
		};
		const dispatcher = createDispatcher(engine);
		type Result = {
			task: { id: string; issueUrl: string; description: string; worktreePath: string };
			created: boolean;
		};
		const results = (await Promise.all([
			dispatcher.handle(CH.tasksCreateFromIssue, [input]),
			dispatcher.handle(CH.tasksCreateFromIssue, [input]),
		])) as Result[];
		expect(results.map((r) => r.created)).toEqual([true, false]);
		expect(results[0]!.task.id).toBe(results[1]!.task.id);
		expect(results[0]!.task.issueUrl).toBe("https://github.com/acme/repo/issues/42");
		expect(results[0]!.task.description).toBe(input.description);
		expect(existsSync(results[0]!.task.worktreePath)).toBe(true);
		expect(repo.listTasks(db, project.id)).toHaveLength(1);
		expect(spawned).toHaveLength(0);
		const again = (await createDispatcher(engine).handle(CH.tasksCreateFromIssue, [
			input,
		])) as Result;
		expect(again.created).toBe(false);
		expect(again.task.id).toBe(results[0]!.task.id);
		// Starting an archived issue's task again brings it back to the board,
		// rather than handing over a task no board shows.
		repo.updateTask(db, again.task.id, { archivedAt: Date.now() });
		const back = (await dispatcher.handle(CH.tasksCreateFromIssue, [input])) as Result & {
			task: { archivedAt: number | null };
		};
		expect(back.created).toBe(false);
		expect(back.task.archivedAt).toBeNull();
		expect(repo.listTasks(db, project.id)).toHaveLength(1);
		await expect(
			dispatcher.handle(CH.tasksCreateFromIssue, [{ ...input, issueNumber: -1 }]),
		).rejects.toThrow("Invalid GitHub issue number");
		expect(repo.listTasks(db, project.id)).toHaveLength(1);
	} finally {
		await Promise.all(engine.services.pendingSeeds.values());
		await tmp.cleanup();
	}
});

describe("pty:boxShell", () => {
	// The box's own shell: one per box, reopened while it lives, replaced once it ends.
	async function boxShellSetup() {
		const { engine, spawned } = makeEngine(createTestDb());
		const dir = await mkdtemp(join(tmpdir(), "ateam-box-shell-"));
		const live = new Set<string>();
		const services = engine.services as unknown as {
			userDataDir: string;
			pty: { has: (t: string) => boolean; spawn: (o: { terminalId: string }) => void };
		};
		services.userDataDir = dir;
		services.pty.has = (t) => live.has(t);
		const spawn = services.pty.spawn;
		services.pty.spawn = (o) => {
			spawn(o);
			live.add(o.terminalId);
		};
		const open = async () =>
			(await createDispatcher(engine).handle(CH.ptyBoxShell, [])) as { terminalId: string };
		return { spawned, live, open, cleanup: () => rm(dir, { recursive: true, force: true }) };
	}

	it("opens one login shell in the home folder, and reopens it while it lives", async () => {
		const box = await boxShellSetup();
		try {
			const first = await box.open();
			// A second client, or the same one after an engine restart (a fresh dispatcher).
			expect(await box.open()).toEqual(first);
			expect(box.spawned).toHaveLength(1);
			expect(box.spawned[0]).toMatchObject({
				terminalId: first.terminalId,
				cwd: homedir(),
				args: ["-l"],
			});
		} finally {
			await box.cleanup();
		}
	});

	it("starts a fresh one once the old one has ended", async () => {
		const box = await boxShellSetup();
		try {
			const first = await box.open();
			box.live.delete(first.terminalId);
			const second = await box.open();
			expect(second.terminalId).not.toBe(first.terminalId);
			expect(box.spawned).toHaveLength(2);
			expect(await box.open()).toEqual(second);
		} finally {
			await box.cleanup();
		}
	});
});

describe("a call made before the PTY daemon has attached", () => {
	// The engine listens first, and the daemon's hello lands a few ms later. A call
	// answered in between read every live terminal as gone: the phone then resumed
	// an agent that was still running, or opened a second box shell.
	it("waits for the attach, then sees the daemon's live terminals", async () => {
		const db = createTestDb();
		const { engine } = makeEngine(db);
		const live = new Set<string>();
		let attach!: () => void;
		const attached = new Promise<void>((r) => {
			attach = r;
		});
		const e = engine as unknown as {
			ptyReady: () => Promise<void>;
			services: { pty: { has: (t: string) => boolean } };
		};
		e.ptyReady = () => attached;
		e.services.pty.has = (t) => live.has(t);
		const dir = "/tmp/ateam-attach-test";
		const project = repo.upsertProject(db, { repoPath: dir, name: "R", defaultBranch: "main" });
		const task = repo.createTask(db, {
			projectId: project!.id,
			name: "busy",
			slug: "busy",
			branch: "busy",
			baseBranch: "main",
			worktreePath: dir,
		});
		repo.createSession(db, { taskId: task.id, agentId: "claude", terminalId: "still-running", cwd: dir });

		const listing = createDispatcher(engine).handle(CH.ptyListForTask, [task.id]) as Promise<
			{ terminalId: string }[]
		>;
		// The daemon's hello: the agent was alive all along.
		live.add("still-running");
		attach();
		expect((await listing).map((s) => s.terminalId)).toEqual(["still-running"]);
	});

	it("restores a stranded named shell tab keeping its label", async () => {
		const db = createTestDb();
		const { engine } = makeEngine(db);
		const d = createDispatcher(engine);
		const dir = "/tmp/ateam-shell-label-restore";
		const project = repo.upsertProject(db, { repoPath: dir, name: "R", defaultBranch: "main" });
		const task = repo.createTask(db, {
			projectId: project!.id,
			name: "dev",
			slug: "dev",
			branch: "dev",
			baseBranch: "main",
			worktreePath: dir,
		});
		const stranded = repo.createSession(db, {
			taskId: task.id,
			agentId: "shell",
			terminalId: "old-shell",
			label: "Dev server",
			cwd: dir,
		});
		repo.updateSession(db, stranded.id, { exitedAt: 2, exitReason: "stranded" });

		const restored = (await d.handle(CH.ptyRestoreSession, [
			{ taskId: task.id, terminalId: "old-shell" },
		])) as { terminalId: string };
		expect(restored.terminalId).not.toBe("old-shell");
		const live = (await d.handle(CH.ptyListForTask, [task.id])) as {
			terminalId: string;
			label?: string | null;
		}[];
		expect(live).toEqual([expect.objectContaining({ terminalId: restored.terminalId, label: "Dev server" })]);
	});
});
