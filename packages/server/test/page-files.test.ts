import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import {
	appendFile,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	stat,
	symlink,
	truncate,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AteamDb, Task } from "@ateam/db";
import { bootstrap, repo } from "@ateam/db";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../../db/src/schema";
import { copyChecked, MAX_PAGE_FILE_BYTES, PageFiles, type Source } from "../src/page-files";
import { applyShowPage, readPageFile, sweepPageFiles } from "../src/pages";
import { applyAskUser } from "../src/questions";

let db: AteamDb;
let task: Task;
let tmp: string;
let src: string;
let store: PageFiles;
const notify = () => {};

beforeEach(async () => {
	const sqlite = new Database(":memory:");
	sqlite.exec("PRAGMA foreign_keys = ON;");
	bootstrap(sqlite);
	db = drizzle(sqlite, { schema }) as unknown as AteamDb;
	const project = repo.upsertProject(db, { repoPath: "/tmp/repo", name: "Repo" });
	if (!project) throw new Error("seed");
	task = repo.createTask(db, {
		projectId: project.id,
		name: "tests",
		slug: "tests",
		branch: "tests",
		baseBranch: "main",
		worktreePath: "/tmp/tests",
	});
	tmp = await mkdtemp(join(tmpdir(), "ateam-page-files-"));
	src = join(tmp, "src");
	store = new PageFiles(join(tmp, "data", "page-files"));
});

afterEach(async () => {
	await rm(tmp, { recursive: true, force: true });
});

/** Write a source file the agent made. */
async function put(rel: string, text: string): Promise<string> {
	const p = join(src, rel);
	await mkdir(dirname(p), { recursive: true });
	await writeFile(p, text);
	return p;
}

const show = (req: Record<string, unknown>, now = Date.now()) =>
	applyShowPage(db, { taskId: task.id, ...req }, notify, now, store);

/** What the page serves at a path, as text (null: nothing there). */
async function served(pageId: string, path: string, taskId = task.id): Promise<string | null> {
	const b64 = await readPageFile(db, store, taskId, pageId, path);
	return b64 === null ? null : Buffer.from(b64, "base64").toString();
}

const latestPageId = () => {
	const id = repo.getTask(db, task.id)?.page?.id;
	if (!id) throw new Error("no page");
	return id;
};

describe("show_page with files", () => {
	it("serves a file and a folder beside the page, copied as they were shown", async () => {
		const rows = await put("rows.json", '{"rows":1}');
		await put("out/p1.webp", "page one");
		await put("out/deep/p2.webp", "page two");
		await put("out/.DS_Store", "junk");
		const res = await show({
			html: "<img src='pages/p1.webp'>",
			files: [
				{ path: "rows.json", from: rows },
				{ path: "pages", from: join(src, "out") },
			],
		});
		expect(res.ok).toBe(true);
		expect(res.reason).toContain("3 files");
		const id = latestPageId();
		expect(await served(id, "rows.json")).toBe('{"rows":1}');
		expect(await served(id, "pages/p1.webp")).toBe("page one");
		expect(await served(id, "pages/deep/p2.webp")).toBe("page two");
		expect(await served(id, "pages/.DS_Store")).toBeNull();

		// A copy: the page keeps what it was shown with.
		await writeFile(rows, '{"rows":2}');
		await rm(join(src, "out"), { recursive: true });
		expect(await served(id, "rows.json")).toBe('{"rows":1}');
		expect(await served(id, "pages/p1.webp")).toBe("page one");
	});

	it('serves a folder\'s files beside the page with "."', async () => {
		await put("review/rows.json", "[]");
		await put("review/img/a.png", "a");
		expect((await show({ html: "x", files: [{ path: ".", from: join(src, "review") }] })).ok).toBe(
			true,
		);
		const id = latestPageId();
		expect(await served(id, "rows.json")).toBe("[]");
		expect(await served(id, "img/a.png")).toBe("a");
	});

	it("revises only the paths named, keeps the HTML when it is left out, and drops old revisions", async () => {
		await put("v1/p1.png", "one");
		await put("v1/p2.png", "two");
		const rows = await put("rows.json", "v1");
		await show(
			{
				title: "Review",
				html: "<p>v1</p>",
				files: [
					{ path: "pages", from: join(src, "v1") },
					{ path: "rows.json", from: rows },
					{ path: "notes.txt", from: await put("notes.txt", "n") },
				],
			},
			100,
		);
		const id = latestPageId();

		// One page re-rendered: only it is named, and the HTML is left as it was.
		const fixed = await put("fixed-p2.png", "two, fixed");
		const res = await show(
			{
				pageId: id,
				files: [
					{ path: "pages/p2.png", from: fixed },
					{ path: "notes.txt", remove: true },
				],
			},
			200,
		);
		expect(res.ok).toBe(true);
		expect(repo.getTaskPage(db, task.id, id)).toMatchObject({
			title: "Review",
			html: "<p>v1</p>",
			at: 200,
		});
		expect(await served(id, "pages/p1.png")).toBe("one");
		expect(await served(id, "pages/p2.png")).toBe("two, fixed");
		expect(await served(id, "rows.json")).toBe("v1");
		expect(await served(id, "notes.txt")).toBeNull();
		expect(await readdir(join(store.root, id))).toEqual(["200"]);

		// A folder replaces everything under its path; an HTML-only revision keeps the files.
		await put("v2/p9.png", "nine");
		await show({ pageId: id, files: [{ path: "pages", from: join(src, "v2") }] }, 300);
		expect(await served(id, "pages/p1.png")).toBeNull();
		expect(await served(id, "pages/p9.png")).toBe("nine");
		await show({ pageId: id, html: "<p>v3</p>" }, 400);
		expect(await served(id, "pages/p9.png")).toBe("nine");
		expect(await served(id, "rows.json")).toBe("v1");
		expect(await readdir(join(store.root, id))).toEqual(["400"]);

		// Removing everything leaves no folder behind.
		await show({ pageId: id, files: [{ path: ".", remove: true }] }, 500);
		expect(existsSync(join(store.root, id))).toBe(false);
		expect(repo.getTaskPage(db, task.id, id)?.html).toBe("<p>v3</p>");
	});

	it("needs html for a new page", async () => {
		const res = await show({ files: [{ path: "a.txt", from: await put("a.txt", "a") }] });
		expect(res.ok).toBe(false);
		expect(res.reason).toContain("html is required");
		expect(repo.listTaskPages(db, task.id)).toEqual([]);
	});

	it("refuses bad entries and leaves the page as it was", async () => {
		const a = await put("a.txt", "a");
		await mkdir(join(src, "empty"));
		await show({ html: "<p>kept</p>", files: [{ path: "a.txt", from: a }] }, 100);
		const id = latestPageId();
		const big = join(src, "big.bin");
		await writeFile(big, "");
		await truncate(big, MAX_PAGE_FILE_BYTES + 1);
		const refusals: [unknown, string][] = [
			[{ path: "a.txt", from: a }, "give a list"],
			[[{ path: "../a.txt", from: a }], "not a relative path"],
			[[{ path: "/etc/a.txt", from: a }], "not a relative path"],
			[[{ path: "x/./a.txt", from: a }], "not a relative path"],
			[[{ path: "a.txt", from: "a.txt" }], "not an absolute path"],
			[[{ path: "a.txt", from: join(src, "missing") }], "does not exist"],
			[[{ path: "a.txt" }], "either from"],
			[[{ path: "a.txt", from: a, remove: true }], "either from"],
			[[{ path: ".", from: a }], "takes a folder"],
			[[{ path: "e", from: join(src, "empty") }], "no files"],
			[[{ path: "big.bin", from: big }], "at most 10.0 MB"],
			[[{ path: "a.txt/b", from: a }], "both a file and a folder"],
			[[{ path: "A.TXT", from: a }], "differ only in case"],
		];
		for (const [files, reason] of refusals) {
			const res = await show({ pageId: id, html: "<p>changed</p>", files }, 200);
			expect(res.ok).toBe(false);
			expect(res.reason).toContain(reason);
		}
		expect(repo.getTaskPage(db, task.id, id)).toMatchObject({ html: "<p>kept</p>", at: 100 });
		expect(await served(id, "a.txt")).toBe("a");
		expect(await readdir(join(store.root, id))).toEqual(["100"]);
	});

	it("refuses a page whose files come to more than the cap", async () => {
		const files = [];
		for (let i = 0; i < 6; i++) {
			const p = join(src, `chunk${i}.bin`);
			await mkdir(src, { recursive: true });
			await writeFile(p, "");
			await truncate(p, 9_000_000);
			files.push({ path: `chunk${i}.bin`, from: p });
		}
		const res = await show({ html: "x", files });
		expect(res.ok).toBe(false);
		expect(res.reason).toContain("54.0 MB");
		expect(repo.listTaskPages(db, task.id)).toEqual([]);
		expect(await readdir(store.root).catch(() => [])).toEqual([]);
	});

	it("serves nothing outside the page's own files, and nothing to another task", async () => {
		await writeFile(join(tmp, "secret.txt"), "secret");
		await show({ html: "x", files: [{ path: "a.txt", from: await put("a.txt", "a") }] }, 100);
		const id = latestPageId();
		for (const path of ["../../../secret.txt", "../100/a.txt", "/a.txt", "", "a.txt/"])
			expect(await served(id, path)).toBeNull();
		// A link someone planted among the files is not followed.
		await symlink(join(tmp, "secret.txt"), join(store.root, id, "100", "link.txt"));
		expect(await served(id, "link.txt")).toBeNull();
		const other = repo.createTask(db, {
			projectId: task.projectId,
			name: "other",
			slug: "other",
			branch: "other",
			baseBranch: "main",
			worktreePath: "/tmp/other",
		});
		expect(await served(id, "a.txt", other.id)).toBeNull();
		expect(await readPageFile(db, store, task.id, "../x", "a.txt")).toBeNull();
	});

	it("builds each revision on the one before when two arrive together", async () => {
		await show({ html: "x", files: [{ path: "a.txt", from: await put("a.txt", "a") }] }, 100);
		const id = latestPageId();
		const b = await put("b.txt", "b");
		const c = await put("c.txt", "c");
		const [one, two] = await Promise.all([
			show({ pageId: id, files: [{ path: "b.txt", from: b }] }, 200),
			show({ pageId: id, files: [{ path: "c.txt", from: c }] }, 200),
		]);
		expect(one.ok && two.ok).toBe(true);
		expect(repo.getTaskPage(db, task.id, id)?.at).toBe(201);
		for (const [path, text] of [
			["a.txt", "a"],
			["b.txt", "b"],
			["c.txt", "c"],
		])
			expect(await served(id, path as string)).toBe(text as string);
		expect(await readdir(join(store.root, id))).toEqual(["201"]);
	});
});

describe("sweeping page files", () => {
	it("drops a deleted task's files and stale revisions, never a page being shown", async () => {
		await show({ html: "x", files: [{ path: "a.txt", from: await put("a.txt", "a") }] }, 100);
		const id = latestPageId();
		await mkdir(join(store.root, id, "50"), { recursive: true });
		await mkdir(join(store.root, "orphan", "1"), { recursive: true });
		await store.sweep((pageId) => repo.getSavedPageMeta(db, pageId)?.page.at);
		expect((await readdir(store.root)).sort()).toEqual([id]);
		expect(await readdir(join(store.root, id))).toEqual(["100"]);

		// Staged and not yet saved: a sweep in the meantime leaves it alone.
		await store.exclusive("staging", async () => {
			await mkdir(join(store.root, "staging", "1"), { recursive: true });
			await store.sweep(() => undefined);
			expect(existsSync(join(store.root, "staging", "1"))).toBe(true);
		});

		repo.deleteTask(db, task.id);
		sweepPageFiles(db, store);
		await Bun.sleep(50);
		expect(existsSync(join(store.root, id))).toBe(false);
	});
});

describe("ask_user with page files", () => {
	it("serves them beside the question's page", async () => {
		const res = await applyAskUser(
			db,
			{
				taskId: task.id,
				text: "Do the rows match?",
				options: ["Yes", "No"],
				page: "<img src='p1.png'>",
				pageFiles: [{ path: "p1.png", from: await put("p1.png", "scan") }],
			},
			notify,
			Date.now(),
			store,
		);
		expect(res.ok).toBe(true);
		expect(res.reason).toContain("1 file");
		const pageId = repo.getTask(db, task.id)?.question?.pageId;
		if (!pageId) throw new Error("no page");
		expect(await served(pageId, "p1.png")).toBe("scan");
	});

	it("refuses files without a page, and a bad file files no question", async () => {
		const a = await put("a.txt", "a");
		const without = await applyAskUser(
			db,
			{ taskId: task.id, text: "Which?", pageFiles: [{ path: "a.txt", from: a }] },
			notify,
			Date.now(),
			store,
		);
		expect(without.ok).toBe(false);
		const bad = await applyAskUser(
			db,
			{
				taskId: task.id,
				text: "Which?",
				page: "<p>x</p>",
				pageFiles: [{ path: "a.txt", from: "relative.txt" }],
			},
			notify,
			Date.now(),
			store,
		);
		expect(bad.ok).toBe(false);
		expect(bad.reason).toStartWith("pageFiles:");
		const t = repo.getTask(db, task.id) as Task;
		expect(t.question).toBeNull();
		expect(t.page).toBeNull();
	});
});

describe("the budget across pages", () => {
	const liveAt = (pageId: string) => repo.getSavedPageMeta(db, pageId)?.page.at;
	/** A store that holds 25 bytes: two 10-byte pages fit, three do not. */
	let small: PageFiles;
	beforeEach(() => {
		small = new PageFiles(join(tmp, "small"), 25);
	});
	const showSmall = async (name: string, at: number, into = small) => {
		const res = await applyShowPage(
			db,
			{
				taskId: task.id,
				html: name,
				files: [{ path: `${name}.txt`, from: await put(`${name}.txt`, "0123456789") }],
			},
			notify,
			at,
			into,
		);
		expect(res.ok).toBe(true);
		return repo.getTask(db, task.id)?.page?.id as string;
	};

	it("takes the files of the oldest pages first, and keeps their HTML", async () => {
		const [a, b, c] = [
			await showSmall("a", 100),
			await showSmall("b", 200),
			await showSmall("c", 300),
		];
		await small.trim(liveAt);
		expect(await small.isEvicted(a)).toBe(true);
		expect(await small.isEvicted(b)).toBe(false);
		expect(await small.isEvicted(c)).toBe(false);
		expect(await small.read(a, 100, "a.txt")).toBeNull();
		expect((await small.read(b, 200, "b.txt"))?.toString()).toBe("0123456789");
		// The page itself is still there to open.
		expect(repo.getTaskPage(db, task.id, a)?.html).toBe("a");
		expect(await readdir(join(small.root, a))).toEqual(["evicted"]);
	});

	it("trims by itself after a show, and counts the page just shown", async () => {
		const a = await showSmall("a", 100);
		await showSmall("b", 200);
		expect(await small.isEvicted(a)).toBe(false); // 20 bytes fit
		await showSmall("c", 300); // 30 do not
		await small.trim(liveAt); // joins the trim that show started
		expect(await small.isEvicted(a)).toBe(true);
	});

	it("takes nothing while the files fit", async () => {
		await showSmall("a", 100);
		const b = await showSmall("b", 200);
		await small.trim(liveAt);
		expect(await small.isEvicted(b)).toBe(false);
		expect(await readdir(small.root)).toHaveLength(2);
	});

	it("leaves a page revised since it was counted, and takes the next oldest", async () => {
		// Shown into a roomy store, so no show trims before this one does.
		const roomy = new PageFiles(small.root);
		const [a, b] = [await showSmall("a", 100, roomy), await showSmall("b", 200, roomy)];
		await showSmall("c", 300, roomy);
		let calls = 0;
		// `a` is counted at 100, then found revised by the time its turn comes.
		await small.trim((id) => (id === a && calls++ > 0 ? 999 : liveAt(id)));
		expect(await small.isEvicted(a)).toBe(false);
		expect(await small.isEvicted(b)).toBe(true);
	});

	it("refuses to revise a page whose files are gone, but not to show a new one", async () => {
		const [a] = [await showSmall("a", 100), await showSmall("b", 200), await showSmall("c", 300)];
		await small.trim(liveAt);
		const revise = await applyShowPage(
			db,
			{ taskId: task.id, pageId: a, html: "a2" },
			notify,
			400,
			small,
		);
		expect(revise.ok).toBe(false);
		expect(revise.reason).toContain("removed to free disk space");
		expect(repo.getTaskPage(db, task.id, a)?.html).toBe("a"); // as it was
		expect((await showSmall("d", 500)).length).toBeGreaterThan(0);
	});

	it("keeps the marker through a sweep while the page is saved, and drops it with the task", async () => {
		const [a] = [await showSmall("a", 100), await showSmall("b", 200), await showSmall("c", 300)];
		await small.trim(liveAt);
		await small.sweep(liveAt);
		expect(await small.isEvicted(a)).toBe(true);
		repo.deleteTask(db, task.id);
		await small.sweep(liveAt);
		expect(existsSync(join(small.root, a))).toBe(false);
	});
});

describe("where a page may copy from", () => {
	// This file is outside every allowed place (not in a worktree under test, not in a temp folder).
	const outside = import.meta.path;
	const refused = /outside this task's folder and the temp folders/;

	it("refuses a file or folder elsewhere on the machine, and saves no page", async () => {
		for (const from of [outside, dirname(outside)]) {
			const res = await show({ html: "x", files: [{ path: "k", from }] });
			expect(res.ok).toBe(false);
			expect(res.reason).toMatch(refused);
		}
		expect(repo.getTask(db, task.id)?.page).toBeNull();
		expect(existsSync(store.root) ? await readdir(store.root) : []).toEqual([]);
	});

	it("is not fooled by .. in the path", async () => {
		const sneaky = `${tmp}/../../../../../../../../../../etc/hosts`;
		const res = await show({ html: "x", files: [{ path: "h", from: sneaky }] });
		expect(res.ok).toBe(false);
		expect(res.reason).toMatch(refused);
	});

	it("follows a link to where it leads: out is refused, in is fine", async () => {
		await mkdir(src, { recursive: true });
		await symlink(outside, join(src, "leak.txt"));
		const direct = await show({ html: "x", files: [{ path: "k", from: join(src, "leak.txt") }] });
		expect(direct.ok).toBe(false);
		expect(direct.reason).toMatch(refused);

		const inFolder = await show({ html: "x", files: [{ path: "d", from: src }] });
		expect(inFolder.ok).toBe(false);
		expect(inFolder.reason).toContain("is a link that leaves the folders a page may copy from");
		expect(repo.getTask(db, task.id)?.page).toBeNull();

		// A link between two allowed places is an ordinary file.
		const real = await put("real.txt", "inside");
		await rm(join(src, "leak.txt"));
		await symlink(real, join(src, "alias.txt"));
		const ok = await show({ html: "x", files: [{ path: "a.txt", from: join(src, "alias.txt") }] });
		expect(ok.ok).toBe(true);
		expect(await served(latestPageId(), "a.txt")).toBe("inside");
	});

	it("copies from the task's own folder even where that is not a temp folder", async () => {
		const wt = join(tmp, "worktree");
		await mkdir(join(wt, "out"), { recursive: true });
		await mkdir(join(tmp, "elsewhere"), { recursive: true });
		await writeFile(join(wt, "out", "a.txt"), "mine");
		await writeFile(join(tmp, "elsewhere", "b.txt"), "not mine");
		// Roots are what the caller says: here only the worktree, not the temp folder holding it.
		const roots = [wt];
		const stage = (from: string) =>
			store.exclusive("p1", () => store.stage("p1", undefined, [{ path: "f", from }], 100, roots));
		const inside = await stage(join(wt, "out", "a.txt"));
		expect(inside.ok).toBe(true);
		if (inside.ok) await inside.staged.abort();
		const outsideRoots = await stage(join(tmp, "elsewhere", "b.txt"));
		expect(outsideRoots.ok).toBe(false);
	});
});

describe("copying what was checked", () => {
	/** The file as stage found it: by its real path, with the identity it had then. */
	const checked = async (from: string): Promise<Source> => {
		const real = await realpath(from);
		const s = await stat(real);
		return { from: real, size: s.size, dev: s.dev, ino: s.ino };
	};
	/** Where a page may copy from, as stage resolves them. */
	const roots = () => realpath(tmp).then((r) => [r]);

	it("copies the file it checked, and no more than the size it checked", async () => {
		const from = join(src, "a.txt");
		await mkdir(src, { recursive: true });
		await writeFile(from, "hello");
		const source = await checked(from);
		await appendFile(from, " and then some, after the check");
		await copyChecked(source, join(tmp, "out.txt"), await roots());
		expect(await readFile(join(tmp, "out.txt"), "utf8")).toBe("hello");
	});

	it("refuses a file cut short after the check, rather than keeping half of it", async () => {
		const from = join(src, "a.txt");
		await mkdir(src, { recursive: true });
		await writeFile(from, "hello world");
		const source = await checked(from);
		await truncate(from, 5);
		await expect(copyChecked(source, join(tmp, "out.txt"), await roots())).rejects.toThrow(
			/changed while/,
		);
		expect(existsSync(join(tmp, "out.txt"))).toBe(false);
	});

	it("copies an empty file", async () => {
		const from = join(src, "empty.txt");
		await mkdir(src, { recursive: true });
		await writeFile(from, "");
		await copyChecked(await checked(from), join(tmp, "empty.out"), await roots());
		expect(await readFile(join(tmp, "empty.out"), "utf8")).toBe("");
	});

	it("refuses a path swapped for a link after the check", async () => {
		const from = join(src, "a.txt");
		await mkdir(src, { recursive: true });
		await writeFile(from, "inside");
		const source = await checked(from);
		// The swap an agent's background process makes between the check and the copy.
		await rm(from);
		await symlink(import.meta.path, from);
		await expect(copyChecked(source, join(tmp, "out.txt"), await roots())).rejects.toThrow();
		expect(existsSync(join(tmp, "out.txt"))).toBe(false);
	});

	it("refuses a path swapped for another file after the check", async () => {
		const from = join(src, "a.txt");
		await mkdir(src, { recursive: true });
		await writeFile(from, "inside");
		await writeFile(join(src, "other.txt"), "somewhere else");
		const source = await checked(from);
		await rename(join(src, "other.txt"), from);
		await expect(copyChecked(source, join(tmp, "out.txt"), await roots())).rejects.toThrow(
			/changed while/,
		);
		expect(existsSync(join(tmp, "out.txt"))).toBe(false);
	});

	it("refuses a folder swapped for a link on the way to the file", async () => {
		await mkdir(join(src, "d"), { recursive: true });
		await writeFile(join(src, "d", "f.txt"), "inside");
		const source = await checked(join(src, "d", "f.txt"));
		// A file of the same name, somewhere the page may not copy from.
		await mkdir(join(tmp, "elsewhere"), { recursive: true });
		await writeFile(join(tmp, "elsewhere", "f.txt"), "not for the page");
		await rename(join(src, "d"), join(src, "gone"));
		await symlink(join(tmp, "elsewhere"), join(src, "d"));
		await expect(copyChecked(source, join(tmp, "out.txt"), await roots())).rejects.toThrow(
			/changed while/,
		);
		expect(existsSync(join(tmp, "out.txt"))).toBe(false);
	});

	it("refuses a file found through a folder that was already swapped for a link", async () => {
		// The walk lists d as a folder, d is swapped for a link, and the walk then
		// records the files it finds through the link with the identity they have there.
		await mkdir(join(src, "d"), { recursive: true });
		await writeFile(join(src, "d", "f.txt"), "inside");
		await mkdir(join(tmp, "elsewhere"), { recursive: true });
		await writeFile(join(tmp, "elsewhere", "f.txt"), "not for the page");
		await rename(join(src, "d"), join(src, "gone"));
		await symlink(join(tmp, "elsewhere"), join(src, "d"));
		const through = join(await realpath(src), "d", "f.txt");
		const s = await stat(through);
		const found: Source = { from: through, size: s.size, dev: s.dev, ino: s.ino };
		// Only the folder it leads to is allowed: the link's own target is not.
		const allowed = [await realpath(src)];
		await expect(copyChecked(found, join(tmp, "out.txt"), allowed)).rejects.toThrow(
			/changed while/,
		);
		expect(existsSync(join(tmp, "out.txt"))).toBe(false);
	});

	it("refuses a file that is no longer inside the places a page may copy from", async () => {
		await mkdir(src, { recursive: true });
		await writeFile(join(src, "a.txt"), "inside");
		const source = await checked(join(src, "a.txt"));
		await expect(copyChecked(source, join(tmp, "out.txt"), [join(tmp, "nowhere")])).rejects.toThrow(
			/changed while/,
		);
	});

	it("shows pages built from copies the same as before", async () => {
		await mkdir(src, { recursive: true });
		await writeFile(join(src, "p.txt"), "page file");
		const res = await show({ html: "x", files: [{ path: "p.txt", from: join(src, "p.txt") }] });
		expect(res.ok).toBe(true);
		expect(await served(latestPageId(), "p.txt")).toBe("page file");
	});
});
