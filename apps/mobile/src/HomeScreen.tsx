// Project/task navigation, with the shared desktop view rules and native controls.
import {
	type Alias,
	type AteamApi,
	DEFAULT_VIEW,
	filtersSet,
	groupTasks,
	type KanbanColumn,
	type LoopDTO,
	nextWaitDue,
	parseView,
	passesFilters,
	relativeAge,
	type SidebarView,
	spliceOrder,
	type TaskDTO,
	type TaskSortMode,
	type TaskTriage,
	taskGlyphs,
	taskWaitingTitle,
	toggled,
	waitState,
} from "@ateam/protocol";
import Feather from "@expo/vector-icons/Feather";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useMemo, useState } from "react";
import {
	ActivityIndicator,
	Alert,
	AppState,
	Pressable,
	ScrollView,
	StyleSheet,
	Text,
	View,
} from "react-native";
import Svg, { Path } from "react-native-svg";
import { AgentIcon } from "./AgentIcon";
import { SIDEBAR_STATUSES, SidebarViewMenu } from "./SidebarViewMenu";
import { type SwipeAction, SwipeActions, swipeAccessibility } from "./SwipeActions";
import type { ScrollFadeProps } from "./scroll-fade";
import { taskSwipeActions } from "./task-actions";
import { sortTasks } from "./task-order";
import { tagsFor, taskIconName } from "./task-tags";
import { C, CONTENT_MAX } from "./theme";

/** Status dot color: the agent's state when it has one, else the column's. */
export function statusColor(t: TaskDTO | null | undefined): string {
	if (!t) return C.faint;
	if (t.preparing) return C.amber;
	switch (t.agentStatus) {
		case "running":
			return C.blue;
		case "awaiting_input":
			return C.amber;
		case "idle":
			return C.green;
		case "stopped":
			return C.faint;
	}
	switch (t.column) {
		case "needs_attention":
			return C.amber;
		case "review":
			return C.green;
		case "running":
			return C.blue;
		default:
			return C.faint;
	}
}

/** Where a task runs, for its row: its box, named only when it isn't the Lead's
 *  (the phone's home, unnamed as Local is on the desktop), and why that box's
 *  tasks are out of date, if they are (src/boxes.ts awayOf). */
export interface TaskPlace {
	box: string | null;
	away: "asleep" | "offline" | null;
}

/** The words for a task's place ("box-b", "box-b · asleep", "asleep"), or null. */
export function placeText(place: TaskPlace): string | null {
	return [place.box, place.away].filter(Boolean).join(" · ") || null;
}

/** A project in the list: a repo, on one box or several (@ateam/protocol unifyProjects). */
export interface ProjectRow {
	key: string;
	name: string;
	/** GitHub repo owner, for the owner avatar mark (mirrors desktop ProjectMark). */
	githubOwner?: string | null;
	/** Project color fallback when there is no GitHub owner or avatar fails to load. */
	color?: string | null;
	/** The boxes it's on, named, when the phone holds more than one; else null. */
	on: string | null;
	/** Physical projects and their machines, including projects with no tasks. */
	members: { id: string; machine: Alias; label: string }[];
}

/** Tiny `±` glyph matching desktop's Lucide Diff icon for uncommitted / unpushed work. */
function DiffIcon({ size = 12, color }: { size?: number; color: string }) {
	return (
		<Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
			<Path
				d="M12 3v14M5 10h14M5 21h14"
				stroke={color}
				strokeWidth={2.5}
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</Svg>
	);
}

/** Matches desktop's TriageGlyph: structural state of the task's branch/PR. */
function TriageGlyph({ triage }: { triage: TaskTriage }) {
	switch (triage.bucket) {
		case "merged_done":
			return <Feather name="git-merge" size={12} color={C.faint} />;
		case "merged_unfinished":
			return <Feather name="git-merge" size={12} color={C.amber} />;
		case "open_pr":
			return <Feather name="git-pull-request" size={12} color={C.green} />;
		case "unmerged_no_pr":
			return <Feather name="git-commit" size={12} color={C.faint} />;
		case "uncommitted":
			return <Feather name="git-commit" size={12} color={C.amber} />;
		case "orphan":
			return <Feather name="alert-circle" size={12} color={C.red} />;
		default:
			return null;
	}
}

/** Matches desktop's TaskRowGitIcons: PR glyph + non-redundant triage glyph. */
function TaskGitIcons({ task }: { task: TaskDTO }) {
	const { prNumber, prState, prUrl, triage } = task;
	if (prNumber == null && !prState && !prUrl) return <TriageGlyph triage={triage} />;
	const iconName = prState === "merged" ? "git-merge" : "git-pull-request";
	const color = prState === "open" ? C.green : C.faint;
	const triageShowsPr = ["open_pr", "merged_done", "merged_unfinished"].includes(triage.bucket);
	return (
		<>
			<Feather name={iconName} size={12} color={color} />
			{!triageShowsPr && <TriageGlyph triage={triage} />}
		</>
	);
}

/** Matches desktop's StatusPill: board column name in the board's own status colour. */
function StatusPill({ column, archived }: { column: KanbanColumn; archived?: boolean }) {
	const label = archived
		? "archived"
		: (SIDEBAR_STATUSES.find((s) => s.value === column)?.label ?? column);
	const tone = archived
		? null
		: column === "running"
			? "blue"
			: column === "needs_attention"
				? "amber"
				: column === "review"
					? "green"
					: null;
	return (
		<View
			style={[
				styles.pill,
				tone === "blue" && styles.pillBlue,
				tone === "amber" && styles.pillAmber,
				tone === "green" && styles.pillGreen,
			]}
		>
			<Text
				style={[
					styles.pillText,
					tone === "blue" && styles.pillTextBlue,
					tone === "amber" && styles.pillTextAmber,
					tone === "green" && styles.pillTextGreen,
				]}
				numberOfLines={1}
			>
				{label}
			</Text>
		</View>
	);
}

/** Agent/session glyphs on the task row, falling back to the inferred task icon. */
function TaskMark({ task }: { task: TaskDTO }) {
	const glyphs = taskGlyphs(task);
	if (glyphs.length > 0) {
		const counts = new Map<string, number>();
		return (
			<View style={styles.glyphs}>
				{glyphs.map((g) => {
					const n = (counts.get(g) ?? 0) + 1;
					counts.set(g, n);
					const k = `${g}#${n}`;
					return g === "shell" ? (
						<Feather key={k} name="terminal" size={12} color={C.muted} />
					) : (
						<AgentIcon key={k} agentId={g} size={13} />
					);
				})}
			</View>
		);
	}
	return <Feather name={taskIconName(task.name)} size={13} color={C.muted} />;
}

function TaskRow({
	task,
	place,
	projectName,
	now,
	onPress,
	onLongPress,
	sidebar = false,
	rail = false,
	selected = false,
	actions = [],
}: {
	task: TaskDTO;
	place: TaskPlace;
	/** Owning project name, shown while browsing All projects (unless grouped by project). */
	projectName?: string | null;
	now: number;
	onPress: () => void;
	onLongPress?: () => void;
	/** Its swipe actions, offered to VoiceOver here (the swipe itself wraps the row). */
	actions?: SwipeAction[];
	sidebar?: boolean;
	/** Desktop-style icon-only navigation; only used in the sidebar. */
	rail?: boolean;
	selected?: boolean;
}) {
	const tags = tagsFor(task);
	const where = placeText(place);
	const a11y = swipeAccessibility(actions);
	const age = task.lastEventAt != null ? relativeAge(task.lastEventAt, now) : null;
	const ageText = age ? (age === "just now" ? age : `${age} ago`) : null;
	const subtitle = [projectName, ageText, where].filter(Boolean).join(" · ");
	const hasDiff =
		Boolean(task.gitStatus?.hasBranchCommits && task.gitStatus.dirty > 0) ||
		(task.gitStatus?.uncommitted ?? 0) > 0;
	// Grey while it waits, amber (the Needs You colour) once it is due, as on the Mac.
	const wait = waitState(task, Date.now());

	if (rail) {
		return (
			<Pressable
				style={[
					styles.row,
					styles.sidebarRow,
					styles.railRow,
					place.away && styles.rowAway,
					selected && styles.taskActive,
				]}
				onPress={onPress}
				onLongPress={onLongPress}
				accessibilityRole="button"
				accessibilityLabel={[task.name, where].filter(Boolean).join(", ")}
				accessibilityState={{ selected }}
			>
				<View style={styles.icon}>
					{task.agentId ? (
						<AgentIcon agentId={task.agentId} size={16} />
					) : (
						<Feather name={taskIconName(task.name)} size={15} color={C.muted} />
					)}
				</View>
				<View style={[styles.dot, styles.railDot, { backgroundColor: statusColor(task) }]} />
			</Pressable>
		);
	}

	return (
		<Pressable
			style={[
				styles.taskRow,
				sidebar && styles.sidebarRow,
				place.away && styles.rowAway,
				selected && styles.taskActive,
			]}
			onPress={onPress}
			onLongPress={onLongPress}
			accessibilityHint={onLongPress ? "Hold to change this task’s position" : undefined}
			accessibilityRole="button"
			accessibilityState={{ selected }}
			accessibilityActions={actions.length ? a11y.accessibilityActions : undefined}
			onAccessibilityAction={
				actions.length ? (e) => a11y.onAccessibilityAction(e, onPress) : undefined
			}
		>
			<Text
				style={[sidebar ? styles.sidebarName : styles.name, task.isUnread && styles.nameUnread]}
				numberOfLines={2}
			>
				{task.name}
			</Text>
			<View style={styles.metaRow}>
				<TaskMark task={task} />
				<Text style={styles.subtitle} numberOfLines={1}>
					{subtitle}
				</Text>
				{tags.length > 0 && !sidebar && (
					<View style={styles.tags}>
						{tags.map((tag) => (
							<Text key={tag} style={styles.tag}>
								{tag}
							</Text>
						))}
					</View>
				)}
				<View style={styles.rowIcons}>
					{wait !== "none" && (
						<Feather
							name="clock"
							size={11}
							color={wait === "due" ? C.amber : C.faint}
							accessibilityLabel={taskWaitingTitle(task, Date.now()) ?? undefined}
						/>
					)}
					<TaskGitIcons task={task} />
					{hasDiff && <DiffIcon size={12} color={C.green} />}
					<Feather name="server" size={11} color={C.faint} />
				</View>
				<StatusPill column={task.column} archived={task.archivedAt != null} />
			</View>
		</Pressable>
	);
}

function LoopRow({
	loop,
	task,
	projectName,
	onPress,
	sidebar = false,
	rail = false,
	selected = false,
}: {
	loop: LoopDTO;
	task: TaskDTO | null;
	projectName?: string | null;
	onPress: () => void;
	selected?: boolean;
	sidebar?: boolean;
	/** Desktop-style icon-only navigation; only used in the sidebar. */
	rail?: boolean;
}) {
	return (
		<Pressable
			style={[
				styles.row,
				sidebar && styles.sidebarRow,
				rail && styles.railRow,
				!loop.enabled && styles.rowPaused,
				selected && styles.taskActive,
			]}
			onPress={onPress}
			accessibilityRole="button"
			accessibilityLabel={rail ? loop.title : undefined}
			accessibilityState={{ selected }}
		>
			<View style={styles.icon}>
				<Feather name="repeat" size={15} color={C.muted} />
			</View>
			{!rail && (
				<View style={styles.loopBody}>
					<Text style={styles.loopName} numberOfLines={1}>
						{loop.title}
					</Text>
					{projectName ? (
						<Text style={styles.loopProject} numberOfLines={1}>
							{projectName}
						</Text>
					) : null}
				</View>
			)}
			{rail ? (
				<View
					style={[
						styles.dot,
						styles.railDot,
						{ backgroundColor: task ? statusColor(task) : loop.enabled ? C.blue : C.faint },
					]}
				/>
			) : task ? (
				<StatusPill column={task.column} archived={task.archivedAt != null} />
			) : (
				<View style={[styles.pill, loop.enabled && styles.pillBlue]}>
					<Text style={[styles.pillText, loop.enabled && styles.pillTextBlue]}>
						{loop.enabled ? "Active" : "Paused"}
					</Text>
				</View>
			)}
		</Pressable>
	);
}

interface SidebarPreferences {
	view: SidebarView;
	sort: TaskSortMode;
	order: string[];
}

const DEFAULT_PREFS: SidebarPreferences = { view: DEFAULT_VIEW, sort: "updated", order: [] };

/** Owned by Shell so the sidebar and Mission read the same live list even in compact windows. */
export function useSidebarTasks(
	api: AteamApi,
	projects: ProjectRow[],
	selectedKey: string | null,
	tasks: TaskDTO[],
	loops: LoopDTO[],
	homeVisible: boolean,
	allProjects = false,
) {
	const storageKey = `ateam.sidebarView.${allProjects ? "all" : (selectedKey ?? "none")}`;
	const [stored, setStored] = useState<{ key: string; prefs: SidebarPreferences } | null>(null);
	const prefs = stored?.key === storageKey ? stored.prefs : DEFAULT_PREFS;
	const { view, sort } = prefs;
	const [archived, setArchived] = useState<TaskDTO[]>([]);
	const [archiveError, setArchiveError] = useState<string | null>(null);
	// Bumped when a swipe archives or restores a task, to read the archived list again.
	const [archiveTick, setArchiveTick] = useState(0);
	const [readAt, setReadAt] = useState<Record<string, number | null>>({});
	useEffect(() => {
		let cancelled = false;
		void AsyncStorage.getItem(storageKey)
			.then((raw) => {
				if (cancelled || !raw) return;
				const parsed: unknown = JSON.parse(raw);
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
				const p = parsed as Record<string, unknown>;
				const saved: SidebarPreferences = {
					view: parseView(JSON.stringify(p.view)),
					sort: ["next", "status", "updated", "custom"].includes(String(p.sort))
						? (p.sort as TaskSortMode)
						: "updated",
					order: Array.isArray(p.order)
						? p.order.filter((id): id is string => typeof id === "string")
						: [],
				};
				// A local edit while storage was loading wins.
				setStored((prev) => (prev?.key === storageKey ? prev : { key: storageKey, prefs: saved }));
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [storageKey]);
	const change = (patch: Partial<typeof prefs>) => {
		const next = { ...prefs, ...patch };
		setStored({ key: storageKey, prefs: next });
		void AsyncStorage.setItem(storageKey, JSON.stringify(next)).catch(() => {});
	};
	const members = useMemo(
		() =>
			allProjects
				? projects.flatMap((p) => p.members)
				: (projects.find((p) => p.key === selectedKey)?.members ?? []),
		[allProjects, projects, selectedKey],
	);
	const projectById = useMemo(
		() =>
			new Map(
				projects.flatMap((p) =>
					p.members.map((m) => [m.id, { key: p.key, name: p.name }] as const),
				),
			),
		[projects],
	);
	const projectIds = members
		.map((m) => m.id)
		.sort()
		.join(" ");
	const showArchives = homeVisible && view.showArchived;
	// biome-ignore lint/correctness/useExhaustiveDependencies: archiveTick asks for another read
	useEffect(() => {
		if (!showArchives) {
			setArchived([]);
			setArchiveError(null);
			return;
		}
		let cancelled = false;
		let running = false;
		const refresh = async () => {
			if (running) return;
			running = true;
			const ids = projectIds ? projectIds.split(" ") : [];
			const results = await Promise.allSettled(ids.map((id) => api.tasks.listArchived(id)));
			running = false;
			if (cancelled) return;
			const failed = new Set(results.flatMap((r, i) => (r.status === "rejected" ? [ids[i]] : [])));
			const arrived = results.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
			setArchived((prev) => [...prev.filter((t) => failed.has(t.projectId)), ...arrived]);
			setArchiveError(failed.size ? "Could not load archived tasks from every machine." : null);
		};
		void refresh();
		const off = api.events.onTaskUpdated(() => void refresh());
		return () => {
			cancelled = true;
			off();
		};
	}, [api, projectIds, showArchives, archiveTick]);
	const loopTaskIds = useMemo(
		() => new Set(loops.flatMap((l) => (l.taskId ? [l.taskId] : []))),
		[loops],
	);
	const ordered = useMemo(() => {
		const scopedArchived = showArchives
			? archived.filter((t) => members.some((m) => m.id === t.projectId))
			: [];
		const all = [...new Map([...tasks, ...scopedArchived].map((t) => [t.id, t])).values()]
			.filter((t) => !loopTaskIds.has(t.id))
			.map((t) =>
				t.id in readAt && readAt[t.id] === t.lastEventAt ? { ...t, isUnread: false } : t,
			);
		return sortTasks(all, sort, prefs.order);
	}, [tasks, archived, showArchives, members, loopTaskIds, sort, prefs.order, readAt]);
	// A wait comes due by the clock even when its box cannot say so (asleep), so
	// look again at the next due moment and the row rises into To check on time,
	// as on the Mac. A far wait is looked at once a day until it is close, each
	// tick arming the next, and coming back to the app looks again: timers do not
	// run while it is in the background.
	const [waitTick, setWaitTick] = useState(Date.now);
	const nextDue = useMemo(() => nextWaitDue(ordered, waitTick), [ordered, waitTick]);
	useEffect(() => {
		if (nextDue == null) return;
		const left = nextDue - Math.max(Date.now(), waitTick);
		const timer = setTimeout(
			() => setWaitTick(Date.now()),
			Math.min(Math.max(0, left) + 50, 24 * 3_600_000),
		);
		return () => clearTimeout(timer);
	}, [nextDue, waitTick]);
	useEffect(() => {
		const foreground = AppState.addEventListener("change", (state) => {
			if (state === "active") setWaitTick(Date.now());
		});
		return () => foreground.remove();
	}, []);
	const { machines, filtered, groups } = useMemo(() => {
		const byProject = new Map(members.map((member) => [member.id, member.machine]));
		const labels = new Map(members.map((m) => [m.machine, m.label]));
		const machineOf = (t: TaskDTO) => byProject.get(t.projectId) ?? null;
		const filtered = ordered.filter((t) => passesFilters(t, view, machineOf));
		return {
			machines: [...labels].map(([id, label]) => ({ id, label })),
			filtered,
			groups: groupTasks(filtered, view.grouping, {
				machineOf,
				machineLabel: (id) => labels.get(id) ?? "Home box",
				statusLabel: (key) => SIDEBAR_STATUSES.find((s) => s.value === key)?.label ?? key,
				now: Math.max(Date.now(), waitTick),
				...(allProjects
					? {
							projectOf: (t: TaskDTO) =>
								projectById.get(t.projectId) ?? { key: t.projectId, name: "Project" },
						}
					: {}),
			}),
		};
	}, [ordered, view, members, allProjects, projectById, waitTick]);
	return {
		loopTaskIds,
		view,
		sort,
		change,
		ordered,
		groups,
		filtered,
		machines,
		setReadAt,
		archiveError,
		setArchived,
		setArchiveTick,
	};
}

export function HomeScreen({
	api,
	list,
	projects,
	selectedKey,
	allProjects = false,
	onSelectProject,
	onSelectAllProjects,
	placeOf,
	onAddProject,
	tasks,
	loops,
	loading,
	onOpenTask,
	onOpenLoops,
	onNewLoop,
	onNewTask,
	onTaskGone,
	scrollProps,
	topInset = 0,
	bottomInset = 0,
	sidebar = false,
	rail = false,
	selectedTaskId,
}: {
	api: AteamApi;
	list: ReturnType<typeof useSidebarTasks>;
	projects: ProjectRow[];
	selectedKey: string | null;
	allProjects?: boolean;
	onSelectProject: (key: string) => void;
	onSelectAllProjects?: () => void;
	/** Where a task runs (TaskPlace). */
	placeOf: (task: TaskDTO) => TaskPlace;
	onAddProject: () => void;
	/** The selected project's tasks (loop-owned ones are listed under Loops). */
	tasks: TaskDTO[];
	loops: LoopDTO[];
	loading: boolean;
	onOpenTask: (task: TaskDTO) => void;
	onOpenLoops: () => void;
	onNewLoop: () => void;
	/** The way to the composer, for the sidebar: a + beside Tasks. Absent on the
	 *  phone's Home, where the composer sits right under the list. */
	onNewTask?: () => void;
	/** A task was deleted or archived from its swipe: it leaves the board now. */
	onTaskGone: (id: string) => void;
	/** The list's scrolling, for what floats over it (scroll-fade.ts). */
	scrollProps?: ScrollFadeProps;
	/** The floating top bar's height: the list scrolls under it and starts below it. */
	topInset?: number;
	/** The floating bottom dock's height: the list scrolls under it and clears it at the end. */
	bottomInset?: number;
	/** Reuse Home as persistent navigation in a wide window. */
	sidebar?: boolean;
	/** Desktop-style icon-only navigation; only used in the sidebar. */
	rail?: boolean;
	selectedTaskId?: string;
}) {
	const [tasksOpen, setTasksOpen] = useState(true);
	const [loopsOpen, setLoopsOpen] = useState(true);
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 60_000);
		return () => clearInterval(timer);
	}, []);
	// The task row swiped open, if any: one at a time.
	const [swiped, setSwiped] = useState<string | null>(null);
	const [readError, setReadError] = useState<string | null>(null);
	const [marking, setMarking] = useState(false);
	const {
		view,
		sort,
		change,
		ordered,
		groups,
		filtered,
		machines,
		setReadAt,
		archiveError,
		setArchived,
		setArchiveTick,
	} = list;
	const groupKeys = groups.filter((g) => g.label).map((g) => g.key);
	const lit = filtersSet(
		view,
		machines.map((m) => m.id),
	);
	const unread = filtered.filter((t) => t.isUnread);
	const markAllRead = async () => {
		setMarking(true);
		setReadError(null);
		const results = await Promise.allSettled(unread.map((t) => api.tasks.markRead(t.id)));
		setReadAt((prev) => ({
			...prev,
			...Object.fromEntries(
				results.flatMap((r) =>
					r.status === "fulfilled" ? [[r.value.id, r.value.lastEventAt]] : [],
				),
			),
		}));
		if (results.some((r) => r.status === "rejected"))
			setReadError(
				"Some tasks could not be marked as read. Try again when their machine is online.",
			);
		setMarking(false);
	};
	const moveTask = (task: TaskDTO, group: TaskDTO[]) => {
		const index = group.findIndex((t) => t.id === task.id);
		const move = (delta: number) => {
			const ids = group.map((t) => t.id);
			const other = ids[index + delta];
			if (!other) return;
			ids[index + delta] = task.id;
			ids[index] = other;
			change({
				order: spliceOrder(
					ordered.map((t) => t.id),
					ids,
				),
			});
		};
		Alert.alert(task.name, "Move within this group", [
			...(index > 0 ? [{ text: "Move up", onPress: () => move(-1) }] : []),
			...(index < group.length - 1 ? [{ text: "Move down", onPress: () => move(1) }] : []),
			{ text: "Cancel", style: "cancel" },
		]);
	};
	const taskById = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
	const projectNameById = useMemo(
		() => new Map(projects.flatMap((p) => p.members.map((m) => [m.id, p.name] as const))),
		[projects],
	);

	return (
		<ScrollView
			style={styles.root}
			keyboardShouldPersistTaps="handled"
			contentContainerStyle={[
				styles.content,
				{ paddingTop: topInset + 6, paddingBottom: bottomInset + 24 },
			]}
			scrollIndicatorInsets={{ top: topInset, bottom: bottomInset }}
			{...scrollProps}
			onScrollBeginDrag={(e) => {
				setSwiped(null);
				scrollProps?.onScrollBeginDrag?.(e);
			}}
		>
			<View style={styles.column}>
				{/* Projects: tiles on the rail. Everywhere else the switcher lives in the
				    top header (phone / collapsed rail) or the expanded sidebar's header. */}
				{rail && (
					<>
						<View style={[styles.sectionHead, styles.railSectionHead]}>
							<Pressable
								style={[styles.sortBtn, styles.sidebarHit]}
								onPress={onAddProject}
								hitSlop={6}
								accessibilityLabel="Add project"
								accessibilityRole="button"
							>
								<Feather name="folder-plus" size={16} color={C.muted} />
							</Pressable>
						</View>
						{onSelectAllProjects && projects.length > 0 && (
							<Pressable
								style={[
									styles.row,
									styles.sidebarRow,
									styles.railRow,
									allProjects && styles.rowActive,
								]}
								onPress={onSelectAllProjects}
								accessibilityLabel="All projects"
								accessibilityRole="button"
								accessibilityState={{ selected: allProjects }}
							>
								<View style={styles.icon}>
									<Feather name="layers" size={16} color={allProjects ? C.ink : C.muted} />
								</View>
							</Pressable>
						)}
						{projects.map((p) => {
							const active = !allProjects && p.key === selectedKey;
							return (
								<Pressable
									key={p.key}
									style={[
										styles.row,
										styles.sidebarRow,
										styles.railRow,
										active && styles.rowActive,
									]}
									onPress={() => onSelectProject(p.key)}
									accessibilityLabel={[p.name, p.on].filter(Boolean).join(", ")}
									accessibilityRole="button"
									accessibilityState={{ selected: active }}
								>
									<View style={styles.icon}>
										<Text style={styles.railInitial}>{p.name.charAt(0).toUpperCase()}</Text>
									</View>
								</Pressable>
							);
						})}
					</>
				)}

				<View
					style={[
						styles.sectionHead,
						rail && styles.sectionHeadLower,
						rail && styles.railSectionHead,
					]}
				>
					{!rail && (
						<Pressable
							style={[styles.sectionToggle, sidebar && styles.sidebarHit]}
							onPress={() => setTasksOpen((o) => !o)}
							accessibilityRole="button"
							accessibilityLabel="Tasks"
							accessibilityState={{ expanded: tasksOpen }}
						>
							<Feather
								name={tasksOpen ? "chevron-down" : "chevron-right"}
								size={14}
								color={C.muted}
							/>
							<Text style={styles.sectionTitle}>Tasks</Text>
						</Pressable>
					)}
					<SidebarViewMenu
						view={view}
						onView={(view) => change({ view })}
						sort={sort}
						onSort={(sort) =>
							change({ sort, ...(sort === "custom" ? { order: ordered.map((t) => t.id) } : {}) })
						}
						machines={machines}
						groupKeys={groupKeys}
						unread={unread.length}
						onMarkAllRead={() => void markAllRead()}
						marking={marking}
						error={archiveError ?? readError}
						allProjects={allProjects}
					/>
					{onNewTask && !rail && (
						<Pressable
							style={[styles.sortBtn, sidebar && styles.sidebarHit]}
							onPress={onNewTask}
							hitSlop={6}
							accessibilityLabel="New task"
							accessibilityRole="button"
						>
							<Feather name="plus" size={16} color={C.muted} />
						</Pressable>
					)}
				</View>
				{(archiveError || readError) && !rail && (
					<Text style={styles.emptyText}>{archiveError ?? readError}</Text>
				)}
				{(rail || tasksOpen) &&
					(loading && ordered.length === 0 ? (
						<View style={styles.empty}>
							<ActivityIndicator color={C.muted} />
						</View>
					) : filtered.length === 0 ? (
						!rail && (
							<Text style={styles.emptyText}>
								{lit ? "No tasks match these filters" : "No active tasks"}
							</Text>
						)
					) : (
						groups.map((group) => (
							<View key={group.key}>
								{group.label && !rail && (
									<Pressable
										style={styles.groupHead}
										onPress={() =>
											change({ view: { ...view, collapsed: toggled(view.collapsed, group.key) } })
										}
										accessibilityRole="button"
										accessibilityLabel={group.label}
										accessibilityState={{ expanded: !view.collapsed.includes(group.key) }}
									>
										<Feather
											name={view.collapsed.includes(group.key) ? "chevron-right" : "chevron-down"}
											size={12}
											color={C.muted}
										/>
										<Text style={styles.groupLabel}>{group.label}</Text>
										<Text style={styles.groupLabel}>{group.tasks.length}</Text>
									</Pressable>
								)}
								{(rail || !view.collapsed.includes(group.key)) &&
									group.tasks.map((t) => {
										// The rail's rows are icons, too narrow to slide; a task whose box
										// is asleep or not answering can't be changed from here.
										const actions =
											rail || placeOf(t).away
												? []
												: taskSwipeActions(api, t, {
														gone: (id) => {
															setArchived((prev) => prev.filter((x) => x.id !== id));
															onTaskGone(id);
														},
														changed: () => setArchiveTick((n) => n + 1),
													});
										return (
											<SwipeActions
												key={t.id}
												actions={actions}
												open={swiped === t.id}
												onOpenChange={(open) => setSwiped(open ? t.id : null)}
											>
												<TaskRow
													task={t}
													place={placeOf(t)}
													projectName={
														allProjects && view.grouping !== "project"
															? (projectNameById.get(t.projectId) ?? null)
															: null
													}
													now={now}
													onPress={() => onOpenTask(t)}
													onLongPress={
														sort === "custom" && group.tasks.length > 1
															? () => moveTask(t, group.tasks)
															: undefined
													}
													sidebar={sidebar}
													rail={rail}
													selected={t.id === selectedTaskId}
													actions={actions}
												/>
											</SwipeActions>
										);
									})}
							</View>
						))
					))}
				<View style={[styles.sectionHead, styles.sectionHeadLower, rail && styles.railSectionHead]}>
					{!rail && (
						<Pressable
							style={[styles.sectionToggle, sidebar && styles.sidebarHit]}
							onPress={() => setLoopsOpen((o) => !o)}
							accessibilityRole="button"
							accessibilityLabel="Loops"
							accessibilityState={{ expanded: loopsOpen }}
						>
							<Feather
								name={loopsOpen ? "chevron-down" : "chevron-right"}
								size={14}
								color={C.muted}
							/>
							<Text style={styles.sectionTitle}>Loops</Text>
						</Pressable>
					)}
					<Pressable
						style={[styles.sortBtn, sidebar && styles.sidebarHit]}
						onPress={onNewLoop}
						hitSlop={6}
						accessibilityLabel="New loop"
						accessibilityRole="button"
					>
						<Feather name="plus" size={16} color={C.muted} />
					</Pressable>
				</View>
				{(rail || loopsOpen) &&
					(loops.length === 0
						? !rail && <Text style={styles.emptyText}>No loops</Text>
						: loops.map((l) => {
								const task = l.taskId ? (taskById.get(l.taskId) ?? null) : null;
								return (
									<LoopRow
										key={l.id}
										loop={l}
										sidebar={sidebar}
										rail={rail}
										task={task}
										projectName={
											allProjects && l.projectId ? (projectNameById.get(l.projectId) ?? null) : null
										}
										selected={!!task && task.id === selectedTaskId}
										onPress={() => (task ? onOpenTask(task) : onOpenLoops())}
									/>
								);
							}))}
			</View>
		</ScrollView>
	);
}

const styles = StyleSheet.create({
	groupHead: {
		flexDirection: "row",
		alignItems: "center",
		gap: 8,
		paddingHorizontal: 16,
		minHeight: 44,
	},
	groupLabel: { color: C.muted, fontSize: 11 },
	root: { flex: 1, backgroundColor: C.bg },
	content: { paddingVertical: 6, paddingBottom: 24 },
	column: { width: "100%", maxWidth: CONTENT_MAX, alignSelf: "center" },
	sectionHead: {
		flexDirection: "row",
		alignItems: "center",
		paddingHorizontal: 12,
		paddingVertical: 8,
	},
	sectionHeadLower: { marginTop: 14 },
	sectionToggle: { flex: 1, flexDirection: "row", alignItems: "center", gap: 6 },
	sectionTitle: {
		color: C.muted,
		fontSize: 11,
		fontWeight: "700",
		letterSpacing: 1.2,
		textTransform: "uppercase",
	},
	sortBtn: {
		paddingHorizontal: 8,
		height: 26,
		borderRadius: 6,
		alignItems: "center",
		justifyContent: "center",
	},
	sortText: { color: C.muted, fontSize: 12, fontWeight: "600" },
	row: {
		flexDirection: "row",
		alignItems: "center",
		gap: 10,
		paddingHorizontal: 14,
		paddingVertical: 11,
	},
	taskRow: {
		paddingHorizontal: 14,
		paddingVertical: 10,
		gap: 5,
	},
	metaRow: {
		flexDirection: "row",
		alignItems: "center",
		gap: 7,
		minHeight: 20,
	},
	glyphs: { flexDirection: "row", alignItems: "center", gap: 3 },
	subtitle: { flex: 1, minWidth: 0, color: C.faint, fontSize: 12 },
	rowIcons: { flexDirection: "row", alignItems: "center", gap: 6 },
	pill: {
		paddingHorizontal: 7,
		paddingVertical: 2,
		borderRadius: 999,
		backgroundColor: C.sunken,
	},
	pillBlue: { backgroundColor: "rgba(96,165,250,0.14)" },
	pillAmber: { backgroundColor: "rgba(251,191,36,0.14)" },
	pillGreen: { backgroundColor: "rgba(74,222,128,0.14)" },
	pillText: { color: C.muted, fontSize: 11, fontWeight: "600" },
	pillTextBlue: { color: C.blue },
	pillTextAmber: { color: C.amber },
	pillTextGreen: { color: C.green },
	rowPaused: { opacity: 0.5 },
	// From a box that's asleep or not answering: its board as last seen.
	rowAway: { opacity: 0.55 },
	rowActive: { backgroundColor: C.surface },
	taskActive: { backgroundColor: C.sunken },
	sidebarName: { color: C.ink, fontSize: 14, lineHeight: 19 },
	sidebarHit: { minHeight: 44, minWidth: 44 },
	sidebarRow: { minHeight: 44 },
	railRow: { paddingHorizontal: 0, justifyContent: "center", gap: 0 },
	railDot: { position: "absolute", top: 8, right: 8, width: 6, height: 6 },
	railInitial: { color: C.ink, fontSize: 15, fontWeight: "700", textAlign: "center" },
	railSectionHead: {
		paddingHorizontal: 0,
		paddingVertical: 4,
		justifyContent: "center",
		borderTopWidth: StyleSheet.hairlineWidth,
		borderTopColor: C.line,
	},
	icon: { width: 20, alignItems: "center" },
	name: { color: C.ink, fontSize: 15, lineHeight: 20 },
	loopBody: { flex: 1, minWidth: 0, gap: 2 },
	loopName: { color: C.ink, fontSize: 15 },
	loopProject: { color: C.faint, fontSize: 12 },
	nameUnread: { fontWeight: "700" },
	tags: { flexDirection: "row", gap: 4 },
	tag: {
		color: C.muted,
		fontSize: 10,
		fontWeight: "600",
		paddingHorizontal: 6,
		paddingVertical: 2,
		borderRadius: 5,
		backgroundColor: C.sunken,
		overflow: "hidden",
	},
	dot: { width: 8, height: 8, borderRadius: 4 },
	empty: { paddingVertical: 20, alignItems: "center" },
	emptyText: { color: C.faint, fontSize: 13, paddingHorizontal: 14, paddingVertical: 10 },
});
