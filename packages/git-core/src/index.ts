export type { DiffFile, DiffInput, DiffResult, FileDiffInput, PatchesInput } from "./diff";
export { diff, fileDiff, patches } from "./diff";
export type { GitCoreErrorCode } from "./errors";
export { errorMessage, GitCoreError } from "./errors";
export { gitFor, refExists, safeRaw } from "./git-client";
export type {
	DetectMergedResult,
	LocalMainResult,
	LocalMainStrategy,
	MergeResult,
	MergeStrategy,
	MergeViaPRInput,
	PrStatus,
} from "./merge";
export { detectMerged, findPr, headBranch, mergeViaPR, prStatus, updateLocalMain } from "./merge";
export type { GithubRepo, ProjectInfo, RemoteRepo } from "./project";

export {
	cloneRepo,
	createGithubRepo,
	detectDefaultBranch,
	detectGithubRepo,
	getOriginUrl,
	initRepository,
	listRemoteRepos,
	parseGithubRepo,
	registerProject,
} from "./project";
export { SerialQueue } from "./serial-queue";
export type {
	BranchState,
	CommitInput,
	PushInput,
	TrackingStatus,
	UpdateFromBaseInput,
	UpdateResult,
} from "./sync";
export {
	branchState,
	commit,
	hasBranchCommits,
	push,
	trackingStatus,
	uncommittedCount,
	uncommittedWorkCount,
	updateFromBase,
} from "./sync";
export type {
	CreateTaskInput,
	RemoveTaskInput,
	RemoveTaskResult,
	SeedWorktreeInput,
	TaskInfo,
} from "./task";
export { createTask, fetchBase, removeTask, restoreWorktree, seedWorktree } from "./task";
export type { GitClient } from "./types";
export { isBranchForName, slugify } from "./util";
export type { WorktreeRecord } from "./worktree-list";
export {
	listGitWorktrees,
	normalizeWorktreePath,
	parseWorktreeList,
} from "./worktree-list";
export {
	defaultWorktreesRoot,
	normalizeWorktreeBaseDir,
	safeResolveWorktreePath,
	worktreesRootFor,
} from "./worktree-paths";
