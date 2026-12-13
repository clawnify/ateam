// Resolving the user's real interactive login environment.
//
// Two hosts lose the user's real shell environment:
//   - A macOS app launched from Finder (or relaunched by the updater) inherits
//     launchd's PATH (`/usr/bin:/bin:/usr/sbin:/sbin`), not `~/.zshrc`.
//   - A Linux box daemon started by systemd or a Sprite keeper runs under
//     non-interactive `bash -lc`, so Ubuntu/Debian's `~/.bashrc` exits on its
//     interactive guard (`case $- in *i*) ;; *) return;; esac`), dropping nvm,
//     npm/npx/pnpm globals, bun, cargo, pyenv, opencode, infisical, supabase,
//     and every other rc-configured CLI and variable.
//
// So the engine resolves the user's interactive login shell (`$SHELL -ilc`,
// falling back to `-lc`) once at startup and refreshes it when shell rc files
// change or on demand. Only `PATH` (sanitized and deduplicated) is persisted
// in SQLite; only `PATH` and `LANG` are adopted onto the engine's own
// `process.env`; the remaining user-added/changed shell variables stay in
// memory and flow into child agent/tool spawns via `childShellEnv()`.
//
// Three layers make a startup miss survivable: a background retry, the last
// PATH that resolved on this machine, and finally the dirs CLIs install into.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultShell } from "@ateam/agents";
import { type AteamDb, repo } from "@ateam/db";
import { PROXY_ENV_NAMES } from "./proxy/config";

export { defaultShell };

/** VS Code's default, and its FAQ's answer to "why did resolution time out". */
export const PROBE_TIMEOUT_MS = 10_000;

/** Cap the `-lc` fallback when `-ilc` failed or timed out. */
const LOGIN_FALLBACK_TIMEOUT_MS = 5_000;

/** Guard against a noisy rc file dumping megabytes onto stdout. */
const MAX_PROBE_STDOUT = 2 * 1024 * 1024;

/**
 * Backoff for re-probing after a miss. A miss is nearly always contention at
 * login (a cold disk, an rc file loading nvm/rvm while the rest of the machine
 * also starts), so the retries walk out to ~6 minutes and stop: past that the
 * shell genuinely cannot answer, and the fallbacks stand.
 */
export const RETRY_DELAYS_MS = [5_000, 20_000, 60_000, 300_000];

/**
 * Defuses the two documented ways an interactive shell hangs a probe forever:
 * oh-my-zsh's update prompt (shell-env#19) and its tmux plugin exec'ing tmux
 * (shell-env#4). ATEAM_RESOLVING_ENVIRONMENT mirrors VS Code's
 * VSCODE_RESOLVING_ENVIRONMENT, so a slow rc file can skip its own init.
 */
const PROBE_ENV = {
	ATEAM_RESOLVING_ENVIRONMENT: "1",
	DISABLE_AUTO_UPDATE: "true",
	ZSH_TMUX_AUTOSTART: "false",
	ZSH_TMUX_AUTOSTARTED: "true",
};

/** Ephemeral/control vars that must never be copied from a probe into child spawns. */
const STRIP_EXACT = new Set<string>([
	"PATH",
	"LANG",
	"SHLVL",
	"PWD",
	"OLDPWD",
	"_",
	"PS1",
	"PS2",
	"PROMPT_COMMAND",
	"RANDOM",
	"LINENO",
	"BASH_EXECUTION_STRING",
	"PPID",
	"SECONDS",
	"COLUMNS",
	"LINES",
	"IFS",
	"OPTIND",
	"OPTARG",
	"HISTCMD",
	"MAILCHECK",
	"TERM",
	"TERM_PROGRAM",
	"TERM_PROGRAM_VERSION",
	"TERM_SESSION_ID",
	"ELECTRON_RUN_AS_NODE",
	...Object.keys(PROBE_ENV),
]);

const STRIP_PREFIXES = ["ATEAM_", "GROVE_", "ELECTRON_", "BASH_FUNC_"];

const PROXY_ENV_SET = new Set<string>(PROXY_ENV_NAMES);

export interface LoginEnv {
	path: string;
	lang: string;
	/** Filtered env vars added/changed by the user's shell rc (in-memory only). */
	vars?: Record<string, string>;
}

/**
 * Where agent CLIs and `gh` land when nothing else can be resolved. Deliberately
 * not `fix-path`'s list, which predates Apple Silicon and names neither
 * `/opt/homebrew/bin` nor `~/.local/bin` — the two that matter most here, the
 * second being what `claude`'s own installer targets. Version-managed dirs (nvm,
 * rbenv) cannot be named statically; the remembered PATH covers those.
 */
export function fallbackBinDirs(home: string = homedir()): string[] {
	return [
		join(home, ".local", "bin"),
		join(home, ".bun", "bin"),
		join(home, ".cargo", "bin"),
		"/opt/homebrew/bin",
		"/opt/homebrew/sbin",
		"/usr/local/bin",
	];
}

/**
 * Shell startup files and nvm default alias whose edits signal that a newly
 * installed CLI may have added a directory to PATH or updated shell vars.
 */
export function shellRcPaths(home: string = homedir()): string[] {
	return [
		join(home, ".bashrc"),
		join(home, ".bash_profile"),
		join(home, ".bash_login"),
		join(home, ".profile"),
		join(home, ".zshrc"),
		join(home, ".zprofile"),
		join(home, ".zshenv"),
		join(home, ".config", "fish", "config.fish"),
		join(home, ".nvm", "alias", "default"),
	];
}

/** True when any watched shell rc file was modified after `sinceMs`. */
export function shellRcChangedSince(sinceMs: number, home: string = homedir()): boolean {
	if (sinceMs <= 0) return false;
	for (const file of shellRcPaths(home)) {
		try {
			if (statSync(file).mtimeMs > sinceMs) return true;
		} catch {
			/* absent or unreadable */
		}
	}
	return false;
}

/**
 * This PATH is adopted into every child process the app spawns, so it is a
 * trust boundary: reject anything that doesn't look like one. Control
 * characters genuinely arrive here — a TERM-driven reset sequence leaking into
 * captured output is a known failure of this technique (fix-path#6) — and a
 * PATH naming no directory that exists is a parse that went wrong rather than
 * an answer from the shell. Duplicate segments are collapsed, preserving first
 * occurrence so tool precedence stays exact.
 */
export function sanitizeLoginPath(raw: string): string | null {
	const clean = raw
		// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
		.replace(/\u001B\[[0-9;?]*[\u0020-\u002F]*[@-~]/g, "")
		// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
		.replace(/[\u0000-\u001F\u007F]/g, "");
	const seen = new Set<string>();
	const dirs: string[] = [];
	for (const d of clean.split(":")) {
		if (!d || seen.has(d)) continue;
		seen.add(d);
		dirs.push(d);
	}
	if (!dirs.some((d) => d.startsWith("/") && existsSync(d))) return null;
	return dirs.join(":");
}

/** Append the dirs a PATH doesn't already have, preserving its own order. */
export function appendMissingDirs(path: string, dirs: string[]): string {
	const own = path.split(":").filter(Boolean);
	const have = new Set(own);
	return [...own, ...dirs.filter((d) => !have.has(d))].join(":");
}

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Extract user-added/changed shell variables, dropping ephemera and Ateam/Electron internals. */
export function extractShellVars(
	probed: Record<string, string>,
	baseInput: NodeJS.ProcessEnv,
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, val] of Object.entries(probed)) {
		if (typeof val !== "string") continue;
		if (STRIP_EXACT.has(key)) continue;
		if (STRIP_PREFIXES.some((p) => key.startsWith(p))) continue;
		if (baseInput[key] === val) continue;
		out[key] = val;
	}
	return out;
}

/**
 * Snapshot the initial boot env before the engine ever mutates `env.PATH`.
 * Every subsequent probe starts from this clean base so refreshes never
 * compound duplicate PATH segments or keep deleted/switched nvm versions.
 */
const bootEnvs = new WeakMap<NodeJS.ProcessEnv, Record<string, string>>();

function bootSnapshot(env: NodeJS.ProcessEnv): Record<string, string> {
	let snap = bootEnvs.get(env);
	if (!snap) {
		snap = {};
		for (const [k, v] of Object.entries(env)) {
			if (typeof v === "string") snap[k] = v;
		}
		bootEnvs.set(env, snap);
	}
	return snap;
}

function runShellEnvProbe(
	shell: string,
	flag: "-ilc" | "-lc",
	baseInput: NodeJS.ProcessEnv,
	execPath: string,
	timeoutMs: number,
): Promise<Record<string, string> | null> {
	const marker = `__ATEAM_ENV_${randomUUID()}__`;
	// No single/double quotes, `$`, or backslashes in the JS body so it runs
	// identically under bash, zsh, sh, dash, fish, and tcsh. Marker arrives in
	// argv[1] (never in process.env) so it cannot collide with JSON output.
	const js = "const m=process.argv[1];process.stdout.write(m+JSON.stringify(process.env)+m)";
	const cmd = `${sq(execPath)} -e ${sq(js)} ${marker}`;
	return new Promise((resolve) => {
		let settled = false;
		const finish = (result: Record<string, string> | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(result);
		};
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(shell, [flag, cmd], {
				stdio: ["ignore", "pipe", "ignore"],
				env: { ...baseInput, ...PROBE_ENV, ELECTRON_RUN_AS_NODE: "1" },
			});
		} catch {
			return finish(null);
		}
		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				/* already gone */
			}
			finish(null);
		}, timeoutMs);
		let stdout = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			if (stdout.length < MAX_PROBE_STDOUT) {
				stdout += chunk.toString("utf8");
			}
		});
		child.on("error", () => finish(null));
		child.on("close", (code) => {
			if (code !== 0) return finish(null);
			const start = stdout.indexOf(marker);
			if (start === -1) return finish(null);
			const bodyStart = start + marker.length;
			const end = stdout.indexOf(marker, bodyStart);
			if (end === -1) return finish(null);
			try {
				const parsed = JSON.parse(stdout.slice(bodyStart, end)) as unknown;
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return finish(null);
				const out: Record<string, string> = {};
				for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
					if (typeof v === "string") out[k] = v;
				}
				finish(out);
			} catch {
				finish(null);
			}
		});
	});
}

/**
 * One probe of the user's shell. Tries interactive login (`-ilc`) first so
 * `~/.bashrc` and `~/.zshrc` are loaded, then falls back to non-interactive
 * login (`-lc`) if `-ilc` fails or times out. Null on total failure.
 */
export async function probeLoginEnv(
	shell = defaultShell(),
	env: NodeJS.ProcessEnv = process.env,
	opts: { execPath?: string; timeoutMs?: number } = {},
): Promise<LoginEnv | null> {
	const baseInput = bootSnapshot(env);
	const execPath = opts.execPath ?? process.execPath;
	const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
	const probed =
		(await runShellEnvProbe(shell, "-ilc", baseInput, execPath, timeoutMs)) ??
		(await runShellEnvProbe(
			shell,
			"-lc",
			baseInput,
			execPath,
			Math.min(timeoutMs, LOGIN_FALLBACK_TIMEOUT_MS),
		));
	if (!probed?.PATH) return null;
	const path = sanitizeLoginPath(probed.PATH);
	if (!path) return null;
	return {
		path,
		lang: probed.LANG ?? "",
		vars: extractShellVars(probed, baseInput),
	};
}

/**
 * How often a refresh is allowed to pay for a real probe when no rc file was
 * modified. An interactive login shell can take up to PROBE_TIMEOUT_MS to
 * answer, so callers must not each spend that on an unchanged machine.
 */
export const REFRESH_MIN_INTERVAL_MS = 60_000;
let lastRefreshAt = 0;
let lastRefreshWallMs = 0;
let resolvedVars: Record<string, string> = {};
let resolvedOnce = false;

/** Whether a real shell probe succeeded in this process. */
export function hasResolvedLoginEnv(): boolean {
	return resolvedOnce;
}

/** Wall-clock timestamp of the last probe/adoption (0 until first run). */
export function lastLoginEnvRefreshAt(): number {
	return lastRefreshWallMs;
}

/** Test seam: forget prior refresh timestamps and captured shell vars. */
export function resetLoginPathRefresh(): void {
	lastRefreshAt = 0;
	lastRefreshWallMs = 0;
	resolvedVars = {};
	resolvedOnce = false;
}

/**
 * Build the environment for a child agent or tool process: starts from
 * `baseEnv` (typically `process.env`), layers user shell rc variables captured
 * in memory (without letting stale rc proxy settings overwrite an active
 * `BoxProxy` setting in `baseEnv`), then applies explicit `overrides`.
 */
export function childShellEnv(
	baseEnv: NodeJS.ProcessEnv = process.env,
	overrides?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = {};
	for (const [k, v] of Object.entries(baseEnv)) {
		if (v !== undefined) out[k] = v;
	}
	for (const [k, v] of Object.entries(resolvedVars)) {
		// BoxProxy owns PROXY_ENV_NAMES on process.env while active.
		if (PROXY_ENV_SET.has(k) && out[k] !== undefined) continue;
		out[k] = v;
	}
	if (overrides) {
		for (const [k, v] of Object.entries(overrides)) {
			if (v !== undefined) out[k] = v;
		}
	}
	return out;
}

/**
 * Take a resolved login environment as this process's own. `at` is when the
 * resolution happened, on the caller's clock — one clock per mechanism, so an
 * injected one in a test isn't quietly overruled by the wall clock in here.
 *
 * Only `PATH` is persisted to SQLite (never secrets or arbitrary shell vars),
 * and only `PATH` + `LANG` are written to `env` so user rc vars cannot
 * destabilize the engine or Electron runtime.
 */
function adoptLoginEnv(db: AteamDb, env: NodeJS.ProcessEnv, resolved: LoginEnv, at: number): void {
	env.PATH = resolved.path;
	// GUI apps also launch with no LANG, and pbcopy then reads UTF-8 as Mac OS
	// Roman — copying "→ — €" out of a terminal yields mojibake.
	if (!env.LANG) env.LANG = resolved.lang || "en_US.UTF-8";
	resolvedVars = resolved.vars ? { ...resolved.vars } : {};
	resolvedOnce = true;
	repo.updateSettings(db, { loginPath: resolved.path });
	// Startup counts as a resolution, so the first refresh after launch is a
	// no-op rather than a second probe of a machine nothing has changed yet.
	lastRefreshAt = at;
	lastRefreshWallMs = Date.now();
}

/**
 * Re-resolve the user's interactive login shell environment and adopt it, if
 * one hasn't been resolved recently or a watched shell rc file was edited.
 *
 * `ensureLoginEnv` runs ONCE at startup and returns the moment a probe lands,
 * so without this the PATH this process spawns everything with is a snapshot of
 * the machine as it was when the app opened. A CLI installed afterwards — by
 * this app's own installer, by brew, by nvm/npm, by a terminal — stays
 * invisible until the app is restarted, and "restart Ateam" becomes the
 * unwritten last step of every install.
 *
 * Returns whether `PATH` changed, so a caller can re-probe binaries only when
 * the search path moved.
 */
export async function refreshLoginPath(opts: {
	db: AteamDb;
	env?: NodeJS.ProcessEnv;
	probe?: () => Promise<LoginEnv | null>;
	platform?: NodeJS.Platform;
	home?: string;
	now?: () => number;
	/** Probe even if one ran recently — for the moment right after an install. */
	force?: boolean;
}): Promise<boolean> {
	const {
		db,
		env = process.env,
		platform = process.platform,
		home = homedir(),
		probe = () => probeLoginEnv(defaultShell(env, platform), env),
		now = Date.now,
		force = false,
	} = opts;
	if (platform === "win32") return false;
	// Ensure boot snapshot exists before the first adoption mutates env.PATH.
	bootSnapshot(env);
	const at = now();
	const rcChanged = !force && shellRcChangedSince(lastRefreshWallMs, home);
	if (!force && !rcChanged && at - lastRefreshAt < REFRESH_MIN_INTERVAL_MS) return false;
	lastRefreshAt = at;
	lastRefreshWallMs = Date.now();
	const resolved = await probe();
	if (!resolved) return false;
	const before = env.PATH;
	adoptLoginEnv(db, env, resolved, at);
	return env.PATH !== before;
}

export interface EnsureLoginEnvOptions {
	db: AteamDb;
	log: (line: string) => void;
	/** The env to mutate. Injectable for tests; the engine mutates process.env. */
	env?: NodeJS.ProcessEnv;
	probe?: () => Promise<LoginEnv | null>;
	platform?: NodeJS.Platform;
	home?: string;
	retryDelaysMs?: number[];
}

/**
 * Adopt the interactive login shell's PATH (and LANG) into `env` (and keep its
 * user shell vars in memory for child spawns), then keep trying in the
 * background until one probe succeeds. Awaiting the first attempt is
 * deliberate: agent detection and `gh` run within a second of the engine coming
 * up, and a wrong answer there is what the user sees.
 */
export async function ensureLoginEnv(opts: EnsureLoginEnvOptions): Promise<void> {
	const {
		db,
		log,
		env = process.env,
		platform = process.platform,
		home = homedir(),
		probe = () => probeLoginEnv(defaultShell(env, platform), env),
		retryDelaysMs = RETRY_DELAYS_MS,
	} = opts;
	if (platform === "win32") return;
	// Capture boot env before any adoption mutates env.PATH.
	bootSnapshot(env);

	const adopt = (resolved: LoginEnv): void => adoptLoginEnv(db, env, resolved, Date.now());

	const resolved = await probe();
	if (resolved) {
		adopt(resolved);
		return;
	}

	// Fall back, best first: the last PATH that worked on this machine, then the
	// dirs agent CLIs install into. Both only ever ADD to what the init system
	// gave us, and both are replaced the moment a retry succeeds.
	const remembered = repo.getSettings(db).loginPath;
	if (remembered) {
		log("[ateam] login-shell probe failed; using the PATH last resolved on this machine");
		env.PATH = remembered;
	} else {
		log("[ateam] login-shell probe failed and none is remembered; using known agent CLI dirs");
		env.PATH = appendMissingDirs(env.PATH ?? "", fallbackBinDirs(home));
	}
	if (!env.LANG) env.LANG = "en_US.UTF-8";

	// Re-probe on a backoff until one lands; each success replaces the fallback.
	let attempt = 0;
	const retry = (): void => {
		const delay = retryDelaysMs[attempt];
		if (delay === undefined) {
			log("[ateam] login-shell PATH never resolved; agent CLIs outside the known dirs won't run");
			return;
		}
		attempt++;
		// Unref'd: a pending retry must never be the reason the process stays up.
		setTimeout(() => {
			void probe().then((late) => {
				if (!late) return retry();
				log(`[ateam] login-shell PATH resolved on retry ${attempt}`);
				adopt(late);
			});
		}, delay).unref();
	};
	retry();
}
