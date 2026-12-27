// Machine-local coding-agent account profiles and native CLI quota collection (protocol v51).
//
// Each managed Claude Code or Codex account keeps an isolated directory under
// `~/.ateam/accounts/<agentId>/<slug>/` (mode 0700). OAuth credentials stay on
// the machine that runs the CLI and are never copied into settings.json or
// synced across boxes.
//
// Quota sources are strictly first-party native CLI feeds:
// - Claude Code: `claude auth status` for identity; live `rate_limits` arrives
//   from Claude's own `statusLine` JSON teed to `/hook/quota` (preserving any
//   user-configured statusLine command). Zero third-party OAuth polling.
// - Codex: `codex app-server` `account/read` and `account/rateLimits/read`
//   (reusing `JsonProcess` from lead/runtime.ts), works on active and inactive homes.
// - Antigravity: `agy usage --json` (quota readout only; single shared login in v1).

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	chmod,
	lstat,
	mkdir,
	readFile,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { defaultShell } from "@ateam/agents";
import { type AccountQuotaRow, type AgentAccount, type AteamDb, repo } from "@ateam/db";
import {
	type AccountQuotaDTO,
	type AccountsSnapshotDTO,
	AGENT_INSTALLS,
	type AddAccountInput,
	type AddAccountResult,
	type AgentAccountDTO,
	accountKey,
	defaultWindowDurationMs,
	isManagedAccountAgent,
	MANAGED_ACCOUNT_AGENTS,
	type ManagedAccountAgentId,
	type QuotaCreditsDTO,
	type QuotaWindowDTO,
	type QuotaWindowKind,
	type RefreshQuotaInput,
	type ReloginAccountInput,
	type ReloginAccountResult,
	SYSTEM_DEFAULT_ACCOUNT_ID,
} from "@ateam/protocol";
import { JsonProcess } from "./lead/runtime";
import { childShellEnv, hasResolvedLoginEnv } from "./login-env";
import type { PtyClient } from "./pty/pty-client";

const pexec = promisify(execFile);

const PROBE_TIMEOUT_MS = 8_000;
const QUOTA_EMIT_THROTTLE_MS = 5_000;
const HOOK_REFRESH_DEBOUNCE_MS = 30_000;

/**
 * Resolve the CLI login command for an agent on this host.
 * Reuses `AGENT_INSTALLS` so headless Linux boxes automatically use Codex's
 * device-code auth flow instead of a localhost browser callback.
 */
export function loginCommandFor(
	agentId: ManagedAccountAgentId,
	opts: {
		deviceAuth?: boolean;
		platform?: NodeJS.Platform;
		env?: NodeJS.ProcessEnv;
	} = {},
): string {
	if (agentId === "claude") return AGENT_INSTALLS.claude.login;
	const platform = opts.platform ?? process.platform;
	const env = opts.env ?? process.env;
	const headlessLinux = platform !== "darwin" && !env.DISPLAY && !env.WAYLAND_DISPLAY;
	const useDeviceAuth = opts.deviceAuth ?? headlessLinux;
	return useDeviceAuth ? AGENT_INSTALLS.codex.remoteLogin : AGENT_INSTALLS.codex.login;
}

/** Root directory holding managed per-account CLI homes on this machine. */
export function accountsRootDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.ATEAM_ACCOUNTS_DIR || join(homedir(), ".ateam", "accounts");
}

/** Sanitize a human label into a safe directory slug (never "default", never path traversal). */
export function slugifyAccountLabel(label: string): string {
	const raw = label
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32);
	if (!raw || raw === SYSTEM_DEFAULT_ACCOUNT_ID) return "account";
	return raw;
}

/** Environment override (`CLAUDE_CONFIG_DIR` or `CODEX_HOME`) for a managed account dir. */
export function envForAccountDir(
	agentId: string,
	dir: string | null | undefined,
): Record<string, string> {
	if (!dir) return {};
	if (agentId === "claude") return { CLAUDE_CONFIG_DIR: dir };
	if (agentId === "codex") return { CODEX_HOME: dir };
	return {};
}

/** Look up the env override for a stored `accountId` (null or "default" -> empty). */
export function accountEnvFor(
	db: AteamDb,
	agentId: string,
	accountId: string | null | undefined,
): Record<string, string> {
	if (!accountId || accountId === SYSTEM_DEFAULT_ACCOUNT_ID) return {};
	const row = repo.getAgentAccount(db, accountId);
	if (!row || row.agentId !== agentId) return {};
	return envForAccountDir(agentId, row.dir);
}

/** Directory path for an account (default host home if system default). */
export function accountDirFor(
	db: AteamDb,
	agentId: string,
	accountId: string | null | undefined,
	env: NodeJS.ProcessEnv = process.env,
): string | null {
	if (accountId && accountId !== SYSTEM_DEFAULT_ACCOUNT_ID) {
		const row = repo.getAgentAccount(db, accountId);
		if (row && row.agentId === agentId) return row.dir;
	}
	if (agentId === "claude") return env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
	if (agentId === "codex") return env.CODEX_HOME || join(homedir(), ".codex");
	return null;
}

/** All host + managed account directories for an agent, deduplicated by resolved path. */
export function allAccountDirs(
	db: AteamDb,
	agentId: ManagedAccountAgentId,
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	const primary =
		agentId === "claude"
			? env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")
			: env.CODEX_HOME || join(homedir(), ".codex");
	const seen = new Set<string>([resolve(primary)]);
	const dirs = [primary];
	for (const row of repo.listAgentAccounts(db, agentId)) {
		const abs = resolve(row.dir);
		if (!seen.has(abs)) {
			seen.add(abs);
			dirs.push(row.dir);
		}
	}
	return dirs;
}

/**
 * Resolve which account id a launch should use:
 * 1. Explicit `requested` (null/undefined means unspecified; "default" pins system default)
 * 2. On resume/restore, inherit `priorAccountId` so `--resume` finds the session's store
 * 3. Otherwise the machine's active default managed account for `agentId`
 * 4. Otherwise `null` (host system default)
 */
export function resolveLaunchAccountId(
	db: AteamDb,
	agentId: string,
	opts: { requested?: string | null; prior?: string | null; isResume?: boolean } = {},
): string | null {
	if (!isManagedAccountAgent(agentId)) return null;
	const normalizeRequested = (id: string | null | undefined): string | null | undefined => {
		if (id == null || id === "") return undefined;
		if (id === SYSTEM_DEFAULT_ACCOUNT_ID) return null;
		const row = repo.getAgentAccount(db, id);
		return row && row.agentId === agentId ? row.id : undefined;
	};
	const normalizePrior = (id: string | null | undefined): string | null => {
		if (!id || id === SYSTEM_DEFAULT_ACCOUNT_ID) return null;
		const row = repo.getAgentAccount(db, id);
		return row && row.agentId === agentId ? row.id : null;
	};
	const explicit = normalizeRequested(opts.requested);
	if (explicit !== undefined) return explicit;
	if (opts.isResume) {
		// Prior row had null -> system default; never shift a resumed session onto another account.
		return normalizePrior(opts.prior);
	}
	return repo.getDefaultAgentAccount(db, agentId)?.id ?? null;
}

/** Non-auth config items symlinked from the host Claude dir into each managed CLAUDE_CONFIG_DIR. */
const CLAUDE_SHARED_LINKS = [
	"CLAUDE.md",
	"skills",
	"commands",
	"agents",
	"plugins",
] as const;

/** Non-auth items symlinked from the host Codex dir into each managed CODEX_HOME. */
const CODEX_SHARED_LINKS = ["AGENTS.md", "skills", "plugins"] as const;

async function pathExists(p: string): Promise<boolean> {
	try {
		await lstat(p);
		return true;
	} catch {
		return false;
	}
}

async function ensureSymlink(source: string, target: string): Promise<void> {
	if (!(await pathExists(source))) return;
	if (await pathExists(target)) return;
	try {
		await symlink(source, target);
	} catch {
		/* concurrent create or permission quirk; never block launch */
	}
}

/**
 * Copy a non-empty config file once when `target` does not exist yet.
 * Never overwrites an existing per-account config so edits, trusted hooks,
 * project trust entries, and model overrides inside the managed profile survive.
 */
async function seedFileOnce(source: string, target: string): Promise<void> {
	if (await pathExists(target)) return;
	try {
		const content = await readFile(source, "utf8");
		if (content.trim().length === 0) return;
		const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
		await writeFile(tmp, content, { encoding: "utf8", mode: 0o600 });
		await rename(tmp, target);
	} catch {
		/* missing or unreadable source config: leave managed dir untouched */
	}
}

/**
 * Prepare a managed account directory with mode 0700 and shared non-auth config.
 * Auth files (`.credentials.json`, `.claude.json`, `auth.json`) and transcript
 * stores (`projects/`, `state_*.sqlite`, `sessions/`) remain strictly isolated.
 * Mutable config files (`settings.json`, `config.toml`) are seeded once so each
 * profile can evolve independently without clobbering the host or other accounts.
 */
export async function prepareAccountHome(
	agentId: ManagedAccountAgentId,
	dir: string,
	hostHome: string = homedir(),
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await chmod(dir, 0o700).catch(() => {});

	if (agentId === "claude") {
		const srcRoot = env.CLAUDE_CONFIG_DIR || join(hostHome, ".claude");
		for (const item of CLAUDE_SHARED_LINKS) {
			await ensureSymlink(join(srcRoot, item), join(dir, item));
		}
		await seedFileOnce(join(srcRoot, "settings.json"), join(dir, "settings.json"));
		return;
	}

	const srcRoot = env.CODEX_HOME || join(hostHome, ".codex");
	for (const item of CODEX_SHARED_LINKS) {
		await ensureSymlink(join(srcRoot, item), join(dir, item));
	}
	await seedFileOnce(join(srcRoot, "config.toml"), join(dir, "config.toml"));
}

// ---- Pure CLI Output Parsers ----

export interface ClaudeAuthInfo {
	loggedIn: boolean;
	email: string | null;
	orgName: string | null;
	plan: string | null;
}

function formatClaudePlan(planTier?: unknown, subscriptionType?: unknown): string | null {
	const raw =
		typeof planTier === "string" && planTier.trim()
			? planTier.trim()
			: typeof subscriptionType === "string" && subscriptionType.trim()
				? subscriptionType.trim()
				: null;
	if (!raw) return null;
	const lower = raw.toLowerCase();
	if (lower === "max_20x") return "Max 20x";
	if (lower === "max_5x") return "Max 5x";
	if (lower === "max") return "Max";
	if (lower === "pro") return "Pro";
	if (lower === "ultra") return "Ultra";
	if (lower === "team") return "Team";
	if (lower === "enterprise") return "Enterprise";
	return raw.replace(/_/g, " ");
}

function extractJsonObject(text: string): Record<string, unknown> | null {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start === -1 || end <= start) return null;
	try {
		const parsed = JSON.parse(text.slice(start, end + 1));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

export function parseClaudeAuthStatus(stdout: string): ClaudeAuthInfo | null {
	const obj = extractJsonObject(stdout);
	if (!obj) return null;
	const loggedIn = Boolean(obj.loggedIn);
	const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
	return {
		loggedIn,
		email: str(obj.email),
		orgName: str(obj.orgName),
		plan: formatClaudePlan(obj.planTier, obj.subscriptionType),
	};
}

function epochToMs(raw: unknown): number | null {
	if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
		return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
	}
	if (typeof raw === "string" && raw.trim()) {
		const parsed = Date.parse(raw);
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

function pctNum(raw: unknown): number | null {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
	return Math.max(0, Math.round(raw * 10) / 10);
}

/**
 * Parse Claude Code's native `statusLine` JSON stdin payload (`rate_limits`).
 * Returns null if `rate_limits` is absent or empty (e.g., direct API key usage).
 */
export function parseClaudeStatusLineQuota(body: string): QuotaWindowDTO[] | null {
	const root = extractJsonObject(body);
	if (!root) return null;
	const rl = root.rate_limits;
	if (!rl || typeof rl !== "object" || Array.isArray(rl)) return null;
	const rec = rl as Record<string, unknown>;
	const windows: QuotaWindowDTO[] = [];

	const addBucket = (
		id: string,
		label: string,
		kind: QuotaWindowKind,
		raw: unknown,
		group?: string | null,
	) => {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
		const b = raw as Record<string, unknown>;
		const usedPercent = pctNum(b.used_percentage);
		if (usedPercent === null) return;
		windows.push({
			id,
			label,
			window: kind,
			usedPercent,
			resetsAt: epochToMs(b.resets_at),
			windowDurationMs: defaultWindowDurationMs(kind),
			...(group ? { group } : {}),
			...(typeof b.used_usd === "number" ? { spendUsedUsd: b.used_usd } : {}),
			...(typeof b.limit_usd === "number" ? { spendLimitUsd: b.limit_usd } : {}),
		});
	};

	addBucket("five_hour", "5-hour", "5h", rec.five_hour);
	addBucket("seven_day", "week", "weekly", rec.seven_day);
	addBucket("seven_day_opus", "Opus week", "weekly", rec.seven_day_opus, "Opus");
	addBucket("seven_day_sonnet", "Sonnet week", "weekly", rec.seven_day_sonnet, "Sonnet");
	if (rec.spend_limit && typeof rec.spend_limit === "object" && !Array.isArray(rec.spend_limit)) {
		const s = rec.spend_limit as Record<string, unknown>;
		const period = typeof s.period === "string" ? s.period.toLowerCase() : "";
		const kind: QuotaWindowKind =
			period === "monthly" ? "monthly" : period === "weekly" ? "weekly" : "other";
		addBucket("spend_limit", period ? `${period} spend` : "spend", kind, s);
	}

	return windows.length > 0 ? windows : null;
}

function codexWindowKind(durationMins: unknown): { kind: QuotaWindowKind; label: string } {
	if (typeof durationMins !== "number" || !Number.isFinite(durationMins) || durationMins <= 0) {
		return { kind: "other", label: "limit" };
	}
	if (durationMins <= 360) return { kind: "5h", label: "session" };
	if (durationMins <= 1500) return { kind: "daily", label: "day" };
	if (durationMins <= 10800) return { kind: "weekly", label: "week" };
	if (durationMins >= 40000) return { kind: "monthly", label: "month" };
	return { kind: "other", label: `${Math.round(durationMins / 60)}h` };
}

export interface CodexQuotaParsed {
	windows: QuotaWindowDTO[];
	credits: QuotaCreditsDTO | null;
	planType: string | null;
}

/** Parse `codex app-server`'s `account/rateLimits/read` result. */
export function parseCodexRateLimits(result: unknown): CodexQuotaParsed {
	if (!result || typeof result !== "object") {
		return { windows: [], credits: null, planType: null };
	}
	const r = result as Record<string, unknown>;
	const rl = (r.rateLimits && typeof r.rateLimits === "object" ? r.rateLimits : null) as Record<
		string,
		unknown
	> | null;
	const windows: QuotaWindowDTO[] = [];

	const addSlot = (slotId: string, raw: unknown) => {
		if (!raw || typeof raw !== "object") return;
		const w = raw as Record<string, unknown>;
		const usedPercent = pctNum(w.usedPercent);
		if (usedPercent === null) return;
		const mins = typeof w.windowDurationMins === "number" ? w.windowDurationMins : null;
		const { kind, label } = codexWindowKind(mins);
		windows.push({
			id: slotId,
			label,
			window: kind,
			usedPercent,
			resetsAt: epochToMs(w.resetsAt),
			windowDurationMs: mins && mins > 0 ? mins * 60_000 : defaultWindowDurationMs(kind),
		});
	};

	if (rl) {
		addSlot("primary", rl.primary);
		addSlot("secondary", rl.secondary);
	}

	const rawCredits =
		rl?.credits && typeof rl.credits === "object"
			? (rl.credits as Record<string, unknown>)
			: null;
	const resetCredits =
		r.rateLimitResetCredits && typeof r.rateLimitResetCredits === "object"
			? (r.rateLimitResetCredits as Record<string, unknown>)
			: null;
	const credits: QuotaCreditsDTO | null =
		rawCredits || resetCredits
			? {
					hasCredits: Boolean(rawCredits?.hasCredits),
					unlimited: Boolean(rawCredits?.unlimited),
					balance:
						typeof rawCredits?.balance === "string" || typeof rawCredits?.balance === "number"
							? rawCredits.balance
							: null,
					resetCreditsAvailable:
						typeof resetCredits?.availableCount === "number" ? resetCredits.availableCount : null,
				}
			: null;

	const planType =
		typeof rl?.planType === "string" && rl.planType.trim() ? rl.planType.trim() : null;

	return { windows, credits, planType };
}

/** Parse `agy usage --json` output into normalized QuotaWindowDTO rows. */
export function parseAntigravityUsage(stdout: string): QuotaWindowDTO[] | null {
	const root = extractJsonObject(stdout);
	if (!root) return null;
	const cmd = root.command as { data?: { groups?: unknown[] } } | undefined;
	const groups = cmd?.data?.groups;
	if (!Array.isArray(groups)) return null;

	const windows: QuotaWindowDTO[] = [];
	for (const g of groups) {
		if (!g || typeof g !== "object") continue;
		const group = g as { name?: unknown; buckets?: unknown[] };
		const groupName = typeof group.name === "string" ? group.name.trim() : "";
		const shortGroup = groupName.toLowerCase().includes("gemini")
			? "Gemini"
			: groupName.toLowerCase().includes("claude")
				? "Claude / GPT"
				: groupName || "Quota";
		if (!Array.isArray(group.buckets)) continue;
		for (const b of group.buckets) {
			if (!b || typeof b !== "object") continue;
			const bucket = b as Record<string, unknown>;
			const id = typeof bucket.id === "string" ? bucket.id : `${shortGroup}-${windows.length}`;
			const winRaw = typeof bucket.window === "string" ? bucket.window.toLowerCase() : "";
			const kind: QuotaWindowKind =
				winRaw === "5h" ? "5h" : winRaw === "weekly" ? "weekly" : winRaw === "daily" ? "daily" : "other";
			const rem = typeof bucket.remaining_fraction === "number" ? bucket.remaining_fraction : null;
			if (rem === null || !Number.isFinite(rem)) continue;
			const usedPercent = Math.round(Math.max(0, Math.min(1, 1 - rem)) * 100);
			const disabled = Boolean(bucket.disabled);
			const suffix = kind === "5h" ? "5-hour" : kind === "weekly" ? "week" : winRaw || "limit";
			windows.push({
				id,
				label: `${shortGroup} ${suffix}`,
				window: kind,
				usedPercent,
				resetsAt: epochToMs(bucket.reset_time),
				windowDurationMs: defaultWindowDurationMs(kind),
				group: groupName || null,
				...(disabled ? { disabled: true } : {}),
			});
		}
	}
	return windows.length > 0 ? windows : null;
}

// ---- Live CLI Probes ----

export async function probeClaudeAuthStatus(
	dir?: string | null,
	extraEnv?: NodeJS.ProcessEnv,
): Promise<ClaudeAuthInfo | null> {
	const env = childShellEnv(extraEnv ?? process.env, envForAccountDir("claude", dir));
	const flag = hasResolvedLoginEnv() ? "-c" : "-lc";
	try {
		const { stdout } = await pexec(defaultShell(), [flag, "claude auth status"], {
			cwd: tmpdir(),
			timeout: PROBE_TIMEOUT_MS,
			env,
		});
		return parseClaudeAuthStatus(stdout);
	} catch (err) {
		const stdout = (err as { stdout?: unknown }).stdout;
		if (typeof stdout === "string") return parseClaudeAuthStatus(stdout);
		return null;
	}
}

export interface CodexProbeResult {
	loggedIn: boolean;
	email: string | null;
	plan: string | null;
	orgName: string | null;
	quota: CodexQuotaParsed | null;
	error?: string;
}

export async function probeCodexAccountAndQuota(
	dir?: string | null,
	cwd: string = tmpdir(),
): Promise<CodexProbeResult> {
	const accountEnv = envForAccountDir("codex", dir);
	const peer = new JsonProcess("codex", ["app-server"], cwd, accountEnv, () => {}, () => {});
	const timer = setTimeout(() => peer.close(), PROBE_TIMEOUT_MS);
	try {
		await peer.request("initialize", {
			clientInfo: { name: "ateam_accounts", version: "1.0.0" },
			capabilities: { experimentalApi: true },
		});
		peer.notify("initialized");
		const accRes = (await peer.request("account/read", { refreshToken: false })) as {
			account?: { type?: string; email?: string; planType?: string; workspaceName?: string } | null;
		} | null;
		const acc = accRes?.account ?? null;
		const loggedIn = Boolean(acc);
		let quota: CodexQuotaParsed | null = null;
		if (loggedIn) {
			try {
				const limRes = await peer.request("account/rateLimits/read", {});
				quota = parseCodexRateLimits(limRes);
			} catch {
				/* account logged in, rate limit endpoint unavailable */
			}
		}
		return {
			loggedIn,
			email: acc?.email ?? null,
			plan: acc?.planType ?? quota?.planType ?? null,
			orgName: acc?.workspaceName ?? null,
			quota,
		};
	} catch (err) {
		return {
			loggedIn: false,
			email: null,
			plan: null,
			orgName: null,
			quota: null,
			error: err instanceof Error ? err.message : String(err),
		};
	} finally {
		clearTimeout(timer);
		peer.close();
	}
}

export async function probeAntigravityQuota(
	extraEnv?: NodeJS.ProcessEnv,
): Promise<{ windows: QuotaWindowDTO[] | null; error?: string }> {
	const env = childShellEnv(extraEnv ?? process.env);
	const flag = hasResolvedLoginEnv() ? "-c" : "-lc";
	try {
		const { stdout } = await pexec(defaultShell(), [flag, "agy usage --json"], {
			cwd: tmpdir(),
			timeout: PROBE_TIMEOUT_MS,
			env,
		});
		return { windows: parseAntigravityUsage(stdout) };
	} catch (err) {
		return { windows: null, error: err instanceof Error ? err.message : String(err) };
	}
}

// ---- DB Row <-> DTO Conversion ----

function toQuotaDTO(row: AccountQuotaRow): AccountQuotaDTO {
	let windows: QuotaWindowDTO[] = [];
	let credits: QuotaCreditsDTO | null = null;
	try {
		const parsed = JSON.parse(row.windowsJson);
		if (Array.isArray(parsed)) windows = parsed as QuotaWindowDTO[];
	} catch {
		/* corrupt json -> empty */
	}
	if (row.creditsJson) {
		try {
			credits = JSON.parse(row.creditsJson) as QuotaCreditsDTO;
		} catch {
			/* ignore */
		}
	}
	return {
		accountKey: row.accountKey,
		agentId: row.agentId,
		accountId: row.accountId,
		source: row.source,
		windows,
		credits,
		updatedAt: row.updatedAt,
		error: row.error ?? null,
	};
}

// ---- AccountManager Service ----

export interface AccountProbes {
	claudeAuth: (dir?: string | null) => Promise<ClaudeAuthInfo | null>;
	codex: (dir?: string | null) => Promise<CodexProbeResult>;
	antigravity: () => Promise<{ windows: QuotaWindowDTO[] | null; error?: string }>;
}

export interface AccountManagerDeps {
	db: AteamDb;
	pty?: Pick<PtyClient, "spawn" | "has" | "on" | "off">;
	onUpdated: (snapshot: AccountsSnapshotDTO) => void;
	accountsDir?: string;
	hostHome?: string;
	probes?: Partial<AccountProbes>;
}

/**
 * Manages machine-local account profiles (Claude Code, Codex) and cached/live
 * quota snapshots (Claude Code, Codex, Antigravity).
 */
export class AccountManager {
	private readonly probes: AccountProbes;
	private readonly systemAuth = new Map<
		ManagedAccountAgentId,
		{ loggedIn: boolean; email: string | null; plan: string | null; orgName: string | null }
	>();
	private readonly lastEmitByKey = new Map<string, number>();
	private readonly lastHookRefreshByKey = new Map<string, number>();
	private readonly pendingRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly loginExitCleanups = new Set<() => void>();
	private stopped = false;

	constructor(private readonly deps: AccountManagerDeps) {
		this.probes = {
			claudeAuth: deps.probes?.claudeAuth ?? ((dir) => probeClaudeAuthStatus(dir)),
			codex: deps.probes?.codex ?? ((dir) => probeCodexAccountAndQuota(dir)),
			antigravity: deps.probes?.antigravity ?? (() => probeAntigravityQuota()),
		};
	}

	/** Whether this host's system default account for `agentId` has been probed yet. */
	hasCheckedSystemAuth(agentId: string): boolean {
		return isManagedAccountAgent(agentId) ? this.systemAuth.has(agentId) : true;
	}

	/** Cancel any pending debounced refresh timers and detach login PTY listeners. */
	stop(): void {
		this.stopped = true;
		for (const timer of this.pendingRefreshTimers.values()) clearTimeout(timer);
		this.pendingRefreshTimers.clear();
		for (const cleanup of this.loginExitCleanups) cleanup();
		this.loginExitCleanups.clear();
	}

	/**
	 * Debounced event-driven quota refresh (for Codex / Antigravity Stop & Limit
	 * hooks). Never spawns more than once per 30s per account key, with zero
	 * idle polling timers.
	 */
	scheduleRefresh(agentId: string, accountId?: string | null, now = Date.now()): void {
		if (agentId !== "codex" && agentId !== "antigravity") return;
		const acct = agentId === "antigravity" ? undefined : accountId || SYSTEM_DEFAULT_ACCOUNT_ID;
		const key = accountKey(agentId, acct);
		if (this.pendingRefreshTimers.has(key)) return;
		const last = this.lastHookRefreshByKey.get(key) ?? 0;
		const delay = Math.max(0, HOOK_REFRESH_DEBOUNCE_MS - (now - last));
		const fire = () => {
			this.pendingRefreshTimers.delete(key);
			this.lastHookRefreshByKey.set(key, Date.now());
			void this.refresh({ agentId, ...(acct ? { accountId: acct } : {}) }).catch(() => {});
		};
		if (delay === 0) {
			fire();
			return;
		}
		this.pendingRefreshTimers.set(key, setTimeout(fire, delay));
	}

	private rootDir(): string {
		return this.deps.accountsDir ?? accountsRootDir();
	}

	/** Current snapshot of all system-default + managed accounts and cached quotas. */
	snapshot(): AccountsSnapshotDTO {
		const { db } = this.deps;
		const managed = repo.listAgentAccounts(db);
		const accounts: AgentAccountDTO[] = [];

		for (const agentId of MANAGED_ACCOUNT_AGENTS) {
			const ofAgent = managed.filter((a) => a.agentId === agentId);
			const hasManagedDefault = ofAgent.some((a) => a.isDefault);
			const sys = this.systemAuth.get(agentId);
			accounts.push({
				id: SYSTEM_DEFAULT_ACCOUNT_ID,
				agentId,
				label: "System default",
				isSystemDefault: true,
				isDefault: !hasManagedDefault,
				loggedIn: sys?.loggedIn ?? true,
				authChecked: sys !== undefined,
				email: sys?.email ?? null,
				plan: sys?.plan ?? null,
				orgName: sys?.orgName ?? null,
				lastUsedAt: null,
			});
			for (const row of ofAgent) {
				accounts.push(this.toAccountDTO(row));
			}
		}

		const quotas = repo.listAccountQuotas(db).map(toQuotaDTO);
		return { accounts, quotas };
	}

	private toAccountDTO(row: AgentAccount): AgentAccountDTO {
		return {
			id: row.id,
			agentId: row.agentId as ManagedAccountAgentId,
			label: row.label,
			isSystemDefault: false,
			isDefault: Boolean(row.isDefault),
			loggedIn: Boolean(row.loggedIn),
			authChecked: true,
			email: row.email ?? null,
			plan: row.plan ?? null,
			orgName: row.orgName ?? null,
			lastUsedAt: row.lastUsedAt ?? null,
		};
	}

	private spawnLoginPty(
		agentId: ManagedAccountAgentId,
		accountId: string,
		dir: string,
		deviceAuth?: boolean,
	): { terminalId: string; loginCommand: string } {
		const loginCommand = loginCommandFor(agentId, { deviceAuth });
		const terminalId = randomUUID();
		if (this.deps.pty) {
			const env = childShellEnv(process.env, envForAccountDir(agentId, dir));
			const loginShell = defaultShell();
			this.deps.pty.spawn({
				terminalId,
				shell: loginShell,
				args: [hasResolvedLoginEnv() ? "-c" : "-lc", loginCommand],
				cwd: this.deps.hostHome ?? homedir(),
				env,
			});
			const cleanup = () => {
				this.deps.pty?.off("exit", onExit);
				this.loginExitCleanups.delete(cleanup);
			};
			const onExit = (e: { terminalId: string }) => {
				if (e.terminalId !== terminalId) return;
				cleanup();
				if (this.stopped) return;
				void this.refresh({ agentId, accountId }).catch(() => {});
			};
			this.loginExitCleanups.add(cleanup);
			this.deps.pty.on("exit", onExit);
		}
		return { terminalId, loginCommand };
	}

	/**
	 * Create a new isolated managed account directory and spawn a login PTY
	 * running `claude auth login` or `codex login` (with `--device-auth` on
	 * headless hosts) under that directory.
	 */
	async add(input: AddAccountInput): Promise<AddAccountResult> {
		const label = input.label.trim();
		if (!label) throw new Error("Give the account a name.");
		if (!isManagedAccountAgent(input.agentId)) {
			throw new Error(`Multi-account profiles are not supported for ${input.agentId}.`);
		}

		const baseSlug = slugifyAccountLabel(label);
		let slug = baseSlug;
		let n = 2;
		while (repo.getAgentAccount(this.deps.db, `${input.agentId}:${slug}`)) {
			slug = `${baseSlug}-${n++}`;
		}
		const id = `${input.agentId}:${slug}`;
		const dir = join(this.rootDir(), input.agentId, slug);
		await prepareAccountHome(input.agentId, dir, this.deps.hostHome);

		const row = repo.createAgentAccount(this.deps.db, {
			id,
			agentId: input.agentId,
			label,
			dir,
			loggedIn: false,
			isDefault: false,
		});

		const { terminalId, loginCommand } = this.spawnLoginPty(
			input.agentId,
			id,
			dir,
			input.deviceAuth,
		);
		this.deps.onUpdated(this.snapshot());
		return { account: this.toAccountDTO(row), terminalId, loginCommand };
	}

	/** Re-authenticate an existing managed account in place without breaking session links. */
	async relogin(input: ReloginAccountInput): Promise<ReloginAccountResult> {
		if (input.accountId === SYSTEM_DEFAULT_ACCOUNT_ID) {
			throw new Error("Sign in to the system default account from a regular terminal.");
		}
		const row = repo.getAgentAccount(this.deps.db, input.accountId);
		if (!row || !isManagedAccountAgent(row.agentId)) {
			throw new Error(`Account not found: ${input.accountId}`);
		}
		await prepareAccountHome(row.agentId, row.dir, this.deps.hostHome);
		const { terminalId, loginCommand } = this.spawnLoginPty(
			row.agentId,
			row.id,
			row.dir,
			input.deviceAuth,
		);
		return { account: this.toAccountDTO(row), terminalId, loginCommand };
	}

	rename(accountId: string, label: string): AgentAccountDTO {
		const trimmed = label.trim();
		if (!trimmed) throw new Error("Account name cannot be empty.");
		if (accountId === SYSTEM_DEFAULT_ACCOUNT_ID) {
			throw new Error("The system default account cannot be renamed.");
		}
		const updated = repo.updateAgentAccount(this.deps.db, accountId, { label: trimmed });
		if (!updated) throw new Error(`Account not found: ${accountId}`);
		this.deps.onUpdated(this.snapshot());
		return this.toAccountDTO(updated);
	}

	async remove(accountId: string, opts: { force?: boolean } = {}): Promise<void> {
		if (accountId === SYSTEM_DEFAULT_ACCOUNT_ID) {
			throw new Error("The system default account cannot be removed.");
		}
		const row = repo.getAgentAccount(this.deps.db, accountId);
		if (!row) return;
		if (!opts.force) {
			const reasons: string[] = [];
			if (
				this.deps.pty &&
				repo
					.listOpenSessions(this.deps.db)
					.some((s) => s.accountId === accountId && this.deps.pty?.has(s.terminalId))
			) {
				reasons.push("a running session");
			}
			const hasRestorable = repo
				.listProjects(this.deps.db)
				.flatMap((p) => repo.listTasks(this.deps.db, p.id, { includeArchived: true }))
				.some((t) =>
					repo.listRestorableSessions(this.deps.db, t.id).some((s) => s.accountId === accountId),
				);
			if (hasRestorable) reasons.push("a restorable tab");
			const hasLoop = repo
				.listLoops(this.deps.db)
				.some((l) => l.config?.accountId === accountId);
			if (hasLoop) reasons.push("a scheduled loop");
			if (reasons.length > 0) {
				throw new Error(
					`This account is still used by ${reasons.join(" and ")}. Stop or reassign them first, or remove with force.`,
				);
			}
		}
		repo.deleteAgentAccount(this.deps.db, accountId);
		repo.deleteAccountQuota(this.deps.db, accountKey(row.agentId, row.id));
		const resolvedRoot = resolve(this.rootDir());
		const resolvedDir = resolve(row.dir);
		if (resolvedDir.startsWith(`${resolvedRoot}${sep}`)) {
			await rm(resolvedDir, { recursive: true, force: true }).catch(() => {});
		}
		this.deps.onUpdated(this.snapshot());
	}

	setDefault(agentId: ManagedAccountAgentId, accountId: string): AccountsSnapshotDTO {
		if (!isManagedAccountAgent(agentId)) {
			throw new Error(`Unsupported agent: ${agentId}`);
		}
		if (accountId !== SYSTEM_DEFAULT_ACCOUNT_ID) {
			const row = repo.getAgentAccount(this.deps.db, accountId);
			if (!row || row.agentId !== agentId) {
				throw new Error(`Account not found: ${accountId}`);
			}
		}
		repo.setDefaultAgentAccount(this.deps.db, agentId, accountId);
		const snap = this.snapshot();
		this.deps.onUpdated(snap);
		return snap;
	}

	/**
	 * Record a Claude Code `statusLine` JSON `rate_limits` reading arriving via
	 * `POST /hook/quota`. Throttles broadcasts unless a threshold was crossed.
	 */
	recordClaudeStatusLine(terminalId: string, body: string, now = Date.now()): boolean {
		const session = repo.getSessionByTerminal(this.deps.db, terminalId);
		if (!session || session.agentId !== "claude") return false;
		if (session.accountId && !repo.getAgentAccount(this.deps.db, session.accountId)) {
			// Account was force-removed while this session remained open; do not recreate orphan quota rows.
			return false;
		}
		const windows = parseClaudeStatusLineQuota(body);
		if (!windows) return false;

		const acctId = session.accountId || SYSTEM_DEFAULT_ACCOUNT_ID;
		const key = accountKey("claude", acctId);
		const prev = repo.getAccountQuota(this.deps.db, key);
		const prevMax = prev ? maxWindowPercent(toQuotaDTO(prev).windows) : -1;
		const nextMax = maxWindowPercent(windows);

		repo.upsertAccountQuota(this.deps.db, {
			accountKey: key,
			agentId: "claude",
			accountId: acctId,
			source: "statusline",
			windowsJson: JSON.stringify(windows),
			creditsJson: null,
			updatedAt: now,
			error: null,
		});

		const crossed =
			(prevMax < 80 && nextMax >= 80) ||
			(prevMax < 95 && nextMax >= 95) ||
			(prevMax >= 80 && nextMax < 80);
		const lastEmit = this.lastEmitByKey.get(key) ?? 0;
		if (crossed || now - lastEmit >= QUOTA_EMIT_THROTTLE_MS) {
			this.lastEmitByKey.set(key, now);
			this.deps.onUpdated(this.snapshot());
		}
		return true;
	}

	/**
	 * Probe identity and native quotas across installed/configured accounts.
	 * Claude only probes local auth status (zero Anthropic OAuth polling).
	 */
	async refresh(input: RefreshQuotaInput = {}): Promise<AccountsSnapshotDTO> {
		const { db } = this.deps;
		const wantAgent = input.agentId;
		const wantAccount = input.accountId;
		const jobs: Promise<void>[] = [];

		if (!wantAgent || wantAgent === "claude") {
			if (!wantAccount || wantAccount === SYSTEM_DEFAULT_ACCOUNT_ID) {
				jobs.push(this.refreshClaudeAccount(null));
			}
			for (const row of repo.listAgentAccounts(db, "claude")) {
				if (!wantAccount || wantAccount === row.id) {
					jobs.push(this.refreshClaudeAccount(row));
				}
			}
		}

		if (!wantAgent || wantAgent === "codex") {
			if (!wantAccount || wantAccount === SYSTEM_DEFAULT_ACCOUNT_ID) {
				jobs.push(this.refreshCodexAccount(null));
			}
			for (const row of repo.listAgentAccounts(db, "codex")) {
				if (!wantAccount || wantAccount === row.id) {
					jobs.push(this.refreshCodexAccount(row));
				}
			}
		}

		if ((!wantAgent || wantAgent === "antigravity") && !wantAccount) {
			jobs.push(this.refreshAntigravity());
		}

		await Promise.allSettled(jobs);
		const snap = this.snapshot();
		this.deps.onUpdated(snap);
		return snap;
	}

	private async refreshClaudeAccount(row: AgentAccount | null): Promise<void> {
		const info = await this.probes.claudeAuth(row?.dir ?? null);
		if (!info) return;
		if (!row) {
			this.systemAuth.set("claude", info);
		} else {
			repo.updateAgentAccount(this.deps.db, row.id, {
				loggedIn: info.loggedIn,
				email: info.email,
				plan: info.plan,
				orgName: info.orgName,
			});
		}
	}

	private async refreshCodexAccount(row: AgentAccount | null): Promise<void> {
		const res = await this.probes.codex(row?.dir ?? null);
		const acctId = row ? row.id : SYSTEM_DEFAULT_ACCOUNT_ID;
		// Preserve stored auth/identity on transient probe timeouts or app-server errors.
		if (!res.error) {
			if (!row) {
				this.systemAuth.set("codex", {
					loggedIn: res.loggedIn,
					email: res.email,
					plan: res.plan,
					orgName: res.orgName,
				});
			} else {
				repo.updateAgentAccount(this.deps.db, row.id, {
					loggedIn: res.loggedIn,
					email: res.email,
					plan: res.plan,
					orgName: res.orgName,
				});
			}
		}
		if (res.quota && res.quota.windows.length > 0) {
			repo.upsertAccountQuota(this.deps.db, {
				accountKey: accountKey("codex", acctId),
				agentId: "codex",
				accountId: acctId,
				source: "app_server",
				windowsJson: JSON.stringify(res.quota.windows),
				creditsJson: res.quota.credits ? JSON.stringify(res.quota.credits) : null,
				updatedAt: Date.now(),
				error: null,
			});
		} else if (res.error) {
			const existing = repo.getAccountQuota(this.deps.db, accountKey("codex", acctId));
			if (!existing) {
				repo.upsertAccountQuota(this.deps.db, {
					accountKey: accountKey("codex", acctId),
					agentId: "codex",
					accountId: acctId,
					source: "app_server",
					windowsJson: "[]",
					creditsJson: null,
					updatedAt: Date.now(),
					error: res.error,
				});
			}
		}
	}

	private async refreshAntigravity(): Promise<void> {
		const res = await this.probes.antigravity();
		if (res.windows && res.windows.length > 0) {
			repo.upsertAccountQuota(this.deps.db, {
				accountKey: accountKey("antigravity", SYSTEM_DEFAULT_ACCOUNT_ID),
				agentId: "antigravity",
				accountId: SYSTEM_DEFAULT_ACCOUNT_ID,
				source: "cli",
				windowsJson: JSON.stringify(res.windows),
				creditsJson: null,
				updatedAt: Date.now(),
				error: null,
			});
		}
	}
}

function maxWindowPercent(windows: readonly QuotaWindowDTO[]): number {
	let max = 0;
	for (const w of windows) {
		if (!w.disabled && w.usedPercent > max) max = w.usedPercent;
	}
	return max;
}
