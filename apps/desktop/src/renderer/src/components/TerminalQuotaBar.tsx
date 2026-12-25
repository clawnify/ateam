import {
	type Alias,
	accountsForAgent,
	activeQuotaWindows,
	agentDisplayName,
	clampQuotaPercent,
	defaultAccountForAgent,
	formatQuotaPercent,
	formatResetCountdown,
	isManagedAccountAgent,
	primaryQuotaWindows,
	QUOTA_AGENTS,
	quotaForAccount,
	quotaSeverity,
	SYSTEM_DEFAULT_ACCOUNT_ID,
	shortQuotaWindowLabel,
	windowElapsedFraction,
} from "@ateam/protocol";
import { useState } from "react";
import { useQuotaPrefs } from "../lib/quota-prefs";
import { type MachineAccountsState, useQuotaClock } from "../lib/use-accounts";
import { AgentIcon } from "./AgentIcon";
import { AgentQuotaPopoverContent, type QuotaMachineOption } from "./AgentQuotaPopover";
import { QuotaRing } from "./QuotaRing";
import { Popover, PopoverTrigger } from "./ui/popover";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./ui/tooltip";

/**
 * Compact quota readout rendered at the bottom-right of `TerminalView`
 * (`.term-toolbar-end`, left of GrammarFixes and Done) for active agent tabs.
 * Supports both "rings" and "bar" styles controlled from the shared popover.
 */
export function TerminalQuotaBar({
	alias,
	agentId,
	accountId,
	machines,
	accountsState,
	envAgents,
	onOpenAgentSettings,
}: {
	alias: Alias;
	agentId: string;
	accountId?: string | null;
	machines: QuotaMachineOption[];
	accountsState: MachineAccountsState;
	envAgents: Record<string, string[]>;
	onOpenAgentSettings?: () => void;
}) {
	const [prefs] = useQuotaPrefs();
	const [open, setOpen] = useState(false);
	const now = useQuotaClock(60_000, true);

	if (!(QUOTA_AGENTS as readonly string[]).includes(agentId)) return null;
	if (!machines.some((m) => m.alias === alias)) return null;

	const snapshot = accountsState.snapshotFor(alias);
	const managed = isManagedAccountAgent(agentId);
	const allAccounts = managed ? accountsForAgent(snapshot, agentId) : [];
	const resolvedAccount = managed
		? ((accountId ? allAccounts.find((a) => a.id === accountId) : undefined) ??
			defaultAccountForAgent(snapshot, agentId))
		: undefined;
	const effectiveAccountId = accountId ?? resolvedAccount?.id ?? SYSTEM_DEFAULT_ACCOUNT_ID;
	const quota = quotaForAccount(snapshot, agentId, effectiveAccountId);
	const primary = primaryQuotaWindows(quota, now, 2);
	const allWindows = activeQuotaWindows(quota, now);
	const showAccountLabel = allAccounts.length >= 2 && resolvedAccount?.label;

	const lead = primary[0] ?? null;
	const secondary = primary[1] ?? null;
	const leadElapsed = lead ? windowElapsedFraction(lead, now) : null;
	const leadReset = lead ? formatResetCountdown(lead.resetsAt, now) : null;
	const leadSeverity = lead ? quotaSeverity(lead.usedPercent) : "ok";

	return (
		<Popover open={open} onOpenChange={setOpen}>
			<TooltipProvider delayDuration={300}>
				<Tooltip>
					<TooltipTrigger asChild>
						<PopoverTrigger asChild>
							<button
								type="button"
								className={`term-quota ${prefs.toolbarStyle}`}
								aria-label={`${agentDisplayName(agentId)} quota details`}
							>
								<AgentIcon agentId={agentId} size={12} />
								{showAccountLabel ? (
									<span className="term-quota-acct">{resolvedAccount.label}</span>
								) : null}

								{primary.length === 0 ? (
									<QuotaRing usedPercent={null} size={15} strokeWidth={2} />
								) : prefs.toolbarStyle === "rings" ? (
									<span className="term-quota-rings">
										{primary.map((w) => (
											<span key={w.id} className="term-quota-ring-item">
												<QuotaRing usedPercent={w.usedPercent} size={15} strokeWidth={2} />
												<span className={`term-quota-num ${quotaSeverity(w.usedPercent)}`}>
													{formatQuotaPercent(w.usedPercent, prefs.percentMode)}
												</span>
											</span>
										))}
									</span>
								) : (
									<span className="term-quota-bar-wrap">
										<span className="term-quota-mini-track">
											<span
												className={`term-quota-mini-fill ${leadSeverity}`}
												style={{ width: `${lead ? clampQuotaPercent(lead.usedPercent) : 0}%` }}
											/>
											{leadElapsed !== null && (
												<span
													className="term-quota-mini-tick"
													style={{ left: `${Math.round(leadElapsed * 1000) / 10}%` }}
												/>
											)}
										</span>
										{lead && (
											<span className={`term-quota-num ${leadSeverity}`}>
												{formatQuotaPercent(lead.usedPercent, prefs.percentMode)}
											</span>
										)}
										{leadReset && <span className="term-quota-reset">{leadReset}</span>}
										{secondary && (
											<span className="term-quota-sec">
												· {shortQuotaWindowLabel(secondary)}{" "}
												{formatQuotaPercent(secondary.usedPercent, prefs.percentMode)}
											</span>
										)}
									</span>
								)}
							</button>
						</PopoverTrigger>
					</TooltipTrigger>
					<TooltipContent side="top" align="end" className="quota-tooltip">
						<div className="quota-tip-head">
							<span className="quota-tip-name">{agentDisplayName(agentId)}</span>
							{resolvedAccount?.label ? (
								<span className="quota-tip-tag">{resolvedAccount.label}</span>
							) : null}
						</div>
						{allWindows.length > 0 ? (
							<div className="quota-tip-rows">
								{allWindows.map((w) => {
									const reset = formatResetCountdown(w.resetsAt, now);
									return (
										<div key={w.id} className="quota-tip-row">
											<span className="quota-tip-win">{w.label}</span>
											<span className="quota-tip-val">
												{formatQuotaPercent(w.usedPercent, prefs.percentMode)}
												{reset ? ` · ${reset}` : ""}
											</span>
										</div>
									);
								})}
							</div>
						) : (
							<div className="quota-tip-empty">
								{quota?.error ??
									(agentId === "claude"
										? "Waiting for a Claude turn"
										: "Click to inspect or refresh")}
							</div>
						)}
					</TooltipContent>
				</Tooltip>
			</TooltipProvider>
			<AgentQuotaPopoverContent
				open={open}
				onClose={() => setOpen(false)}
				accountsState={accountsState}
				machines={machines}
				initialAlias={alias}
				initialAgentId={agentId}
				initialAccountId={effectiveAccountId}
				envAgents={envAgents}
				onOpenAgentSettings={onOpenAgentSettings}
				side="top"
				align="end"
			/>
		</Popover>
	);
}
