// Transport-agnostic request/response dispatcher for the ~26 engine methods
// (everything the renderer's window.ateam calls except the 4 client-native ones
// that need Electron's dialog/clipboard). Lifted verbatim from the desktop's
// ipcMain handlers; the desktop now adapts ipcMain → handle(), and the SSH
// server will adapt a JSON-RPC channel → handle(). One body, many transports.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { getAgent, installAgentCli, isAgentAvailable, listAgents } from "@ateam/agents";
import { repo, type Task } from "@ateam/db";
import {
	cloneRepo,
	commit,
	createGithubRepo,
	detectGithubRepo,
	diff,
	errorMessage,
	fileDiff,
	headBranch,
	GitCoreError,
	getOriginUrl,
	removeTask as gitRemoveTask,
	initRepository,
	listRemoteRepos,
	parseGithubRepo,
	push,
	registerProject,
	uncommittedCount,
	updateFromBase,
} from "@ateam/git-core";
import {
	type AddAccountInput,
	type BoxUpdateStarted,
	CH,
	type CleanupCandidate,
	type CreateGithubIssueInput,
	type CreateIssueTaskInput,
	type CreateLoopInput,
	type CredentialsPatch,
	type CredentialsResult,
	type DirEntryDTO,
	type KanbanColumn,
	type MergeStrategy,
	MIN_CLIENT_PROTOCOL,
	NO_GIT_IDENTITY,
	PROTOCOL_VERSION,
	plainLine,
	type RefreshQuotaInput,
	type RegisterProjectOptions,
	type ReloginAccountInput,
	type RemoveAccountInput,
	type RenameAccountInput,
	type SetDefaultAccountInput,
	type SettingsPatch,
	type SettingsResult,
	SYSTEM_DEFAULT_ACCOUNT_ID,
	type TaskLastReplyDTO,
	type ChangeStepsDTO,
	type TaskPageContentDTO,
	type TaskWait,
	type UpdateLoopInput,
} from "@ateam/protocol";
import { accountEnvFor, resolveLaunchAccountId } from "./accounts";
import { readAgentEffort } from "./agent-effort";
import { installBrowser, openBrowserView } from "./browser";
import { credentialStatuses, credentialsPath, updateCredentials } from "./credentials-file";
import { dotfilesFor, validateDotfiles } from "./dotfiles";
import { createEditorHost, installCodeServer } from "./editor";
import type { Engine } from "./engine";
import { checkRepoAccess, connectGithubToken, githubAccessStatus } from "./github-access";
import { GithubIssues } from "./github-issues";
import { createIssueTask } from "./issue-tasks";
import { childShellEnv, defaultShell, hasResolvedLoginEnv, refreshLoginPath } from "./login-env";
import { nextCronRun } from "./loops/runner";
import { LOOP_TEMPLATES, loopTaskId, readLoopNotes } from "./loops/templates";
import { readPageFile, sweepPageFiles } from "./pages";
import type { ClearProposalRequest, RunTerminalProposalRequest } from "./proposals";
import { createSizeArbiter } from "./pty/size-arbiter";
import { ENGINE_RELEASE } from "./release";
import {
	boardToolsMissing,
	type Services,
	taskSessionAgents,
	toProjectDTO,
	toSessionDTO,
	toTaskDTO,
} from "./services";
import { searchSessions } from "./session-search";
import {
	createTaskInProject,
	liveTabOn,
	resumesSettled,
	type SpawnAgentInput,
	spawnAgentInTask,
	spawnShellInTask,
} from "./sessions";
import { readSettings, settingsPath, updateSettings } from "./settings-file";
import { linkSkill, listSkills } from "./skills";
import { applySetWaiting, clearWaiting } from "./waits";
import { isTimeZone } from "./wall-time";

/**
 * The schedule fields of a loops:create/update, when given: an interval of at
 * least a minute, or a 5-field cron in a real IANA zone that runs again. Never
 * both, so a loop is never half one and half the other.
 */
function checkLoopSchedule(input: { intervalMs?: number; cron?: string; timeZone?: string }): void {
	if (input.cron != null && input.intervalMs != null) {
		throw new Error("A loop runs on an interval or a schedule, not both");
	}
	if (input.intervalMs != null && !(input.intervalMs >= 60_000)) {
		throw new Error("Loop interval must be at least 1 minute");
	}
	if (input.cron == null) return;
	if (!input.timeZone) throw new Error("A scheduled loop needs a time zone");
	let next: number | null;
	try {
		next = nextCronRun({ pattern: input.cron, timeZone: input.timeZone }, Date.now());
	} catch (e) {
		throw new Error(`Invalid schedule: ${e instanceof Error ? e.message : String(e)}`);
	}
	if (next == null) throw new Error("That schedule never runs");
}

/** Project display name from the repo's README H1 (md or HTML), if present. */
function readmeTitle(repoPath: string): string | null {
	// Read as a heading's text: a leading "1." is part of the name, a closing "#" is not.
	const clean = (s: string) => plainLine(`# ${s.replace(/<[^>]+>/g, "")}`).slice(0, 60);
	for (const f of ["README.md", "readme.md", "Readme.md"]) {
		try {
			const txt = readFileSync(join(repoPath, f), "utf8").slice(0, 4000);
			const md = txt.match(/^#\s+(.+?)\s*$/m);
			if (md?.[1]) return clean(md[1]) || null;
			const html = txt.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
			if (html?.[1]) return clean(html[1]) || null;
		} catch {
			/* no readme at this casing */
		}
	}
	return null;
}

function requireTask(services: Services, taskId: string) {
	const task = repo.getTask(services.db, taskId);
	if (!task) throw new Error(`Task not found: ${taskId}`);
	return task;
}

function requireProjectFor(services: Services, projectId: string) {
	const project = repo.getProject(services.db, projectId);
	if (!project) throw new Error(`Project not found: ${projectId}`);
	return project;
}

/** Where install.sh is fetched from, matching the documented one-liner and the
 *  desktop's own SSH install: raw `main`, so a box always runs the current script
 *  even when its own dist is months old. */
const INSTALL_URL =
	"https://raw.githubusercontent.com/clawnify/ateam/main/packages/server/scripts/install.sh";

/** An update is in flight in THIS process (see CH.systemUpdate). */
let updating = false;

/** Who is calling: one id per client connection (a desktop window, the phone). */
export interface CallContext {
	client: string;
	/** A box link's name on this box, from its pairing (cross-box, rpc.ts). */
	linkName?: string | null;
}

export interface Dispatcher {
	/** Method names this dispatcher handles (the non-native CH.* channels). */
	readonly methods: string[];
	/** Invoke a method with its positional args; throws on unknown method. */
	handle(method: string, args: unknown[], ctx?: CallContext): Promise<unknown>;
	/** A client connection went away: release anything it held (its PTY sizing). */
	release(client: string): void;
}

export function createDispatcher(engine: Engine): Dispatcher {
	const { services } = engine;
	const { db, mergeQueue, loopRunner } = services;
	// Injectable for the same reason `probeAgent` is: the real one runs an
	// interactive login shell, and a test must not depend on this machine's.
	const refreshPath =
		services.refreshPath ?? ((opts?: { force?: boolean }) => refreshLoginPath({ db, ...opts }));
	// Lazy: no code-server process exists until the first editor:open.
	const editorHost = createEditorHost(services.userDataDir);
	const githubIssues = new GithubIssues();

	// ---- cleanup: merged + idle + clean is a RECOMMENDATION, not a filter ----
	// The rule below (merged, no live agent session, clean working tree) is the
	// only thing the unattended sweep will delete. The interactive dialog no
	// longer hides everything that fails it: it lists every task and shows this
	// verdict as advice, because whether a worktree is worth keeping turns on
	// factors only the user weighs — how stale it is, whether its PR landed,
	// whether the leftover dirt matters.
	async function cleanupVerdict(task: Task): Promise<{
		recommended: boolean;
		reason: string;
		live: boolean;
		/** What `git status` counted, null if unreadable; absent when not probed. */
		changed?: number | null;
	}> {
		const live = repo.listSessionsByTask(db, task.id).some((s) => services.pty.has(s.terminalId));
		const isMerged = task.column === "merged" || task.prState === "merged";
		if (!isMerged) return { recommended: false, reason: "not merged", live };
		if (live) return { recommended: false, reason: "agent still active", live };
		// Only merged + idle tasks reach the subprocess, so listing everything
		// costs no more git calls than the old pre-filtered list did. The probe
		// never throws: a worktree directory that is gone (deleted by hand, or
		// pruned elsewhere) reads null, where a throw would fail the entire
		// candidate listing. A vanished tree has nothing left to lose, so it
		// stays sweepable.
		const changed = await uncommittedCount(task.worktreePath);
		if (changed) {
			return {
				recommended: false,
				reason: `${changed} uncommitted/untracked change${changed === 1 ? "" : "s"}`,
				live,
				changed,
			};
		}
		const reason =
			changed !== null
				? "merged, clean, no live session"
				: existsSync(task.worktreePath)
					? "merged, folder is no longer a git worktree"
					: "merged, worktree folder already gone";
		return { recommended: true, reason, live, changed };
	}

	// A task is removable by the unattended sweep ONLY when `cleanupVerdict`
	// recommends it — never deleting unmerged work or a task an agent still uses.
	async function classifyForCleanup(projectId: string) {
		// Archived tasks too: idle worktrees are exactly what cleanup reclaims.
		const allTasks = repo.listTasks(db, projectId, { includeArchived: true });
		const removable: typeof allTasks = [];
		const kept: { task: (typeof allTasks)[number]; reason: string }[] = [];
		for (const task of allTasks) {
			const v = await cleanupVerdict(task);
			if (v.recommended) removable.push(task);
			else kept.push({ task, reason: v.reason });
		}
		return { removable, kept };
	}

	/** The box's own shell, in its home folder and outside every project: where a
	 *  first visit signs into gh or a secrets CLI before any project exists. One per
	 *  box. `box-shell` in the data dir names its terminal, so the next call, from any
	 *  client and after any engine restart (the PTY daemon keeps it), reopens it
	 *  rather than starting a second. No session row: those belong to a task. */
	const openBoxShell = () => {
		const record = join(services.userDataDir, "box-shell");
		let kept = "";
		try {
			kept = readFileSync(record, "utf8").trim();
		} catch {
			/* none opened yet */
		}
		if (kept && services.pty.has(kept)) return { terminalId: kept };
		const terminalId = randomUUID();
		services.pty.spawn({
			terminalId,
			shell: defaultShell(),
			args: ["-l"],
			cwd: homedir(),
			env: { ...process.env },
		});
		writeFileSync(record, `${terminalId}\n`);
		return { terminalId };
	};

	const handlers = {
		// ---- projects ----
		[CH.projectsIssues]: async (repository: string, refresh = false) => {
			await refreshPath();
			return githubIssues.list(repository, refresh);
		},
		[CH.projectsCreateIssue]: async (repository: string, input: CreateGithubIssueInput) => {
			await refreshPath();
			return githubIssues.create(repository, input);
		},
		[CH.projectsRegister]: async (repoPath: string, opts?: RegisterProjectOptions) => {
			// "Create a repository here instead" (GitHub-Desktop-style), after the client
			// asked the user. When the folder doesn't exist yet, create it first — a
			// brand-new project from a client with no native folder dialog (the phone).
			// Mirrors the clone handler below, which creates its dest before registering.
			if (opts?.init) {
				if (!existsSync(repoPath)) mkdirSync(repoPath);
				try {
					await initRepository(repoPath);
				} catch (err) {
					// One sentence a client can match (NO_GIT_IDENTITY), not git's.
					if (err instanceof GitCoreError && err.code === "NO_IDENTITY") {
						throw new Error(NO_GIT_IDENTITY);
					}
					throw err;
				}
				// Give the new repo a GitHub origin in the same breath. Without one it is
				// a dead end: no cross-engine identity to merge its copies by, and the
				// composer refuses to put it on a box at all. Best-effort on purpose —
				// if GitHub says no we still register the project, and the returned
				// githubOwner being null is how the client knows it has no remote yet.
				if (opts.createRemote) {
					try {
						await createGithubRepo(repoPath, opts.createRemote);
					} catch {
						/* registered without a remote; the DTO says so */
					}
				}
			}
			const info = await registerProject(repoPath);
			const row = repo.upsertProject(db, {
				repoPath: info.repoPath,
				name: readmeTitle(info.repoPath) ?? basename(info.repoPath),
				defaultBranch: info.defaultBranch,
				githubOwner: info.githubRepo?.owner ?? null,
				githubName: info.githubRepo?.name ?? null,
			});
			return toProjectDTO(row!);
		},
		[CH.projectsClone]: async (input: { cloneUrl: string }) => {
			// Provision a repo onto THIS engine's machine (from its remote URL) so a task
			// can run here. Dest ~/<repo-name> (derived from the URL); if it already
			// exists, treat it as the repo (cloned before) and just register —
			// upsertProject dedupes by repoPath, so a repeat provision is idempotent.
			const name = basename(input.cloneUrl).replace(/\.git$/, "") || "repo";
			const dest = join(homedir(), name);
			if (!existsSync(dest)) {
				try {
					await cloneRepo(input.cloneUrl, dest);
				} catch (err) {
					// "is git/gh installed and authenticated?" covers every cause. When the
					// cause is this box's GitHub access not reaching the repo, say that.
					const gh = parseGithubRepo(input.cloneUrl);
					const repoName = gh ? `${gh.owner}/${gh.name}` : null;
					const [verdict] = repoName ? await checkRepoAccess([repoName]).catch(() => []) : [];
					if (verdict?.access === "none") {
						throw new Error(
							`This box's GitHub access can't see ${repoName}. Connect GitHub on this box with a token that includes it.`,
						);
					}
					throw err;
				}
			}
			const info = await registerProject(dest);
			const row = repo.upsertProject(db, {
				repoPath: info.repoPath,
				name: readmeTitle(info.repoPath) ?? basename(info.repoPath),
				defaultBranch: info.defaultBranch,
				githubOwner: info.githubRepo?.owner ?? null,
				githubName: info.githubRepo?.name ?? null,
			});
			return toProjectDTO(row!);
		},
		[CH.projectsRemoteRepos]: async () => listRemoteRepos(),
		[CH.projectsRemoteUrl]: async (projectId: string) => {
			const project = requireProjectFor(services, projectId);
			return getOriginUrl(project.repoPath);
		},
		[CH.projectsList]: async () => {
			// Repair each row's GitHub identity from its `origin` before answering.
			// That identity is what merges this repo's copies across engines into ONE
			// board card (desktop unify.ts), and capturing it once at register time is
			// not enough: the phone's "New project" git-inits an empty folder and
			// registers it BEFORE anything is cloned into it, so the row is born with
			// no identity and never regains one. The board then shows the same repo
			// twice and "Run on <box>" re-clones a copy the box already has.
			//
			// Safe to do on a list: one `git remote get-url origin` per project, local
			// and offline (30ms for 11 projects, measured), on a call made at board
			// mount and on connect, never polled. That stays well inside the desktop
			// aggregate's 10s merge-read budget, past which an engine drops off the
			// board entirely — which is precisely why detection must not reach the
			// network (see detectGithubRepo). Write only on an actual change, and
			// through updateProject rather than upsertProject, so a repair never bumps
			// lastOpenedAt and reshuffles the sidebar.
			const rows = repo.listProjects(db);
			const identities = await Promise.all(rows.map((p) => detectGithubRepo(p.repoPath)));
			return rows.map((p, i) => {
				const gh = identities[i] ?? null;
				const owner = gh?.owner ?? null;
				const name = gh?.name ?? null;
				let row = p;
				if (owner !== p.githubOwner || name !== p.githubName) {
					row = repo.updateProject(db, p.id, { githubOwner: owner, githubName: name }) ?? p;
				}
				return toProjectDTO({ ...row, name: readmeTitle(row.repoPath) ?? row.name });
			});
		},
		[CH.projectsRemove]: async (id: string) => {
			repo.deleteProject(db, id);
			sweepPageFiles(db, services.pageFiles);
		},

		// ---- tasks ----
		[CH.tasksCreateFromIssue]: async (input: CreateIssueTaskInput) => {
			const result = await createIssueTask(services, engine.sendTaskUpdated, input);
			return {
				task: toTaskDTO(result.task, services.pendingSeeds.has(result.task.id)),
				created: result.created,
			};
		},
		[CH.tasksList]: async (projectId: string) =>
			repo
				.listTasks(db, projectId)
				.map((t) =>
					toTaskDTO(
						t,
						services.pendingSeeds.has(t.id),
						taskSessionAgents(db, services.pty, t.id),
						boardToolsMissing(services.pty, services.boardConnections, t.id),
					),
				),
		[CH.tasksCreate]: async (input: {
			projectId: string;
			name: string;
			baseBranch?: string;
			agentId?: string;
			nameAuto?: boolean;
		}) => {
			const row = await createTaskInProject(services, engine.sendTaskUpdated, input);
			return toTaskDTO(row, services.pendingSeeds.has(row.id));
		},
		[CH.tasksRemove]: async (input: { id: string; deleteBranch?: boolean; force?: boolean }) => {
			const task = requireTask(services, input.id);
			const project = requireProjectFor(services, task.projectId);
			await services.worktreeGuard.remove(task.id, services.pendingSeeds.get(task.id), async () => {
				// Tear down any live agent/shell sessions in this worktree first.
				for (const s of repo.listSessionsByTask(db, task.id)) {
					services.pty.kill(s.terminalId);
				}
				await gitRemoveTask({
					repoPath: project.repoPath,
					worktreePath: task.worktreePath,
					branch: task.branch,
					deleteBranch: input.deleteBranch,
					force: input.force,
				});
			});
			repo.deleteTask(db, task.id);
			sweepPageFiles(db, services.pageFiles);
			// Drop the card from every window (not just the caller's).
			engine.sendTaskRemoved(task.id);
		},
		// The user has actually looked at the task, so it is no longer news. Only
		// the hooks set `isUnread` (on Stop / PermissionRequest); nothing cleared
		// it before, which is why the flag was never worth rendering.
		[CH.tasksMarkRead]: async (id: string) => {
			const row = repo.updateTask(db, id, { isUnread: false });
			engine.sendTaskUpdated(id);
			return toTaskDTO(
				row!,
				false,
				taskSessionAgents(db, services.pty, id),
				boardToolsMissing(services.pty, services.boardConnections, id),
			);
		},
		// The Lead chat (desktop main) reads what a task last said, and messages
		// its agent on the user's behalf. Not on window.ateam: only main calls them.
		[CH.tasksLastReply]: async (id: string): Promise<TaskLastReplyDTO | null> => {
			const task = repo.getTask(db, id);
			if (!task) throw new Error(`Task not found: ${id}`);
			return task.lastReply && task.lastReplyAt
				? { text: task.lastReply, at: task.lastReplyAt }
				: null;
		},
		[CH.tasksPages]: async (id: string) => {
			if (!repo.getTask(db, id)) throw new Error(`Task not found: ${id}`);
			return repo.listTaskPages(db, id);
		},
		[CH.tasksPage]: async (id: string, pageId?: string): Promise<TaskPageContentDTO | null> => {
			const task = repo.getTask(db, id);
			if (!task) throw new Error(`Task not found: ${id}`);
			const page = repo.getTaskPage(db, id, pageId);
			return page && (await services.pageFiles.isEvicted(page.id))
				? { ...page, filesRemoved: true }
				: page;
		},
		// A file a page loads by relative URL (page-files.ts), base64; null when
		// the page serves none at that path.
		[CH.tasksPageFile]: async (
			id: string,
			pageId: string,
			path: string,
		): Promise<string | null> => {
			if (typeof pageId !== "string" || typeof path !== "string") return null;
			return readPageFile(db, services.pageFiles, id, pageId, path);
		},
		// The task's diff as steps; asking starts a write when the diff moved on.
		[CH.tasksChangeSteps]: async (id: string): Promise<ChangeStepsDTO> =>
			engine.changeSteps.get(id),
		[CH.tasksGet]: async (id: string) => {
			const task = repo.getTask(db, id);
			if (!task) throw new Error(`Task not found: ${id}`);
			return toTaskDTO(
				task,
				false,
				taskSessionAgents(db, services.pty, id),
				boardToolsMissing(services.pty, services.boardConnections, id),
			);
		},
		[CH.peersSendFromLead]: async (req: { taskId: string; body: string }) =>
			engine.messageFrom("lead", { to: req.taskId, body: req.body }),
		// An agent on a linked box (cross-box): this box's tasks, and a message to one.
		[CH.peersList]: async (req?: { search?: unknown; recipient?: unknown }) =>
			engine.peersForBox(
				typeof req?.search === "string" && req.search.trim() ? req.search.trim() : undefined,
				typeof req?.recipient === "string" ? req.recipient.trim() : undefined,
			),
		// The user replying to a task's agent from the Lead chat, without opening it.
		[CH.tasksMessage]: async (req: { taskId: string; body: string }) =>
			engine.messageFrom("user", { to: req.taskId, body: req.body }),
		// Any client answering the question a task's agent asked (questions.ts).
		[CH.tasksAnswerQuestion]: async (req: {
			taskId: string;
			questionId: string;
			answer: string | string[] | null;
			via?: "lead";
		}) => {
			// The question's page goes with it (repo.removeTaskQuestion): free its files too.
			const asked = repo.getTask(db, req.taskId)?.question;
			const pageId = asked?.id === req.questionId ? asked.pageId : undefined;
			await engine.answerQuestion(req);
			if (pageId) sweepPageFiles(db, services.pageFiles);
			return toTaskDTO(
				repo.getTask(db, req.taskId)!,
				false,
				taskSessionAgents(db, services.pty, req.taskId),
				boardToolsMissing(services.pty, services.boardConnections, req.taskId),
			);
		},
		// The user created a proposed task or loop, or dismissed it (proposals.ts).
		[CH.tasksClearProposal]: async (req: ClearProposalRequest) => {
			engine.clearProposal(req);
			return toTaskDTO(
				repo.getTask(db, req.taskId)!,
				false,
				taskSessionAgents(db, services.pty, req.taskId),
				boardToolsMissing(services.pty, services.boardConnections, req.taskId),
			);
		},
		// The user confirmed a terminal command proposal: runs atomically on this engine.
		[CH.tasksRunTerminalProposal]: async (req: RunTerminalProposalRequest) => {
			const { terminalId } = engine.runTerminalProposal(req);
			return {
				task: toTaskDTO(
					repo.getTask(db, req.taskId)!,
					false,
					taskSessionAgents(db, services.pty, req.taskId),
					boardToolsMissing(services.pty, services.boardConnections, req.taskId),
				),
				terminalId,
			};
		},
		[CH.tasksDismissTerminalProposal]: async (req: { taskId: string; proposalId: string }) => {
			engine.dismissTerminalProposal(req);
			return toTaskDTO(
				repo.getTask(db, req.taskId)!,
				false,
				taskSessionAgents(db, services.pty, req.taskId),
				boardToolsMissing(services.pty, services.boardConnections, req.taskId),
			);
		},
		// The user parks a task from the sidebar (or clears the wait). The agent's
		// path is the MCP tool; both land in applySetWaiting.
		[CH.tasksSetWaiting]: async (id: string, wait: TaskWait) => {
			const task = repo.getTask(db, id);
			if (!task) throw new Error(`Task not found: ${id}`);
			if (wait == null) {
				if (clearWaiting(db, task)) engine.sendTaskUpdated(id);
			} else {
				const res = applySetWaiting(
					db,
					{ taskId: id, reason: wait.reason, until: wait.until },
					engine.services.waits,
					engine.sendTaskUpdated,
				);
				if (!res.ok) throw new Error(res.reason);
			}
			return toTaskDTO(repo.getTask(db, id)!);
		},
		[CH.tasksSetColumn]: async (id: string, column: KanbanColumn) => {
			const row = repo.updateTask(db, id, { column });
			// Broadcast so every view (board, sidebar) reflects the move — e.g. the
			// "Done" button under the terminal that sends a review task to merged.
			engine.sendTaskUpdated(id);
			return toTaskDTO(
				row!,
				false,
				taskSessionAgents(db, services.pty, id),
				boardToolsMissing(services.pty, services.boardConnections, id),
			);
		},

		[CH.tasksListArchived]: async (projectId: string) =>
			repo.listArchivedTasks(db, projectId).map((t) => toTaskDTO(t)),
		// By hand, either way. Archiving sends a removal and unarchiving an update
		// (see sendTaskUpdated), so every board follows.
		[CH.tasksSetArchived]: async (id: string, archived: boolean) => {
			const row = repo.updateTask(
				db,
				requireTask(services, id).id,
				archived ? { archivedAt: Date.now() } : { archivedAt: null, restoredAt: Date.now() },
			);
			engine.sendTaskUpdated(id);
			return toTaskDTO(
				row!,
				false,
				taskSessionAgents(db, services.pty, id),
				boardToolsMissing(services.pty, services.boardConnections, id),
			);
		},

		// Candidates for the interactive cleanup dialog: EVERY task in the project,
		// each with the sweep's verdict as advice (`recommended`) and the whole
		// task DTO, so the dialog can lay out the factors the user decides on —
		// last activity, PR state, ahead/dirty counts, triage. A live terminalId
		// rides along when the PTY is still around, so the conversation is there
		// to read before deciding, and "Keep & continue" lands back in it.
		[CH.tasksCleanupCandidates]: async (projectId: string): Promise<CleanupCandidate[]> => {
			const out: CleanupCandidate[] = [];
			for (const task of repo.listTasks(db, projectId, { includeArchived: true })) {
				const v = await cleanupVerdict(task);
				const live = repo
					.listSessionsByTask(db, task.id)
					.find((s) => services.pty.has(s.terminalId));
				// The stored snapshot can be weeks stale (a probe of a vanished folder
				// keeps its last value) and counts committed differences from base
				// too, so a recommended row could claim 210 changes. Where the verdict
				// read the tree, the row shows what it read.
				const dto = toTaskDTO(task);
				if (v.changed === null) dto.gitStatus = null;
				else if (v.changed !== undefined && dto.gitStatus) {
					dto.gitStatus = { ...dto.gitStatus, dirty: v.changed };
				}
				out.push({
					task: dto,
					terminalId: live?.terminalId ?? null,
					recommended: v.recommended,
					reason: v.reason,
				});
			}
			return out;
		},
		[CH.tasksCleanupPreview]: async (projectId: string) => {
			const { removable, kept } = await classifyForCleanup(projectId);
			return {
				removed: removable.map((t) => ({ id: t.id, name: t.name, branch: t.branch })),
				kept: kept.map((k) => ({
					id: k.task.id,
					name: k.task.name,
					branch: k.task.branch,
					reason: k.reason,
				})),
			};
		},
		[CH.tasksCleanup]: async (projectId: string) => {
			const project = requireProjectFor(services, projectId);
			const { removable, kept } = await classifyForCleanup(projectId);
			const removed: { id: string; name: string; branch: string }[] = [];
			for (const task of removable) {
				try {
					// force:false → git refuses if the tree somehow became dirty between
					// classify and now; deleteBranch:true (branch -d refuses unmerged).
					await services.worktreeGuard.remove(task.id, services.pendingSeeds.get(task.id), () =>
						gitRemoveTask({
							repoPath: project.repoPath,
							worktreePath: task.worktreePath,
							branch: task.branch,
							deleteBranch: true,
							force: false,
						}),
					);
					repo.deleteTask(db, task.id);
					engine.sendTaskRemoved(task.id);
					removed.push({ id: task.id, name: task.name, branch: task.branch });
				} catch (err) {
					kept.push({ task, reason: errorMessage(err) });
				}
			}
			if (removed.length) sweepPageFiles(db, services.pageFiles);
			return {
				removed,
				kept: kept.map((k) => ({
					id: k.task.id,
					name: k.task.name,
					branch: k.task.branch,
					reason: k.reason,
				})),
			};
		},

		// ---- git ----
		[CH.gitCommit]: async (taskId: string, message: string) => {
			const task = requireTask(services, taskId);
			try {
				return await commit({ worktreePath: task.worktreePath, message });
			} finally {
				// A failed commit can still have staged files or run hooks.
				void engine.worktreeSweep.refresh(task.id, { force: true });
			}
		},
		[CH.gitPush]: async (taskId: string) => {
			const task = requireTask(services, taskId);
			// Onto the branch checked out, not the one the task began with: a push there
			// would put a second branch's commits on the first one's pull request.
			await push({ worktreePath: task.worktreePath, branch: await headBranch(task) });
			void engine.worktreeSweep.refresh(task.id, { force: true });
		},
		[CH.gitUpdate]: async (taskId: string) => {
			const task = requireTask(services, taskId);
			const { engine: engineSettings } = readSettings().settings;
			try {
				return await updateFromBase({
					worktreePath: task.worktreePath,
					baseBranch: task.baseBranch,
					strategy: engineSettings.defaultUpdateStrategy,
				});
			} finally {
				// A conflicted rebase or merge throws but leaves the tree changed.
				void engine.worktreeSweep.refresh(task.id, { force: true });
			}
		},
		[CH.gitMerge]: async (taskId: string, strategy: MergeStrategy) => {
			const task = requireTask(services, taskId);
			const project = requireProjectFor(services, task.projectId);
			const { engine: engineSettings } = readSettings().settings;
			// Serialize through the merge queue: two branches targeting the same
			// base never race; each absorbs the freshly-merged base before merging.
			try {
				return await mergeQueue.enqueue({
					task,
					repoPath: project.repoPath,
					strategy,
					updateStrategy: engineSettings.defaultUpdateStrategy,
					deleteRemoteBranch: engineSettings.deleteRemoteBranchOnMerge,
				});
			} finally {
				// The queue's absorb-base step can fail after changing the tree.
				void engine.worktreeSweep.refresh(task.id, { force: true });
			}
		},
		[CH.gitDiff]: async (taskId: string) => {
			const task = requireTask(services, taskId);
			await engine.worktreeSweep.freshenBase(task);
			return diff({ worktreePath: task.worktreePath, baseBranch: task.baseBranch });
		},
		[CH.gitFileDiff]: async (taskId: string, file: string) => {
			const task = requireTask(services, taskId);
			return fileDiff({ worktreePath: task.worktreePath, file, baseBranch: task.baseBranch });
		},
		[CH.gitStatus]: async (taskId: string) => {
			const task = requireTask(services, taskId);
			// Same probe the background pass uses, sharing its throttle — so
			// re-rendering an open panel can't shell out on every render, and the
			// sweep can't double-probe a worktree the panel just refreshed.
			return (await engine.worktreeSweep.refresh(task.id)) ?? task.gitStatus ?? null;
		},

		// ---- agents ----
		[CH.agentsEffort]: (input: {
			projectId: string;
			agentId: string;
			loopId?: string;
			taskId?: string;
			accountId?: string | null;
		}) => {
			const project = requireProjectFor(services, input.projectId);
			const loop = input.loopId && repo.getLoop(db, input.loopId);
			const taskId =
				input.taskId ??
				(loop && loop.projectId === project.id
					? (loop.config?.taskId ?? loop.config?.lastTaskId)
					: undefined);
			const task = typeof taskId === "string" ? repo.getTask(db, taskId) : undefined;
			const resolvedAccountId = resolveLaunchAccountId(db, input.agentId, {
				requested: input.accountId,
			});
			return readAgentEffort(
				input.agentId,
				task?.projectId === project.id ? task.worktreePath : project.repoPath,
				{
					accountKey: resolvedAccountId ?? SYSTEM_DEFAULT_ACCOUNT_ID,
					accountEnv: accountEnvFor(db, input.agentId, resolvedAccountId),
				},
			);
		},
		[CH.agentsList]: async () => {
			// Opening the picker is the moment the user expects it to be current, and
			// this process's PATH is otherwise a snapshot from when the engine
			// started (login-env.ts). Without this, an agent installed since launch
			// stays greyed out — and greyed out means unselectable, so no launch can
			// ever be attempted to discover otherwise. Rate-limited inside.
			await refreshPath();
			const agents = await listAgents({
				loginShell: !hasResolvedLoginEnv(),
				env: childShellEnv(),
			});
			return agents.map((a) => ({
				id: a.id,
				label: a.label,
				description: a.description,
				available: a.available,
			}));
		},

		// Install an agent's CLI on the machine THIS engine runs on. The desktop
		// used to do this over SSH, which meant it worked for a box and for
		// nothing else: not this Mac, and not the phone, which has no SSH at all.
		// Here it is the same RPC wherever the engine is, exactly as editor:install
		// already installs code-server on the task's own machine.
		//
		// `projectId` only picks the engine (the routing loops:create uses); the
		// install is machine-wide, not scoped to the project.
		[CH.agentsInstall]: async (input: { projectId: string; agentId: string }) => {
			requireProjectFor(services, input.projectId);
			const agent = getAgent(input.agentId);
			if (!agent) throw new Error(`Unknown agent: ${input.agentId}`);
			await installAgentCli(agent, undefined, { env: childShellEnv() });
			// The installer very likely edited a shell profile, so this process's
			// PATH is now stale in the one way that matters. Force past the rate
			// limit: something definitely changed, and the answer below is the
			// client's cue to let the user pick the agent.
			await refreshPath({ force: true });
			return {
				agentId: agent.id,
				available: await isAgentAvailable(agent.bin, undefined, {
					loginShell: !hasResolvedLoginEnv(),
					env: childShellEnv(),
				}),
				...(agent.loginCommand ? { loginCommand: agent.loginCommand } : {}),
			};
		},

		// ---- session search ----
		// "Which session was I working on X?" answered here instead of in a new
		// agent session. Engine-side on purpose: the transcripts live on the
		// machine that ran the agent, so a box searches its own history.
		[CH.searchSessions]: async (input: { projectId: string; query: string; ai?: boolean }) =>
			searchSessions(services, input),

		// ---- skills ----
		// What the agent in a terminal can invoke, read from that agent's own
		// folders on this machine (see skills.ts). Keyed by terminal because the
		// answer depends on the agent AND the folder it runs in (project skills).
		[CH.skillsList]: async (terminalId: string) => {
			const session = repo.getSessionByTerminal(db, terminalId);
			if (!session || session.agentId === "shell") return [];
			const task = repo.getTask(db, session.taskId);
			const root = task?.worktreePath ?? session.cwd;
			// The conversation: minted by Ateam for Claude, else the id the agent's
			// own hooks last reported from this terminal (Codex, Antigravity).
			const sessionId =
				session.agentSessionId ?? repo.latestReportedAgentSessionId(db, terminalId);
			const accountEnv = accountEnvFor(db, session.agentId, session.accountId);
			return listSkills(session.agentId, {
				cwd: session.cwd || root,
				root,
				sessionId,
				env: { ...process.env, ...accountEnv },
			});
		},
		// Writes into this machine's agent skill folders. The desktop routes it to
		// its own engine only: the picked path is a path on the Mac.
		[CH.skillsLink]: async (input: { path: string; dryRun?: boolean }) =>
			linkSkill(input.path, { dryRun: input.dryRun }),

		// ---- system: connect-time handshake ----
		// The client calls this first over a fresh transport and checks
		// protocolVersion before trusting the rest of the surface (see serverHandshake).
		// An app passes the user's time zone (rpc.ts lets it through only from one
		// admitted here, never from another box), kept for the reminders agents set.
		[CH.systemHello]: async (hello?: { timeZone?: unknown }) => {
			const timeZone = hello?.timeZone;
			if (isTimeZone(timeZone) && timeZone !== repo.getSettings(db).userTimeZone) {
				repo.updateSettings(db, { userTimeZone: timeZone });
			}
			await refreshPath();
			const agents = await listAgents({
				loginShell: !hasResolvedLoginEnv(),
				env: childShellEnv(),
			});
			return {
				protocolVersion: PROTOCOL_VERSION,
				installationId: repo.getSettings(db).installationId,
				minClient: MIN_CLIENT_PROTOCOL,
				agents: agents.filter((a) => a.available).map((a) => a.id),
				release: ENGINE_RELEASE,
			};
		},

		// ---- system: replace this engine with the current release ----
		// The phone's only route to a stale box. There is no SSH there, and
		// pty:spawnShell needs a taskId, so nothing without a shell could reach the
		// installer. Every detail below is load-bearing:
		//
		//   detached  the installer STOPS this daemon partway through (that is what
		//             makes an upgrade take effect). As a plain child it would be in
		//             this process's group and die with it, leaving the box on a half
		//             installed dist. setsid is what lets it outlive its own trigger.
		//   log file  for the same reason there is nobody left to stream output to, so
		//             it goes somewhere a human can read afterwards.
		//   clean env the installer must NOT inherit this process's ambient ATEAM_*.
		//             A daemon that install-remote.sh started carries ATEAM_TARBALL
		//             pointing at a dev build in /tmp, and an inherited spawn then
		//             reinstalls that stale tarball and reports success, which is an
		//             update that updates nothing. Observed on a real box, not theory.
		//             A stale ATEAM_VERSION pin would stick the same way.
		//   WS addr   left in place when this process has it. install.sh already carries
		//             an existing unit's address forward when the variable is unset, so
		//             that inheritance (not this) is what usually keeps the phone's
		//             listener alive; this only covers a box with no unit written yet.
		//   --service because a box reachable by phone is one under systemd; that is
		//             what restarts it after an OOM kill. On a Sprite the installer
		//             keeps its Sprite service instead, without restarting it.
		[CH.systemUpdate]: async (): Promise<BoxUpdateStarted> => {
			// Same expression cli.ts resolves the socket with, so the log lands beside the
			// daemon's own even when ATEAM_RPC_SOCK moves it off the default path.
			const dataDir = dirname(process.env.ATEAM_RPC_SOCK ?? join(homedir(), ".ateam", "rpc.sock"));
			const logPath = join(dataDir, "update.log");
			// One at a time. The flag dies with this process a few seconds from now, so
			// it guards the window that matters: a double tap, or two clients at once.
			if (updating) return { started: false, logPath };
			updating = true;
			if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
			const log = openSync(logPath, "a");
			const env = { ...process.env };
			delete env.ATEAM_TARBALL;
			delete env.ATEAM_VERSION;
			spawn("bash", ["-o", "pipefail", "-lc", `curl -fsSL ${INSTALL_URL} | bash -s -- --service`], {
				detached: true,
				stdio: ["ignore", log, log],
				env,
			}).unref();
			return { started: true, logPath };
		},

		// ---- editor: the engine-side half of the in-app editor (code-server on
		// THIS machine). taskId scopes it to an engine (and routes it there); the
		// worktree itself is picked client-side via the URL's ?folder= param. ----
		[CH.editorOpen]: async (taskId: string) => {
			requireTask(services, taskId);
			return editorHost.ensure();
		},
		// Consent-gated: clients call this only after the user said yes to a
		// needsInstall answer. Long-running (a ~200MB download); RPC calls have no
		// per-call timeout, so the client just awaits it.
		[CH.editorInstall]: async (taskId: string) => {
			requireTask(services, taskId);
			await installCodeServer();
		},
		// The box's browser view (noVNC). Nothing to start: install-browser.sh runs
		// it as services. taskId only routes the call to the task's engine.
		[CH.browserSessionSelect]: (taskId: string, terminalId: string, target: unknown) => {
			if (!services.sessionBrowsers) throw new Error("This session has no shared browser.");
			return services.sessionBrowsers.select(taskId, terminalId, target);
		},
		[CH.sharedBrowserView]: async () => openBrowserView(services.userDataDir),
		[CH.browserView]: async (taskId: string, resolveHost?: boolean, terminalId?: string) => {
			const task = requireTask(services, taskId);
			const session = terminalId ? repo.getSessionByTerminal(db, terminalId) : undefined;
			if (session?.taskId === taskId && (session.browserRoute === "own" || session.browserRoute === "own-new" || session.browserRoute === "own-unavailable"))
				return openBrowserView(services.userDataDir);
			if (task.browserHost?.startsWith("mac:"))
				throw new Error("This task uses Chrome on its paired Mac. Open Chrome on that Mac to view its tabs.");
			if (task.browserHost && resolveHost === true) return { host: task.browserHost };
			if (task.browserHost)
				throw new Error(
					"This task uses a shared browser. Open its host in an updated Ateam client.",
				);
			return openBrowserView(services.userDataDir);
		},
		// Consent-gated like editor:install: clients call this only after the user
		// said yes to BROWSER_NOT_INSTALLED_ERROR. Minutes long (apt, Chrome).
		[CH.browserInstall]: async (taskId: string) => {
			requireTask(services, taskId);
			await installBrowser(services.userDataDir);
		},

		// ---- fs / util: server-side, remote-native (browse + attach on the
		// engine's machine, not the client's — the SSH client is on another box) ----
		[CH.fsListDir]: async (path?: string) => {
			// The engine runs as the user (over SSH, in the daemon); browsing its own
			// filesystem is the same access the SSH session already has — no new grant.
			const dir = path ? resolve(path) : homedir();
			const entries: DirEntryDTO[] = [];
			for (const d of readdirSync(dir, { withFileTypes: true })) {
				const full = join(dir, d.name);
				let isDir = d.isDirectory();
				// Follow symlinks-to-dirs (home dirs often symlink project folders);
				// skip broken links rather than fail the whole listing.
				if (!isDir && d.isSymbolicLink()) {
					try {
						isDir = statSync(full).isDirectory();
					} catch {
						continue;
					}
				}
				if (!isDir) continue;
				entries.push({ name: d.name, path: full, isRepo: existsSync(join(full, ".git")) });
			}
			entries.sort((a, b) => a.name.localeCompare(b.name));
			const parent = dirname(dir);
			return { path: dir, parent: parent === dir ? null : parent, entries };
		},
		[CH.utilWriteImageBytes]: async (base64: string, ext?: string) => {
			const safeExt = (ext ?? "png").replace(/[^a-z0-9]/gi, "").toLowerCase() || "png";
			// Stage in the OS temp dir (like Termius): transient, OS-cleaned, and readable
			// by the agent running on this box. The engine also prunes it on startup.
			const dir = join(tmpdir(), "ateam-attachments");
			if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
			// Random name: an attachment is handed to the agent immediately; the engine
			// prunes this dir on startup so temp images never accumulate unboundedly.
			const file = join(dir, `${randomUUID()}.${safeExt}`);
			writeFileSync(file, Buffer.from(base64, "base64"));
			return file;
		},

		// ---- loops (user-scheduled agent sessions) ----
		[CH.loopsList]: () => loopRunner.describe(),
		[CH.loopsSetEnabled]: (id: string, enabled: boolean) => {
			loopRunner.setEnabled(id, enabled);
			engine.sendLoopsUpdated();
			return loopRunner.describe();
		},
		[CH.loopsRunNow]: async (id: string) => {
			await loopRunner.runNow(id);
			engine.sendLoopsUpdated();
			return loopRunner.describe();
		},
		[CH.loopsTemplates]: () =>
			LOOP_TEMPLATES.map((t) => ({
				id: t.id,
				title: t.title,
				description: t.description,
				params: t.params,
			})),
		[CH.loopsCreate]: (input: CreateLoopInput) => {
			// A loop is a user-scheduled agent session: it needs a prompt, a project
			// on THIS engine (that's what makes it local or remote), and a schedule.
			const prompt = typeof input.config?.prompt === "string" ? input.config.prompt.trim() : "";
			if (!prompt) throw new Error("A loop needs a prompt");
			if (!input.projectId) throw new Error("A loop needs a project");
			requireProjectFor(services, input.projectId);
			if (input.cron == null && input.intervalMs == null) {
				throw new Error("A loop needs a schedule");
			}
			checkLoopSchedule(input);
			const loops = loopRunner.createUserLoop({
				...input,
				cadenceMode: input.cron != null ? "cron" : "fixed",
			});
			engine.sendLoopsUpdated();
			return loops;
		},
		[CH.loopsUpdate]: (input: UpdateLoopInput) => {
			// Same rules as create, applied to whichever fields are being changed.
			if (input.config && "prompt" in input.config) {
				const prompt = typeof input.config.prompt === "string" ? input.config.prompt.trim() : "";
				if (!prompt) throw new Error("A loop needs a prompt");
			}
			checkLoopSchedule(input);
			const loops = loopRunner.updateUserLoop(input);
			engine.sendLoopsUpdated();
			return loops;
		},
		// A loop's notes, read by a move to another environment (readLoopNotes).
		[CH.loopsState]: (id: string) => readLoopNotes(db, id),
		// `archiveTask`: a move to another environment. The loop's task stays here
		// with its worktree, archived, rather than turning into a plain task in
		// the sidebar that starts its agent again when opened.
		[CH.loopsDelete]: (id: string, opts?: { archiveTask?: boolean }) => {
			const archive = opts?.archiveTask ? loopTaskId(db, id) : null;
			const loops = loopRunner.deleteUserLoop(id);
			if (archive) {
				repo.updateTask(db, archive, { archivedAt: Date.now() });
				engine.sendTaskUpdated(archive);
			}
			engine.sendLoopsUpdated();
			return loops;
		},

		// ---- settings ----
		// The file on THIS engine's machine: asked of a box, a box answers about
		// its own. `engine.*` is what it will act on; `client.*` rides along so
		// the desktop can show one page for the whole file.
		[CH.settingsGet]: async (): Promise<SettingsResult> => {
			const r = readSettings();
			return { settings: r.settings, path: settingsPath(), warning: r.warning };
		},
		[CH.settingsUpdate]: async (patch: SettingsPatch): Promise<SettingsResult> => {
			if (patch.engine?.dotfiles != null) validateDotfiles(patch.engine.dotfiles);
			updateSettings(patch);
			const r = readSettings();
			return { settings: r.settings, path: settingsPath(), warning: r.warning };
		},
		// Secrets, beside settings but never in them (see credentials-file.ts).
		// The answer says whether a key is set, never what it is.
		[CH.credentialsGet]: async (): Promise<CredentialsResult> => ({
			...credentialStatuses(),
			path: credentialsPath(),
		}),
		[CH.credentialsUpdate]: async (patch: CredentialsPatch): Promise<CredentialsResult> => {
			updateCredentials(patch);
			return { ...credentialStatuses(), path: credentialsPath() };
		},
		// Explicit box setup: settings sync and reconnect never call these.
		[CH.dotfilesStatus]: () => dotfilesFor(services.userDataDir).status(),
		[CH.dotfilesPrepare]: (config: unknown) => dotfilesFor(services.userDataDir).prepare(config),
		[CH.dotfilesApply]: (id: unknown) => dotfilesFor(services.userDataDir).apply(id),
		// GitHub access on this machine (github-access.ts). The token arrives here
		// once, for connect, and never travels back.
		[CH.githubAccessStatus]: async () => githubAccessStatus(),
		[CH.githubAccessConnect]: async (token: unknown) => connectGithubToken(token),
		[CH.githubAccessCheck]: async (repos?: unknown[] | null) =>
			checkRepoAccess(
				Array.isArray(repos)
					? repos
					: repo
							.listProjects(db)
							.flatMap((p) =>
								p.githubOwner && p.githubName ? [`${p.githubOwner}/${p.githubName}`] : [],
							),
			),

		// ---- accounts & live quotas (v51) ----
		[CH.accountsList]: () => engine.accounts.snapshot(),
		[CH.accountsAdd]: (input: AddAccountInput) => engine.accounts.add(input),
		[CH.accountsRelogin]: (input: ReloginAccountInput) => engine.accounts.relogin(input),
		[CH.accountsRename]: (input: RenameAccountInput) =>
			engine.accounts.rename(input.accountId, input.label),
		[CH.accountsRemove]: (input: RemoveAccountInput) =>
			engine.accounts.remove(input.accountId, { force: input.force }),
		[CH.accountsSetDefault]: (input: SetDefaultAccountInput) =>
			engine.accounts.setDefault(input.agentId, input.accountId),
		[CH.accountsRefreshQuota]: (input?: RefreshQuotaInput) => engine.accounts.refresh(input),

		// ---- pty ----
		[CH.ptySpawnAgent]: async (input: SpawnAgentInput) =>
			spawnAgentInTask(services, engine.sendTaskUpdated, input),
		[CH.ptySpawnShell]: async (input: { taskId: string }) =>
			spawnShellInTask(services, engine.sendTaskUpdated, requireTask(services, input.taskId)),
		[CH.ptyBoxShell]: async () => openBoxShell(),
		[CH.ptyKill]: async (terminalId: string) => {
			// Stamp WHY before the exit lands: closing a tab is the one ending that
			// means "I am done with this", so it must not come back as a restorable
			// tab the way an app or machine going down does. The exit handler reads
			// this back rather than assuming (engine.ts).
			const session = repo.getSessionByTerminal(db, terminalId);
			if (session && session.exitedAt == null) {
				repo.updateSession(db, session.id, { exitReason: "closed" });
			}
			services.pty.kill(terminalId);
		},
		[CH.ptySnapshot]: async (terminalId: string) => services.pty.snapshot(terminalId),
		[CH.ptyListForTask]: async (taskId: string) =>
			// Return the task's sessions that still have a live PTY.
			repo
				.listSessionsByTask(db, taskId)
				.filter((s) => services.pty.has(s.terminalId))
				.map(toSessionDTO),
		// Deliberately a separate call from listForTask rather than a widening of
		// it: every existing caller (the panel's tab fallback, Mission Control,
		// the CLI) asks "what is alive here?" and would have to re-filter a mixed
		// list. Restorable tabs are a second, smaller question, asked only by the
		// panel that draws them.
		[CH.ptyListRestorable]: async (taskId: string) =>
			repo.listRestorableSessions(db, taskId).map(toSessionDTO),
		[CH.ptyRestoreSession]: async (input: { taskId: string; terminalId: string }) => {
			const task = requireTask(services, input.taskId);
			const dead = repo.getSessionByTerminal(db, input.terminalId);
			if (!dead || dead.taskId !== task.id) {
				throw new Error(`Session not found: ${input.terminalId}`);
			}
			// Someone got here first — a second window auto-restoring the same task,
			// or a double click. "Bring this conversation back" is already true, so
			// hand back the tab it is living in rather than erroring or opening a
			// second terminal onto the same conversation.
			if (dead.agentSessionId) {
				// Including a launch still on its way up (the peer messenger handing
				// this agent a message): it has no live terminal yet, and it may
				// already have stamped this tab `restored`, which the check below
				// would refuse. Wait for it (sessions.ts, resumesSettled).
				await resumesSettled(services, task.id, dead.agentId);
				const open = liveTabOn(services, task.id, dead.agentSessionId);
				if (open) return open;
			}
			// Both endings mean "this tab is coming back if you ask": the app went
			// down under it, or the app reclaimed its idle process.
			if (dead.exitReason !== "stranded" && dead.exitReason !== "reaped") {
				throw new Error("That session is not restorable");
			}
			// A shell holds no conversation — restoring one means opening a fresh
			// shell where it stood, which is all it ever was.
			if (dead.agentId === "shell") {
				repo.updateSession(db, dead.id, { exitReason: "restored" });
				return spawnShellInTask(services, engine.sendTaskUpdated, task, { label: dead.label });
			}
			// With a known conversation, resume THAT one. Without (a harness that
			// mints its own ids, or a tab that started life as a `--continue`),
			// fall back to the newest conversation in the worktree — the same best
			// effort the app made before, now at least aimed at the right task.
			return spawnAgentInTask(
				services,
				engine.sendTaskUpdated,
				{
					taskId: task.id,
					agentId: dead.agentId,
					accountId: dead.accountId,
					...(dead.agentSessionId ? { resumeSessionId: dead.agentSessionId } : { resume: true }),
				},
				dead.id,
			);
		},
	} satisfies Record<string, (...args: never[]) => unknown>;

	// ---- pty input/size: the only handlers that need to know WHO is calling ----
	// One terminal, many viewers (desktop + phone on a box, two windows): the PTY's
	// size follows the viewer the user is using, not whoever reported last. The
	// arbiter (size-arbiter.ts) decides; the transport supplies the client id.
	// A call with no context (an older desktop main, a test) counts as one
	// anonymous viewer, which is exactly the old last-writer-wins behaviour.
	const sizes = createSizeArbiter();
	engine.on("ptyExit", (e) => sizes.forget(e.terminalId));
	const contextual = {
		// A message from an agent on a linked box: which box it came from is the
		// link's pairing, not what the message says (rpc.ts).
		[CH.peersSendFromBox]: (
			ctx: CallContext,
			req: { to: unknown; body: unknown; hop?: unknown; from: unknown },
		) => engine.messageFromBox(req ?? {}, ctx.linkName ?? undefined),
		[CH.ptyWrite]: (ctx: CallContext, terminalId: string, data: string) => {
			const size = sizes.activity(terminalId, ctx.client);
			if (size) services.pty.resize(terminalId, size.cols, size.rows);
			services.pty.write(terminalId, data);
		},
		[CH.ptyResize]: (ctx: CallContext, terminalId: string, cols: number, rows: number) => {
			const size = sizes.resize(terminalId, ctx.client, { cols, rows });
			if (size) services.pty.resize(terminalId, size.cols, size.rows);
		},
	} satisfies Record<string, (ctx: CallContext, ...args: never[]) => unknown>;

	return {
		methods: [...Object.keys(handlers), ...Object.keys(contextual)],
		async handle(method: string, args: unknown[], ctx?: CallContext): Promise<unknown> {
			// The engine listens before its PTY daemon has attached, and the daemon's
			// hello lands a few ms later. A call answered in between reads every live
			// terminal as gone: a second box shell, an agent resumed while it still runs.
			await engine.ptyReady();
			const c = (contextual as Record<string, (ctx: CallContext, ...a: unknown[]) => unknown>)[
				method
			];
			if (c) return await c(ctx ?? ANONYMOUS, ...args);
			const h = (handlers as Record<string, (...a: unknown[]) => unknown>)[method];
			if (!h) throw new Error(`Unknown method: ${method}`);
			return await h(...args);
		},
		release: (client) => sizes.dropClient(client),
	};
}

const ANONYMOUS: CallContext = { client: "anonymous" };
