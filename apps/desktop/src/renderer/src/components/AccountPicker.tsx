import {
	type AccountsSnapshotDTO,
	accountsForAgent,
	agentDisplayName,
	defaultAccountForAgent,
	formatQuotaPercent,
	formatResetCountdown,
	isManagedAccountAgent,
	quotaForAccount,
	tightestQuotaWindow,
} from "@ateam/protocol";
import { useState } from "react";
import { useQuotaPrefs } from "../lib/quota-prefs";
import { useQuotaClock } from "../lib/use-accounts";
import { PickerHeading, PickerRow, pickerTrigger } from "./picker";
import { QuotaRing } from "./QuotaRing";
import { Button } from "./ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";

/**
 * Compact composer pill for picking which coding-agent account runs a task or
 * session. Renders nothing when the selected machine has fewer than 2 accounts
 * for the selected agent (zero visual change for single-account users).
 */
export function AccountPicker({
	snapshot,
	agentId,
	value,
	onChange,
}: {
	snapshot?: AccountsSnapshotDTO | null;
	agentId: string;
	/** Explicit account id, or null to follow the machine's current default account. */
	value: string | null;
	onChange: (accountId: string | null) => void;
}) {
	const [open, setOpen] = useState(false);
	const [prefs] = useQuotaPrefs();
	const now = useQuotaClock(60_000, open);

	if (!isManagedAccountAgent(agentId)) return null;
	const accounts = accountsForAgent(snapshot, agentId);
	if (accounts.length < 2) return null;

	const selected =
		(value ? accounts.find((a) => a.id === value) : undefined) ??
		defaultAccountForAgent(snapshot, agentId);
	if (!selected) return null;

	const selectedQuota = quotaForAccount(snapshot, agentId, selected.id);
	const selectedTightest = tightestQuotaWindow(selectedQuota, now);

	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<Button
					variant="ghost"
					size="sm"
					className={pickerTrigger}
					title={`${agentDisplayName(agentId)} account`}
				>
					<QuotaRing
						usedPercent={selectedTightest?.usedPercent ?? null}
						size={14}
						strokeWidth={2}
					/>
					<span>
						{selected.label}
						{selectedTightest
							? ` · ${formatQuotaPercent(selectedTightest.usedPercent, prefs.percentMode)}`
							: ""}
					</span>
				</Button>
			</PopoverTrigger>
			<PopoverContent
				side="top"
				align="start"
				collisionPadding={8}
				className="max-h-[min(70vh,420px)] w-[276px] overflow-y-auto p-1.5"
			>
				<PickerHeading>{agentDisplayName(agentId)} account</PickerHeading>
				{accounts.map((acct) => {
					const q = quotaForAccount(snapshot, agentId, acct.id);
					const tightest = tightestQuotaWindow(q, now);
					const reset = tightest ? formatResetCountdown(tightest.resetsAt, now) : null;
					const needsAuth = acct.authChecked && !acct.loggedIn;
					const parts: string[] = [];
					if (needsAuth) {
						parts.push("Not signed in");
					} else {
						if (tightest) {
							parts.push(
								`${tightest.label} ${formatQuotaPercent(tightest.usedPercent, prefs.percentMode)}${reset ? ` (${reset})` : ""}`,
							);
						}
						if (acct.email) parts.push(acct.email);
						else if (acct.plan) parts.push(acct.plan);
					}
					const sub = parts.join(" · ") || undefined;
					return (
						<PickerRow
							key={acct.id}
							icon={
								<QuotaRing usedPercent={tightest?.usedPercent ?? null} size={15} strokeWidth={2} />
							}
							title={acct.isDefault ? `${acct.label} · Default` : acct.label}
							sub={sub}
							subTitle={sub}
							tone={needsAuth ? "warn" : undefined}
							selected={acct.id === selected.id}
							onClick={() => {
								onChange(acct.id);
								setOpen(false);
							}}
						/>
					);
				})}
			</PopoverContent>
		</Popover>
	);
}
