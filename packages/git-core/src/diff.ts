import { copyFile, mkdir, mkdtemp, open, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SimpleGit } from "simple-git";
import { baseRef, safeRaw, worktreeGit } from "./git-client";

export interface DiffFile {
	path: string;
	additions: number;
	deletions: number;
	binary: boolean;
	/** New file not yet tracked by git (won't show in `git diff`). */
	untracked: boolean;
}

export interface DiffResult {
	baseBranch: string | null;
	files: DiffFile[];
}

function parseNumstatInto(raw: string, into: Map<string, DiffFile>): void {
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		const parts = line.split("\t");
		if (parts.length < 3) continue;
		const [addsRaw, delsRaw, ...pathParts] = parts;
		let path = pathParts.join("\t");
		// Renames render as "old => new" or "dir/{old => new}/file".
		const arrow = path.indexOf(" => ");
		if (arrow !== -1) {
			path = path
				.replace(/\{.*? => (.*?)\}/g, "$1")
				.replace(/^.*? => /, "")
				.trim();
		}
		const binary = addsRaw === "-" || delsRaw === "-";
		into.set(path, {
			path,
			additions: binary ? 0 : Number.parseInt(addsRaw ?? "0", 10) || 0,
			deletions: binary ? 0 : Number.parseInt(delsRaw ?? "0", 10) || 0,
			binary,
			untracked: false,
		});
	}
}

/**
 * Line count + binary-ness of a file on disk, the way `git diff --numstat`
 * would report it once added: a trailing partial line counts, and a NUL byte
 * in the first 8000 bytes means binary (git's own heuristic). Streamed, so a
 * stray large untracked file costs I/O, not memory.
 */
async function countNewFile(absPath: string): Promise<{ additions: number; binary: boolean }> {
	const fh = await open(absPath, "r");
	try {
		const buf = Buffer.alloc(64 * 1024);
		let lines = 0;
		let first = true;
		let lastByte = -1;
		for (;;) {
			const { bytesRead } = await fh.read(buf, 0, buf.length, null);
			if (bytesRead === 0) break;
			const chunk = buf.subarray(0, bytesRead);
			if (first) {
				first = false;
				if (chunk.subarray(0, 8000).includes(0)) return { additions: 0, binary: true };
			}
			for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) lines++;
			lastByte = chunk[bytesRead - 1] ?? lastByte;
		}
		if (lastByte !== -1 && lastByte !== 10) lines++;
		return { additions: lines, binary: false };
	} finally {
		await fh.close();
	}
}

export interface DiffInput {
	worktreePath: string;
	/** When provided, includes committed changes vs the base's merge-base (see `baseRef`). */
	baseBranch?: string;
}

/**
 * Paths whose committed changes are already on `base` (a ref from `baseRef`):
 * merging HEAD into base right now would leave each of them exactly as base
 * has it.
 *
 * The merge-base diff can't see this. A squash or rebase merge lands the
 * branch's changes as NEW commits, so the branch tip never becomes an ancestor
 * of base, the merge-base never moves, and every line the branch ever added
 * keeps counting after its PR merged. Asking git what the merge would still
 * contribute answers it from content alone: whatever the merge style, whatever
 * the branch is called, and even after base edits the same files again.
 *
 * `merge-tree --write-tree` (git >= 2.38) merges in memory: no index, no
 * working tree, no lock an agent could trip over. A path the merge would still
 * change counts as still contributing, so it keeps the merge-base numbers it
 * had before this existed, unless base once held HEAD's exact version of it.
 * Returns null when git can't answer (older git), and callers then keep the
 * merge-base numbers for everything.
 *
 * `head` is the commit asked about: HEAD, or a snapshot of the working tree
 * (see `withWorktreeSnapshot`), whose `git` must then be the snapshot's.
 */
async function landedPaths(
	git: SimpleGit,
	base: string,
	head = "HEAD",
): Promise<Set<string> | null> {
	const nameOnly = (raw: string) => raw.split("\n").filter(Boolean);
	const committed = nameOnly(
		await safeRaw(git, ["diff", "--name-only", "--merge-base", base, head]),
	);
	if (committed.length === 0) return new Set();

	let merged: string;
	try {
		// Exit 1 (conflicts) arrives here as output: with --no-messages git
		// writes nothing to stderr, which simple-git reports as success.
		merged = await git.raw([
			"merge-tree",
			"--write-tree",
			"--name-only",
			"--no-messages",
			base,
			head,
		]);
	} catch {
		return null;
	}
	const [tree, ...conflicted] = merged.split("\n").filter(Boolean);
	if (!tree || !/^[0-9a-f]{40,64}$/.test(tree)) return null;

	const stillContributing = new Set(
		nameOnly(await safeRaw(git, ["diff", "--name-only", base, tree])),
	);
	const conflicts = new Set(conflicted);
	const landed = new Set(
		committed.filter((path) => !stillContributing.has(path) && !conflicts.has(path)),
	);

	// A file that landed and was then edited again on base can still look
	// unlanded above: it conflicts when the merge can't line the two up (a file
	// the branch created, or base rewriting the very lines the branch wrote), and
	// it merges cleanly but wrongly when base moved code around the branch's
	// lines, so the merge applies them a second time. Either way it counts as
	// landed when base, at some commit since the fork, held exactly HEAD's
	// version of the file. Only paths base now differs on can qualify: where
	// base is back at the fork's content (a landed change that was reverted) the
	// branch's work is not on base, and where base never touched the path there
	// is nothing to look up.
	const unlanded = committed.filter((path) => !landed.has(path));
	const changedOnBase =
		unlanded.length === 0
			? new Set<string>()
			: new Set(
					nameOnly(
						await safeRaw(git, ["diff", "--name-only", "--no-renames", "--merge-base", head, base]),
					),
				);
	const recheck = unlanded.filter((path) => changedOnBase.has(path));
	if (recheck.length > 0) {
		const headBlobs = new Map<string, string>();
		for (const line of (await safeRaw(git, ["ls-tree", head, "--", ...recheck])).split("\n")) {
			const m = /^\S+ blob (\S+)\t(.+)$/.exec(line);
			if (m?.[1] && m[2]) headBlobs.set(m[2], m[1]);
		}
		// `--raw` lines read ":<mode> <mode> <old blob> <new blob> <status>\t<path>".
		const onBase = await safeRaw(git, [
			"log",
			"--no-renames",
			"--no-abbrev",
			"--format=",
			"--raw",
			base,
			`^${head}`,
			"--",
			...recheck,
		]);
		for (const line of onBase.split("\n")) {
			const m = /^:\S+ \S+ \S+ (\S+) \S+\t(.+)$/.exec(line);
			if (m?.[1] && m[2] && headBlobs.get(m[2]) === m[1]) landed.add(m[2]);
		}
	}
	return landed;
}

/** Untracked files bigger than this stay out of the working-tree snapshot. */
const SNAPSHOT_MAX_UNTRACKED_BYTES = 1024 * 1024;

/**
 * Run `fn` against the working tree captured as a commit on top of HEAD, so
 * `landedPaths` can ask about uncommitted work the way it asks about commits.
 *
 * Without it, an uncommitted file counts in full even when its content is
 * already on base: an agent that commits WIP, switches away for a hotfix and
 * comes back with `reset HEAD~1` leaves the whole feature uncommitted on an
 * old base, after the same work merged from another branch.
 *
 * Only uncommitted paths that base has changed since the fork go into the
 * snapshot: base never touching a path means the path can't have landed
 * there, so the rest stay as HEAD has them. In the usual case (nobody else
 * touched what the agent is editing) that leaves nothing, and no snapshot is
 * built at all. Untracked files over `SNAPSHOT_MAX_UNTRACKED_BYTES` are left
 * out too, so a stray large file is never hashed on every probe; they keep
 * counting as they always did.
 *
 * Nothing here touches the worktree's index, refs or object store. The index
 * is a copy, and every object git writes goes to a temp directory that reads
 * the repo's own objects as alternates; the directory is removed afterwards.
 *
 * `fn` gets null when no snapshot is needed, or git can't build one (no HEAD
 * yet, no index): callers then judge by HEAD alone.
 */
async function withWorktreeSnapshot<T>(
	worktreePath: string,
	git: SimpleGit,
	base: string,
	fn: (snapshot: { git: SimpleGit; commit: string } | null) => Promise<T>,
): Promise<T> {
	// NUL-separated: the paths go back to git verbatim, never C-quoted.
	const paths = (raw: string) => raw.split("\0").filter(Boolean);
	const [tracked, untracked, onBase] = await Promise.all([
		safeRaw(git, ["diff", "--name-only", "-z", "--no-renames", "HEAD"]).then(paths),
		safeRaw(git, ["ls-files", "-z", "--others", "--exclude-standard"]).then(paths),
		safeRaw(git, ["diff", "--name-only", "-z", "--no-renames", "--merge-base", "HEAD", base]).then(
			(raw) => new Set(paths(raw)),
		),
	]);
	const small = await Promise.all(
		untracked
			.filter((path) => onBase.has(path))
			.map((path) =>
				stat(join(worktreePath, path)).then(
					(s) => (s.isFile() && s.size <= SNAPSHOT_MAX_UNTRACKED_BYTES ? path : null),
					() => null,
				),
			),
	);
	const include = [
		...tracked.filter((path) => onBase.has(path)),
		...small.filter((path): path is string => path !== null),
	];
	if (include.length === 0) return fn(null);

	const dir = await mkdtemp(join(tmpdir(), "ateam-snapshot-"));
	try {
		let snapshot: { git: SimpleGit; commit: string } | null = null;
		try {
			const [index, objects] = (
				await git.raw([
					"rev-parse",
					"--path-format=absolute",
					"--git-path",
					"index",
					"--git-path",
					"objects",
				])
			)
				.trim()
				.split("\n");
			if (!index || !objects) throw new Error("no git paths");
			await copyFile(index, join(dir, "index"));
			await mkdir(join(dir, "objects"));
			await writeFile(join(dir, "paths"), include.join("\0"));
			const snap = worktreeGit(worktreePath, {
				env: {
					GIT_INDEX_FILE: join(dir, "index"),
					GIT_OBJECT_DIRECTORY: join(dir, "objects"),
					GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
					GIT_LITERAL_PATHSPECS: "1",
					GIT_AUTHOR_NAME: "Ateam",
					GIT_AUTHOR_EMAIL: "ateam@localhost",
					GIT_COMMITTER_NAME: "Ateam",
					GIT_COMMITTER_EMAIL: "ateam@localhost",
				},
			});
			// -A stages deletions too, for the listed paths only.
			await snap.raw([
				"add",
				"-A",
				`--pathspec-from-file=${join(dir, "paths")}`,
				"--pathspec-file-nul",
			]);
			const tree = (await snap.raw(["write-tree"])).trim();
			const commit = (
				await snap.raw(["commit-tree", "--no-gpg-sign", tree, "-p", "HEAD", "-m", "working tree"])
			).trim();
			if (/^[0-9a-f]{40,64}$/.test(commit)) snapshot = { git: snap, commit };
		} catch {
			/* no snapshot: judge by HEAD alone */
		}
		return await fn(snapshot);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/**
 * What already landed on `base` (a ref from `baseRef`), asked twice:
 * - `committed`: paths whose committed changes landed. Count only the edits on
 *   top of HEAD.
 * - `whole`: paths whose committed AND uncommitted state landed. Nothing left
 *   to count.
 * Either is null when git can't answer.
 */
async function landedSets(
	worktreePath: string,
	git: SimpleGit,
	base: string,
): Promise<{ committed: Set<string> | null; whole: Set<string> | null }> {
	const [committed, whole] = await Promise.all([
		landedPaths(git, base),
		withWorktreeSnapshot(worktreePath, git, base, (snapshot) =>
			snapshot ? landedPaths(snapshot.git, base, snapshot.commit) : Promise.resolve(null),
		),
	]);
	return { committed, whole };
}

/**
 * The combined set of changed files for the diff viewer: everything the branch
 * still contributes to its base, committed or not, plus untracked files.
 *
 * With a base, `diff --merge-base <base>` compares the merge-base with the
 * WORKING TREE, so one pass already covers committed, staged and unstaged
 * edits. The base is `origin/<base>`, or the local branch in a repository with
 * no remote (see `baseRef`). Files whose commits already landed (see
 * `landedPaths`) count only the work done on top of HEAD since, and files
 * whose uncommitted state landed too (see `withWorktreeSnapshot`) don't count
 * at all. Without a base, or when neither ref exists, it falls back to staged
 * plus unstaged changes. Nothing is written to the worktree or its repo.
 */
export async function diff(input: DiffInput): Promise<DiffResult> {
	const git = worktreeGit(input.worktreePath);
	const files = new Map<string, DiffFile>();

	const base = input.baseBranch ? await baseRef(git, input.baseBranch) : null;
	let againstBase = false;
	if (base) {
		try {
			parseNumstatInto(await git.raw(["diff", "--numstat", "--merge-base", base]), files);
			againstBase = true;
		} catch {
			/* no merge-base with it: fall through to local changes */
		}
	}
	let whole: Set<string> | null = null;
	if (againstBase && base) {
		const landed = await landedSets(input.worktreePath, git, base);
		whole = landed.whole;
		for (const path of whole ?? []) files.delete(path);
		const committed = [...(landed.committed ?? [])].filter((path) => !whole?.has(path));
		if (committed.length > 0) {
			for (const path of committed) files.delete(path);
			const sinceHead = new Map<string, DiffFile>();
			parseNumstatInto(await safeRaw(git, ["diff", "--numstat", "HEAD"]), sinceHead);
			for (const path of committed) {
				const file = sinceHead.get(path);
				if (file) files.set(path, file);
			}
		}
	} else {
		// Later sources win on path collisions so counts reflect the working tree.
		parseNumstatInto(await safeRaw(git, ["diff", "--numstat", "--staged"]), files);
		parseNumstatInto(await safeRaw(git, ["diff", "--numstat"]), files);
	}

	// Untracked files never appear in `git diff`; list them explicitly, with
	// every line counted as an addition (what staging them would report).
	const untracked = await safeRaw(git, ["ls-files", "--others", "--exclude-standard"]);
	for (const line of untracked.split("\n")) {
		const path = line.trim();
		if (!path || files.has(path) || whole?.has(path)) continue;
		const counted = await countNewFile(join(input.worktreePath, path)).catch(() => ({
			additions: 0,
			binary: false,
		}));
		files.set(path, {
			path,
			...counted,
			deletions: 0,
			untracked: true,
		});
	}

	return {
		baseBranch: input.baseBranch ?? null,
		files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)),
	};
}

export interface FileDiffInput {
	worktreePath: string;
	file: string;
	baseBranch?: string;
}

/**
 * One file's patch, given the base and what already landed on it. A file that
 * already landed on base shows only what changed since HEAD, or nothing once
 * its uncommitted state landed too, matching the counts `diff` reports for it.
 * With no base, HEAD is what `diff` counts against.
 */
async function filePatch(
	git: SimpleGit,
	base: string | null,
	landed: { committed: Set<string> | null; whole: Set<string> | null } | null,
	file: string,
): Promise<string> {
	if (landed?.whole?.has(file)) return "";
	const patch =
		base && !landed?.committed?.has(file)
			? await safeRaw(git, ["diff", "--merge-base", base, "--", file])
			: await safeRaw(git, ["diff", "HEAD", "--", file]);
	if (patch) return patch;

	// `git diff` is silent on an untracked file (an agent's freshly created
	// file that nothing staged yet). Diff it against nothing instead, which
	// yields a regular "new file" patch. `--no-index` exits 1 on any difference
	// with nothing on stderr, which simple-git reports as success.
	const isUntracked = (
		await safeRaw(git, ["ls-files", "--others", "--exclude-standard", "--", file])
	).trim();
	if (!isUntracked) return patch;
	return safeRaw(git, ["diff", "--no-index", "--", "/dev/null", file]);
}

/** The unified patch for a single file (lazily fetched by the viewer). */
export async function fileDiff(input: FileDiffInput): Promise<string> {
	const git = worktreeGit(input.worktreePath);
	const base = input.baseBranch ? await baseRef(git, input.baseBranch) : null;
	const landed = base ? await landedSets(input.worktreePath, git, base) : null;
	return filePatch(git, base, landed, input.file);
}

export interface PatchesInput {
	worktreePath: string;
	baseBranch?: string;
	/** The files to patch, usually the paths `diff` reported. */
	files: string[];
}

/**
 * Each file's patch, the same text `fileDiff` gives for it, for a reader of the
 * whole change at once (the change steps). What already landed on base is
 * worked out once for all of them rather than once per file: that check merges
 * in memory, and doing it per file made a 40-file change cost 40 merges.
 */
export async function patches(input: PatchesInput): Promise<{ path: string; patch: string }[]> {
	const git = worktreeGit(input.worktreePath);
	const base = input.baseBranch ? await baseRef(git, input.baseBranch) : null;
	const landed = base ? await landedSets(input.worktreePath, git, base) : null;
	const out: { path: string; patch: string }[] = [];
	for (const path of input.files)
		out.push({ path, patch: await filePatch(git, base, landed, path) });
	return out;
}
