/**
 * One headless turn on an agent CLI, for the engine's own small text jobs:
 * session search's re-rank, and titles, tags and summaries when Claude Code
 * writes them (text-model.ts). Each agent's registry entry says how to call it
 * non-interactively (`headless`); for Claude that is `-p --safe-mode
 * --restricted`, which loads none of the user's customizations and has no tool
 * that runs commands.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultShell, getAgent, type HeadlessInvocation } from "@ateam/agents";
import { childShellEnv, hasResolvedLoginEnv } from "./login-env";

/** The user's login shell, resolved for the host platform. */
export const shell = defaultShell();

/** How long the model gets before the caller falls back to having no answer. */
const TIMEOUT_MS = 45_000;

/** Quote one argument for the login shell. */
function q(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

export interface AskOptions {
	/** A model in place of the one the registry's headless args pin, for a job
	 *  that needs more than the default's quick ranking (the change steps read a
	 *  whole diff). Ignored by an agent whose entry names no `modelFlag`. */
	model?: string;
	/** Optional account environment override (e.g., CLAUDE_CONFIG_DIR or CODEX_HOME). */
	env?: Record<string, string>;
}

/**
 * The flags after the binary for one headless call: the registry's args, with
 * `model` put in place of the pinned one when the agent names its model flag.
 */
export function headlessArgs(headless: HeadlessInvocation, opts: AskOptions = {}): string[] {
	const args = [...headless.args];
	const flag = headless.modelFlag;
	if (!opts.model || !flag) return args;
	const at = args.indexOf(flag);
	if (at === -1) return [...args, flag, opts.model];
	args.splice(at + 1, 1, opts.model);
	return args;
}

/**
 * Run one headless turn on `agentId`. Resolves to "" on any failure: the
 * caller treats an empty reply as "no opinion" and keeps its own fallback.
 *
 * Launched through a LOGIN shell, exactly as an interactive agent session is
 * (see sessions.ts). A GUI app inherits launchd's PATH, not the user's, so a
 * bare spawn of `claude` fails with ENOENT on a Mac whenever the boot-time PATH
 * probe did not land. That failure would be invisible here, quietly
 * downgrading every AI search to a lexical one.
 *
 * It runs in a temp dir: no job here is about the engine's own working
 * directory, and an agent started in one reads that directory's AGENTS.md.
 */
export function askAgent(
	agentId: string,
	prompt: string,
	timeoutMs = TIMEOUT_MS,
	opts: AskOptions = {},
): Promise<string> {
	const agent = getAgent(agentId);
	if (!agent?.headless) return Promise.resolve("");
	const { prompt: transport, lastMessageFlag } = agent.headless;
	const dir = lastMessageFlag ? mkdtempSync(join(tmpdir(), "ateam-headless-")) : null;
	const outFile = dir ? join(dir, "answer.txt") : null;
	const cmdline = [
		agent.bin,
		// Each registry arg is one token; quoting them all lets a caller's model
		// through the login shell as one too.
		...headlessArgs(agent.headless, opts).map(q),
		...(lastMessageFlag && outFile ? [lastMessageFlag, q(outFile)] : []),
		...(transport === "argv" ? [q(prompt)] : []),
	].join(" ");
	return new Promise<string>((resolve) => {
		let done = false;
		const finish = (text: string) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			if (dir) rmSync(dir, { recursive: true, force: true });
			resolve(text);
		};
		const child = spawn(defaultShell(), [hasResolvedLoginEnv() ? "-c" : "-lc", cmdline], {
			cwd: tmpdir(),
			env: childShellEnv(process.env, { ATEAM_ORIGIN: "headless", ...(opts.env ?? {}) }),
			stdio: ["pipe", "pipe", "ignore"],
		});
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			finish("");
		}, timeoutMs);
		let stdout = "";
		child.stdout.on("data", (d: Buffer) => {
			// A runaway reply is a broken call, not an answer worth buffering.
			if (stdout.length < 200_000) stdout += d.toString();
		});
		child.on("error", () => finish(""));
		child.on("close", (code) => {
			if (code !== 0) return finish("");
			if (!outFile) return finish(stdout);
			try {
				finish(readFileSync(outFile, "utf8"));
			} catch {
				finish(stdout);
			}
		});
		// The CLI can be gone before it reads the prompt (not installed, say). The
		// broken pipe is then an error here, and unheard it ends the engine.
		child.stdin.on("error", () => {});
		if (transport === "stdin") {
			child.stdin.end(prompt);
		} else {
			child.stdin.end();
		}
	});
}
