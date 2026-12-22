import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmod, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AteamDb, Task } from "@ateam/db";
import { bootstrap, repo } from "@ateam/db";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../../db/src/schema";
import {
	advanceOrigin,
	commitFile,
	makeTempRepoPair,
	type TempRepo,
} from "../../git-core/test/helpers/temp-repo";
import { type MergeJobInput, MergeQueue, ownPullRequest } from "../src/merge-queue";

// Which pull request a merge is about: the one named in the terminal against the
// one of the task's worktree. Real git; `gh` is a stand-in that knows the pull
// requests listed in prs.txt ("number branch url") and logs every merge.
const FAKE_GH = `#!/bin/sh
DIR=$(dirname "$0")
if [ "$2" = "merge" ]; then echo "$*" >> "$DIR/merges.log"; exit 0; fi
echo "$*" >> "$DIR/views.log"
SEL="$6"
[ "$5" = "--" ] || SEL=$(git rev-parse --abbrev-ref HEAD)
while read -r NUM BRANCH URL; do
	case "$SEL" in "$NUM"|"$BRANCH"|"$URL")
		printf '{"number":%s,"url":"%s","state":"OPEN","mergeable":"MERGEABLE"}' "$NUM" "$URL"; exit 0 ;;
	esac
done < "$DIR/prs.txt"
echo "no pull requests found" >&2
exit 1
`;
const PRS = `7 task https://github.com/acme/demo/pull/7
8 second https://github.com/acme/demo/pull/8
7 elsewhere https://github.com/acme/other/pull/7
`;

let tmp: TempRepo;
let bin: string;
const savedPath = process.env.PATH;

beforeEach(async () => {
	tmp = await makeTempRepoPair();
	bin = join(tmp.dir, "bin");
	await mkdir(bin);
	await writeFile(join(bin, "gh"), FAKE_GH);
	await chmod(join(bin, "gh"), 0o755);
	await writeFile(join(bin, "prs.txt"), PRS);
	process.env.PATH = `${bin}:${savedPath}`;
	await tmp.git.checkoutLocalBranch("task");
});
afterEach(async () => {
	process.env.PATH = savedPath;
	await tmp.cleanup();
});

describe("ownPullRequest: what a terminal's `gh pr merge` asked for", () => {
	const ask = (pr?: string, worktree = tmp.work) => ownPullRequest(tmp.work, { pr, worktree });

	it("is the task's own when unnamed, or named by number, URL or branch", async () => {
		expect(await ask()).toBe(7);
		expect(await ask("7")).toBe(7);
		expect(await ask("https://github.com/acme/demo/pull/7")).toBe(7);
		expect(await ask("task")).toBe(7);
	});

	it("is not when another one is named, even with the same number elsewhere", async () => {
		expect(await ask("8")).toBeNull();
		expect(await ask("second")).toBeNull();
		expect(await ask("https://github.com/acme/other/pull/7")).toBeNull();
		expect(await ask("999")).toBeNull();
	});

	it("hands gh a name that looks like an option as a name", async () => {
		expect(await ask("--jq=.")).toBeNull();
		expect(await readFile(join(bin, "views.log"), "utf8")).toContain(
			"pr view --json number,url -- --jq=.\n",
		);
	});

	it("is not when typed outside the task's worktree", async () => {
		const second = join(tmp.dir, "second-worktree");
		await tmp.git.raw(["worktree", "add", "-b", "second", second, "main"]);
		expect(await ask("8", second)).toBeNull();
		expect(await ask(undefined, second)).toBeNull();
		expect(await ownPullRequest(tmp.work, {})).toBeNull();
	});

	it("knows the worktree through a symlink", async () => {
		const link = join(tmp.dir, "link");
		await symlink(tmp.work, link);
		expect(await ownPullRequest(link, { worktree: tmp.work })).toBe(7);
	});

	it("follows the branch checked out now, and is none for a branch without one", async () => {
		await tmp.git.checkoutLocalBranch("second");
		expect(await ask("8")).toBe(8);
		expect(await ask("7")).toBeNull();
		await tmp.git.checkoutLocalBranch("no-pr-yet");
		expect(await ask()).toBeNull();
	});
});

describe("MergeQueue merges the pull request of the branch checked out", () => {
	let db: AteamDb;
	let task: Task;
	const job = (over: Partial<MergeJobInput> = {}): MergeJobInput => ({
		task,
		repoPath: tmp.work,
		strategy: "squash",
		updateStrategy: "merge",
		deleteRemoteBranch: false,
		...over,
	});
	const merges = () => readFile(join(bin, "merges.log"), "utf8").catch(() => "");
	const originSha = async (branch: string) =>
		(await tmp.git.raw(["ls-remote", "origin", `refs/heads/${branch}`])).split("\t")[0];

	beforeEach(async () => {
		const sqlite = new Database(":memory:");
		sqlite.exec("PRAGMA foreign_keys = ON;");
		bootstrap(sqlite);
		db = drizzle(sqlite, { schema }) as unknown as AteamDb;
		const project = repo.upsertProject(db, {
			repoPath: tmp.work,
			name: "Repo",
			defaultBranch: "main",
		});
		if (!project) throw new Error("failed to seed project");
		task = repo.createTask(db, {
			projectId: project.id,
			name: "task",
			slug: "task",
			branch: "task",
			baseBranch: "main",
			worktreePath: tmp.work,
		});
		await commitFile(tmp.work, "one.txt", "1\n", "first");
		await tmp.git.push(["-u", "origin", "task"]);
	});

	it("pushes a branch cut later to itself, never onto the task's first branch", async () => {
		// Before: HEAD was pushed to task.branch, a fast-forward here, so the first
		// pull request silently gained the second one's commits.
		const before = await originSha("task");
		await tmp.git.checkoutLocalBranch("second");
		const head = await commitFile(tmp.work, "two.txt", "2\n", "second");

		const res = await new MergeQueue({ db, onTaskUpdated: () => {} }).enqueue(job({ prNumber: 8 }));

		expect(res).toMatchObject({ ok: true, prNumber: 8 });
		expect(await merges()).toBe("pr merge 8 --squash --delete-branch=false\n");
		expect(await originSha("task")).toBe(before);
		expect(await originSha("second")).toBe(head);
	});

	it("stops, touching nothing, when the branch changed while the job waited", async () => {
		await advanceOrigin(tmp);
		await tmp.git.checkoutLocalBranch("second");
		const head = (await tmp.git.revparse(["HEAD"])).trim();

		const res = await new MergeQueue({ db, onTaskUpdated: () => {} }).enqueue(job({ prNumber: 7 }));

		expect(res).toEqual({
			ok: false,
			reason: "not-mergeable",
			message: "asked for PR #7, but this worktree's branch now has PR #8",
		});
		expect(await merges()).toBe("");
		expect((await tmp.git.revparse(["HEAD"])).trim()).toBe(head);
		expect(repo.getTask(db, task.id)?.mergeStatus).toBeNull();
	});
});
