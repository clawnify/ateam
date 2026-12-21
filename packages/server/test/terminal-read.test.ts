import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import type { AteamDb, Task } from "@ateam/db";
import { bootstrap, repo } from "@ateam/db";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Terminal } from "@xterm/headless";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../../db/src/schema";
import { READ_CHARS_MAX, readTerminal, snapshotText } from "../src/terminal-read";

/** What the PTY daemon serves for a terminal of this size that printed `data`. */
async function daemonSnapshot(data: string, cols = 80, rows = 24): Promise<string> {
	const term = new Terminal({ cols, rows, scrollback: 5000, allowProposedApi: true });
	const serialize = new SerializeAddon();
	term.loadAddon(serialize);
	await new Promise<void>((resolve) => term.write(data, resolve));
	const out = serialize.serialize();
	term.dispose();
	return out;
}

describe("snapshotText", () => {
	it("gives the lines a shell shows, colors dropped and wrapped lines whole", async () => {
		const long = `${"x".repeat(79)} ${"y".repeat(70)}`;
		const snap = await daemonSnapshot(
			`$ python3 scripts/qa.py --apply\r\n\x1b[32minfo+qa1: exists\x1b[0m\r\n${long}\r\n$ `,
		);
		expect(await snapshotText(snap, 200)).toEqual({
			lines: ["$ python3 scripts/qa.py --apply", "info+qa1: exists", long, "$"],
			more: false,
			fullScreen: false,
		});
	});

	it("keeps a terminal wider than 80 columns exact, blank cells included", async () => {
		const snap = await daemonSnapshot(`${"b".repeat(290)}\x1b[5Cend\r\n$ `, 300, 40);
		expect((await snapshotText(snap, 200)).lines).toEqual([`${"b".repeat(290)}     end`, "$"]);
	});

	it("gives a full-screen program's screen, and says so", async () => {
		const snap = await daemonSnapshot(
			"$ wizard\r\n\x1b[?1049h\x1b[H\x1b[2JPick a region:\r\n> eu-west",
		);
		const read = await snapshotText(snap, 200);
		expect(read.fullScreen).toBe(true);
		expect(read.lines).toEqual(["Pick a region:", "> eu-west"]);
	});

	it("keeps the newest lines and says older ones were left out", async () => {
		let out = "";
		for (let i = 0; i < 3000; i++) out += `line ${i}\r\n`;
		const read = await snapshotText(await daemonSnapshot(`${out}$ `), 100);
		expect(read.lines).toHaveLength(100);
		expect(read.lines[0]).toBe("line 2901");
		expect(read.lines.at(-1)).toBe("$");
		expect(read.more).toBe(true);
	});

	it("joins a line that wrapped on a wide character at the right edge", async () => {
		const line = `${"a".repeat(79)}日本語`;
		const snap = await daemonSnapshot(`${line}\r\nnext\r\n$ `);
		expect((await snapshotText(snap, 200)).lines).toEqual([line, "next", "$"]);
	});

	it("marks a line whose start scrolled off, rather than pass off a fragment", async () => {
		// Nine 25,000-character lines are 450 rows at the reader's 500 columns,
		// more than the 410 it keeps for 10 lines: the first loses its start.
		const long = (c: string) => c.repeat(25_000);
		const lines = ["a", "b", "c", "d", "e", "f", "g", "h", "i"].map(long);
		const snap = await daemonSnapshot(`${lines.join("\r\n")}\r\n$ `);
		const read = await snapshotText(snap, 10);
		expect(read.lines[0]).toMatch(/^…a+$/);
		expect(read.lines.slice(1)).toEqual([...lines.slice(1), "$"]);
		expect(read.more).toBe(true);
	});

	it("gives the end of one line longer than it keeps, whatever follows it", async () => {
		// 300,000 characters are 600 rows at 500 columns, more than the 210 kept
		// for one line or the 410 kept for two.
		const x = "x".repeat(300_000);
		const glued = await snapshotText(await daemonSnapshot(`${x}$ `), 1);
		expect(glued.lines).toHaveLength(1);
		expect(glued.lines[0]).toMatch(/^…x+\$$/);
		expect(glued.more).toBe(true);
		const prompted = await snapshotText(await daemonSnapshot(`${x}\r\n$ `), 2);
		expect(prompted.lines).toHaveLength(2);
		expect(prompted.lines[0]).toMatch(/^…x+$/);
		expect(prompted.lines[1]).toBe("$");
		const running = await snapshotText(await daemonSnapshot(`${x}\r\n`), 2);
		expect(running.lines).toHaveLength(1);
		expect(running.lines[0]).toMatch(/^…x+$/);
	});

	it("adds no space where a wide character wrapped at the reader's own edge", async () => {
		// One cell short of the reader's 500 columns: 日 does not fit and wraps.
		const line = `${"a".repeat(499)}日本語`;
		const snap = await daemonSnapshot(`${line}\r\n$ `, 600, 24);
		expect((await snapshotText(snap, 200)).lines).toEqual([line, "$"]);
	});

	it("reads an empty terminal as no lines", async () => {
		expect(await snapshotText("", 200)).toEqual({ lines: [], more: false, fullScreen: false });
	});
});

describe("readTerminal", () => {
	let db: AteamDb;
	let task: Task;
	let screens: Record<string, string>;
	let live: Set<string>;
	const read = (terminalId: unknown, lines?: unknown) =>
		readTerminal(
			{
				db,
				isLive: (id) => live.has(id),
				snapshot: async (id) => ({ data: screens[id] ?? "" }),
			},
			{ callerTerminalId: "agent", terminalId, ...(lines !== undefined ? { lines } : {}) },
		);

	beforeEach(async () => {
		const sqlite = new Database(":memory:");
		sqlite.exec("PRAGMA foreign_keys = ON;");
		bootstrap(sqlite);
		db = drizzle(sqlite, { schema }) as unknown as AteamDb;
		const project = repo.upsertProject(db, { repoPath: "/tmp/repo", name: "Repo" });
		if (!project) throw new Error("seed");
		const make = (name: string) =>
			repo.createTask(db, {
				projectId: project.id,
				name,
				slug: name,
				branch: name,
				baseBranch: "main",
				worktreePath: `/tmp/${name}`,
			});
		task = make("shopify");
		const other = make("other");
		const session = (taskId: string, agentId: string, terminalId: string, label?: string) =>
			repo.createSession(db, {
				taskId,
				agentId,
				terminalId,
				cwd: "/tmp",
				...(label ? { label } : {}),
			});
		session(task.id, "claude", "agent");
		session(task.id, "claude", "sibling-agent");
		session(task.id, "shell", "login", "Shopify review login");
		session(task.id, "shell", "plain");
		session(task.id, "shell", "exited");
		session(other.id, "shell", "foreign");
		live = new Set(["agent", "sibling-agent", "login", "plain", "foreign"]);
		screens = {
			login: await daemonSnapshot(
				"% python3 scripts/qa-testers.py --apply\r\nSUPABASE_SERVICE_KEY: got 41 characters\r\nnothing created.\r\n% ",
			),
			"sibling-agent": await daemonSnapshot("agent screen"),
			foreign: await daemonSnapshot("another task"),
		};
	});

	it("reads a live shell tab of the caller's task, under its label", async () => {
		const res = await read("login");
		expect(res.ok).toBe(true);
		expect(res.reason).toStartWith('Shell tab "Shopify review login" (terminalId login)');
		expect(res.reason).toEndWith(
			"\n\n% python3 scripts/qa-testers.py --apply\nSUPABASE_SERVICE_KEY: got 41 characters\nnothing created.\n%",
		);
		expect(res.reason).not.toContain("left out");
	});

	it("says when a shell shows nothing yet", async () => {
		const res = await read("plain");
		expect(res.ok).toBe(true);
		expect(res.reason).toStartWith(
			"Shell tab (terminalId plain) shows nothing yet, or could not be read just now",
		);
	});

	it("refuses agent tabs, other tasks' shells, exited shells and unknown ids", async () => {
		for (const id of ["sibling-agent", "agent", "foreign", "exited", "nope"]) {
			const res = await read(id);
			expect(res.ok).toBe(false);
			expect(res.reason).toContain("is not a live shell tab in your task");
		}
	});

	it("refuses a missing terminalId and a lines out of range", async () => {
		expect((await read(undefined)).ok).toBe(false);
		expect((await read("  ")).ok).toBe(false);
		for (const lines of [0, 2001, 1.5, "50"]) expect((await read("login", lines)).ok).toBe(false);
		expect((await read("login", 2)).reason).toEndWith("\n\nnothing created.\n%");
	});

	it("refuses a caller Ateam does not know", async () => {
		const res = await readTerminal(
			{ db, isLive: () => true, snapshot: async () => ({ data: "" }) },
			{ callerTerminalId: "stranger", terminalId: "login" },
		);
		expect(res.ok).toBe(false);
	});

	it("does not suggest reading further back once at the most lines a read gives", async () => {
		let out = "";
		for (let i = 0; i < 2100; i++) out += `${i}\r\n`;
		screens.login = await daemonSnapshot(`${out}% `);
		expect((await read("login", 100)).reason).toContain("pass a larger lines");
		const atMost = await read("login", 2000);
		expect(atMost.reason).not.toContain("pass a larger lines");
		expect(atMost.reason).toContain("this is as far back as one read goes");
	});

	it("caps an answer at READ_CHARS_MAX, keeping the newest characters", async () => {
		let out = "";
		for (let i = 0; i < 400; i++) out += `${String(i).padStart(3, "0")} ${"z".repeat(195)}\r\n`;
		screens.login = await daemonSnapshot(`${out}% `, 220, 40);
		const res = await read("login", 400);
		const body = res.reason.slice(res.reason.indexOf("\n\n") + 2);
		expect(body.length).toBe(READ_CHARS_MAX);
		expect(body).toStartWith("…");
		expect(body.endsWith(`399 ${"z".repeat(195)}\n%`)).toBe(true);
		expect(res.reason).toContain("an answer stops at");
	});

	it("never starts a capped answer on half of an emoji", async () => {
		// "a", the emoji's two halves, 19,996 "y", "\n%": 20,001 units, so the
		// newest 19,999 start on the emoji's second half.
		screens.login = await daemonSnapshot(`a🙂${"y".repeat(19_996)}\r\n% `);
		const body = (await read("login")).reason.split("\n\n")[1] ?? "";
		expect(body).toStartWith("…y");
		expect(body).not.toMatch(/[\ud800-\udfff]/);
	});

	it("gives the end of a line longer than the cap, not just the prompt after it", async () => {
		screens.login = await daemonSnapshot(`${"x".repeat(300_000)}\r\n% `);
		const res = await read("login");
		const body = res.reason.slice(res.reason.indexOf("\n\n") + 2);
		expect(body).toMatch(/^…x+\n%$/);
		expect(body.length).toBe(READ_CHARS_MAX);
	});
});
