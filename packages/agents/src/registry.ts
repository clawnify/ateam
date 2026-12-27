import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { AGENT_INSTALLS, type Effort } from "@ateam/protocol";

const pexec = promisify(execFile);

export type PromptTransport = "argv" | "stdin";

export interface AgentDefinition {
	id: string;
	label: string;
	description: string;
	/** Binary name, used both for the availability probe and to spawn. */
	bin: string;
	/**
	 * Default command line — the SAFE interactive mode that asks for approval
	 * before dangerous actions.
	 */
	command: string;
	/**
	 * Extra flag(s) appended for Auto mode. Prefer the CLI's native automatic
	 * approval mode over bypassing permissions and sandboxing when available.
	 * The legacy `yoloFlag` name does not imply that safeguards are disabled.
	 * Omitted for an agent that has no such flag — Auto mode then does nothing
	 * for it, which is why an omission must be deliberate and verified against
	 * the CLI's own --help.
	 */
	yoloFlag?: string;
	/**
	 * Extra flag(s) appended when Auto mode is OFF, for a CLI whose own default
	 * is autonomous mode (e.g. agy selecting auto after login). Mutually
	 * exclusive with `yoloFlag`.
	 */
	safeFlag?: string;
	/**
	 * Flag(s) on EVERY launch of this agent, Auto on or off, fresh or resumed:
	 * what keeps the machine's own config from running it with every permission
	 * check off. Omitted for an agent with no such config.
	 */
	guardFlag?: string;
	/**
	 * Command that resumes the most recent conversation in the cwd — used to
	 * pick a session back up after the agent process ended (e.g. app restart).
	 */
	resumeCommand?: string;
	/**
	 * Flag that pins a NEW conversation to an id we choose (`--session-id <uuid>`).
	 * This is what makes a tab restorable: every tab in a task shares one
	 * worktree, so `resumeCommand` ("the most recent conversation in the cwd")
	 * can only ever bring back one of them. Minting the id at launch gives each
	 * tab its own handle, which `resumeIdCommand` takes back. Omitted for a CLI
	 * that insists on minting its own.
	 */
	sessionIdFlag?: string;
	/**
	 * Command that resumes ONE named conversation — the id goes straight after
	 * it. Every harness can do this; only some let us choose the id up front.
	 */
	resumeIdCommand?: string;
	/**
	 * Args that print this CLI's conversations as JSON — each with the directory
	 * it belongs to — so a resume can pick the id itself.
	 *
	 * Set ONLY for a CLI whose own "resume last" is scoped wider than the cwd.
	 * `resumeCommand` is documented as "the most recent conversation in the cwd",
	 * and for Claude that is true (its transcripts are filed by cwd). OpenCode
	 * files them by PROJECT, and it counts every git worktree of a repo as one
	 * project — so `opencode --continue` in one task's worktree happily reopens
	 * the conversation another task was having in its own. See
	 * `latestSessionInDir`.
	 *
	 * Not a bug waiting on an upstream fix: OpenCode scopes a session by its
	 * path RELATIVE to the project, which is "" for every worktree root, so all
	 * of them share one scope (their issue #41562). Four earlier reports of it
	 * were closed not-planned (#25963, #26099, #18890, #28972) and the PR that
	 * scoped `--continue` to the worktree (#33521) was closed unmerged. Treat
	 * this as permanently ours. If a later release does scope it, resuming by id
	 * stays strictly more precise — it pins THE conversation, not the newest one
	 * — so this only ever becomes redundant, never wrong.
	 */
	sessionListArgs?: readonly string[];
	/**
	 * "Agent mode" command — the tool's autonomous multi-agent surface (e.g.
	 * Claude Code's `claude agents` board), launched in the task's worktree.
	 * Omitted for agents without one.
	 */
	agentsCommand?: string;
	/** How an initial task prompt is delivered (if supported). */
	promptTransport?: PromptTransport;
	interactivePromptFlag?: string;
	/** Non-interactive command that installs this agent's CLI on a box (run in a
	 *  login shell over SSH). Omitted if we don't know how to install it. */
	install?: string;
	/** The one-time OAuth login the user runs on the box after install (browser flow). */
	loginCommand?: string;
	/**
	 * How to ask this agent ONE question non-interactively and read the answer
	 * back as text — no PTY, no session, no tools. Ateam uses it for the small
	 * model-shaped jobs inside the app itself (ranking session-search results),
	 * so those stay on whatever agent the user already runs rather than hard-
	 * wiring one vendor's CLI. Omitted for an agent with no such mode.
	 */
	headless?: HeadlessInvocation;
}

/** A one-shot, non-interactive call to an agent CLI. */
export interface HeadlessInvocation {
	/** Flags after the binary (the prompt is delivered separately). */
	args: string[];
	/** Where the prompt goes: piped on stdin, or appended as arguments. */
	prompt: PromptTransport;
	/**
	 * Flag that writes the final assistant message to a file. Set it for CLIs
	 * whose stdout carries progress chrome (Codex); when absent, stdout IS the
	 * answer (Claude's `--output-format text`).
	 */
	lastMessageFlag?: string;
	/**
	 * The flag in `args` that names the model, for a caller whose job needs a
	 * different one than the default those args pin (see `askAgent`'s `model`).
	 * Absent for a CLI whose model ids differ per account (Codex) or that pins none.
	 */
	modelFlag?: string;
}

/**
 * Claude's own switch that takes bypassPermissions out of a session, as the
 * JSON `--settings` takes. Every Claude the engine starts carries it (task
 * launches through `guardFlag`, tagging through its flags), because a box's
 * settings can default to bypass: Fly's Sprite image ships
 * `defaultMode: bypassPermissions` in ~/.claude/settings.json. A session that
 * would start in bypass starts in `default`, bypass leaves the Shift+Tab cycle,
 * and a default the user chose that still checks (auto, acceptEdits, plan)
 * stands, as do their allow/ask/deny rules. Verified on 2.1.223 and 2.1.316.
 */
export const CLAUDE_NO_BYPASS_SETTINGS =
	'{"permissions":{"disableBypassPermissionsMode":"disable"}}';

// Registry of the supported agent CLIs. Command lines and the Auto mode
// flags come from each tool's own documented CLI surface. `command` is the
// SAFE default; `yoloFlag` is what makes it autonomous.
export const AGENTS = [
	{
		id: "claude",
		label: "Claude Code",
		description:
			"Anthropic's coding agent for reading code, editing files, and running terminal workflows.",
		bin: "claude",
		command: "claude",
		yoloFlag: "--permission-mode auto",
		// Without it, a task with Auto off on a new Sprite would be the loosest
		// launch there is (see CLAUDE_NO_BYPASS_SETTINGS).
		guardFlag: `--settings '${CLAUDE_NO_BYPASS_SETTINGS}'`,
		resumeCommand: "claude --continue",
		// Verified against the CLI itself: `--session-id <uuid>` names the
		// transcript (~/.claude/projects/<slug>/<uuid>.jsonl) and `--resume <uuid>`
		// returns to it without forking.
		sessionIdFlag: "--session-id",
		resumeIdCommand: "claude --resume",
		agentsCommand: "claude agents",
		install: AGENT_INSTALLS.claude.install,
		loginCommand: AGENT_INSTALLS.claude.login,
		// --safe-mode drops hooks/CLAUDE.md/skills/MCP, --restricted drops the
		// command-running tools: this asks a question, it does not do work in a
		// repo. Both together take the call from ~50s to ~3s. Haiku because the
		// job is ranking a shortlist someone else already built, and it is on
		// the path of a UI keystroke.
		headless: {
			args: ["-p", "--safe-mode", "--restricted", "--model", "haiku", "--output-format", "text"],
			prompt: "stdin",
			modelFlag: "--model",
		},
	},
	{
		id: "codex",
		label: "Codex",
		description: "OpenAI's coding agent for reading, modifying, and running code across tasks.",
		bin: "codex",
		command: "codex",
		// Verified with `codex --help` and `codex resume --help` (0.154.0):
		// automatic approval review with the workspace-write sandbox retained.
		yoloFlag: "--approve-for-me",
		// Only the fallback: `--last` reaches a sibling worktree's newer thread,
		// so a resume reads this worktree's id out of Codex's thread index first
		// (server/src/codex-threads.ts) and lands here only if that store can't
		// be read.
		resumeCommand: "codex resume --last",
		// `codex resume [SESSION_ID]` takes a UUID, but Codex mints it itself —
		// there is no flag to hand it one, so its tabs stay unrestorable until
		// the id is read back out of its transcript store.
		resumeIdCommand: "codex resume",
		install: AGENT_INSTALLS.codex.install,
		loginCommand: AGENT_INSTALLS.codex.login,
		// `codex exec` streams its progress to stdout, so the answer is taken
		// from --output-last-message instead. read-only sandbox + no git-repo
		// requirement: the prompt is self-contained, there is nothing to touch.
		headless: {
			args: ["exec", "--skip-git-repo-check", "--sandbox", "read-only"],
			prompt: "stdin",
			lastMessageFlag: "--output-last-message",
		},
	},
	{
		id: "opencode",
		interactivePromptFlag: "--prompt",
		label: "OpenCode",
		description: "Open-source coding agent for the terminal, IDE, and desktop.",
		bin: "opencode",
		command: "opencode",
		// Top-level TUI flag: "auto-approve permissions that are not explicitly
		// denied (dangerous!)" — opencode's own wording. Without it Auto mode
		// silently did nothing for this agent: the launch was safe, the toggle
		// was a lie.
		yoloFlag: "--auto",
		resumeCommand: "opencode --continue",
		// Same shape as Codex: `-s/--session <id>` continues a named session,
		// but nothing pins the id of a new one.
		resumeIdCommand: "opencode --session",
		// So the id can be read back out instead. `session list` prints the root
		// sessions of the whole PROJECT newest-first, each with its `directory`
		// — which is also why `--continue` alone reaches the wrong worktree.
		sessionListArgs: ["session", "list", "--format", "json"],
		// The installer puts the binary in ~/.opencode/bin and adds that to ~/.bashrc
		// only, below the line where Ubuntu's .bashrc stops for a shell that isn't
		// interactive, so a login shell (how Ateam finds agents) never sees it. Link it
		// into ~/.local/bin, which install.sh keeps on the login PATH (seen 2026-11-04 on
		// a box Create a box made).
		install:
			"curl -fsSL https://opencode.ai/install | bash && mkdir -p ~/.local/bin && ln -sf ~/.opencode/bin/opencode ~/.local/bin/opencode",
		loginCommand: "opencode auth login",
		// `opencode run` takes the message as positional arguments.
		headless: { args: ["run"], prompt: "argv" },
	},
	{
		id: "antigravity",
		label: "Antigravity",
		description: "Google’s terminal coding agent.",
		bin: "agy",
		command: "agy --new-project",
		resumeCommand: "agy --continue",
		resumeIdCommand: "agy --conversation",
		interactivePromptFlag: "-i",
		// agy otherwise selects auto by default after login when its sandbox is available.
		safeFlag: `--settings '{"agentMode":""}'`,
		// agy 1.5.25 evaluates --mode auto before OAuth/experiments load and falls back
		// to default; --settings '{"agentMode":"auto"}' ensures the post-login refresh
		// activates auto (and overrides any other agentMode in the user's settings.json).
		yoloFlag: `--sandbox --mode auto --settings '{"agentMode":"auto"}'`,
		install: AGENT_INSTALLS.antigravity.install,
		loginCommand: AGENT_INSTALLS.antigravity.login,
	},
] as const satisfies readonly AgentDefinition[];

/** Build the launch command line for an agent (Auto, resume, or agent-mode variants). */
export function agentCommand(
	agent: AgentDefinition,
	opts: {
		yolo?: boolean;
		resume?: boolean;
		agentMode?: boolean;
		/** Working dir to scope agent mode to (the task's worktree). */
		cwd?: string;
		prompt?: string;
		model?: string | null;
		effort?: Effort | null;
		/** Id to pin a FRESH conversation to, so this tab can be resumed by name. */
		sessionId?: string;
		/** Resume THIS conversation — beats the cwd-scoped `resume`. */
		resumeSessionId?: string;
		/** Merged Claude `--settings` JSON replacing guardFlag's default JSON when set. */
		claudeSettingsJson?: string;
	} = {},
): string {
	const sq = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
	// Auto picks the agent's automatic mode; off, safeFlag keeps a CLI that defaults
	// to auto in its safe mode, otherwise the agent's own config decides.
	// The guard rides on every launch, so neither can mean every check is off.
	const guard =
		agent.id === "claude" && opts.claudeSettingsJson
			? `--settings ${sq(opts.claudeSettingsJson)}`
			: agent.guardFlag;
	const flags = [opts.yolo ? agent.yoloFlag : agent.safeFlag, guard].filter(Boolean);
	const withMode = (cmd: string) => [cmd, ...flags].join(" ");
	// Agent mode launches the tool's own multi-agent board (interactive — it takes
	// the task description itself), so it ignores the prompt/resume variants. The
	// board is NOT scoped by the process cwd — it needs an explicit `--cwd` to
	// filter to this worktree (e.g. `claude agents --cwd <worktree>`).
	if (opts.agentMode && agent.agentsCommand) {
		const cwd = opts.cwd ? ` --cwd '${opts.cwd.replace(/'/g, `'\\''`)}'` : "";
		return withMode(`${agent.agentsCommand}${cwd}`);
	}
	const resumeOne =
		opts.resumeSessionId && agent.resumeIdCommand
			? `${agent.resumeIdCommand} ${sq(opts.resumeSessionId)}`
			: null;
	const base =
		resumeOne ?? (opts.resume && agent.resumeCommand ? agent.resumeCommand : agent.command);
	let cmd = withMode(base);
	// agy 1.5.19 uses --add-dir for the agent's workspace roots even when its
	// terminal already starts in that directory. Without it hooks can be absent.
	if (agent.id === "antigravity" && opts.cwd) cmd += " --add-dir " + sq(opts.cwd);
	// Per-launch model and effort overrides apply only to fresh conversations;
	// resumed sessions keep the conversation's own settings.
	if (!resumeOne && !opts.resume) {
		if (
			opts.model &&
			(agent.id === "claude" ||
				agent.id === "codex" ||
				agent.id === "opencode" ||
				agent.id === "antigravity")
		) {
			cmd = `${cmd} --model ${sq(opts.model)}`;
		}
		if (opts.effort && agent.id === "codex") {
			cmd = `${cmd} -c model_reasoning_effort=${sq(JSON.stringify(opts.effort))}`;
		} else if (opts.effort && (agent.id === "claude" || agent.id === "antigravity")) {
			cmd = `${cmd} --effort ${sq(opts.effort)}`;
		}
	}
	// Only a fresh launch takes an id: a resumed conversation already has one,
	// and handing it a second would either be refused or fork it in two.
	if (opts.sessionId && agent.sessionIdFlag && !resumeOne && !opts.resume) {
		cmd = `${cmd} ${agent.sessionIdFlag} ${sq(opts.sessionId)}`;
	}
	if (!opts.prompt) return cmd;
	// Single-quoted for the login shell; claude/codex take the prompt as a
	// positional argument, opencode via --prompt.
	const q = sq(opts.prompt);
	return [cmd, agent.interactivePromptFlag, q].filter(Boolean).join(" ");
}

export type AgentId = (typeof AGENTS)[number]["id"];

export function getAgent(id: string): AgentDefinition | undefined {
	return AGENTS.find((a) => a.id === id);
}

/**
 * What a probe learned about a binary. "unknown" is not a synonym for absent:
 * it is the shell failing to answer, which must never be read as "this agent
 * is not installed" by anything that would then refuse to work.
 */
export type BinaryPresence = "present" | "absent" | "unknown";

/** The user's shell, when the caller doesn't name one. */
export function defaultShell(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string {
	return env.SHELL || (platform === "darwin" ? "/bin/zsh" : "/bin/bash");
}

/**
 * Generous next to a measured ~0.14s (`zsh -lc` on a Mac with a real
 * .zprofile). A probe slower than this is a shell that cannot answer, and the
 * caller is better served by "unknown" than by waiting.
 */
const PROBE_TIMEOUT_MS = 5_000;

export interface ShellExecOptions {
	/**
	 * Run the shell as a login shell (`-lc`) instead of plain `-c`. Defaults to
	 * true so standalone callers without `ensureLoginEnv` still read profile
	 * files; engines that already resolved the user's interactive login env pass
	 * `false` + that `env` so `/etc/profile` or macOS `path_helper` can't wipe
	 * or reorder `PATH`.
	 */
	loginShell?: boolean;
	env?: NodeJS.ProcessEnv;
}

/**
 * Ask the shell whether `bin` resolves on PATH.
 *
 * Defaults to a login shell (`-lc`) for standalone callers; an engine that has
 * already resolved the user's interactive login shell environment (login-env.ts)
 * passes `loginShell: false` with its resolved `env` so login startup scripts
 * (`/etc/profile`, macOS `path_helper`) can't clobber or reorder `PATH`.
 *
 * `bin` comes from this registry, never from user input, so it goes into the
 * command line as-is.
 */
export async function probeAgentBinary(
	bin: string,
	shell: string = defaultShell(),
	opts: ShellExecOptions = {},
): Promise<BinaryPresence> {
	const flag = opts.loginShell === false ? "-c" : "-lc";
	try {
		await pexec(shell, [flag, `command -v ${bin}`], {
			timeout: PROBE_TIMEOUT_MS,
			...(opts.env ? { env: opts.env } : {}),
		});
		return "present";
	} catch (err) {
		const code = (err as { code?: unknown }).code;
		// Exit 1 (bash, zsh, fish) or 127 (dash, Debian/Ubuntu /bin/sh) is the
		// shell answering "no such command" (POSIX `command -v`). Every other
		// ending is the probe itself failing: a timeout arrives as code null +
		// killed, a missing shell as ENOENT, neither of which knows anything
		// about the binary.
		return code === 1 || code === 127 ? "absent" : "unknown";
	}
}

/**
 * What a scan for "the newest conversation in this directory" learned. `ok`
 * false is not "there is none": it is the CLI failing to answer, which the
 * caller must not read as "start fresh" — that would silently drop a
 * conversation the user asked to come back to.
 */
export interface SessionScan {
	ok: boolean;
	id: string | null;
}

/** A scan is one `<bin> session list`; measured at ~1s, so this is generous. */
const SESSION_SCAN_TIMEOUT_MS = 15_000;

/**
 * The newest conversation this agent holds for `cwd`, by its own id.
 *
 * Only for agents that declare `sessionListArgs` — the ones whose "resume last"
 * reaches beyond the working directory. Every task is a git worktree of a repo
 * that has many, so "the newest conversation in the project" is very often
 * ANOTHER task's, and resuming it drops the user into a transcript about a
 * different branch, in a pane that is nonetheless cd'd into theirs.
 *
 * Run through the LOGIN shell for the same reason the binary probe is: this
 * process's PATH is a boot-time snapshot that can be missing what `.zprofile`
 * adds (login-env.ts).
 *
 * Deliberately the CLI and not the store behind it, even though session search
 * already opens OpenCode's SQLite directly (session-search/sources/opencode.ts)
 * and would answer this in a millisecond instead of the ~0.9s a process boot
 * costs. The two want different things. Search reads message bodies for many
 * cwds on a keystroke path and degrades to "no history", which is harmless; a
 * resume needs ONE authoritative id, once, and its wrong answers are expensive.
 * A schema or store that moved (OpenCode is mid-migration to a v2 store) makes
 * a direct query return zero rows, which reads as "no conversation here" and
 * silently starts a fresh one over the conversation the user asked to come back
 * to. Asking the binary cannot answer about the wrong store, and if its output
 * shape moves the parse fails LOUDLY into `ok: false`, which the caller
 * degrades safely. Keep both readers; they are not required to agree.
 */
export async function latestSessionInDir(
	agent: AgentDefinition,
	cwd: string,
	shell: string = defaultShell(),
	opts: ShellExecOptions = {},
): Promise<SessionScan> {
	if (!agent.sessionListArgs) return { ok: false, id: null };
	let out: string;
	const flag = opts.loginShell === false ? "-c" : "-lc";
	try {
		const cmd = `${agent.bin} ${agent.sessionListArgs.join(" ")}`;
		({ stdout: out } = await pexec(shell, [flag, cmd], {
			cwd,
			timeout: SESSION_SCAN_TIMEOUT_MS,
			maxBuffer: 8 * 1024 * 1024,
			...(opts.env ? { env: opts.env } : {}),
		}));
	} catch {
		return { ok: false, id: null };
	}
	let rows: unknown;
	try {
		rows = JSON.parse(out);
	} catch {
		// An empty store prints nothing at all, which IS an answer: no session
		// here. Anything else unparseable is the output shape having moved.
		return out.trim() === "" ? { ok: true, id: null } : { ok: false, id: null };
	}
	if (!Array.isArray(rows)) return { ok: false, id: null };
	const here = resolve(cwd);
	let best: { id: string; updated: number } | null = null;
	for (const row of rows as Array<Record<string, unknown>>) {
		if (typeof row?.id !== "string" || typeof row.directory !== "string") continue;
		if (resolve(row.directory) !== here) continue;
		const updated = typeof row.updated === "number" ? row.updated : 0;
		if (!best || updated > best.updated) best = { id: row.id, updated };
	}
	return { ok: true, id: best?.id ?? null };
}

/** Installers download a runtime; the slow ones are minutes, not seconds. */
const INSTALL_TIMEOUT_MS = 10 * 60_000;

/**
 * Run an agent's official installer on THIS machine.
 *
 * `&& command -v <bin>` is the acceptance test, not decoration: an installer
 * that unpacked a binary somewhere the login shell can't see has not installed
 * anything as far as this app is concerned, and saying otherwise would hand the
 * user a "done" that the next launch contradicts. Same command the box
 * installer has always run over SSH (host.ts), now available to whichever
 * machine the engine is on.
 *
 * Consent lives with the caller: engines run this only after a client relayed
 * the user's yes — the same rule `installCodeServer` states.
 */
export function installAgentCli(
	agent: AgentDefinition,
	shell: string = defaultShell(),
	opts: { env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
	if (!agent.install) {
		return Promise.reject(new Error(`Don't know how to install ${agent.label}.`));
	}
	const cmd = `${agent.install} && command -v ${agent.bin}`;
	return new Promise((resolve, reject) => {
		execFile(
			shell,
			["-lc", cmd],
			{ timeout: INSTALL_TIMEOUT_MS, ...(opts.env ? { env: opts.env } : {}) },
			(err, _out, stderr) => {
				if (!err) return resolve();
				// The installer's own last words are the only useful diagnostic here,
				// and they are what the user needs to see in the picker.
				const tail = (stderr ?? "").trim().split("\n").slice(-3).join(" ");
				reject(new Error(`Installing ${agent.label} failed${tail ? `: ${tail}` : ""}`));
			},
		);
	});
}

/**
 * Is the agent's binary on PATH? Conservative on purpose: this answers "may I
 * OFFER this agent", where an unanswerable probe should hide it rather than
 * advertise something that may not run. The guard that REFUSES a launch asks
 * `probeAgentBinary` directly, so it can tell "no" apart from "don't know".
 */
export async function isAgentAvailable(
	bin: string,
	shell?: string,
	opts?: ShellExecOptions,
): Promise<boolean> {
	return (await probeAgentBinary(bin, shell, opts)) === "present";
}

export interface AvailableAgent extends AgentDefinition {
	available: boolean;
}

/** The registry annotated with which binaries are actually installed. */
export async function listAgents(opts?: ShellExecOptions): Promise<AvailableAgent[]> {
	return Promise.all(
		AGENTS.map(async (a) => ({
			...a,
			available: await isAgentAvailable(a.bin, undefined, opts),
		})),
	);
}
