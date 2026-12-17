/**
 * Files a page loads by relative URL (show_page's `files`, ask_user's
 * `pageFiles`): images, data and scripts already on disk, so their bytes never
 * pass through the model. The desktop serves them beside the page
 * (apps/desktop/src/main/pages.ts), and the page may fetch nothing else.
 *
 * Copied when the page is shown, not read from where the agent left them: a
 * page stays as it was shown after a worktree or a scratch folder is cleaned
 * up, and a later change on disk shows only when the agent shows the page
 * again. A copy is a clone where the filesystem has them (APFS), so it takes no
 * room until either side changes or the original goes: when a worktree is
 * cleaned up, its bytes become the copy's. (macOS copies with `cp -c`: the
 * Node inside Electron 34 never clones, measured; bun does.)
 *
 * Kept outside the database, which stays small: <root>/<page id>/<revision>/
 * <path>, where the revision is the page's `at`. A revision is built in a
 * folder of its own (unchanged files hard-linked from the last one) before the
 * page row names it, so the page served always matches its files, and a
 * failed or interrupted show leaves the page as it was. Folders no saved page
 * names are swept (PageFiles.sweep).
 *
 * What a page may copy from is limited to places its agent already reaches
 * without asking: its task's folder and the temp folders (copyRoots). The
 * engine reads with the user's full rights and the page may send what it holds
 * to any https host, so a path anywhere else (an ssh key, a token file) would
 * let an agent past its own CLI's read permission. Links are followed and the
 * place they lead to is checked.
 *
 * All of them together stay under a budget (MAX_TOTAL_FILES_BYTES, per engine):
 * past it the oldest pages lose their files, and keep their HTML and a marker
 * that says so (PageFiles.trim), which the page's frame shows.
 */
import { constants } from "node:fs";
import {
	copyFile,
	link,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	realpath,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";

export const MAX_PAGE_FILE_BYTES = 10_000_000;
export const MAX_PAGE_FILES_BYTES = 50_000_000;
export const MAX_PAGE_FILES = 1000;
/** Every page's files on one engine. A page of 50 MB is a tenth of it. */
export const MAX_TOTAL_FILES_BYTES = 500_000_000;

/** In a page's folder, beside its revision folders: its files were removed to
 *  free disk. Not a number, so no revision is ever mistaken for it. */
const EVICTED = "evicted";

/** Where a revision's files are. */
const revisionDir = (root: string, pageId: string, at: number) => join(root, pageId, String(at));

const MB = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;

/**
 * Copy a file the caller found where a page may copy from (src.from, a path with
 * no link in it, src.dev and src.ino as it was found). Checking a path and then
 * copying from it are two steps, and a process the agent started can swap the
 * path between them (the file, a folder above it) for a link out. So the file is
 * pinned first: opened without following a link, and only then is the path
 * resolved again, which must give the same path, inside `roots`, naming the file
 * that is open. A path swapped before the open now leads somewhere else than
 * src.from says, and one swapped after cannot change the file already open.
 * The copy is read from that handle and written: a clone takes a path again. A
 * file is at most MAX_PAGE_FILE_BYTES, so it is held whole, and read no further
 * than the size it was found at.
 *
 * Not airtight: swapping out, back and out again inside the few calls between
 * the open and the last check still passes, and only a walk by directory handles
 * (openat), which Node does not offer, closes that. It takes a process built to
 * time it against this code, and a Linux box can read the open file's own path
 * (/proc/self/fd) if that is ever worth adding.
 */
export async function copyChecked(src: Source, to: string, roots: string[]): Promise<void> {
	const changed = () => new Error(`"${src.from}" changed while it was being copied`);
	const fh = await open(src.from, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const s = await fh.stat();
		if (!s.isFile() || s.dev !== src.dev || s.ino !== src.ino) throw changed();
		const real = await realpath(src.from).catch(() => null);
		if (real !== src.from || !within(real, roots)) throw changed();
		const named = await lstat(real).catch(() => null);
		if (!named || named.dev !== s.dev || named.ino !== s.ino) throw changed();
		const buf = Buffer.alloc(src.size);
		let got = 0;
		while (got < src.size) {
			const { bytesRead } = await fh.read(buf, got, src.size - got, got);
			if (!bytesRead) break;
			got += bytesRead;
		}
		// Shorter than it was found: it was cut while copying, and half a file is no copy.
		if (got < src.size) throw changed();
		await writeFile(to, buf, { flag: "wx", mode: 0o600 });
	} finally {
		await fh.close();
	}
}

/** Bytes of the files under a folder (0 when it is not there). */
async function folderBytes(dir: string): Promise<number> {
	let total = 0;
	for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
		const path = join(dir, e.name);
		if (e.isDirectory()) total += await folderBytes(path);
		else if (e.isFile()) total += (await lstat(path).catch(() => null))?.size ?? 0;
	}
	return total;
}

/** Where a page may copy from for a task whose folder is `worktree`. */
export const copyRoots = (worktree: string): string[] => [worktree, tmpdir(), "/tmp", "/var/tmp"];

/** The roots as the filesystem names them (links resolved), the ones that exist. */
async function realRoots(roots: string[]): Promise<string[]> {
	const out: string[] = [];
	for (const root of roots) {
		const real = await realpath(root).catch(() => null);
		if (real) out.push(real);
	}
	return out;
}

const within = (path: string, roots: string[]) =>
	roots.some((root) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep));

/** A path as the page names it ("rows.json", "pages/p025.webp"), checked
 *  before it touches a filesystem path: no absolute paths, no `..`. */
export function servedPathError(path: string): string | null {
	if (path.length > 512) return "is longer than 512 characters";
	for (const seg of path.split("/")) {
		// No dot parts either: a folder's dot files are left out (walk), and a
		// kept file must survive the next revision's walk.
		if (!seg || seg.startsWith("."))
			return 'is not a relative path like "rows.json" or "pages/p025.webp" (no empty or dot parts)';
		// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
		if (/[\\\u0000-\u001f\u007f]/.test(seg)) return "has a backslash or a control character";
	}
	return null;
}

/** Page ids are ours (randomUUID), but the desktop sends them back: never a path. */
const safeId = (id: string) => /^[A-Za-z0-9_-]{1,128}$/.test(id);

/** `dev` and `ino` are the file a copy from outside was checked as (copyChecked);
 *  a kept file is already in the store and has neither. */
export type Source = { from: string; size: number; kept?: boolean; dev?: number; ino?: number };

/** Every file under a folder, by its path inside it; dot files and folders,
 *  names no page could load, and links to folders left out. Stops past the
 *  page's file cap. */
async function walk(
	dir: string,
	prefix: string,
	out: Map<string, Source>,
	/** Where a link may lead (real paths); not given for a folder of our own. */
	roots?: string[],
): Promise<string | null> {
	const entries = await readdir(dir, { withFileTypes: true });
	for (const e of entries) {
		if (servedPathError(e.name)) continue;
		const from = join(dir, e.name);
		const path = prefix ? `${prefix}/${e.name}` : e.name;
		if (e.isDirectory()) {
			const err = await walk(from, path, out, roots);
			if (err) return err;
			continue;
		}
		if (!e.isFile() && !e.isSymbolicLink()) continue;
		let at = from;
		if (e.isSymbolicLink() && roots) {
			const target = await realpath(from).catch(() => null);
			if (!target || !within(target, roots))
				return `"${path}" is a link that leaves the folders a page may copy from`;
			at = target;
		}
		const s = await (e.isSymbolicLink() ? stat(at) : lstat(at)).catch(() => null);
		if (!s?.isFile()) continue;
		out.set(path, { from: at, size: s.size, dev: s.dev, ino: s.ino });
		if (out.size > MAX_PAGE_FILES) return `more than ${MAX_PAGE_FILES} files`;
	}
	return null;
}

/** What is in a revision already, to carry into the next. */
async function listRevision(dir: string): Promise<Map<string, Source>> {
	const out = new Map<string, Source>();
	const missing = await stat(dir).then(
		(s) => !s.isDirectory(),
		() => true,
	);
	if (missing) return out;
	await walk(dir, "", out);
	for (const s of out.values()) s.kept = true;
	return out;
}

export type StagedPageFiles = {
	count: number;
	bytes: number;
	/** The page row now names this revision: drop the others. */
	commit(): Promise<void>;
	/** The page was not saved: drop this revision. */
	abort(): Promise<void>;
};

export type StageResult = { ok: true; staged: StagedPageFiles } | { ok: false; reason: string };

/** One engine's page files, under `root` (<data dir>/page-files). */
export class PageFiles {
	/** Pages being staged, saved and committed: one at a time each, and a
	 *  sweep leaves them alone. */
	private readonly busy = new Map<string, Promise<unknown>>();

	private trimming: Promise<void> | null = null;
	private trimAgain = false;

	constructor(
		readonly root: string,
		private readonly maxTotalBytes = MAX_TOTAL_FILES_BYTES,
	) {}

	/** Whether the page's files were removed to free disk (see trim). */
	async isEvicted(pageId: string): Promise<boolean> {
		if (!safeId(pageId)) return false;
		return stat(join(this.root, pageId, EVICTED)).then(
			() => true,
			() => false,
		);
	}

	/** Run `fn` with the page's files to itself. A revision reads the page,
	 *  stages, saves and commits inside it, so two revisions of one page never
	 *  build the same folder, and no sweep takes a revision not yet saved. */
	async exclusive<T>(pageId: string, fn: () => Promise<T>): Promise<T> {
		const before = this.busy.get(pageId) ?? Promise.resolve();
		const run = before.then(fn, fn);
		const held = run.catch(() => {});
		this.busy.set(pageId, held);
		try {
			return await run;
		} finally {
			if (this.busy.get(pageId) === held) this.busy.delete(pageId);
		}
	}

	/**
	 * Build revision `at` of a page's files: the files of revision `previousAt`
	 * (none for a new page), then each change in order. `{path, from}` serves a
	 * file, or every file of a folder under `path` ("." for beside the page),
	 * replacing what was there; `{path, remove: true}` drops a file or a folder.
	 * Nothing the page serves changes until the caller saves the page and
	 * commits. Call it inside exclusive().
	 */
	async stage(
		pageId: string,
		previousAt: number | undefined,
		changes: unknown,
		at: number,
		/** Where `from` may be (copyRoots of the task). */
		roots: string[],
	): Promise<StageResult> {
		const fail = (reason: string) => ({ ok: false as const, reason: `files: ${reason}` });
		if (changes !== undefined && changes !== null && !Array.isArray(changes))
			return fail('give a list like [{"path": "rows.json", "from": "/abs/rows.json"}]');
		const list = (changes ?? []) as unknown[];
		if (!safeId(pageId)) return fail("bad page id");
		if (list.length > MAX_PAGE_FILES) return fail(`at most ${MAX_PAGE_FILES} entries`);
		// A revision builds on the last one's files, and there are none to build on.
		if (previousAt !== undefined && (await this.isEvicted(pageId)))
			return fail(
				"this page's files were removed to free disk space, so a revision would leave most of them missing; show the page again as a new one (no pageId) with all its files",
			);

		const realFrom = await realRoots(roots);
		const files =
			previousAt === undefined
				? new Map<string, Source>()
				: await listRevision(revisionDir(this.root, pageId, previousAt));

		for (const raw of list) {
			const entry = (raw ?? {}) as { path?: unknown; from?: unknown; remove?: unknown };
			const path = typeof entry.path === "string" ? entry.path.trim() : "";
			const whole = path === ".";
			const pathError = whole ? null : servedPathError(path);
			if (pathError) return fail(`"${path}" ${pathError}`);
			const remove = entry.remove === true;
			const from = typeof entry.from === "string" ? entry.from.trim() : "";
			if (remove === !!from)
				return fail(`"${path}" needs either from (a file or folder) or remove: true`);

			// Whatever was at this path, a file or a folder of them, goes first.
			for (const key of [...files.keys()])
				if (whole || key === path || key.startsWith(`${path}/`)) files.delete(key);
			if (remove) continue;

			if (!isAbsolute(from)) return fail(`"${from}" is not an absolute path`);
			const s = await stat(from).catch(() => null);
			if (!s) return fail(`"${from}" does not exist`);
			// Copied from where it really is, checked now: a link is followed here, once.
			const where = await realpath(from).catch(() => null);
			if (!where || !within(where, realFrom))
				return fail(
					`"${from}" is outside this task's folder and the temp folders, the only places a page copies from; copy it into one of them first`,
				);
			const ws = await stat(where).catch(() => null);
			if (!ws) return fail(`"${from}" does not exist`);
			if (ws.isFile()) {
				if (whole) return fail(`"." takes a folder, and "${from}" is a file`);
				files.set(path, { from: where, size: ws.size, dev: ws.dev, ino: ws.ino });
			} else if (ws.isDirectory()) {
				const found = new Map<string, Source>();
				const err = await walk(where, "", found, realFrom).catch((e: Error) => e.message);
				if (err) return fail(`"${from}": ${err}`);
				if (!found.size) return fail(`the folder "${from}" has no files to serve`);
				for (const [rel, src] of found) files.set(whole ? rel : `${path}/${rel}`, src);
			} else {
				return fail(`"${from}" is neither a file nor a folder`);
			}
			if (files.size > MAX_PAGE_FILES) return fail(`a page serves at most ${MAX_PAGE_FILES} files`);
		}

		// One name per path whatever the filesystem's case rules, and no path
		// both a file and a folder: the same page on a Mac and on a Linux box.
		const lower = new Set<string>();
		const folders = new Set<string>();
		let bytes = 0;
		for (const [path, src] of files) {
			const bad = servedPathError(path);
			if (bad) return fail(`"${path}" ${bad}`);
			const key = path.toLowerCase();
			if (lower.has(key)) return fail(`"${path}" is given twice (paths differ only in case)`);
			lower.add(key);
			const parts = key.split("/");
			for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join("/"));
			if (src.size > MAX_PAGE_FILE_BYTES)
				return fail(
					`"${src.from}" is ${MB(src.size)}; a file can be at most ${MB(MAX_PAGE_FILE_BYTES)} (shrink or crop it)`,
				);
			bytes += src.size;
		}
		for (const key of lower)
			if (folders.has(key)) return fail(`"${key}" is both a file and a folder of other files`);
		if (bytes > MAX_PAGE_FILES_BYTES)
			return fail(
				`the page's files come to ${MB(bytes)}; keep them under ${MB(MAX_PAGE_FILES_BYTES)} (smaller images, fewer pages)`,
			);

		const pageDir = join(this.root, pageId);
		const dir = revisionDir(this.root, pageId, at);
		const dropOthers = async () => {
			if (!files.size) return rm(pageDir, { recursive: true, force: true });
			const names = await readdir(pageDir).catch(() => [] as string[]);
			for (const n of names)
				if (n !== String(at)) await rm(join(pageDir, n), { recursive: true, force: true });
		};
		if (!files.size)
			return {
				ok: true,
				staged: { count: 0, bytes: 0, commit: dropOthers, abort: async () => {} },
			};

		try {
			await rm(dir, { recursive: true, force: true });
			for (const [path, src] of files) {
				const to = join(dir, path);
				await mkdir(dirname(to), { recursive: true });
				// A kept file is never written again, so the link is safe to share.
				if (src.kept) await link(src.from, to).catch(() => copyFile(src.from, to));
				else if (src.dev !== undefined && src.ino !== undefined)
					await copyChecked(src, to, realFrom);
				else await copyFile(src.from, to);
			}
		} catch (e) {
			await rm(dir, { recursive: true, force: true });
			return fail(`could not copy them: ${e instanceof Error ? e.message : String(e)}`);
		}
		return {
			ok: true,
			staged: {
				count: files.size,
				bytes,
				commit: dropOthers,
				abort: () => rm(dir, { recursive: true, force: true }),
			},
		};
	}

	/** A file of revision `at` of a page, or null. */
	async read(pageId: string, at: number, path: string): Promise<Buffer | null> {
		if (!safeId(pageId) || servedPathError(path)) return null;
		const file = join(revisionDir(this.root, pageId, at), path);
		// Only what stage() wrote: plain files, never links out.
		const s = await lstat(file).catch(() => null);
		if (!s?.isFile() || s.size > MAX_PAGE_FILE_BYTES) return null;
		return readFile(file);
	}

	/** Drop the files of pages no longer saved, and revisions their page has
	 *  moved past: what a deleted task or an interrupted show leaves behind.
	 *  `liveAt` reads a saved page's revision now (the database), since a page
	 *  can be revised while the sweep runs. */
	async sweep(liveAt: (pageId: string) => number | undefined): Promise<void> {
		const pages = await readdir(this.root).catch(() => [] as string[]);
		for (const id of pages) {
			const revisions = await readdir(join(this.root, id)).catch(() => [] as string[]);
			// Decided with no await between the check and the reads it rests on.
			if (this.busy.has(id)) continue;
			const at = liveAt(id);
			if (at === undefined) {
				await rm(join(this.root, id), { recursive: true, force: true });
				continue;
			}
			// A revision staged from here on is newer than every name listed.
			for (const r of revisions)
				if (r !== String(at) && r !== EVICTED)
					await rm(join(this.root, id, r), { recursive: true, force: true });
		}
	}

	/**
	 * Keep every page's files under the budget: past it, the pages shown longest
	 * ago lose their files and gain the marker (isEvicted), their HTML staying. One
	 * trim runs at a time; a call during one asks for another when it ends.
	 * `liveAt` is sweep's.
	 */
	trim(liveAt: (pageId: string) => number | undefined): Promise<void> {
		if (this.trimming) {
			this.trimAgain = true;
			return this.trimming;
		}
		const run = (async () => {
			do {
				this.trimAgain = false;
				await this.trimOnce(liveAt);
			} while (this.trimAgain);
		})().finally(() => {
			this.trimming = null;
		});
		this.trimming = run;
		return run;
	}

	private async trimOnce(liveAt: (pageId: string) => number | undefined): Promise<void> {
		// shortcut: sizes every page's live files on each trim; keep a size per
		// revision if pages kept ever run to the tens of thousands.
		const pages: { id: string; at: number; bytes: number }[] = [];
		let total = 0;
		for (const id of await readdir(this.root).catch(() => [] as string[])) {
			// A page being shown counts too: only taking from one waits for its lock.
			const at = liveAt(id);
			if (at === undefined) continue; // no saved page: the sweep's
			const bytes = await folderBytes(revisionDir(this.root, id, at));
			if (!bytes) continue;
			pages.push({ id, at, bytes });
			total += bytes;
		}
		pages.sort((a, b) => a.at - b.at);
		for (const page of pages) {
			if (total <= this.maxTotalBytes) return;
			const freed = await this.exclusive(page.id, async () => {
				// Revised or deleted since it was counted: not the one to take from.
				if (liveAt(page.id) !== page.at) return 0;
				const dir = join(this.root, page.id);
				await rm(dir, { recursive: true, force: true });
				await mkdir(dir, { recursive: true });
				await writeFile(join(dir, EVICTED), "");
				return page.bytes;
			}).catch((e) => {
				console.warn("[page-files] removing a page's files failed:", e);
				return 0;
			});
			total -= freed;
		}
	}
}
