import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AteamDb, bootstrap, repo } from "@ateam/db";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../../db/src/schema";
import {
	appendMissingDirs,
	childShellEnv,
	defaultShell,
	ensureLoginEnv,
	extractShellVars,
	fallbackBinDirs,
	hasResolvedLoginEnv,
	type LoginEnv,
	probeLoginEnv,
	REFRESH_MIN_INTERVAL_MS,
	refreshLoginPath,
	resetLoginPathRefresh,
	sanitizeLoginPath,
	shellRcChangedSince,
} from "../src/login-env";

function createTestDb(): AteamDb {
	const sqlite = new Database(":memory:");
	bootstrap(sqlite);
	return drizzle(sqlite, { schema }) as unknown as AteamDb;
}

const BARE = "/usr/bin:/bin:/usr/sbin:/sbin";
const REAL = "/opt/homebrew/bin:/usr/bin:/bin";
const silent = () => {};

afterEach(() => {
	resetLoginPathRefresh();
});

describe("defaultShell", () => {
	test("respects SHELL when set and falls back per platform when absent", () => {
		expect(defaultShell({ SHELL: "/usr/local/bin/fish" }, "linux")).toBe("/usr/local/bin/fish");
		expect(defaultShell({}, "darwin")).toBe("/bin/zsh");
		expect(defaultShell({}, "linux")).toBe("/bin/bash");
	});
});

describe("sanitizeLoginPath", () => {
	test("keeps a real PATH intact", () => {
		expect(sanitizeLoginPath(REAL)).toBe(REAL);
	});

	test("deduplicates repeated segments while preserving first occurrence", () => {
		expect(sanitizeLoginPath("/opt/homebrew/bin:/usr/bin:/opt/homebrew/bin:/bin:/usr/bin")).toBe(
			"/opt/homebrew/bin:/usr/bin:/bin",
		);
	});

	test("strips escape sequences a shell leaked into the capture", () => {
		expect(sanitizeLoginPath("\u001B[0m/usr/bin:/bin\u001B[m")).toBe("/usr/bin:/bin");
	});

	test("rejects a capture naming no directory that exists", () => {
		expect(sanitizeLoginPath("/nope/not/here:/also/missing")).toBeNull();
		expect(sanitizeLoginPath("")).toBeNull();
	});
});

describe("appendMissingDirs", () => {
	test("adds only what the PATH lacks, keeping its order", () => {
		expect(appendMissingDirs("/usr/bin:/bin", ["/bin", "/opt/homebrew/bin"])).toBe(
			"/usr/bin:/bin:/opt/homebrew/bin",
		);
	});
});

describe("fallbackBinDirs", () => {
	test("names the two dirs fix-path's list misses", () => {
		const dirs = fallbackBinDirs("/Users/x");
		expect(dirs).toContain("/Users/x/.local/bin");
		expect(dirs).toContain("/opt/homebrew/bin");
	});
});

describe("extractShellVars", () => {
	test("keeps user-added and changed vars while stripping ephemera and internals", () => {
		const base: NodeJS.ProcessEnv = {
			HOME: "/home/ateam",
			USER: "ateam",
			PATH: BARE,
		};
		const probed: Record<string, string> = {
			HOME: "/home/ateam",
			USER: "ateam",
			PATH: REAL,
			LANG: "en_US.UTF-8",
			SHLVL: "2",
			PWD: "/home/ateam",
			_: "/bin/bash",
			ATEAM_RESOLVING_ENVIRONMENT: "1",
			ATEAM_HOOK_PORT: "9999",
			ELECTRON_RUN_AS_NODE: "1",
			BASH_FUNC_foo: "() { :; }",
			NVM_DIR: "/home/ateam/.nvm",
			PNPM_HOME: "/home/ateam/.local/share/pnpm",
			CLAUDE_CODE_EFFORT_LEVEL: "high",
		};
		expect(extractShellVars(probed, base)).toEqual({
			NVM_DIR: "/home/ateam/.nvm",
			PNPM_HOME: "/home/ateam/.local/share/pnpm",
			CLAUDE_CODE_EFFORT_LEVEL: "high",
		});
	});
});

describe("ensureLoginEnv", () => {
	const opts = (db: AteamDb, env: NodeJS.ProcessEnv, probe: () => Promise<LoginEnv | null>) => ({
		db,
		env,
		probe,
		log: silent,
		platform: "darwin" as NodeJS.Platform,
		home: "/Users/x",
		retryDelaysMs: [] as number[],
	});

	test("adopts PATH + LANG on engine env, persists only PATH, and keeps user vars in memory", async () => {
		const db = createTestDb();
		const env: NodeJS.ProcessEnv = { PATH: BARE };
		await ensureLoginEnv(
			opts(db, env, async () => ({
				path: REAL,
				lang: "en_GB.UTF-8",
				vars: {
					NVM_DIR: "/Users/x/.nvm",
					CLAUDE_CODE_EFFORT_LEVEL: "max",
					ADMIN_SECRET: "do-not-persist",
				},
			})),
		);
		expect(env.PATH).toBe(REAL);
		expect(env.LANG).toBe("en_GB.UTF-8");
		// Engine process.env stays clean of arbitrary user rc vars.
		expect(env.NVM_DIR).toBeUndefined();
		expect(env.ADMIN_SECRET).toBeUndefined();
		// SQLite persists only PATH, never shell secrets.
		expect(repo.getSettings(db).loginPath).toBe(REAL);
		expect(hasResolvedLoginEnv()).toBe(true);
		// Child agent/tool env gets the in-memory vars, with overrides on top.
		const child = childShellEnv(env, { PATH: `/hooks:${env.PATH}`, ATEAM_TERMINAL_ID: "t1" });
		expect(child.NVM_DIR).toBe("/Users/x/.nvm");
		expect(child.CLAUDE_CODE_EFFORT_LEVEL).toBe("max");
		expect(child.PATH).toBe(`/hooks:${REAL}`);
		expect(child.ATEAM_TERMINAL_ID).toBe("t1");
	});

	test("never lets rc proxy vars overwrite an active BoxProxy setting on baseEnv", async () => {
		const db = createTestDb();
		const env: NodeJS.ProcessEnv = { PATH: BARE };
		await ensureLoginEnv(
			opts(db, env, async () => ({
				path: REAL,
				lang: "en_US.UTF-8",
				vars: { HTTPS_PROXY: "http://stale-rc:3128", NVM_DIR: "/home/ateam/.nvm" },
			})),
		);
		// Proxy active on process.env: BoxProxy wins.
		const withProxy = childShellEnv({ ...env, HTTPS_PROXY: "http://127.0.0.1:9381" });
		expect(withProxy.HTTPS_PROXY).toBe("http://127.0.0.1:9381");
		expect(withProxy.NVM_DIR).toBe("/home/ateam/.nvm");
		// Proxy off: user's rc proxy still passes through.
		const withoutProxy = childShellEnv(env);
		expect(withoutProxy.HTTPS_PROXY).toBe("http://stale-rc:3128");
	});

	test("a miss falls back to the PATH last resolved on this machine", async () => {
		const db = createTestDb();
		repo.updateSettings(db, { loginPath: REAL });
		const env: NodeJS.ProcessEnv = { PATH: BARE };
		await ensureLoginEnv(opts(db, env, async () => null));
		expect(env.PATH).toBe(REAL);
		expect(env.LANG).toBe("en_US.UTF-8");
		expect(hasResolvedLoginEnv()).toBe(false);
	});

	test("a miss with nothing remembered still reaches the agent CLI dirs", async () => {
		const db = createTestDb();
		const env: NodeJS.ProcessEnv = { PATH: BARE };
		await ensureLoginEnv(opts(db, env, async () => null));
		expect(env.PATH).toStartWith(BARE);
		expect(env.PATH).toContain("/Users/x/.local/bin");
		// A failed probe must never be remembered as a good answer.
		expect(repo.getSettings(db).loginPath).toBeNull();
	});

	test("a retry that lands replaces the fallback", async () => {
		const db = createTestDb();
		const env: NodeJS.ProcessEnv = { PATH: BARE };
		let calls = 0;
		const probe = async () => (++calls === 1 ? null : { path: REAL, lang: "" });
		await ensureLoginEnv({ ...opts(db, env, probe), retryDelaysMs: [1] });
		expect(env.PATH).not.toBe(REAL); // the first attempt missed
		await new Promise((r) => setTimeout(r, 20));
		expect(env.PATH).toBe(REAL);
		expect(repo.getSettings(db).loginPath).toBe(REAL);
	});

	test("resolves on Linux too, where systemd and Sprite daemons start via non-interactive bash -lc", async () => {
		const db = createTestDb();
		const env: NodeJS.ProcessEnv = { PATH: BARE };
		const linuxPath = "/home/ateam/.nvm/versions/node/v26.13.1/bin:/usr/bin:/bin";
		await ensureLoginEnv({
			...opts(db, env, async () => ({
				path: linuxPath,
				lang: "en_US.UTF-8",
				vars: { NVM_DIR: "/home/ateam/.nvm" },
			})),
			platform: "linux",
		});
		expect(env.PATH).toBe(linuxPath);
		expect(repo.getSettings(db).loginPath).toBe(linuxPath);
		expect(childShellEnv(env).NVM_DIR).toBe("/home/ateam/.nvm");
	});

	test("does nothing on Windows", async () => {
		const db = createTestDb();
		const env: NodeJS.ProcessEnv = { PATH: BARE };
		await ensureLoginEnv({
			...opts(db, env, async () => ({ path: REAL, lang: "" })),
			platform: "win32",
		});
		expect(env.PATH).toBe(BARE);
	});
});

// A CLI installed while the app is running is invisible to it: ensureLoginEnv
// resolves the PATH once at startup and returns on the first success, so
// without a refresh "restart Ateam" becomes the unwritten last step of every
// install. Seen for real with opencode, nvm, bun, and infisical.
describe("refreshLoginPath", () => {
	const emptyHome = mkdtempSync(join(tmpdir(), "ateam-home-empty-"));
	const opts = (
		db: AteamDb,
		env: NodeJS.ProcessEnv,
		path: string | null,
		now: number,
		home = emptyHome,
	) => ({
		db,
		env,
		home,
		platform: "darwin" as NodeJS.Platform,
		now: () => now,
		probe: async (): Promise<LoginEnv | null> => (path ? { path, lang: "en_US.UTF-8" } : null),
	});

	test("adopts a PATH that moved, and says it moved", async () => {
		const db = createTestDb();
		const env: NodeJS.ProcessEnv = { PATH: BARE };
		expect(await refreshLoginPath(opts(db, env, REAL, 1_000_000))).toBe(true);
		expect(env.PATH).toBe(REAL);
		// Remembered, so a later startup whose probe misses still has it.
		expect(repo.getSettings(db).loginPath).toBe(REAL);
	});

	test("reports no change when the PATH is the same", async () => {
		const db = createTestDb();
		const env: NodeJS.ProcessEnv = { PATH: REAL };
		expect(await refreshLoginPath(opts(db, env, REAL, 1_000_000))).toBe(false);
	});

	test("won't pay for a second probe inside the interval when no rc file changed", async () => {
		const db = createTestDb();
		const env: NodeJS.ProcessEnv = { PATH: BARE };
		let probes = 0;
		const counting = (now: number) => ({
			...opts(db, env, REAL, now),
			probe: async (): Promise<LoginEnv | null> => {
				probes++;
				return { path: REAL, lang: "" };
			},
		});
		await refreshLoginPath(counting(1_000_000));
		await refreshLoginPath(counting(1_000_000 + REFRESH_MIN_INTERVAL_MS - 1));
		expect(probes).toBe(1);
		await refreshLoginPath(counting(1_000_000 + REFRESH_MIN_INTERVAL_MS));
		expect(probes).toBe(2);
	});

	test("bypasses the throttle immediately when a watched shell rc file was modified", async () => {
		const home = mkdtempSync(join(tmpdir(), "ateam-home-rc-"));
		try {
			const bashrc = join(home, ".bashrc");
			writeFileSync(bashrc, "export PATH=$HOME/.local/bin:$PATH\n");
			const past = new Date(Date.now() - 60_000);
			utimesSync(bashrc, past, past);

			const db = createTestDb();
			const env: NodeJS.ProcessEnv = { PATH: BARE };
			let probes = 0;
			const make = (now: number, nextPath: string) => ({
				...opts(db, env, nextPath, now, home),
				probe: async (): Promise<LoginEnv | null> => {
					probes++;
					return { path: nextPath, lang: "" };
				},
			});
			await refreshLoginPath(make(1_000_000, REAL));
			expect(probes).toBe(1);
			// Unchanged rc inside throttle window: skipped.
			expect(await refreshLoginPath(make(1_000_500, REAL))).toBe(false);
			expect(probes).toBe(1);

			// User installs a CLI that appends to ~/.bashrc -> future mtime triggers refresh immediately.
			const future = new Date(Date.now() + 5_000);
			utimesSync(bashrc, future, future);
			expect(shellRcChangedSince(Date.now(), home)).toBe(true);
			const updatedPath = `/tmp/new-cli/bin:${REAL}`;
			expect(await refreshLoginPath(make(1_001_000, updatedPath))).toBe(true);
			expect(probes).toBe(2);
			expect(env.PATH).toBe(updatedPath);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("forces past the interval right after an install", async () => {
		const db = createTestDb();
		const env: NodeJS.ProcessEnv = { PATH: BARE };
		let probes = 0;
		const counting = () => ({
			...opts(db, env, REAL, 1_000_000),
			probe: async (): Promise<LoginEnv | null> => {
				probes++;
				return { path: REAL, lang: "" };
			},
		});
		await refreshLoginPath(counting());
		await refreshLoginPath({ ...counting(), force: true });
		expect(probes).toBe(2);
	});

	test("works on Linux too and skips only on win32", async () => {
		const db = createTestDb();
		const env: NodeJS.ProcessEnv = { PATH: BARE };
		expect(await refreshLoginPath({ ...opts(db, env, REAL, 1_000_000), platform: "linux" })).toBe(
			true,
		);
		expect(env.PATH).toBe(REAL);

		resetLoginPathRefresh();
		const winEnv: NodeJS.ProcessEnv = { PATH: BARE };
		expect(
			await refreshLoginPath({ ...opts(db, winEnv, REAL, 1_000_000), platform: "win32" }),
		).toBe(false);
		expect(winEnv.PATH).toBe(BARE);
	});
});

describe("probeLoginEnv", () => {
	test("captures PATH + user vars from -ilc, ignores rc noise, and keeps boot PATH clean across calls", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ateam-probe-shell-"));
		const fakeShell = join(dir, "fake-shell.sh");
		const binA = join(dir, "binA");
		const binB = join(dir, "binB");
		const whichFlag = join(dir, "version.txt");
		writeFileSync(whichFlag, "A");
		writeFileSync(
			fakeShell,
			`#!/bin/sh
# Simulate noisy MOTD on stdout and an rc file that switches nvm dirs cleanly.
echo "Welcome banner with __ATEAM_PATH__ noise"
VER=$(cat "${whichFlag}")
if [ "$1" = "-ilc" ]; then
  if [ "$VER" = "A" ]; then
    export PATH="${dir}:${binA}:$PATH:${dir}"
    export TEST_RC_VAR="from-bashrc-A"
  else
    export PATH="${dir}:${binB}:$PATH"
    export TEST_RC_VAR="from-bashrc-B"
  fi
fi
shift
exec /bin/sh -c "$1"
`,
		);
		chmodSync(fakeShell, 0o755);
		try {
			const env: NodeJS.ProcessEnv = {
				PATH: BARE,
				COLLISION_CHECK: "__ATEAM_ENV_fake__value",
			};
			const first = await probeLoginEnv(fakeShell, env);
			expect(first).not.toBeNull();
			expect(first?.path).toBe(`${dir}:${binA}:${BARE}`);
			expect(first?.vars?.TEST_RC_VAR).toBe("from-bashrc-A");

			// Mutate env.PATH as adoptLoginEnv would, then switch version to B.
			// Because probeLoginEnv uses the initial boot snapshot, binA disappears.
			env.PATH = first!.path;
			writeFileSync(whichFlag, "B");
			const second = await probeLoginEnv(fakeShell, env);
			expect(second).not.toBeNull();
			expect(second?.path).toBe(`${dir}:${binB}:${BARE}`);
			expect(second?.path).not.toContain(binA);
			expect(second?.vars?.TEST_RC_VAR).toBe("from-bashrc-B");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("falls back to -lc when -ilc fails", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ateam-probe-fallback-"));
		const fakeShell = join(dir, "fake-shell.sh");
		writeFileSync(
			fakeShell,
			`#!/bin/sh
if [ "$1" = "-ilc" ]; then
  exit 1
fi
export PATH="${dir}:$PATH"
export FROM_PROFILE="yes"
shift
exec /bin/sh -c "$1"
`,
		);
		chmodSync(fakeShell, 0o755);
		try {
			const env: NodeJS.ProcessEnv = { PATH: BARE };
			const resolved = await probeLoginEnv(fakeShell, env);
			expect(resolved).not.toBeNull();
			expect(resolved?.path).toBe(`${dir}:${BARE}`);
			expect(resolved?.vars?.FROM_PROFILE).toBe("yes");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
