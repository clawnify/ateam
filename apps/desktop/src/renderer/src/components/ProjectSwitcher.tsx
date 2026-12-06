import type { EngineMember, UnifiedProject } from "@ateam/protocol";
import { ChevronDown, FolderPlus, Layers, Monitor, Server } from "lucide-react";
import { type DragEvent, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { useBoxName } from "../box-name";
import { pickerTrigger } from "./picker";
import { Button } from "./ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "./ui/dropdown-menu";

// The project switcher: one dropdown in the sidebar's top strip in place of the
// old PROJECTS accordion, and a Project pill for the New task and New loop
// dialogs while the board shows every project.

/** How long a click waits for a second one before opening the menu, while there
 *  is a previous project a double-click could go back to. */
const DOUBLE_CLICK_MS = 250;

/** The radio value of "All projects"; a card key never starts with "__". */
const ALL = "__all__";

/** The project's own colour, never a status. */
function ProjectDot({ color }: { color: string | null }) {
	return <span className="project-dot" style={color ? { background: color } : undefined} />;
}

/** The repo owner's GitHub avatar (the org's logo, or the user's picture for a
 *  personal repo), so a project reads at a glance. Falls back to the colour dot
 *  when the repo has no GitHub remote or the image can't load (offline). */
function ProjectMark({ owner, color }: { owner: string | null; color: string | null }) {
	// Per owner: the switcher's trigger keeps one instance across projects.
	const [failedFor, setFailedFor] = useState<string | null>(null);
	if (!owner || failedFor === owner) return <ProjectDot color={color} />;
	return (
		<img
			className="project-avatar"
			// 2x the 14px box, for Retina.
			src={`https://avatars.githubusercontent.com/${encodeURIComponent(owner)}?s=28`}
			alt=""
			draggable={false}
			onError={() => setFailedFor(owner)}
		/>
	);
}

/** One icon per machine the repo is on (a monitor for this Mac, a server per
 *  box), shown only once it is on more than this Mac: the multi-engine cue the
 *  Projects rows carried. The name is the hover title. */
function Machines({ members }: { members: EngineMember[] }) {
	const boxNameOf = useBoxName();
	if (members.length < 2 && members.every((m) => m.alias === null)) return null;
	return (
		<span className="flex flex-none items-center gap-[3px] text-muted-foreground">
			{members.map((m) => {
				const name = boxNameOf(m.alias);
				return (
					<span key={m.alias ?? "local"} className="inline-flex" title={name}>
						{m.alias === null ? (
							<Monitor className="size-3" strokeWidth={1.75} aria-label={name} />
						) : (
							<Server className="size-3" strokeWidth={1.75} aria-label={name} />
						)}
					</span>
				);
			})}
		</span>
	);
}

/**
 * The sidebar's project switcher: each repo card (in the order it is given, most
 * recent first: project-order.ts), All projects, then Add project and the
 * selected project's own actions; with no project at all, an Add project
 * button in its place. Files from Finder dropped on
 * it start a task in the project it names (`drop`), as the rows used to.
 */
export function ProjectSwitcher({
	cards,
	activeKey,
	all,
	back,
	onSelect,
	onSelectAll,
	onAdd,
	onOpenWindow,
	onRemove,
	drop,
	dropping,
}: {
	cards: UnifiedProject[];
	/** The selected card's key (the one New task targets, even under All). */
	activeKey: string | null;
	all: boolean;
	/** The scope shown before this one; a double-click on the row goes back to it. */
	back?: { name: string; go: () => void };
	onSelect: (card: UnifiedProject) => void;
	onSelectAll: () => void;
	onAdd: () => void;
	onOpenWindow: (card: UnifiedProject) => void;
	onRemove: (member: EngineMember) => void;
	/** Absent while there is no project to start a task in. */
	drop?: {
		onDragOver: (e: DragEvent) => void;
		onDragLeave: (e: DragEvent) => void;
		onDrop: (e: DragEvent) => void;
	};
	dropping: boolean;
}) {
	const boxNameOf = useBoxName();
	const [open, setOpen] = useState(false);
	// A click that has not opened the menu yet (see onPointerDown below).
	const openTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => clearTimeout(openTimer.current), []);
	// No project at all: nothing to switch to, so the row is the way to add one
	// (under All too, which with nothing in it would name nothing).
	if (cards.length === 0)
		return (
			<Button
				variant="outline"
				size="sm"
				className="h-8 w-full justify-start px-1.5 text-[13px] text-foreground has-[>svg]:px-1.5"
				onClick={onAdd}
			>
				<FolderPlus className="size-3.5" strokeWidth={1.75} />
				Add project
			</Button>
		);
	const active = cards.find((c) => c.key === activeKey) ?? null;
	const label = all ? "All projects" : (active?.name ?? "No project");
	return (
		// Controlled, so a click can wait: with a previous project to go back to, the
		// menu opens DOUBLE_CLICK_MS after the click and a second click inside that
		// time cancels it, so a double-click goes back without the menu flashing.
		<DropdownMenu modal={false} open={open} onOpenChange={setOpen}>
			<DropdownMenuTrigger asChild>
				<Button
					variant="ghost"
					size="sm"
					// The row's full width; 6px in, so the dot lines up with the task icons.
					className={cn(
						"project-switcher h-8 w-full min-w-0 justify-start px-1.5 text-[13px] font-medium text-foreground has-[>svg]:px-1.5",
						dropping && "file-drop",
					)}
					title={back ? `Switch project (double-click for ${back.name})` : "Switch project"}
					aria-label={`Project: ${label}`}
					onPointerDown={
						back
							? (e) => {
									// Radix would toggle on this press; keyboard opening is left alone.
									if (e.button !== 0 || e.ctrlKey) return;
									e.preventDefault();
									if (open) return setOpen(false);
									if (openTimer.current) {
										clearTimeout(openTimer.current);
										openTimer.current = undefined;
										return;
									}
									openTimer.current = setTimeout(() => {
										openTimer.current = undefined;
										setOpen(true);
									}, DOUBLE_CLICK_MS);
								}
							: undefined
					}
					onDoubleClick={
						back
							? () => {
									clearTimeout(openTimer.current);
									openTimer.current = undefined;
									setOpen(false);
									back.go();
								}
							: undefined
					}
					{...drop}
				>
					{all ? (
						<Layers className="size-3.5" strokeWidth={1.75} />
					) : (
						<ProjectMark owner={active?.githubOwner ?? null} color={active?.color ?? null} />
					)}
					<span className="truncate">{label}</span>
					<ChevronDown className="ml-auto size-3.5 text-muted-foreground" strokeWidth={2} />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent
				align="start"
				collisionPadding={8}
				className="w-(--radix-dropdown-menu-trigger-width) min-w-[228px]"
			>
				<DropdownMenuRadioGroup
					value={all ? ALL : (activeKey ?? "")}
					onValueChange={(v) => {
						if (v === ALL) return onSelectAll();
						const card = cards.find((c) => c.key === v);
						if (card) onSelect(card);
					}}
				>
					{cards.map((card) => (
						<DropdownMenuRadioItem key={card.key} value={card.key}>
							<ProjectMark owner={card.githubOwner} color={card.color} />
							<span className="min-w-0 flex-1 truncate" title={card.members[0]?.project.repoPath}>
								{card.name}
							</span>
							<Machines members={card.members} />
						</DropdownMenuRadioItem>
					))}
					{cards.length > 0 && <DropdownMenuSeparator />}
					<DropdownMenuRadioItem value={ALL}>
						<Layers className="size-3.5" strokeWidth={1.75} />
						All projects
					</DropdownMenuRadioItem>
				</DropdownMenuRadioGroup>
				<DropdownMenuSeparator />
				<DropdownMenuItem onSelect={onAdd}>Add project…</DropdownMenuItem>
				{/* The selected project's actions, which its row's ··· menu held.
				    Under All there is no one project to act on. */}
				{!all && active && (
					<>
						<DropdownMenuItem onSelect={() => onOpenWindow(active)}>
							Open {active.name} in new window
						</DropdownMenuItem>
						{active.members.map((member) => (
							<DropdownMenuItem
								key={member.projectId}
								variant="destructive"
								onSelect={() => onRemove(member)}
							>
								{active.members.length > 1 || member.alias !== null
									? `Remove ${active.name} from ${boxNameOf(member.alias)}…`
									: `Remove ${active.name}…`}
							</DropdownMenuItem>
						))}
					</>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** The static header of a detached window: the one project it is pinned to. */
export function ProjectTitle({
	name,
	owner,
	color,
	path,
}: {
	name: string;
	owner: string | null;
	color: string | null;
	path?: string;
}) {
	return (
		<span className="project-title" title={path}>
			<ProjectMark owner={owner} color={color} />
			<span className="truncate">{name}</span>
		</span>
	);
}

/**
 * The New task and New loop dialogs' Project pill, shown while the board holds
 * every project: which repo the new work lands in. Picking another re-points
 * the dialog's machines at that repo; what was typed stays.
 */
export function ProjectPicker({
	cards,
	value,
	onChange,
}: {
	cards: UnifiedProject[];
	value: string | null;
	onChange: (card: UnifiedProject) => void;
}) {
	const picked = cards.find((c) => c.key === value) ?? null;
	return (
		<DropdownMenu modal={false}>
			<DropdownMenuTrigger asChild>
				<Button variant="ghost" size="sm" className={pickerTrigger} title="Project">
					<ProjectMark owner={picked?.githubOwner ?? null} color={picked?.color ?? null} />
					<span>{picked?.name ?? "Project"}</span>
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent side="top" align="start" collisionPadding={8} className="w-[240px]">
				<DropdownMenuRadioGroup
					value={value ?? ""}
					onValueChange={(v) => {
						const card = cards.find((c) => c.key === v);
						if (card) onChange(card);
					}}
				>
					{cards.map((card) => (
						<DropdownMenuRadioItem key={card.key} value={card.key}>
							<ProjectMark owner={card.githubOwner} color={card.color} />
							<span className="min-w-0 flex-1 truncate">{card.name}</span>
							<Machines members={card.members} />
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
