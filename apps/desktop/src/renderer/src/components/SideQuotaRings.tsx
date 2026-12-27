import {
	type Alias,
	accountsForAgent,
	activeQuotaWindows,
	agentDisplayName,
	defaultAccountForAgent,
	formatQuotaPercent,
	formatResetCountdown,
	headlineQuotaWindow,
	isManagedAccountAgent,
	QUOTA_AGENTS,
	quotaForAccount,
	SYSTEM_DEFAULT_ACCOUNT_ID,
} from "@ateam/protocol";
import { Gauge } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { useQuotaPrefs } from "../lib/quota-prefs";
import { type MachineAccountsState, machineKey, useQuotaClock } from "../lib/use-accounts";
import { AgentIcon } from "./AgentIcon";
import { AgentQuotaPopoverContent, type QuotaMachineOption } from "./AgentQuotaPopover";
import { QuotaRing } from "./QuotaRing";
import { Popover, PopoverAnchor } from "./ui/popover";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./ui/tooltip";

/**
 * Compact circular quota rings in `.side-top`, sitting to the left of the
 * Settings gear. Each ring wraps its coding agent's brand glyph and fills
 * clockwise from 12 o'clock. Hover shows all active quota buckets; clicking
 * opens the shared Agent Quota popover anchored to the strip.
 */
export function SideQuotaRings({
	alias,
	machines,
	accountsState,
	envAgents,
	onOpenAgentSettings,
}: {
	alias: Alias;
	machines: QuotaMachineOption[];
	accountsState: MachineAccountsState;
	envAgents: Record<string, string[]>;
	onOpenAgentSettings: () => void;
}) {
	const [prefs] = useQuotaPrefs();
	const [popoverOpen, setPopoverOpen] = useState(false);
	const [focusedAgent, setFocusedAgent] = useState<string | null>(null);
	const stripRef = useRef<HTMLDivElement>(null);
	const now = useQuotaClock(60_000, true);

	const effectiveAlias = machines.some((m) => m.alias === alias) ? alias : null;
	const key = machineKey(effectiveAlias);
	const snapshot = accountsState.snapshotFor(effectiveAlias);
	const available = envAgents[key] ?? [];

	const availableQuotaAgents = useMemo(() => {
		return QUOTA_AGENTS.filter((agentId) => {
			return (
				available.includes(agentId) ||
				accountsForAgent(snapshot, agentId).length > 0 ||
				Boolean(snapshot?.quotas.some((q) => q.agentId === agentId))
			);
		});
	}, [available, snapshot]);

	const items = useMemo(() => {
		return availableQuotaAgents
			.filter((agentId) => !prefs.hiddenAgents.includes(agentId))
			.map((agentId) => {
				const acct = isManagedAccountAgent(agentId)
					? defaultAccountForAgent(snapshot, agentId)
					: undefined;
				const quota = quotaForAccount(snapshot, agentId, acct?.id ?? SYSTEM_DEFAULT_ACCOUNT_ID);
				const headline = headlineQuotaWindow(quota, now);
				const windows = activeQuotaWindows(quota, now);
				return { agentId, acct, quota, headline, windows };
			});
	}, [availableQuotaAgents, prefs.hiddenAgents, snapshot, now]);

	if (availableQuotaAgents.length === 0) return null;

	return (
		<Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
			<PopoverAnchor asChild>
				<div ref={stripRef} className="side-quota-rings">
					<TooltipProvider delayDuration={250}>
						{items.length === 0 ? (
							<Tooltip>
								<TooltipTrigger asChild>
									<button
										type="button"
										className={`quota-ring-btn${popoverOpen ? " active" : ""}`}
										aria-label="Agent Quota"
										aria-expanded={popoverOpen}
										onClick={() => {
											setFocusedAgent(null);
											setPopoverOpen((o) => !o);
										}}
									>
										<Gauge size={14} strokeWidth={1.85} />
									</button>
								</TooltipTrigger>
								<TooltipContent side="bottom" align="start" className="quota-tooltip">
									<div className="quota-tip-empty">
										Agent Quota (sidebar rings hidden; click to configure)
									</div>
								</TooltipContent>
							</Tooltip>
						) : (
							items.map(({ agentId, acct, quota, headline, windows }) => {
								const pctText = headline
									? `${formatQuotaPercent(headline.usedPercent, prefs.percentMode)} ${prefs.percentMode === "used" ? "used" : "left"}`
									: "No quota data";
								return (
									<Tooltip key={agentId}>
										<TooltipTrigger asChild>
											<button
												type="button"
												className={`quota-ring-btn${popoverOpen && focusedAgent === agentId ? " active" : ""}`}
												aria-label={`${agentDisplayName(agentId)} quota: ${pctText}`}
												aria-expanded={popoverOpen && focusedAgent === agentId}
												onClick={() => {
													if (popoverOpen && focusedAgent === agentId) {
														setPopoverOpen(false);
													} else {
														setFocusedAgent(agentId);
														setPopoverOpen(true);
													}
												}}
											>
												<QuotaRing
													usedPercent={headline?.usedPercent ?? null}
													size={22}
													strokeWidth={2.2}
												>
													<AgentIcon agentId={agentId} size={11} />
												</QuotaRing>
											</button>
										</TooltipTrigger>
										<TooltipContent side="bottom" align="start" className="quota-tooltip">
											<div className="quota-tip-head">
												<span className="quota-tip-name">{agentDisplayName(agentId)}</span>
												{acct?.label && !acct.isSystemDefault ? (
													<span className="quota-tip-tag">{acct.label}</span>
												) : acct?.plan ? (
													<span className="quota-tip-tag">{acct.plan}</span>
												) : null}
											</div>
											{windows.length > 0 ? (
												<div className="quota-tip-rows">
													{windows.map((w) => {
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
											) : quota?.error ? (
												<div className="quota-tip-empty">{quota.error}</div>
											) : (
												<div className="quota-tip-empty">
													{agentId === "claude"
														? "Waiting for a Claude turn"
														: "Click to inspect or refresh"}
												</div>
											)}
										</TooltipContent>
									</Tooltip>
								);
							})
						)}
					</TooltipProvider>
				</div>
			</PopoverAnchor>
			<AgentQuotaPopoverContent
				open={popoverOpen}
				onClose={() => setPopoverOpen(false)}
				accountsState={accountsState}
				machines={machines}
				initialAlias={effectiveAlias}
				initialAgentId={focusedAgent}
				envAgents={envAgents}
				onOpenAgentSettings={onOpenAgentSettings}
				side="bottom"
				align="start"
				onInteractOutside={(e) => {
					if (stripRef.current?.contains(e.target as Node)) e.preventDefault();
				}}
			/>
		</Popover>
	);
}
