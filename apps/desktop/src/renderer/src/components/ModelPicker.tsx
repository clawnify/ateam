import { type AgentEffort, type AgentModelOption, modelLabel } from "@ateam/protocol";
import { useMemo, useState } from "react";
import { PickerHeading, PickerRow, pickerTrigger } from "./picker";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";

const SEARCH_THRESHOLD = 12;
const MAX_VISIBLE_SEARCH = 50;
const MAX_VISIBLE_UNGROUPED = 30;

export function ModelPicker({
	capabilities,
	supported = true,
	value,
	onChange,
}: {
	capabilities: AgentEffort | null;
	/** False when the target engine predates protocol v45 (agentModel). */
	supported?: boolean;
	value: string | null;
	onChange: (value: string | null) => void;
}) {
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const models = supported ? (capabilities?.models ?? []) : [];
	const searchable = models.length > SEARCH_THRESHOLD;

	const defaultSub = useMemo(() => {
		if (!capabilities) return undefined;
		const matched = models.find((m) => m.isDefault);
		return matched?.label || capabilities.model || undefined;
	}, [capabilities, models]);

	const valueMissing = Boolean(value && capabilities && !models.some((m) => m.id === value));

	const filtered = useMemo(() => {
		const q = query.trim().toLowerCase();
		if (!q) return null;
		const hits: AgentModelOption[] = [];
		for (const m of models) {
			if (
				m.label.toLowerCase().includes(q) ||
				m.id.toLowerCase().includes(q) ||
				(m.description?.toLowerCase().includes(q) ?? false)
			) {
				hits.push(m);
			}
		}
		return hits;
	}, [models, query]);

	if (!supported || (!models.length && !value)) return null;

	const favorites = searchable ? models.filter((m) => m.group === "favorite") : [];
	const recents = searchable ? models.filter((m) => m.group === "recent") : [];
	const hasGroups = favorites.length > 0 || recents.length > 0;
	const ungroupedPreview =
		searchable && !hasGroups ? models.slice(0, MAX_VISIBLE_UNGROUPED) : models;

	const pick = (next: string | null) => {
		onChange(next);
		setOpen(false);
		setQuery("");
	};

	const renderRow = (m: AgentModelOption) => (
		<PickerRow
			key={m.id}
			title={m.label}
			sub={m.description}
			subTitle={m.description ?? m.id}
			selected={m.id === value}
			onClick={() => pick(m.id)}
		/>
	);

	return (
		<Popover
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				if (!next) setQuery("");
			}}
		>
			<PopoverTrigger asChild>
				<Button
					variant="ghost"
					size="sm"
					className={pickerTrigger}
					title={value ?? defaultSub ?? "Model"}
				>
					<span>Model · {modelLabel(value, models)}</span>
				</Button>
			</PopoverTrigger>
			<PopoverContent
				side="top"
				align="start"
				collisionPadding={8}
				className="flex max-h-[min(70vh,420px)] w-[280px] flex-col p-1.5"
			>
				{searchable ? (
					<div className="px-1 pt-0.5 pb-1.5">
						<Input
							value={query}
							onChange={(e) => setQuery(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter") e.stopPropagation();
							}}
							placeholder={`Search ${models.length} models…`}
							className="h-7 px-2 text-xs"
						/>
					</div>
				) : null}
				<div className="flex flex-col overflow-y-auto">
					{filtered ? (
						filtered.length > 0 ? (
							<>
								<PickerHeading>
									Matches ({filtered.length}
									{filtered.length > MAX_VISIBLE_SEARCH ? `, showing ${MAX_VISIBLE_SEARCH}` : ""})
								</PickerHeading>
								{filtered.slice(0, MAX_VISIBLE_SEARCH).map(renderRow)}
							</>
						) : (
							<div className="px-2.5 py-2 text-xs text-muted-foreground">No matching models</div>
						)
					) : (
						<>
							<PickerHeading>Model</PickerHeading>
							<PickerRow
								title="Default"
								sub={defaultSub}
								subTitle={capabilities?.model || undefined}
								selected={value === null}
								onClick={() => pick(null)}
							/>
							{value && valueMissing ? (
								<PickerRow
									title={value}
									sub="Unavailable · uses Default"
									tone="warn"
									selected
									onClick={() => pick(value)}
								/>
							) : null}
							{searchable && hasGroups ? (
								<>
									{favorites.length > 0 ? (
										<>
											<PickerHeading className="pt-2">Favorites</PickerHeading>
											{favorites.map(renderRow)}
										</>
									) : null}
									{recents.length > 0 ? (
										<>
											<PickerHeading className="pt-2">Recent</PickerHeading>
											{recents.map(renderRow)}
										</>
									) : null}
									<div className="px-2.5 pt-2 pb-1 text-[11px] text-muted-foreground">
										Search above to pick from all {models.length} models
									</div>
								</>
							) : (
								<>
									{ungroupedPreview.map(renderRow)}
									{searchable && models.length > MAX_VISIBLE_UNGROUPED ? (
										<div className="px-2.5 pt-2 pb-1 text-[11px] text-muted-foreground">
											Search above to browse all {models.length} models
										</div>
									) : null}
								</>
							)}
						</>
					)}
				</div>
			</PopoverContent>
		</Popover>
	);
}
