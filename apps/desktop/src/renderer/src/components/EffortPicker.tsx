import {
	type AgentEffort,
	EFFORT_LEVELS,
	type Effort,
	effortForModel,
	effortLabel,
	resolveEffort,
} from "@ateam/protocol";
import { useEffect, useState } from "react";
import { PickerHeading, PickerRow, pickerTrigger } from "./picker";
import { Button } from "./ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";

/**
 * Fetch the active model, selectable models, and supported effort levels for
 * an agent in one RPC call, shared by ModelPicker and EffortPicker.
 */
export function useAgentCapabilities({
	projectId,
	agentId,
	loopId,
	taskId,
	accountId,
	enabled = true,
}: {
	projectId?: string;
	agentId: string;
	loopId?: string;
	taskId?: string;
	accountId?: string | null;
	enabled?: boolean;
}): AgentEffort | null {
	const key = JSON.stringify([projectId, agentId, loopId, taskId, accountId ?? null]);
	const [loaded, setLoaded] = useState<{ key: string; data: AgentEffort | null }>();
	useEffect(() => {
		if (!enabled || !projectId) return;
		let current = true;
		void window.ateam.agents
			.effort({
				projectId,
				agentId,
				loopId,
				taskId,
				...(accountId ? { accountId } : {}),
			})
			.then(
				(data) => {
					if (current) setLoaded({ key, data });
				},
				() => {
					if (current) setLoaded({ key, data: null });
				},
			);
		return () => {
			current = false;
		};
	}, [enabled, key, projectId, agentId, loopId, taskId, accountId]);

	return enabled && loaded?.key === key ? loaded.data : null;
}

export function EffortPicker({
	projectId,
	agentId,
	loopId,
	taskId,
	capabilities,
	selectedModel = null,
	value,
	onChange,
}: {
	projectId?: string;
	agentId: string;
	loopId?: string;
	taskId?: string;
	/** Pre-loaded capabilities from useAgentCapabilities; avoids a duplicate probe. */
	capabilities?: AgentEffort | null;
	selectedModel?: string | null;
	value: Effort | null;
	onChange: (value: Effort | null) => void;
}) {
	const [open, setOpen] = useState(false);
	const fetched = useAgentCapabilities({
		projectId,
		agentId,
		loopId,
		taskId,
		enabled: capabilities === undefined,
	});
	const data = capabilities !== undefined ? capabilities : fetched;
	const { model, levels } = effortForModel(data, selectedModel);
	if (!levels.length && !value) return null;
	const applied = value ? resolveEffort(value, levels) : null;
	const options = [
		null,
		...EFFORT_LEVELS.filter((level) => level === value || levels.includes(level)),
	];
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<Button variant="ghost" size="sm" className={pickerTrigger} title={model || undefined}>
					<span>Effort · {effortLabel(value)}</span>
				</Button>
			</PopoverTrigger>
			<PopoverContent side="top" align="start" className="w-[220px] p-1.5">
				<PickerHeading>{model ? `Effort · ${model}` : "Effort"}</PickerHeading>
				{options.map((level) => (
					<PickerRow
						key={level ?? "default"}
						title={effortLabel(level)}
						sub={
							data && level && level === value && level !== applied
								? `Uses ${effortLabel(applied)}`
								: undefined
						}
						selected={level === value}
						onClick={() => {
							onChange(level);
							setOpen(false);
						}}
					/>
				))}
			</PopoverContent>
		</Popover>
	);
}
