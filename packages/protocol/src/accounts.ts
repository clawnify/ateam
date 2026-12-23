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
	return quota.windows.filter(
		(w) => !w.disabled && (w.resetsAt == null || w.resetsAt > now),
	);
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
