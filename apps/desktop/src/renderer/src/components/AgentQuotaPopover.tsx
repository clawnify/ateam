import {
	type AccountQuotaDTO,
	type Alias,
	accountsForAgent,
	agentDisplayName,
	clampQuotaPercent,
	defaultAccountForAgent,
	formatQuotaPercent,
	formatResetCountdown,
	formatUpdatedAge,
	isManagedAccountAgent,
	QUOTA_AGENTS,
	type QuotaPercentMode,
	type QuotaWindowDTO,
	quotaForAccount,
	quotaSeverity,
	SYSTEM_DEFAULT_ACCOUNT_ID,
	windowElapsedFraction,
} from "@ateam/protocol";
import { RefreshCw, Settings2 } from "lucide-react";
import { type ComponentProps, useEffect, useMemo, useRef, useState } from "react";
import { type QuotaToolbarStyle, toggleHiddenAgent, useQuotaPrefs } from "../lib/quota-prefs";
import { type MachineAccountsState, machineKey, useQuotaClock } from "../lib/use-accounts";
import { AgentIcon } from "./AgentIcon";
import { PopoverContent } from "./ui/popover";

export interface QuotaMachineOption {
	alias: Alias;
	label: string;
}

/** Shared horizontal quota bar with an optional elapsed-time vertical pace tick. */
export function QuotaWindowBar({
	window: w,
	percentMode,
	showGroup = false,
	now,
}: {
	window: QuotaWindowDTO;
	percentMode: QuotaPercentMode;
	showGroup?: boolean;
	now: number;
}) {
	const expired = !w.disabled && w.resetsAt != null && w.resetsAt <= now;
	const muted = Boolean(w.disabled || expired);
	const severity = quotaSeverity(w.usedPercent);
	const fillWidth = muted ? 0 : clampQuotaPercent(w.usedPercent);
	const elapsed = muted ? null : windowElapsedFraction(w, now);
	const countdown = formatResetCountdown(w.resetsAt, now);
	const valueText = w.disabled
		? "Disabled"
		: expired
			? "Reset"
			: `${formatQuotaPercent(w.usedPercent, percentMode)} ${percentMode === "used" ? "used" : "left"}`;

	return (
		<div className={`quota-win${muted ? " disabled" : ""}`}>
			<div className="quota-win-head">
				<span className="quota-win-label">
					{w.label}
					{showGroup && w.group ? <span className="quota-win-group">{w.group}</span> : null}
				</span>
				<span className={`quota-win-val ${muted ? "" : severity}`}>{valueText}</span>
			</div>
			<div className="quota-bar-track">
				<div className={`quota-bar-fill ${severity}`} style={{ width: `${fillWidth}%` }} />
				{elapsed !== null && (
					<span
						className="quota-pace-tick"
						style={{ left: `${Math.round(elapsed * 1000) / 10}%` }}
						title={`Window elapsed: ${Math.round(elapsed * 100)}%`}
					/>
				)}
			</div>
			<div className="quota-win-meta">
				<span>
					{expired
						? "Window reset (refresh for latest)"
						: countdown
							? `Resets in ${countdown}`
							: w.disabled
								? "Temporarily unavailable"
								: ""}
				</span>
				{w.spendUsedUsd != null && (
					<span>
						${w.spendUsedUsd.toFixed(2)}
						{w.spendLimitUsd != null ? ` / $${w.spendLimitUsd.toFixed(2)}` : ""}
					</span>
				)}
			</div>
		</div>
	);
}

function formatCredits(quota: AccountQuotaDTO): string | null {
	const c = quota.credits;
	if (!c) return null;
	const parts: string[] = [];
	if (c.unlimited) parts.push("Unlimited credits");
	else if (c.balance != null && c.balance !== "") parts.push(`Credits: ${c.balance}`);
	if (c.resetCreditsAvailable != null && c.resetCreditsAvailable > 0) {
		parts.push(`Reset credits: ${c.resetCreditsAvailable}`);
	}
	return parts.length ? parts.join(" · ") : null;
}

/**
 * Shared Agent Quota popover content rendered inside a Radix `<Popover>` by
 * both `.side-top` (`SideQuotaRings`) and `.term-toolbar-end` (`TerminalQuotaBar`).
 */
export function AgentQuotaPopoverContent({
	open,
	onClose,
	accountsState,
	machines,
	initialAlias,
	initialAgentId,
	initialAccountId,
	envAgents,
	onOpenAgentSettings,
	side = "bottom",
	align = "start",
	onInteractOutside,
}: {
	open: boolean;
	onClose: () => void;
	accountsState: MachineAccountsState;
	machines: QuotaMachineOption[];
	initialAlias: Alias;
	initialAgentId?: string | null;
	initialAccountId?: string | null;
	/** Available agent ids per machine key ("local" or box alias). */
	envAgents: Record<string, string[]>;
	onOpenAgentSettings?: () => void;
	side?: "top" | "bottom" | "left" | "right";
	align?: "start" | "center" | "end";
	onInteractOutside?: ComponentProps<typeof PopoverContent>["onInteractOutside"];
}) {
	const [tab, setTab] = useState<"usage" | "display">("usage");
	const [selectedAlias, setSelectedAlias] = useState<Alias>(initialAlias);
	const [pickedAccountByAgent, setPickedAccountByAgent] = useState<Record<string, string>>({});
	const [prefs, setPrefs] = useQuotaPrefs();
	const now = useQuotaClock(30_000, open);
	const wasOpenRef = useRef(false);

	// Initialize the selected machine only on the closed->open transition so parent
	// re-renders or ring switches do not snap the user away from a chosen machine.
	useEffect(() => {
		const justOpened = open && !wasOpenRef.current;
		wasOpenRef.current = open;
		if (!open) return;
		if (justOpened) {
			const fallbackAlias = machines.some((m) => m.alias === initialAlias)
				? initialAlias
				: (machines[0]?.alias ?? null);
			setSelectedAlias(fallbackAlias);
			if (initialAgentId && initialAccountId) {
				setPickedAccountByAgent((prev) => ({ ...prev, [initialAgentId]: initialAccountId }));
			}
			return;
		}
		if (!machines.some((m) => m.alias === selectedAlias)) {
			setSelectedAlias(machines[0]?.alias ?? null);
		}
	}, [open, initialAlias, initialAgentId, initialAccountId, machines, selectedAlias]);

	const activeKey = machineKey(selectedAlias);
	const snapshot = accountsState.snapshotFor(selectedAlias);
	const isRefreshing = Boolean(accountsState.refreshing[activeKey]);
	const error = accountsState.errors[activeKey] ?? null;
	const availableOnMachine = envAgents[activeKey] ?? [];

	const visibleAgents = useMemo(() => {
		const listed = QUOTA_AGENTS.filter((agentId) => {
			if (availableOnMachine.includes(agentId)) return true;
			if (accountsForAgent(snapshot, agentId).length > 0) return true;
			if (snapshot?.quotas.some((q) => q.agentId === agentId)) return true;
			return false;
		});
		return listed.length > 0 ? listed : [...QUOTA_AGENTS];
	}, [availableOnMachine, snapshot]);

	const latestUpdatedAt = useMemo(() => {
		if (!snapshot?.quotas.length) return null;
		let latest = 0;
		for (const q of snapshot.quotas) {
			if (q.updatedAt > latest) latest = q.updatedAt;
		}
		return latest > 0 ? latest : null;
	}, [snapshot]);

	const setToolbarStyle = (toolbarStyle: QuotaToolbarStyle) =>
		setPrefs((p) => ({ ...p, toolbarStyle }));
	const setPercentMode = (percentMode: QuotaPercentMode) =>
		setPrefs((p) => ({ ...p, percentMode }));

	return (
		<PopoverContent
			side={side}
			align={align}
			sideOffset={6}
			onInteractOutside={onInteractOutside}
			className="quota-popover w-[348px] p-0"
		>
			<div className="quota-pop-head">
				<div className="quota-pop-title-col">
					<div className="quota-pop-title-row">
						<span className="quota-pop-title">Agent Quota</span>
						{machines.length > 1 && (
							<select
								aria-label="Quota machine"
								className="quota-pop-machine"
								value={selectedAlias ?? ""}
								onChange={(e) => setSelectedAlias(e.target.value || null)}
							>
								{machines.map((m) => (
									<option key={m.alias ?? "local"} value={m.alias ?? ""}>
										{m.label}
									</option>
								))}
							</select>
						)}
					</div>
					<span className="quota-pop-updated">
						{latestUpdatedAt
							? `Updated ${formatUpdatedAge(latestUpdatedAt, now)}`
							: "No quota readings yet"}
					</span>
				</div>
				<button
					type="button"
					className="iconbtn quota-pop-refresh"
					title="Refresh quotas"
					aria-label="Refresh quotas"
					disabled={isRefreshing}
					onClick={() => void accountsState.refresh(selectedAlias)}
				>
					<RefreshCw size={13} strokeWidth={1.85} className={isRefreshing ? "spin" : undefined} />
				</button>
			</div>

			<div className="quota-pop-tabs" role="tablist" aria-label="Quota popover view">
				<button
					type="button"
					role="tab"
					aria-selected={tab === "usage"}
					className={`quota-pop-tab${tab === "usage" ? " active" : ""}`}
					onClick={() => setTab("usage")}
				>
					Usage
				</button>
				<button
					type="button"
					role="tab"
					aria-selected={tab === "display"}
					className={`quota-pop-tab${tab === "display" ? " active" : ""}`}
					onClick={() => setTab("display")}
				>
					Display
				</button>
			</div>

			{error && <div className="quota-pop-err">{error}</div>}

			{tab === "usage" ? (
				<div className="quota-pop-body">
					{visibleAgents.map((agentId) => {
						const managed = isManagedAccountAgent(agentId);
						const accounts = managed ? accountsForAgent(snapshot, agentId) : [];
						const defaultAcct = managed ? defaultAccountForAgent(snapshot, agentId) : undefined;
						const pickedId = pickedAccountByAgent[agentId];
						const activeAcct = managed
							? (accounts.find((a) => a.id === pickedId) ?? defaultAcct)
							: undefined;
						const acctId = activeAcct?.id ?? SYSTEM_DEFAULT_ACCOUNT_ID;
						const quota = quotaForAccount(snapshot, agentId, acctId);
						const windows = quota?.windows ?? [];
						const groups = new Set(windows.map((w) => w.group).filter(Boolean));
						const showGroup = groups.size > 1;
						const creditsText = quota ? formatCredits(quota) : null;
						const highlighted = initialAgentId === agentId;

						return (
							<section
								key={agentId}
								className={`quota-agent-card${highlighted ? " highlighted" : ""}`}
							>
								<div className="quota-agent-head">
									<span className="quota-agent-id">
										<AgentIcon agentId={agentId} size={14} />
										<span className="quota-agent-name">{agentDisplayName(agentId)}</span>
										{activeAcct?.plan ? (
											<span className="quota-plan-badge">{activeAcct.plan}</span>
										) : null}
									</span>
									{managed && accounts.length >= 2 && activeAcct ? (
										<div className="quota-acct-switch">
											<select
												aria-label={`${agentDisplayName(agentId)} account`}
												className="quota-acct-select"
												value={activeAcct.id}
												onChange={(e) =>
													setPickedAccountByAgent((prev) => ({
														...prev,
														[agentId]: e.target.value,
													}))
												}
											>
												{accounts.map((a) => (
													<option key={a.id} value={a.id}>
														{a.label}
														{a.isDefault ? " (default)" : ""}
													</option>
												))}
											</select>
											{!activeAcct.isDefault && (
												<button
													type="button"
													className="quota-make-default"
													onClick={() =>
														void accountsState.setDefault(selectedAlias, agentId, activeAcct.id)
													}
												>
													Set default
												</button>
											)}
										</div>
									) : activeAcct?.email ? (
										<span className="quota-acct-email" title={activeAcct.email}>
											{activeAcct.email}
										</span>
									) : null}
								</div>

								{windows.length > 0 ? (
									<div className="quota-win-list">
										{windows.map((w) => (
											<QuotaWindowBar
												key={w.id}
												window={w}
												percentMode={prefs.percentMode}
												showGroup={showGroup}
												now={now}
											/>
										))}
									</div>
								) : quota?.error ? (
									<div className="quota-agent-note warn">{quota.error}</div>
								) : activeAcct?.authChecked && !activeAcct.loggedIn ? (
									<div className="quota-agent-note">Not signed in on this machine.</div>
								) : agentId === "claude" ? (
									<div className="quota-agent-note">
										Waiting for a Claude turn to report live quota.
									</div>
								) : (
									<div className="quota-agent-note">
										No quota reading yet. Click refresh to check.
									</div>
								)}

								{creditsText ? <div className="quota-credits">{creditsText}</div> : null}
							</section>
						);
					})}
				</div>
			) : (
				<div className="quota-pop-body quota-display-body">
					<div className="quota-pref-row">
						<span className="quota-pref-label">Terminal toolbar</span>
						<div className="quota-seg">
							<button
								type="button"
								className={prefs.toolbarStyle === "rings" ? "active" : undefined}
								onClick={() => setToolbarStyle("rings")}
							>
								Rings
							</button>
							<button
								type="button"
								className={prefs.toolbarStyle === "bar" ? "active" : undefined}
								onClick={() => setToolbarStyle("bar")}
							>
								Bar + text
							</button>
						</div>
					</div>

					<div className="quota-pref-row">
						<span className="quota-pref-label">Percentages</span>
						<div className="quota-seg">
							<button
								type="button"
								className={prefs.percentMode === "used" ? "active" : undefined}
								onClick={() => setPercentMode("used")}
							>
								% used
							</button>
							<button
								type="button"
								className={prefs.percentMode === "remaining" ? "active" : undefined}
								onClick={() => setPercentMode("remaining")}
							>
								% left
							</button>
						</div>
					</div>

					<div className="quota-pref-block">
						<span className="quota-pref-label">Visible in sidebar</span>
						<div className="quota-agent-toggles">
							{QUOTA_AGENTS.map((agentId) => {
								const shown = !prefs.hiddenAgents.includes(agentId);
								return (
									<button
										key={agentId}
										type="button"
										aria-pressed={shown}
										className={`quota-agent-toggle${shown ? " active" : ""}`}
										onClick={() => setPrefs((p) => toggleHiddenAgent(p, agentId))}
									>
										<AgentIcon agentId={agentId} size={12} />
										<span>{agentDisplayName(agentId)}</span>
									</button>
								);
							})}
						</div>
					</div>
				</div>
			)}

			{onOpenAgentSettings && (
				<div className="quota-pop-foot">
					<button
						type="button"
						className="quota-pop-manage"
						onClick={() => {
							onClose();
							onOpenAgentSettings();
						}}
					>
						<Settings2 size={13} strokeWidth={1.75} />
						<span>Manage accounts</span>
					</button>
				</div>
			)}
		</PopoverContent>
	);
}
