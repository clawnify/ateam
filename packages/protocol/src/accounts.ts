// Multi-account profiles and live quota DTOs (protocol v51).
// Accounts belong to the engine host that runs the CLIs (never synced across machines).

export const MANAGED_ACCOUNT_AGENTS = ["claude", "codex"] as const;
export type ManagedAccountAgentId = (typeof MANAGED_ACCOUNT_AGENTS)[number];

export const QUOTA_AGENTS = ["claude", "codex", "antigravity"] as const;
export type QuotaAgentId = (typeof QUOTA_AGENTS)[number];

/** Id representing the host's unmodified default CLI login (~/.claude, ~/.codex). */
export const SYSTEM_DEFAULT_ACCOUNT_ID = "default";

export function isManagedAccountAgent(id: string): id is ManagedAccountAgentId {
	return (MANAGED_ACCOUNT_AGENTS as readonly string[]).includes(id);
}

/** Stable composite key for an account's cached quota row. */
export function accountKey(agentId: string, accountId?: string | null): string {
	return `${agentId}:${accountId || SYSTEM_DEFAULT_ACCOUNT_ID}`;
}

export type QuotaWindowKind = "5h" | "daily" | "weekly" | "monthly" | "other";
export type QuotaSource = "statusline" | "app_server" | "cli";

export interface QuotaWindowDTO {
	id: string;
	label: string;
	window: QuotaWindowKind;
	/** 0 to 100 (may exceed 100 on overage gateways). */
	usedPercent: number;
	/** Epoch ms when this window resets, or null if unreported. */
	resetsAt: number | null;
	/** Window span in ms (e.g., 5h = 18_000_000, 7d = 604_800_000) for elapsed-time pace ticks. */
	windowDurationMs?: number | null;
	/** Optional provider model group (e.g., Antigravity "Gemini Models"). */
	group?: string | null;
	/** True when a provider marks this bucket disabled (e.g., 5h disabled while weekly is exhausted). */
	disabled?: boolean;
	spendUsedUsd?: number | null;
	spendLimitUsd?: number | null;
}

export interface QuotaCreditsDTO {
	hasCredits?: boolean;
	unlimited?: boolean;
	balance?: string | number | null;
	resetCreditsAvailable?: number | null;
}

export interface AccountQuotaDTO {
	accountKey: string;
	agentId: string;
	accountId: string;
	source: QuotaSource;
	windows: QuotaWindowDTO[];
	credits?: QuotaCreditsDTO | null;
	/** Epoch ms when this reading was captured. */
	updatedAt: number;
	error?: string | null;
}

export interface AgentAccountDTO {
	/** "default" for the host's native ~/.claude or ~/.codex login, else "<agentId>:<slug>". */
	id: string;
	agentId: ManagedAccountAgentId;
	label: string;
	isSystemDefault: boolean;
	/** True when new launches for `agentId` on this host default to this account. */
	isDefault: boolean;
	loggedIn: boolean;
	/** True once auth status has been verified against the local CLI on this run. */
	authChecked?: boolean;
	email?: string | null;
	plan?: string | null;
	orgName?: string | null;
	lastUsedAt?: number | null;
}

export interface AccountsSnapshotDTO {
	accounts: AgentAccountDTO[];
	quotas: AccountQuotaDTO[];
}

export interface AddAccountInput {
	agentId: ManagedAccountAgentId;
	label: string;
	/** Use device-code auth flow where supported (e.g., Codex on headless remote boxes). */
	deviceAuth?: boolean;
}

export interface AddAccountResult {
	account: AgentAccountDTO;
	terminalId: string;
	loginCommand: string;
}

export interface ReloginAccountInput {
	accountId: string;
	/** Use device-code auth flow where supported (e.g., Codex on headless remote boxes). */
	deviceAuth?: boolean;
}

export interface ReloginAccountResult {
	account: AgentAccountDTO;
	terminalId: string;
	loginCommand: string;
}

export interface RenameAccountInput {
	accountId: string;
	label: string;
}

export interface RemoveAccountInput {
	accountId: string;
	force?: boolean;
}

export interface SetDefaultAccountInput {
	agentId: ManagedAccountAgentId;
	accountId: string;
}

export interface RefreshQuotaInput {
	agentId?: string;
	accountId?: string;
}

/** Infer default window span when the provider does not emit an explicit duration. */
export function defaultWindowDurationMs(kind: QuotaWindowKind): number | null {
	switch (kind) {
		case "5h":
			return 5 * 60 * 60 * 1000;
		case "daily":
			return 24 * 60 * 60 * 1000;
		case "weekly":
			return 7 * 24 * 60 * 60 * 1000;
		case "monthly":
			return 30 * 24 * 60 * 60 * 1000;
		default:
			return null;
	}
}

/**
 * Fraction (0..1) of the quota window that has elapsed, for drawing a vertical
 * pace tick on quota bars. Returns null when reset time or duration is absent
 * or out of range.
 */
export function windowElapsedFraction(w: QuotaWindowDTO, now = Date.now()): number | null {
	if (w.resetsAt == null) return null;
	const span = w.windowDurationMs ?? defaultWindowDurationMs(w.window);
	if (!span || span <= 0) return null;
	const remaining = w.resetsAt - now;
	if (remaining <= 0) return 1;
	if (remaining >= span) return 0;
	return Math.max(0, Math.min(1, 1 - remaining / span));
}

/**
 * Active, non-disabled, non-expired quota windows for an account.
 * Expired windows (`resetsAt <= now`) are dropped so stale 100% caps do not
 * linger past their reset time.
 */
export function activeQuotaWindows(
	quota: AccountQuotaDTO | undefined,
	now = Date.now(),
): QuotaWindowDTO[] {
	if (!quota) return [];
	return quota.windows.filter((w) => !w.disabled && (w.resetsAt == null || w.resetsAt > now));
}

/** Highest-utilization active window for an account, or null if none is known. */
export function tightestQuotaWindow(
	quota: AccountQuotaDTO | undefined,
	now = Date.now(),
): QuotaWindowDTO | null {
	const active = activeQuotaWindows(quota, now);
	if (active.length === 0) return null;
	return active.reduce((best, cur) => (cur.usedPercent > best.usedPercent ? cur : best));
}

/**
 * Primary window for compact single-ring summaries (such as `.side-top`).
 * When a provider reports separate model groups (e.g., Antigravity's native
 * Gemini group vs. third-party Claude/GPT models), prioritize the agent's own
 * primary group so an exhausted third-party bucket does not mask healthy native
 * quota. Every group remains present in `quota.windows` for tooltips and popovers.
 */
export function headlineQuotaWindow(
	quota: AccountQuotaDTO | undefined,
	now = Date.now(),
): QuotaWindowDTO | null {
	const active = activeQuotaWindows(quota, now);
	if (active.length === 0) return null;
	if (quota?.agentId === "antigravity") {
		const primary = active.filter((w) => w.group?.toLowerCase().includes("gemini"));
		if (primary.length > 0) {
			return primary.reduce((best, cur) => (cur.usedPercent > best.usedPercent ? cur : best));
		}
	}
	return active.reduce((best, cur) => (cur.usedPercent > best.usedPercent ? cur : best));
}

export type QuotaSeverity = "ok" | "warn" | "danger";
export type QuotaPercentMode = "used" | "remaining";

/** Severity bucket for quota color tokens: ok (<60%), warn (60-84%), danger (>=85%). */
export function quotaSeverity(usedPercent: number): QuotaSeverity {
	if (usedPercent >= 85) return "danger";
	if (usedPercent >= 60) return "warn";
	return "ok";
}

/** Clamp a utilization percentage into 0..100 for bar/ring geometry. */
export function clampQuotaPercent(usedPercent: number): number {
	if (!Number.isFinite(usedPercent)) return 0;
	return Math.max(0, Math.min(100, usedPercent));
}

/** Display percentage according to user preference (% used vs % remaining). */
export function formatQuotaPercent(usedPercent: number, mode: QuotaPercentMode = "used"): string {
	const safe = Number.isFinite(usedPercent) ? Math.max(0, usedPercent) : 0;
	if (mode === "remaining") {
		return `${Math.round(Math.max(0, 100 - safe))}%`;
	}
	return `${Math.round(safe)}%`;
}

/** Compact countdown until a quota window resets, e.g. "2h 14m", "3d 4h", "45m", "<1m", "now". */
export function formatResetCountdown(resetsAt: number | null, now = Date.now()): string | null {
	if (resetsAt == null || !Number.isFinite(resetsAt)) return null;
	const diff = resetsAt - now;
	if (diff <= 0) return "now";
	if (diff < 60_000) return "<1m";
	const totalMinutes = Math.ceil(diff / 60_000);
	if (totalMinutes < 60) return `${totalMinutes}m`;
	const totalHours = Math.floor(totalMinutes / 60);
	const remMinutes = totalMinutes % 60;
	if (totalHours < 24) {
		return remMinutes > 0 ? `${totalHours}h ${remMinutes}m` : `${totalHours}h`;
	}
	const days = Math.floor(totalHours / 24);
	const remHours = totalHours % 24;
	return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

/** Human-readable age since the last quota reading, e.g. "just now", "4m ago", "2h ago". */
export function formatUpdatedAge(updatedAt: number, now = Date.now()): string {
	const diff = Math.max(0, now - updatedAt);
	if (diff < 60_000) return "just now";
	const minutes = Math.floor(diff / 60_000);
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	const days = Math.floor(hours / 24);
	return `${days}d ago`;
}

/** Short label for compact toolbar/badge chips ("5h", "7d", "24h", "30d"). */
export function shortQuotaWindowLabel(w: QuotaWindowDTO): string {
	switch (w.window) {
		case "5h":
			return "5h";
		case "daily":
			return "24h";
		case "weekly":
			return "7d";
		case "monthly":
			return "30d";
		default:
			return w.label;
	}
}

/** Human-friendly display name for a coding agent id. */
export function agentDisplayName(agentId: string): string {
	switch (agentId) {
		case "claude":
			return "Claude Code";
		case "codex":
			return "Codex";
		case "antigravity":
			return "Antigravity";
		case "opencode":
			return "OpenCode";
		default:
			return agentId;
	}
}

/** All accounts for one agent in a machine snapshot. */
export function accountsForAgent(
	snapshot: AccountsSnapshotDTO | undefined | null,
	agentId: string,
): AgentAccountDTO[] {
	if (!snapshot) return [];
	return snapshot.accounts.filter((a) => a.agentId === agentId);
}

/** Default account for one agent in a machine snapshot (or first account if none flagged). */
export function defaultAccountForAgent(
	snapshot: AccountsSnapshotDTO | undefined | null,
	agentId: string,
): AgentAccountDTO | undefined {
	const list = accountsForAgent(snapshot, agentId);
	return list.find((a) => a.isDefault) ?? list[0];
}

/** Cached quota row for a specific agent + account id in a machine snapshot. */
export function quotaForAccount(
	snapshot: AccountsSnapshotDTO | undefined | null,
	agentId: string,
	accountId?: string | null,
): AccountQuotaDTO | undefined {
	if (!snapshot) return undefined;
	const key = accountKey(agentId, accountId);
	return snapshot.quotas.find((q) => q.accountKey === key);
}

/**
 * Primary windows for compact multi-window displays (like the terminal toolbar):
 * up to 2 distinct active windows ordered shortest-span first (e.g., 5h then 7d).
 * For Antigravity, prefers the native Gemini group when present.
 */
export function primaryQuotaWindows(
	quota: AccountQuotaDTO | undefined,
	now = Date.now(),
	limit = 2,
): QuotaWindowDTO[] {
	let active = activeQuotaWindows(quota, now);
	if (active.length === 0) return [];
	if (quota?.agentId === "antigravity") {
		const gemini = active.filter((w) => w.group?.toLowerCase().includes("gemini"));
		if (gemini.length > 0) active = gemini;
	}
	const rank = (kind: QuotaWindowKind): number => {
		switch (kind) {
			case "5h":
				return 0;
			case "daily":
				return 1;
			case "weekly":
				return 2;
			case "monthly":
				return 3;
			default:
				return 4;
		}
	};
	return [...active].sort((a, b) => rank(a.window) - rank(b.window)).slice(0, limit);
}
