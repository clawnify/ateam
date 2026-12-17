import type { Alias, KanbanColumn } from "@ateam/protocol";
import { ListFilter } from "lucide-react";
import { cn } from "@/lib/utils";
import { useBoxName } from "../box-name";
import { type LoopSortMode, type LoopsView, loopFiltersSet } from "../loops-view";
import { toggled } from "../sidebar-view";
import { FilterItem, Sub } from "./SidebarViewMenu";
import { Button } from "./ui/button";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "./ui/dropdown-menu";

// Words only, no icon per option.
const ORDERINGS: { value: LoopSortMode; label: string }[] = [
	{ value: "updated", label: "Last updated" },
	{ value: "status", label: "Status" },
];

/**
 * The view menu on the sidebar's LOOPS header: ordering and filters, the loops'
 * counterpart of SidebarViewMenu. "Last updated" puts the loop that ran or
 * changed most recently on top, which is where you pick up from.
 */
export function LoopsViewMenu({
	view,
	onView,
	sort,
	onSort,
	statuses,
	machines,
}: {
	view: LoopsView;
	onView: (v: LoopsView) => void;
	sort: LoopSortMode;
	onSort: (s: LoopSortMode) => void;
	/** The board's columns, in its own words and order. */
	statuses: { key: KanbanColumn; label: string }[];
	/** The machines the listed loops are on (null is this Mac). */
	machines: Alias[];
}) {
	const boxNameOf = useBoxName();
	const lit = loopFiltersSet(view, machines);
	const label = lit ? "Loop view options (filters on)" : "Loop view options";
	return (
		<DropdownMenu modal={false}>
			<DropdownMenuTrigger asChild>
				<Button
					variant="ghost"
					size="icon-sm"
					// White while a filter is set, so a short list is never a mystery.
					className={cn("size-6", lit && "text-foreground")}
					aria-label={label}
					title={label}
				>
					<ListFilter className="size-3.5" strokeWidth={1.75} />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent side="right" align="start" collisionPadding={8} className="w-[230px]">
				<Sub label="Ordering" value={ORDERINGS.find((o) => o.value === sort)?.label}>
					<DropdownMenuRadioGroup value={sort} onValueChange={(s) => onSort(s as LoopSortMode)}>
						{ORDERINGS.map(({ value, label }) => (
							<DropdownMenuRadioItem key={value} value={value}>
								{label}
							</DropdownMenuRadioItem>
						))}
					</DropdownMenuRadioGroup>
				</Sub>
				<DropdownMenuSeparator />
				<DropdownMenuLabel className="text-[11px] font-normal tracking-[0.4px] text-muted-foreground uppercase">
					Filters
				</DropdownMenuLabel>
				<Sub label="Status">
					{statuses.map(({ key, label }) => (
						<FilterItem
							key={key}
							label={label}
							shown={!view.hiddenStatus.includes(key)}
							onToggle={() => onView({ ...view, hiddenStatus: toggled(view.hiddenStatus, key) })}
						/>
					))}
				</Sub>
				<Sub label="Machine">
					{machines.map((m) => (
						<FilterItem
							key={m ?? ""}
							label={boxNameOf(m)}
							shown={!view.hiddenMachines.includes(m)}
							onToggle={() => onView({ ...view, hiddenMachines: toggled(view.hiddenMachines, m) })}
						/>
					))}
				</Sub>
				<DropdownMenuCheckboxItem
					checked={!view.hidePaused}
					onCheckedChange={() => onView({ ...view, hidePaused: !view.hidePaused })}
					onSelect={(e) => e.preventDefault()}
				>
					Paused loops
				</DropdownMenuCheckboxItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
