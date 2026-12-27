import type { MacPermissionNotice } from "../../shared/host";
import type { PinEdit } from "../../shared/task-pins";
import type { QuotaMachineOption } from "./components/AgentQuotaPopover";
import {
	BrowserTabs,
	MacBrowserRequests,
	useMacBrowserSessions,
} from "./components/MacBrowserRequests";
import { SideQuotaRings } from "./components/SideQuotaRings";
import { TerminalQuotaBar } from "./components/TerminalQuotaBar";
import { type MachineAccountsState, useMachineAccounts } from "./lib/use-accounts";
import type {
	AgentDTO,
	ConnectionDTO,
	ConnectStep,
	DiffResultDTO,
	Effort,
	GithubIssueDTO,
	KanbanColumn,
	LoopDTO,
	ProjectDTO,
	RepoAccess,
	SessionDTO,
	SessionHitDTO,
	TaskDTO,
	TaskPageDTO,
	TaskTriage,
	UnifiedProject,
} from "@ateam/protocol";
import {
	type Alias,
	BROWSER_NOT_INSTALLED_ERROR,
	boxSupports,
	byLatestActivity,
	describeMergeResult,
	effortLabel,
	modelLabel,
	type EngineMember,
	FEATURE_MIN_VERSION,
	handoffPrompt,
	PROTOCOL_VERSION,
	runsAgent,
	TASK_REMOVING_ERROR,
	undeliveredText,
	unifyProjects,
} from "@ateam/protocol";
import {
	ArrowDownToLine,
	ArrowUp,
	Brush,
	Check,
	ChevronDown,
	ChevronRight,
	ChevronUp,
	CircleAlert,
	Clock,
	Columns2,
	Copy,
	Diff,
	EllipsisVertical,
	ExternalLink,
	FileText,
	Forward,
	FolderPlus,
	GitBranch,
	GitCommitVertical,
	GitMerge,
	GitPullRequest,
	GitPullRequestClosed,
	Globe,
	Grid3x2,
	History,
	Hourglass,
	Layers,
	LayoutDashboard,
	LayoutGrid,
	LayoutPanelLeft,
	Maximize2,
	Minimize2,
	Monitor,
	PanelLeft,
	PanelRight,
	Pause,
	Pin,
	PinOff,
	Play,
	Plus,
	RefreshCw,
	Repeat,
	RotateCw,
	Rows2,
	Server,
	Settings,
	SquareTerminal,
	Trash2,
	X,
} from "lucide-react";
import { motion, Reorder } from "motion/react";
import {
	type CSSProperties,
	type Dispatch,
	type MouseEvent as ReactMouseEvent,
	type ReactNode,
	type SetStateAction,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useReducer,
	useRef,
	useState,
} from "react";
import {
	type ActiveProjectSelection,
	readActiveProject,
	resolveActiveProject,
	type SavedActiveProject,
	saveActiveProject,
} from "./active-project";
import { BoxNameContext, boxName, useBoxName } from "./box-name";
import { SessionGlyphs, SessionIcon } from "./components/AgentIcon";
import { ChangesPane } from "./components/ChangeSteps";
import { ChangesList, DiffStat } from "./components/Changes";
import { CleanupDialog } from "./components/CleanupDialog";
import { ConnectSteps } from "./components/ConnectSteps";
import { FileDiffView } from "./components/FileDiffView";
import { GetStarted } from "./components/GetStarted";
import { GithubAccess } from "./components/GithubAccess";
import { GithubIssueCard, GithubIssuePanel, NewIssueDialog } from "./components/GithubIssues";
import { IconButton } from "./components/IconButton";
import { LeadChat, type LeadProposalItem } from "./components/LeadChat";
import { LoopForm, LoopsPanel } from "./components/LoopsPanel";
import { Menu, type MenuItem } from "./components/Menu";
import { PageFrame } from "./components/PageFrame";
import { PanelRightFilled } from "./components/PanelRightFilled";
import { ProjectPicker, ProjectSwitcher, ProjectTitle } from "./components/ProjectSwitcher";
import { PromptComposer } from "./components/PromptComposer";
import {
	ProposalNote,
	ProposalStrip,
	proposalLabel,
	TerminalProposalStrip,
} from "./components/Proposals";
import { QuestionCard } from "./components/QuestionCard";
import { RailTile } from "./components/RailTile";
import { type SectionId, type SettingsJump, SettingsPanel } from "./components/SettingsPanel";
import { LoopsViewMenu } from "./components/LoopsViewMenu";
import { SidebarViewMenu } from "./components/SidebarViewMenu";
import { TaskPeek, TaskPeekProvider } from "./components/TaskPeek";
import { TaskSearch } from "./components/TaskSearch";
import { TerminalView } from "./components/Terminal";
import { Button } from "./components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "./components/ui/dialog";
import { TooltipProvider } from "./components/ui/tooltip";
import { usePrompt } from "./components/usePrompt";
import { BoardIcon, LoopsIcon } from "./components/ViewIcons";
import { VscodeLogo } from "./components/VscodeLogo";
import { WaitDialog } from "./components/WaitDialog";
import {
	type GetStartedState,
	nextGetStarted,
	readGetStarted,
	saveGetStarted,
	showsGetStarted,
} from "./get-started";
import { leadCall } from "./lead-call";
import { addTailscaleBox, installBox } from "./lib/box-actions";
import {
	clampLoopsMaxHeight,
	maxLoopsMaxHeight,
	readLoopsMaxHeight,
	saveLoopsMaxHeight,
} from "./loops-height";
import {
	type LoopSortMode,
	type LoopsView,
	parseLoopSort,
	parseLoopsView,
	passesLoopFilters,
	sortLoops,
} from "./loops-view";
import {
	bestMcShape,
	fixedMcShape,
	MC_RESIZE_SETTLE_MS,
	MC_PAGE_SIZE,
	type McArea,
	type McChoice,
	type McLayout,
	mcCapacity,
	mcShapeGrid,
	placeArrivals,
} from "./mc-layout";
import {
	holdMcTile,
	type McPins,
	orderMcTiles,
} from "./mc-order";
import { watchMcSessions } from "./mc-sessions";
import { bumpProject, orderProjects, readProjectOrder, saveProjectOrder } from "./project-order";
import { panelOnScreen, proposalToOpen, shownWhileOpen } from "./proposal-open";
import {
	activeTerminal,
	conversationToResume,
	sessionTabs,
	taskGlyphs,
	tileSessions,
} from "./session-tabs";
import {
	groupTasks,
	parseView,
	passesFilters,
	type SidebarView,
	STATUS_RANK,
	scopedView,
	sidebarTileOrder,
	spliceOrder,
	type TaskSortMode,
	toggled,
	unscopedView,
} from "./sidebar-view";
import { draggedTaskId, TASK_DRAG_MIME } from "./task-drag";
import { matchesTagQuery, taskIcon } from "./task-tags";
import {
	byWhatsNext,
	nextWaitDue,
	relativeAge,
	waitingLabel,
	waitingTitle,
	waitRecheckDelay,
	waitState,
} from "./triage-order";
import { useBoxesNeedingYou } from "./useBoxesNeedingYou";
import { useGithubIssues } from "./useGithubIssues";
import { useLeadHome } from "./useLeadHome";
import { usePinnedTasks } from "./usePinnedTasks";

const COLUMNS: { key: KanbanColumn; label: string }[] = [
	{ key: "todo", label: "Backlog" },
	{ key: "running", label: "In Progress" },
	{ key: "needs_attention", label: "Needs You" },
	{ key: "review", label: "Review" },
	{ key: "merged", label: "Done" },
];

const MAX_MC_COUNT = 10;
// The topbar's Mission Control layout buttons, in the order they sit.
const MC_LAYOUTS = [
	["grid", LayoutGrid, "Grid"],
	["grid3x2", Grid3x2, "3x2 grid"],
	["main", LayoutPanelLeft, "Main + side"],
	["split", Columns2, "Split"],
	["stack", Rows2, "Stack"],
] as const;

// A saved layout, or null when unset or naming one that no longer exists.
function storedMcLayout(key: string): McLayout | null {
	const v = localStorage.getItem(key);
	return v && v in MC_PAGE_SIZE ? (v as McLayout) : null;
}
// A saved choice: a layout or "auto".
function storedMcChoice(key: string): McChoice | null {
	return localStorage.getItem(key) === "auto" ? "auto" : storedMcLayout(key);
}

// dataTransfer type a tile's bar carries while dragged, so a tile only lights
// up as a drop target for another tile, never for a file dragged in from Finder
// (that drop belongs to the terminal, which types the path).
const MC_TILE_MIME = "application/x-ateam-tile";
// How long a dragged tile is held over the grid's top or bottom edge before
// the page flips.
const FLIP_HOLD_MS = 500;

// Whether a drag carries files from Finder (not a tile, not dragged text).
const draggingFiles = (e: React.DragEvent) => e.dataTransfer.types.includes("Files");

const springy = { type: "spring", stiffness: 550, damping: 42 } as const;

// Minimum (and default) expanded-sidebar width in px. The resizer never shrinks
// below this; the upper bound is 50% of the window (see startSidebarResize).
const MIN_SIDEBAR_W = 240;
// The Lead sidebar on the right: floor, default, and cap as a share of the
// window. The cap is lower than the left one's so that with both open the board
// keeps some room; index.css repeats it (min(var(--lead-w), 40%)).
const MIN_LEAD_W = 320;
const DEFAULT_LEAD_W = 400;
const MAX_LEAD_SHARE = 0.4;

/**
 * Drag a sidebar's edge to resize it. `dir` is 1 when dragging right widens it
 * (the left sidebar) and -1 when dragging left does (the Lead's, on the right).
 * Clamped to [min, share of the window] while dragging, saved under `key` when
 * the drag ends.
 */
function dragWidth(
	e: ReactMouseEvent,
	opts: {
		from: number;
		dir: 1 | -1;
		min: number;
		share: number;
		key: string;
		set: (w: number) => void;
	},
) {
	e.preventDefault();
	const startX = e.clientX;
	let latest = opts.from;
	const onMove = (ev: MouseEvent) => {
		const max = Math.round(window.innerWidth * opts.share);
		latest = Math.min(max, Math.max(opts.min, opts.from + opts.dir * (ev.clientX - startX)));
		opts.set(latest);
	};
	const onUp = () => {
		window.removeEventListener("mousemove", onMove);
		window.removeEventListener("mouseup", onUp);
		document.body.style.cursor = "";
		document.body.style.userSelect = "";
		localStorage.setItem(opts.key, String(latest));
	};
	window.addEventListener("mousemove", onMove);
	window.addEventListener("mouseup", onUp);
	// Keep the resize cursor and suppress text selection for the whole drag.
	document.body.style.cursor = "col-resize";
	document.body.style.userSelect = "none";
}

// Where collapsing a focused task takes you — it's whatever view the task was
// opened over, so the tooltip has to name that view, not the board.
type View = "board" | "mission" | "loops" | "settings" | "lead";

// Where the app opens, in the main window and in a project window.
const DEFAULT_VIEW: View = "lead";

interface ProjectView {
	taskId: string | null;
	mode: "side" | "full";
	view: View;
	// A later action in this scope supersedes an unfinished request to open a task.
	pending?: symbol;
}
const INITIAL_VIEW: ProjectView = { taskId: null, mode: "side", view: DEFAULT_VIEW };

interface GridPosition {
	page: number;
	highlightId: string | null;
}
const FIRST_PAGE: GridPosition = { page: 0, highlightId: null };

const FOCUS_COLLAPSE_LABEL: Record<View, string> = {
	board: "Show beside the board",
	lead: "Back to the Lead",
	mission: "Back to Mission Control",
	loops: "Back to Loops",
	settings: "Back to Settings",
};

/** A task as the New Task composer asks for it. */
interface ComposeInput {
	name: string;
	nameAuto: boolean;
	prompt: string;
	agentId: string;
	accountId?: string;
	model?: string;
	effort?: Effort;
	yolo: boolean;
	files: string[];
	// Chosen environment: null = this Mac; an alias = that box. A box is connected
	// and the repo cloned onto it (idempotent) before the task is created there.
	alias: Alias;
	open: boolean;
}

export function App() {
	// Non-null in a detached window: this window is pinned to one project and
	// hides the project switcher; null in the main multi-project dashboard.
	const boundProjectId = useMemo(() => window.ateam.window.boundProjectId(), []);
	const [projects, setProjects] = useState<ProjectDTO[]>([]);
	// False until the first list lands: an empty `projects` before then means
	// "not read yet", so the no-project button and Get started page wait for it
	// instead of flashing at every launch.
	const [projectsLoaded, setProjectsLoaded] = useState(false);
	// projectId/taskId → owning engine alias (null = local). Learned by the main-process
	// aggregate from every engine's reads; drives unification + per-task origin badges.
	const [origins, setOrigins] = useState<Record<string, Alias>>({});
	// The ~/.ssh/config boxes a task can be sent to run on (the composer's "Run on"
	// list). Connecting + cloning the repo onto one happens at task-create time.
	const [connections, setConnections] = useState<ConnectionDTO[]>([]);
	// alias → why the box didn't come up when the app connected to it by itself.
	const [connFailures, setConnFailures] = useState<Record<string, string>>({});
	// alias → the wire contract the held engine actually speaks. A box on a different
	// one is held anyway now, so this is what tells the user which box is skewed.
	const [envProtocol, setEnvProtocol] = useState<Record<string, number>>({});
	// Whether this build can upgrade a box at all. False in dev, where an update
	// would install the latest RELEASE and leave a box running main's protocol
	// still behind — a minute of work that changes nothing.
	const [canUpdateBoxes, setCanUpdateBoxes] = useState(false);
	// Which agents each connected engine actually has installed (its system:hello
	// agents), keyed by alias ("local" for this Mac). Drives per-environment agent
	// availability in the composer — you can only pick an agent the box really has.
	const [envAgents, setEnvAgents] = useState<Record<string, string[]>>({});
	// The boxes whose engine is held right now; null until first read, which counts
	// as none: a box task's panel must not mount (and resume its agent into a
	// refusal) before the app knows its box is there. A box whose projects are on
	// the board but isn't in here is served from its last-seen board
	// (main/offline.ts): its cards show, its engine can't be reached.
	const [heldAliases, setHeldAliases] = useState<Set<string> | null>(null);
	const accountsState = useMachineAccounts({ heldAliases, envProtocol });
	// The active repo's `origin` remote URL (null = local-only). A task can go remote
	// only if there's a remote to clone the project from onto the box.
	const [activeRepoRemote, setActiveRepoRemote] = useState<string | null>(null);
	const [activeSelection, setActiveSelection] = useState<ActiveProjectSelection>(() => ({
		id: null,
		pending: boundProjectId ? null : readActiveProject(),
	}));
	const activeProjectId = activeSelection.id;
	// Explicit selections clear any pending recovery target so a box reconnecting
	// later never pulls the user back away from a project they chose.
	const setActiveProjectId = useCallback(
		(id: string | null) => setActiveSelection({ id, pending: null }),
		[],
	);
	// Every project at once: the sidebar, the board, Mission Control and the
	// Loops tab list all of them. activeProjectId stays the project new work
	// goes to (the dialogs' Project pill), following the task last opened. A
	// detached window is one project, so never there.
	const [allProjects, setAllProjectsState] = useState(
		() => !boundProjectId && localStorage.getItem("ateam.allProjects") === "1",
	);
	const setAllProjects = (on: boolean) => {
		localStorage.setItem("ateam.allProjects", on ? "1" : "0");
		setAllProjectsState(on);
	};
	// Group the merged projects into one card per repo (same GitHub owner/name across
	// engines), remembering each engine's projectId — the routing key for its tasks.
	const unifiedProjects = useMemo(() => unifyProjects(projects, origins), [projects, origins]);
	// The repo card each project is in, for labels and the Project grouping.
	const cardByProject = useMemo(() => {
		const map = new Map<string, UnifiedProject>();
		for (const card of unifiedProjects) for (const m of card.members) map.set(m.projectId, card);
		return map;
	}, [unifiedProjects]);
	const activeCard = activeProjectId ? (cardByProject.get(activeProjectId) ?? null) : null;
	// Kept as a ref paired with its projectId so loadProjects only matches a
	// dropped box project's repo card when the ref corresponds to `cur`, without
	// re-subscribing IPC listeners on every project switch.
	const activeCardRef = useRef<SavedActiveProject | null>(null);
	activeCardRef.current =
		activeProjectId && activeCard
			? { projectId: activeProjectId, cardKey: activeCard.key }
			: null;
	const loadProjectsSeq = useRef(0);
	const viewKey = allProjects ? "all" : (activeCard?.key ?? "none");
	// Window-local navigation belongs to the switcher entry, including all copies of its repo.
	const [views, setViews] = useState<Record<string, ProjectView>>({});
	const { taskId: selectedTaskId, mode: panelMode, view } = views[viewKey] ?? INITIAL_VIEW;
	// Startup and an engine disappearing can enter a project without a switcher click.
	useEffect(() => {
		setViews((prev) => (prev[viewKey] ? prev : { ...prev, [viewKey]: INITIAL_VIEW }));
	}, [viewKey]);
	const changeView = (patch: Partial<ProjectView>, key = viewKey, expected?: symbol) => {
		setViews((prev) => {
			const before = prev[key] ?? INITIAL_VIEW;
			if (expected && before.pending !== expected) return prev;
			return { ...prev, [key]: { ...before, pending: undefined, ...patch } };
		});
	};
	const setPanelMode = (mode: ProjectView["mode"]) => changeView({ mode });
	const closeTask = () => changeView({ taskId: null });
	// The sidebar keeps its manual task order by engine project id or All.
	const scopeKey = allProjects ? "all" : activeProjectId;
	const [tasksByProject, setTasksByProject] = useState<Record<string, TaskDTO[]>>({});
	// Tasks the user deleted that the engine hasn't removed yet: left out of every
	// list, but still kept up to date underneath, so a delete that fails shows the
	// task again as it is now (see deleteTask).
	const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(() => new Set());
	const [selectedIssue, setSelectedIssue] = useState<GithubIssueDTO | null>(null);
	const [composerIssue, setComposerIssue] = useState<GithubIssueDTO | null>(null);
	// Files dropped on a project in the sidebar, attached to the composer it opens.
	const [composerFiles, setComposerFiles] = useState<string[]>([]);
	// The project card a file is being dragged over, so its row can light up.
	const [dropCardKey, setDropCardKey] = useState<string | null>(null);
	const [newIssueOpen, setNewIssueOpen] = useState(false);
	const [agents, setAgents] = useState<AgentDTO[]>([]);
	const needingBoxes = useBoxesNeedingYou();
	const boxesNeedYou = needingBoxes.size > 0;
	// Layout is per project: one project may run twice the terminals of another.
	// Read during render, not synced in an effect, so switching projects never
	// paints a frame of the previous project's layout (which would also flick
	// the 3x2 rail). A project never set falls back to the old app-wide choice,
	// and failing that to Auto.
	const [mcLayoutSet, setMcLayoutSet] = useState<Record<string, McChoice>>({});
	// Older versions saved grid preferences by engine project id. The switcher card
	// owns new choices; read older ones in the card's stable local-first order.
	const gridPreferenceKeys = useMemo(
		() =>
			allProjects
				? ["all"]
				: activeCard
					? [activeCard.key, ...activeCard.members.map((m) => m.projectId)]
					: [],
		[allProjects, activeCard],
	);
	const mcChoice = useMemo(() => {
		const choice = mcLayoutSet[viewKey];
		if (choice) return choice;
		for (const key of gridPreferenceKeys) {
			const saved = storedMcChoice(`ateam.mcLayout.${key}`);
			if (saved) return saved;
		}
		return storedMcLayout("ateam.mcLayout") ?? "auto";
	}, [mcLayoutSet, viewKey, gridPreferenceKeys]);
	const setMcLayout = (l: McChoice) => {
		if (!scopeKey) return;
		localStorage.setItem(`ateam.mcLayout.${viewKey}`, l);
		setMcLayoutSet((m) => ({ ...m, [viewKey]: l }));
	};
	// The count override belongs to the same project as the layout choice.
	const [mcCounts, setMcCounts] = useState<Record<string, number | null>>({});
	const countKey = `ateam.mcCount.${viewKey}`;
	const mcCount = useMemo(() => {
		if (viewKey in mcCounts) return mcCounts[viewKey];
		const saved = Number(localStorage.getItem(countKey));
		return Number.isInteger(saved) && saved >= 1 && saved <= MAX_MC_COUNT ? saved : null;
	}, [countKey, mcCounts, viewKey]);
	const [mcFitCount, setMcFitCount] = useState(1);
	const displayedCount = mcCount ?? mcFitCount;
	const nextCount = displayedCount >= MAX_MC_COUNT ? 1 : displayedCount + 1;
	const saveMcCount = (count: number | null) => {
		if (!scopeKey) return;
		if (count === null) localStorage.removeItem(countKey);
		else localStorage.setItem(countKey, String(count));
		setMcCounts((counts) => ({ ...counts, [viewKey]: count }));
	};
	// Bumped by Refresh: discard manual placement and reapply the grid's order.
	const [mcSyncSeq, setMcSyncSeq] = useState(0);
	// Which work Mission Control tiles: the tasks (the sidebar's TASKS list) or
	// the loops' own tasks (its LOOPS list), never both on one grid.
	const [mcMode, setMcModeState] = useState<"tasks" | "loops">(() =>
		localStorage.getItem("ateam.mcMode") === "loops" ? "loops" : "tasks",
	);
	const cancelPendingOpen = useCallback(() => {
		setViews((prev) => {
			const saved = prev[viewKey];
			return saved?.pending ? { ...prev, [viewKey]: { ...saved, pending: undefined } } : prev;
		});
	}, [viewKey]);
	const setMcMode = (m: "tasks" | "loops") => {
		cancelPendingOpen();
		localStorage.setItem("ateam.mcMode", m);
		setMcModeState(m);
	};
	// The Mission Control tile with the white edge: set by clicking a task in the
	// sidebar or by clicking into a tile. A sidebar click also sends a jump (seq
	// makes a repeat click on the same task a fresh request) so the grid pages to
	// that tile and focuses its terminal.
	const mcGridKey = `${viewKey}:${mcMode}`;
	const [positions, setPositions] = useState<Record<string, GridPosition>>({});
	const position = positions[mcGridKey] ?? FIRST_PAGE;
	const mcHighlightId = position.highlightId;
	const setMcHighlightId = (highlightId: string) => {
		cancelPendingOpen();
		setPositions((prev) => {
			const current = prev[mcGridKey];
			if (current?.highlightId === highlightId) return prev;
			return { ...prev, [mcGridKey]: { page: current?.page ?? 0, highlightId } };
		});
	};
	const setMcPage = useCallback(
		(update: SetStateAction<number>) => {
			setPositions((prev) => {
				const current = prev[mcGridKey] ?? FIRST_PAGE;
				const page = typeof update === "function" ? update(current.page) : update;
				return page === current.page ? prev : { ...prev, [mcGridKey]: { ...current, page } };
			});
		},
		[mcGridKey],
	);
	const [mcJump, setMcJump] = useState<{ id: string; seq: number } | null>(null);
	const [tasksCollapsed, setTasksCollapsed] = useState(false);
	const [loopsCollapsed, setLoopsCollapsed] = useState(false);
	// User-dragged max height for the sidebar's LOOPS section (null = auto 50/50
	// split with Tasks). Ignored while Tasks is collapsed so Loops fills the
	// sidebar freely.
	const [loopsMaxHeight, setLoopsMaxHeight] = useState<number | null>(readLoopsMaxHeight);
	const [loopsDragEdge, setLoopsDragEdge] = useState<"top" | "bottom" | null>(null);
	const sideSectionsRef = useRef<HTMLDivElement>(null);
	const loopsSectionRef = useRef<HTMLDivElement>(null);
	const loopsDragCleanupRef = useRef<(() => void) | null>(null);
	useEffect(() => () => loopsDragCleanupRef.current?.(), []);
	const resetLoopsMaxHeight = () => {
		loopsDragCleanupRef.current?.();
		setLoopsMaxHeight(null);
		saveLoopsMaxHeight(null);
	};
	const startLoopsResize = (e: ReactMouseEvent, edge: "top" | "bottom") => {
		// Ignore non-primary clicks and the second click of a double-click reset.
		if (e.button !== 0 || e.detail > 1) return;
		const sections = sideSectionsRef.current;
		const loopsEl = loopsSectionRef.current;
		if (!sections || !loopsEl) return;
		e.preventDefault();
		loopsDragCleanupRef.current?.();
		const startY = e.clientY;
		const startH = Math.round(loopsEl.getBoundingClientRect().height);
		const before = loopsMaxHeight;
		const dir = edge === "top" ? -1 : 1;
		let moved = false;
		let latest = startH;
		const cleanup = () => {
			window.removeEventListener("mousemove", onMove);
			window.removeEventListener("mouseup", finish);
			window.removeEventListener("blur", finish);
			window.removeEventListener("keydown", onKeyDown);
			document.body.style.cursor = "";
			document.body.style.userSelect = "";
			setLoopsDragEdge(null);
			loopsDragCleanupRef.current = null;
		};
		const finish = () => {
			cleanup();
			if (moved) saveLoopsMaxHeight(latest);
		};
		const onMove = (ev: MouseEvent) => {
			const dy = ev.clientY - startY;
			if (!moved && Math.abs(dy) < 2) return;
			if (!moved) {
				moved = true;
				setLoopsDragEdge(edge);
				document.body.style.cursor = "row-resize";
				document.body.style.userSelect = "none";
			}
			latest = clampLoopsMaxHeight(startH + dir * dy, sections.clientHeight);
			setLoopsMaxHeight(latest);
		};
		const onKeyDown = (ev: KeyboardEvent) => {
			if (ev.key !== "Escape") return;
			cleanup();
			if (moved) setLoopsMaxHeight(before);
		};
		loopsDragCleanupRef.current = cleanup;
		window.addEventListener("mousemove", onMove);
		window.addEventListener("mouseup", finish);
		window.addEventListener("blur", finish);
		window.addEventListener("keydown", onKeyDown);
	};
	const stepLoopsMaxHeight = (delta: number) => {
		const sections = sideSectionsRef.current;
		const loopsEl = loopsSectionRef.current;
		if (!sections || !loopsEl) return;
		const current =
			loopsMaxHeight === null
				? Math.round(loopsEl.getBoundingClientRect().height)
				: Math.min(loopsMaxHeight, maxLoopsMaxHeight(sections.clientHeight));
		const next = clampLoopsMaxHeight(current + delta, sections.clientHeight);
		setLoopsMaxHeight(next);
		saveLoopsMaxHeight(next);
	};
	const onLoopsResizerKeyDown = (e: React.KeyboardEvent) => {
		if (e.key === "ArrowUp") {
			e.preventDefault();
			stepLoopsMaxHeight(16);
		} else if (e.key === "ArrowDown") {
			e.preventDefault();
			stepLoopsMaxHeight(-16);
		} else if (
			e.key === "Home" ||
			e.key === "Backspace" ||
			e.key === "Delete" ||
			e.key === "Enter"
		) {
			e.preventDefault();
			resetLoopsMaxHeight();
		}
	};
	const canResizeLoops = !tasksCollapsed && !loopsCollapsed;
	const loopsCapped = canResizeLoops && loopsMaxHeight !== null;
	// The open loop dialog: `editId: null` creates, an id edits that loop. Owned
	// here, not by LoopsPanel, so the sidebar's "+" opens it over any view, the
	// way the task composer opens.
	const [loopDialog, setLoopDialog] = useState<{ editId: string | null } | null>(null);
	// Every engine's loops (merged), for the sidebar LOOPS section and the Loops
	// tab (both scoped to the selected project). Each loop owns one persistent
	// task (loop.taskId); those tasks show under LOOPS.
	const [loops, setLoops] = useState<LoopDTO[]>([]);
	// A mutation's return and the push event both carry ONE engine's loops, so
	// every refresh re-lists the union.
	const refreshLoops = useCallback(() => void window.ateam.loops.list().then(setLoops), []);
	// Collapsing the sidebar is only ever the user's call, in every view and
	// layout. Mission Control's 3x2 grid used to tuck it away for wider tiles;
	// the sidebar vanishing on its own cost more than the extra columns gave.
	const [rail, setRail] = useState(() => localStorage.getItem("ateam.sidebarRail") === "1");
	const [activityNow, setActivityNow] = useState(Date.now);
	useEffect(() => {
		if (allProjects || (view !== "board" && (rail || tasksCollapsed))) return;
		const tick = () => setActivityNow(Date.now());
		tick();
		const timer = window.setInterval(tick, 60_000);
		return () => window.clearInterval(timer);
	}, [allProjects, rail, tasksCollapsed, view]);
	const toggleRail = () => {
		setRail((r) => {
			localStorage.setItem("ateam.sidebarRail", r ? "0" : "1");
			return !r;
		});
	};
	// Draggable sidebar width. Floor is the default 240px (can't shrink below
	// what it is now); the 50%-of-window cap is enforced both here while dragging
	// and in CSS (min(var(--sidebar-w), 50%)) so it survives window resizes.
	const [sidebarWidth, setSidebarWidth] = useState(() => {
		const saved = Number(localStorage.getItem("ateam.sidebarWidth"));
		return Number.isFinite(saved) && saved >= MIN_SIDEBAR_W ? saved : MIN_SIDEBAR_W;
	});
	const startSidebarResize = (e: ReactMouseEvent) =>
		dragWidth(e, {
			from: sidebarWidth,
			dir: 1,
			min: MIN_SIDEBAR_W,
			share: 0.5,
			key: "ateam.sidebarWidth",
			set: setSidebarWidth,
		});
	// The Lead as a sidebar on the right, the mirror of this one: a full-height
	// column with a draggable width, still open after a restart. The full-width
	// Lead view hides the sidebar, so there is one copy.
	const [leadSide, setLeadSideState] = useState(
		() => localStorage.getItem("ateam.leadSide") === "1",
	);
	const setLeadSide = (on: boolean) => {
		localStorage.setItem("ateam.leadSide", on ? "1" : "0");
		setLeadSideState(on);
	};
	const [leadWidth, setLeadWidth] = useState(() => {
		const saved = Number(localStorage.getItem("ateam.leadWidth"));
		return Number.isFinite(saved) && saved >= MIN_LEAD_W ? saved : DEFAULT_LEAD_W;
	});
	const startLeadResize = (e: ReactMouseEvent) =>
		dragWidth(e, {
			from: leadWidth,
			dir: -1,
			min: MIN_LEAD_W,
			share: MAX_LEAD_SHARE,
			key: "ateam.leadWidth",
			set: setLeadWidth,
		});
	const leadShown = leadSide && view !== "lead";
	const [taskSort, setTaskSortState] = useState<TaskSortMode>(
		// Default: last updated first. The list you scan is the list you just
		// touched, so the freshest work sits at the top without a menu trip.
		() => (localStorage.getItem("ateam.taskSort") as TaskSortMode) || "updated",
	);
	const [customOrder, setCustomOrder] = useState<string[]>([]);
	// The TASKS list's grouping and filters (sidebar-view.ts), app-wide like the
	// ordering above. Only the sidebar reads it; Mission Control never does.
	const [sideView, setSideViewState] = useState<SidebarView>(() =>
		parseView(localStorage.getItem("ateam.sidebarView")),
	);
	const setSideView = (v: SidebarView) => {
		setSideViewState(v);
		localStorage.setItem("ateam.sidebarView", JSON.stringify(v));
	};
	// The LOOPS list's ordering and filters (loops-view.ts). The order reaches
	// every place loops are listed; the filters only the sidebar and rail.
	const [loopSort, setLoopSortState] = useState<LoopSortMode>(() =>
		parseLoopSort(localStorage.getItem("ateam.loopSort")),
	);
	const setLoopSort = (s: LoopSortMode) => {
		setLoopSortState(s);
		localStorage.setItem("ateam.loopSort", s);
	};
	const [loopsView, setLoopsViewState] = useState<LoopsView>(() =>
		parseLoopsView(localStorage.getItem("ateam.loopsView")),
	);
	const setLoopsView = (v: LoopsView) => {
		setLoopsViewState(v);
		localStorage.setItem("ateam.loopsView", JSON.stringify(v));
	};
	const [cleanupOpen, setCleanupOpen] = useState(false);
	const [archivedCount, setArchivedCount] = useState(0);
	// Bumped whenever a card leaves a board, which is also what an archive looks
	// like from here, so the archived count on Clean up follows the sweep.
	const [archivedTick, setArchivedTick] = useState(0);
	const [composerOpen, setComposerOpen] = useState(false);
	// A composer reopened with a task that didn't start, filled in as it was asked.
	const [composerSeed, setComposerSeed] = useState<ComposeInput | null>(null);
	// The task whose wait is being set or moved, while its dialog is open.
	const [waitDialog, setWaitDialog] = useState<TaskDTO | null>(null);
	// A Run on a box that stopped because the box's GitHub access can't see the repo:
	// which box and repo, and the task as asked, so Try again loses nothing typed.
	const [githubFix, setGithubFix] = useState<{
		alias: string;
		label: string;
		repo: string;
		input: ComposeInput;
	} | null>(null);
	// A task or loop a task's agent proposed, open in its dialog. Closing the
	// dialog keeps the proposal (the task panel's strip opens it again); only
	// creating it or Dismiss clears it.
	const [proposalOpen, setProposalOpen] = useState<{ taskId: string; id: string } | null>(null);
	// Proposals already opened by themselves, so each opens unasked only once.
	const autoOpenedProposals = useRef(new Set<string>());
	// A task or loop the Lead proposed, open in its dialog. Its card in the
	// chat opens it again; creating it or Dismiss decides it.
	const [leadProposal, setLeadProposal] = useState<
		(LeadProposalItem & { source: string | null }) | null
	>(null);
	// Free-text task filter driven by the centered search bar in the topbar.
	// Filters the sidebar list and the board by task name; the selected task
	// stays open even when it doesn't match, so searching never yanks it away.
	const [taskQuery, setTaskQuery] = useState("");
	const [error, setError] = useState<string | null>(null);
	const { pinnedIds, setPinned, mcPins, edit, clearPositions } = usePinnedTasks(mcGridKey, setError);
	const [info, setInfo] = useState<string | null>(null);
	// A task just created in the background (⌘⏎ in the composer, the default).
	// The toast is the way into it, and its sidebar row and board card pulse once
	// so you can see where it landed. Hovering the toast holds it open.
	const [started, setStarted] = useState<{ taskId: string; text: string } | null>(null);
	const [startedHeld, setStartedHeld] = useState(false);
	const [macPermission, setMacPermission] = useState<MacPermissionNotice | null>(null);
	const [macPermissionHeld, setMacPermissionHeld] = useState(false);
	const [pulseId, setPulseId] = useState<string | null>(null);
	const announceStarted = (taskId: string, text: string) => {
		setStartedHeld(false);
		setStarted({ taskId, text });
	};
	useEffect(() => {
		if (!started || startedHeld) return;
		const timer = setTimeout(() => setStarted(null), 6000);
		return () => clearTimeout(timer);
	}, [started, startedHeld]);
	const macPermissionVisible = Boolean(macPermission && !error && !info);
	useEffect(
		() =>
			window.ateamHost.onMacPermissionPrompt?.((notice) => {
				setMacPermission(notice);
			}),
		[],
	);
	useEffect(() => {
		if (!macPermissionVisible) setMacPermissionHeld(false);
	}, [macPermissionVisible]);
	useEffect(() => {
		if (!macPermission || macPermissionHeld) return;
		const timer = setTimeout(() => setMacPermission(null), 30_000);
		return () => clearTimeout(timer);
	}, [macPermission, macPermissionHeld]);
	useEffect(() => {
		if (!pulseId) return;
		const timer = setTimeout(() => setPulseId(null), 1700);
		return () => clearTimeout(timer);
	}, [pulseId]);
	// The terminal you were last typing in. The composer opens from a button, and
	// clicking it moves focus onto the button, so the composer can't tell where you
	// were; a background create hands focus back here so you keep typing.
	const lastTerminalRef = useRef<HTMLElement | null>(null);
	useEffect(() => {
		const onFocusIn = (e: FocusEvent) => {
			const el = e.target;
			if (el instanceof HTMLElement && el.classList.contains("xterm-helper-textarea"))
				lastTerminalRef.current = el;
		};
		window.addEventListener("focusin", onFocusIn);
		return () => window.removeEventListener("focusin", onFocusIn);
	}, []);
	// Which of a task's live sessions is showing in its panel — the active tab.
	// The sessions themselves live in the PTY daemon; this is only the choice of
	// which one to look at, and goes null when a task has none left.
	const [termByTask, setTermByTask] = useState<Record<string, string | null>>({});
	// The same choice for each Mission Control tile (see TileTab). Held here and
	// not in the grid, because the grid is remounted per project and per
	// Tasks/Loops mode: kept there, going to another project and back forgot the
	// tab you had clicked, and the tile fell to whichever agent spoke last.
	const [mcShownByTask, setMcShownByTask] = useState<Record<string, TileTab>>({});
	const { ui: promptUi, ask, confirm } = usePrompt();

	const run = useCallback(async (fn: () => Promise<void>) => {
		try {
			await fn();
		} catch (e) {
			// Electron wraps a main-process error in "Error invoking remote method
			// '<channel>': Error: …"; the channel name means nothing to the user.
			const msg = (e instanceof Error ? e.message : String(e)).replace(
				/^Error invoking remote method '[^']+': (Error: )?/,
				"",
			);
			// The engine refusing to launch into a task mid-delete: expected when
			// the delete's own kill makes the open panel auto-resume its agent.
			if (msg.includes(TASK_REMOVING_ERROR)) return;
			setError(msg);
		}
	}, []);

	const loadTasks = useCallback(async (projectId: string) => {
		const list = await window.ateam.tasks.list(projectId);
		setTasksByProject((prev) => ({ ...prev, [projectId]: list }));
	}, []);

	const loadProjects = useCallback(async () => {
		const seq = ++loadProjectsSeq.current;
		// projects.list() merges every connected engine's projects (main/aggregate.ts);
		// origins() then reports which engine owns each, learned during that same read.
		const list = await window.ateam.projects.list();
		const scoped = boundProjectId ? list.filter((p) => p.id === boundProjectId) : list;
		const nextOrigins = await window.ateamHost.origins();
		// Discard stale reloads (e.g. an earlier read that hung 10s on a dying box)
		// so they never overwrite a newer snapshot-backed list and drop activeProjectId.
		if (seq !== loadProjectsSeq.current) return;
		setProjects(scoped);
		setOrigins(nextOrigins);
		setActiveSelection((cur) =>
			resolveActiveProject({
				boundProjectId,
				current: cur,
				currentCardKey:
					activeCardRef.current?.projectId === cur.id ? activeCardRef.current.cardKey : null,
				projects: scoped,
				origins: nextOrigins,
				projectOrder: projectOrderRef.current,
			}),
		);
		// With the active project, in one render: loaded and no active project
		// then means no project at all.
		setProjectsLoaded(true);
		// Drop task buckets for projects that vanished (e.g. a disconnected box).
		setTasksByProject((prev) => {
			const live = new Set(scoped.map((p) => p.id));
			const next: Record<string, TaskDTO[]> = {};
			for (const [pid, tks] of Object.entries(prev)) if (live.has(pid)) next[pid] = tks;
			return next;
		});
	}, [boundProjectId]);

	useEffect(() => {
		void loadProjects();
		void window.ateam.agents.list().then(setAgents);
		// Loops for the sidebar section and the Loops tab. Always re-list on the
		// push event — the event payload carries ONE engine's loops, the UI wants
		// the union.
		refreshLoops();
		const offLoops = window.ateam.loops.onUpdated(refreshLoops);
		// Upsert: replace a known task, or add one created in another window (so a
		// project open in two windows stays consistent). Only for projects this
		// window tracks — a detached window ignores other projects' tasks.
		const offUpdated = window.ateam.events.onTaskUpdated((updated) => {
			setTasksByProject((prev) => {
				const list = prev[updated.projectId];
				if (!list) return prev;
				const nextList = list.some((t) => t.id === updated.id)
					? list.map((t) => (t.id === updated.id ? updated : t))
					: [...list, updated];
				return { ...prev, [updated.projectId]: nextList };
			});
		});
		// Removal (delete/cleanup) from any window — drop the card everywhere and
		// clear the selection if it was pointing at the now-gone task.
		const offRemoved = window.ateam.events.onTaskRemoved((taskId) => {
			setArchivedTick((n) => n + 1);
			const drop = (prev: Record<string, TaskDTO[]>) => {
				const next: Record<string, TaskDTO[]> = {};
				for (const [pid, list] of Object.entries(prev)) {
					next[pid] = list.filter((t) => t.id !== taskId);
				}
				return next;
			};
			setTasksByProject(drop);
			// The archived list too: it re-lists on the tick above, but a deleted
			// archived row would show again until that answer arrives.
			setArchivedByProject(drop);
			setDeletingIds((s) => {
				if (!s.has(taskId)) return s;
				const next = new Set(s);
				next.delete(taskId);
				return next;
			});
			setViews((prev) => {
				const next = { ...prev };
				for (const [key, saved] of Object.entries(prev)) {
					if (saved.taskId === taskId) next[key] = { ...saved, taskId: null };
				}
				return next;
			});
		});
		return () => {
			offLoops();
			offUpdated();
			offRemoved();
		};
	}, [loadProjects, refreshLoops]);

	// Load the selected project's tasks whenever it changes.
	useEffect(() => {
		if (activeProjectId) void loadTasks(activeProjectId);
	}, [activeProjectId, loadTasks]);

	// Engines are held concurrently now: connecting a box or dropping one doesn't
	// swap the world, it changes which engines' projects are in the union. Reconcile
	// additively — reload the merged projects/origins/agents WITHOUT wiping the
	// current selection (loadProjects keeps the active project if it still exists and
	// prunes tasks for any engine that vanished).
	useEffect(() => {
		return window.ateamHost.onConnectionsChanged(() => {
			void loadProjects();
			void window.ateam.agents.list().then(setAgents);
			refreshLoops();
		});
	}, [loadProjects, refreshLoops]);

	// The ~/.ssh/config box list for the composer's "Run on" picker + each connected
	// engine's installed agents, kept fresh as boxes connect/disconnect.
	useEffect(() => {
		const load = () => {
			void window.ateamHost.list().then(setConnections);
			void window.ateamHost.failures().then(setConnFailures);
			void window.ateamHost.canUpdateBoxes().then(setCanUpdateBoxes);
			void window.ateamHost.connected().then((list) => {
				const map: Record<string, string[]> = {};
				const wire: Record<string, number> = {};
				for (const s of list) {
					map[s.alias ?? "local"] = s.info.agents;
					wire[s.alias ?? "local"] = s.info.protocolVersion;
				}
				setEnvAgents(map);
				setEnvProtocol(wire);
				setHeldAliases(new Set(list.flatMap((s) => (s.alias ? [s.alias] : []))));
			});
		};
		load();
		return window.ateamHost.onConnectionsChanged(load);
	}, []);

	// The steps of waking and reaching each box a provider puts to sleep, while a
	// connect the user asked for runs (empty once it is over).
	const [connectSteps, setConnectSteps] = useState<Record<string, ConnectStep[]>>({});
	useEffect(
		() =>
			window.ateamHost.onConnectProgress(({ alias, steps }) =>
				setConnectSteps((cur) => ({ ...cur, [alias]: steps })),
			),
		[],
	);
	// The box a task is being set up on, so the toast can show its steps.
	const [provisioning, setProvisioning] = useState<string | null>(null);

	// Load every project's tasks, not only the selected one's, so the Lead chat
	// can name and open any of them; evtTaskUpdated keeps them fresh after.
	useEffect(() => {
		for (const p of projects) void loadTasks(p.id);
	}, [projects, loadTasks]);

	// A detached window takes its pinned project's name as the OS window title, so
	// the windows are tellable apart across desktops/Spaces.
	useEffect(() => {
		if (!boundProjectId) return;
		const p = projects.find((x) => x.id === boundProjectId);
		if (p) document.title = p.name;
	}, [boundProjectId, projects]);

	// The project a detached window is pinned to (for its static header).
	const boundProject = boundProjectId
		? (projects.find((p) => p.id === boundProjectId) ?? null)
		: null;

	const recheckAgents = useCallback(() => void window.ateam.agents.list().then(setAgents), []);
	// The switcher lists them most recently switched to first (project-order.ts).
	// `switchedTo` holds a switch until its card is on the board: a project just
	// added arrives a render after it is selected.
	const [projectOrder, setProjectOrder] = useState(readProjectOrder);
	const projectOrderRef = useRef(projectOrder);
	projectOrderRef.current = projectOrder;
	useEffect(() => {
		if (!projectsLoaded || boundProjectId || activeSelection.pending) return;
		if (!activeProjectId) saveActiveProject(null);
		else if (activeCard) saveActiveProject({ projectId: activeProjectId, cardKey: activeCard.key });
	}, [projectsLoaded, boundProjectId, activeSelection.pending, activeProjectId, activeCard]);
	const [switchedTo, setSwitchedTo] = useState<string | null>(null);
	const switcherCards = useMemo(
		() => orderProjects(unifiedProjects, projectOrder),
		[unifiedProjects, projectOrder],
	);
	useEffect(() => {
		if (!switchedTo) return;
		const card = unifiedProjects.find((c) => c.members.some((m) => m.projectId === switchedTo));
		if (!card) return;
		setSwitchedTo(null);
		const next = bumpProject(
			projectOrder,
			unifiedProjects.map((c) => c.key),
			card.key,
		);
		if (next === projectOrder) return;
		setProjectOrder(next);
		saveProjectOrder(next);
	}, [switchedTo, unifiedProjects, projectOrder]);
	const activeMembers = activeCard?.members ?? [];
	// Under All the board shows tasks only: an issue backlog is one repo's.
	const issueRepository =
		!allProjects && activeCard?.githubOwner && activeCard.githubName
			? `${activeCard.githubOwner}/${activeCard.githubName}`.toLowerCase()
			: null;
	// The engines' copies of every repo on the board, under All, else of the
	// active one: whose tasks, loops and sessions the lists show.
	const scopeMembers = useMemo(
		() => (allProjects ? unifiedProjects.flatMap((c) => c.members) : activeMembers),
		[allProjects, unifiedProjects, activeMembers],
	);
	const issueSync = useGithubIssues(view === "board" ? issueRepository : null);
	// Session search runs on each engine that holds this repo: the transcripts
	// live on the machine that ran the agent, so a box searches its own disk.
	const searchProjectIds = useMemo(
		() =>
			scopeMembers.length > 0
				? scopeMembers.map((m) => m.projectId)
				: activeProjectId
					? [activeProjectId]
					: [],
		[scopeMembers, activeProjectId],
	);
	// Which engine a task runs on = the engine that owns its project (tasks never
	// migrate between engines, so origin is intrinsic to the projectId).
	const originOf = useCallback((projectId: string): Alias => origins[projectId] ?? null, [origins]);
	// What a machine is called, the same everywhere (box-name.ts).
	const boxNameOf = useCallback((alias: Alias) => boxName(alias, connections), [connections]);
	// Where the main Lead chat lives, and what a box's Lead can reach (its own tasks).
	const leadHome = useLeadHome();
	const callHome = leadHome.role?.active === null ? undefined : leadHome.box;
	const previousCallHome = useRef(callHome);
	useEffect(() => {
		if (previousCallHome.current !== callHome && leadCall.state !== "off")
			leadCall.hangUp("The active Lead changed, so the call ended.");
		previousCallHome.current = callHome;
	}, [callHome]);
	const onLeadBox = useCallback(
		(t: TaskDTO) => leadHome.box !== null && originOf(t.projectId) === leadHome.box,
		[leadHome.box, originOf],
	);
	// The box a task is on when that box isn't held (its card is from the box's
	// last-seen board), else null.
	const offlineAliasOf = useCallback(
		(task: TaskDTO): string | null => {
			const alias = originOf(task.projectId);
			return alias && !heldAliases?.has(alias) ? alias : null;
		},
		[originOf, heldAliases],
	);
	// The box being woken because a task on it was opened. A ref guards against a
	// second wake while one runs; the state drives the panel.
	const [wakingAlias, setWakingAlias] = useState<string | null>(null);
	const wakingRef = useRef<string | null>(null);
	// Opening a task on a box that isn't held is the user asking for that box, the
	// same intent as starting a task on it, so it is woken the same way. Only an
	// open does this: a selection restored on launch must never wake a box.
	// True once this call brought the box up; false when it failed, or when
	// another wake of the same box is still under way.
	const wakeBox = useCallback(async (alias: string): Promise<boolean> => {
		if (wakingRef.current === alias) return false;
		wakingRef.current = alias;
		setWakingAlias(alias);
		try {
			await window.ateamHost.connect(alias, { wake: true });
			return true;
		} catch (e) {
			setError(
				`Couldn't reach ${boxNameOf(alias)}: ${e instanceof Error ? e.message : String(e)}`,
			);
			return false;
		} finally {
			wakingRef.current = null;
			setWakingAlias(null);
		}
	}, [boxNameOf]);
	const wakeIfOffline = (task: TaskDTO | undefined) => {
		const alias = task ? offlineAliasOf(task) : null;
		if (alias) void wakeBox(alias);
	};

	// "Run on" options for a new task: this Mac (if the repo is here) + every
	// ~/.ssh/config box. A box clones the project from its git remote, so boxes are
	// disabled for a repo with no remote (nothing to clone).
	const activeRepoProjectId =
		activeCard?.members.find((m) => m.alias === null)?.projectId ??
		activeCard?.members[0]?.projectId ??
		null;
	// Fetch the active repo's remote from its owning engine whenever the card changes.
	// Cleared first: the composer's Project pill can change the card while it is
	// open, and a box set up in that gap must not clone the last repo's remote.
	useEffect(() => {
		setActiveRepoRemote(null);
		if (!activeRepoProjectId) return;
		let cancelled = false;
		void window.ateam.projects.remoteUrl(activeRepoProjectId).then((url) => {
			if (!cancelled) setActiveRepoRemote(url);
		});
		return () => {
			cancelled = true;
		};
	}, [activeRepoProjectId]);
	// Remove a box from the "Run on" list. The main process disconnects it if held
	// and forgets the saved record (an ssh_config alias is flagged hidden — the
	// config file itself is never touched); the connections-changed broadcast then
	// refreshes the list here. Setting the box up again brings it back.
	const forgetBox = useCallback(async (alias: string) => {
		await window.ateamHost.forget(alias);
	}, []);
	// Install a coding agent's CLI on whichever machine the chosen environment is:
	// this Mac or a box, one path for both. Routed by that engine's projectId —
	// the same key that lands a task there (unify.ts) — because the engine doing
	// the installing IS the machine that has to end up with the binary.
	const installAgentOn = useCallback(
		async (alias: Alias, agentId: string) => {
			const member = activeMembers.find((m) => m.alias === alias);
			if (!member) throw new Error("Pick an environment that has this repo first.");
			const res = await window.ateam.agents.install({ projectId: member.projectId, agentId });
			// Take the engine's own verdict rather than waiting for the next
			// handshake: it just re-resolved its PATH, so this is the freshest
			// answer anyone has, and it's what un-greys the row.
			if (res.available) {
				const key = alias ?? "local";
				setEnvAgents((prev) => ({
					...prev,
					[key]: [...new Set([...(prev[key] ?? []), agentId])],
				}));
				if (alias === null) void window.ateam.agents.list().then(setAgents);
			}
			return res;
		},
		[activeMembers],
	);
	const canRemote = activeRepoRemote !== null;
	const hasLocalMember = activeMembers.some((m) => m.alias === null);
	const composerEnvs = useMemo(() => {
		// A box is runnable if it ALREADY has this repo (a member — no clone needed) or
		// the repo has a remote we could clone onto it.
		const memberAliases = new Set(activeMembers.map((m) => m.alias));
		return [
			{ alias: null as Alias, label: "Local", disabled: !hasLocalMember },
			...connections.map((c) => ({
				alias: c.alias,
				// A box a provider wakes goes by its machine name there, as on the phone;
				// its address moves to the row's subtitle.
				label: boxNameOf(c.alias),
				disabled: !memberAliases.has(c.alias) && !canRemote,
				transport: c.transport,
				// `known` is only set by a successful connect, so a config alias we've
				// never reached is one the engine has probably never been installed on.
				needsSetup: !c.known,
				asleep: c.asleep,
				wake: c.wake ?? null,
				sleeps: c.sleeps ?? null,
				// Set only for a connect the app made on its own, where there was no
				// caller to show the error to — an upgrade that failed reads as an
				// ordinary offline box without it.
				error: connFailures[c.alias],
				// Held, but not on this app's wire contract. Only for a box we actually
				// hold: an unreachable one has no version to report, and saying nothing
				// is better than guessing from the last one we saw.
				skew:
					envProtocol[c.alias] !== undefined && envProtocol[c.alias] !== PROTOCOL_VERSION
						? envProtocol[c.alias]
						: undefined,
				// Can THIS app update THIS box: a dev build can't update any box, and no
				// build can update one reachable only over its Tailscale endpoint.
				updatable: canUpdateBoxes && c.transport !== "ws",
				needsYou: needingBoxes.has(c.alias),
			})),
		];
	}, [
		needingBoxes,
		connections,
		boxNameOf,
		canRemote,
		hasLocalMember,
		activeMembers,
		connFailures,
		envProtocol,
		canUpdateBoxes,
	]);

	// Every loaded task, for the Lead chat to name and open the ones it touches.
	// A task being deleted is already gone from all of these.
	const shown = useCallback(
		(list: TaskDTO[]) => (deletingIds.size ? list.filter((t) => !deletingIds.has(t.id)) : list),
		[deletingIds],
	);
	const allTasks = useMemo(
		() =>
			Object.values(tasksByProject)
				.flat()
				.filter((t) => !deletingIds.has(t.id)),
		[tasksByProject, deletingIds],
	);

	// Get started takes the board's place with no project at all, and on a new
	// install until its first task (get-started.ts). The Lead's place too: the
	// app opens on the Lead, so a first launch lands on it, and adding a project
	// from it must not swap the list for the chat halfway through. A detached
	// window is one project, so never there.
	const [getStarted, setGetStarted] = useState<GetStartedState>(readGetStarted);
	const startBoard = {
		projectsLoaded,
		bound: boundProjectId !== null,
		projectCount: unifiedProjects.length,
		taskCount: allTasks.length,
	};
	const getStartedNow = nextGetStarted(getStarted, startBoard);
	const showGetStarted = showsGetStarted(getStartedNow, startBoard);
	useEffect(() => {
		if (getStartedNow === getStarted) return;
		setGetStarted(getStartedNow);
		saveGetStarted(getStartedNow);
	}, [getStartedNow, getStarted]);

	// The active card's board unions tasks from every engine that has the repo;
	// under All, every card's.
	const { sessions: browserSessions } = useMacBrowserSessions();
	const scopedTasks = useMemo(
		() =>
			shown(
				allProjects || activeCard
					? scopeMembers.flatMap((m) => tasksByProject[m.projectId] ?? [])
					: activeProjectId
						? (tasksByProject[activeProjectId] ?? [])
						: [],
			),
		[allProjects, activeCard, scopeMembers, tasksByProject, activeProjectId, shown],
	);
	const withBrowserRequest = useCallback(
		(task: TaskDTO): TaskDTO => {
			const request = browserSessions.find(
				(s) => s.state === "pending" && s.taskId === task.id && s.box === originOf(task.projectId),
			);
			return request
				? {
						...task,
						column: "needs_attention",
						triage: { ...task.triage, reason: "Asks to use Chrome on this Mac" },
					}
				: task;
		},
		[browserSessions, originOf],
	);
	const activeTasks = useMemo(
		() => scopedTasks.map(withBrowserRequest),
		[scopedTasks, withBrowserRequest],
	);
	// Archived tasks of the project Clean up opens on, which is where they are
	// shown and brought back.
	// biome-ignore lint/correctness/useExhaustiveDependencies: archivedTick is the trigger, not a value the body reads: it re-counts after a card leaves the board.
	useEffect(() => {
		if (!activeProjectId || allProjects) return setArchivedCount(0);
		let stale = false;
		// An engine older than v18 has no archive: it rejects, and counts as none.
		void window.ateam.tasks
			.listArchived(activeProjectId)
			.catch(() => [])
			.then((list) => {
				if (!stale) setArchivedCount(list.length);
			});
		return () => {
			stale = true;
		};
	}, [activeProjectId, allProjects, archivedTick]);
	// With the Archived filter on, the sidebar lists the project's archived tasks
	// too, from every machine it is on, re-listed whenever a card leaves a board
	// (an archive is a removal). Each machine fills in on its own, so one that
	// never answers (asleep, older than v18) only leaves its own out.
	const [archivedByProject, setArchivedByProject] = useState<Record<string, TaskDTO[]>>({});
	// biome-ignore lint/correctness/useExhaustiveDependencies: archivedTick is the trigger, as above.
	useEffect(() => {
		if (!sideView.showArchived) return;
		let stale = false;
		for (const id of searchProjectIds) {
			void window.ateam.tasks
				.listArchived(id)
				.catch(() => [])
				.then((list) => {
					if (!stale) setArchivedByProject((m) => ({ ...m, [id]: list }));
				});
		}
		return () => {
			stale = true;
		};
	}, [sideView.showArchived, searchProjectIds, archivedTick]);
	// A task brought back is on the board again, and that copy wins.
	const archivedShown = useMemo(() => {
		if (!sideView.showArchived) return [];
		const live = new Set(activeTasks.map((t) => t.id));
		return searchProjectIds
			.flatMap((id) => archivedByProject[id] ?? [])
			.filter((t) => !live.has(t.id) && !deletingIds.has(t.id));
	}, [sideView.showArchived, searchProjectIds, archivedByProject, activeTasks, deletingIds]);
	const linkedIssues = new Set(
		activeTasks.flatMap((task) => (task.issueUrl ? [task.issueUrl.toLowerCase()] : [])),
	);
	const backlogIssues = issueSync.issues.filter(
		(issue) => !linkedIssues.has(issue.url.toLowerCase()),
	);
	const visibleIssue =
		!selectedTaskId && selectedIssue
			? (backlogIssues.find((issue) => issue.url === selectedIssue.url) ?? null)
			: null;
	// An archived row opens once it is brought back; until the board's copy of it
	// arrives, the archived one stands in.
	const selectedTask =
		activeTasks.find((t) => t.id === selectedTaskId) ??
		archivedShown.find((t) => t.id === selectedTaskId) ??
		null;
	// Its box isn't held, so it has no terminal or worktree to show: the panel says
	// so and wakes it instead of mounting a TaskPanel whose every call is refused.
	const selectedOffline = selectedTask ? offlineAliasOf(selectedTask) : null;
	// Mission Control's grid is on screen (not covered by a full-width task).
	// There the sidebar lights the highlighted tile's task instead of the
	// selection, since a click there highlights rather than opens.
	const mcGridShown = view === "mission" && !(selectedTask && panelMode === "full");
	const sidebarSelectedId = mcGridShown ? mcHighlightId : selectedTaskId;
	// The task whose panel is on screen, the one whose agent's proposals may
	// open by themselves (proposal-open.ts has the rule and its tests).
	const panelTask =
		selectedTask && panelOnScreen(view, panelMode, selectedOffline !== null) ? selectedTask : null;
	const dialogOpen =
		proposalOpen !== null ||
		leadProposal !== null ||
		composerOpen ||
		loopDialog !== null ||
		cleanupOpen ||
		newIssueOpen ||
		promptUi != null;
	// Declared before the effect below so it runs first in a commit: while one of
	// a task's proposals is open, its others count as shown, so none of them
	// takes the dialog's place the moment it closes (shownWhileOpen).
	useEffect(() => {
		if (!proposalOpen) return;
		const task = activeTasks.find((t) => t.id === proposalOpen.taskId);
		for (const id of shownWhileOpen(task)) autoOpenedProposals.current.add(id);
	}, [proposalOpen, activeTasks]);
	// The dialog creates in the active project, and a proposal belongs to its
	// task's. Under All they can differ (a task opened, then another project
	// picked in New task's Project pill), so the active project follows it.
	useEffect(() => {
		const task = proposalOpen && activeTasks.find((t) => t.id === proposalOpen.taskId);
		if (task && !activeCard?.members.some((m) => m.projectId === task.projectId))
			setActiveProjectId(task.projectId);
	}, [proposalOpen, activeTasks, activeCard]);
	useEffect(() => {
		const id = proposalToOpen(panelTask, autoOpenedProposals.current, dialogOpen);
		if (!id || !panelTask) return;
		autoOpenedProposals.current.add(id);
		setProposalOpen({ taskId: panelTask.id, id });
	}, [panelTask, dialogOpen]);
	const openTaskProposal = (() => {
		if (!proposalOpen) return null;
		const task = activeTasks.find((t) => t.id === proposalOpen.taskId);
		const proposal = task?.proposals?.find((p) => p.id === proposalOpen.id);
		return task && proposal ? { task, proposal } : null;
	})();
	// Created or dismissed from another window, or the task left the board.
	useEffect(() => {
		if (proposalOpen && !openTaskProposal) setProposalOpen(null);
	}, [proposalOpen, openTaskProposal]);
	// What the user did with it goes along: the engine tells the proposing agent
	// at its next turn (proposals.ts), so it never proposes a created one again.
	const clearProposal = (
		taskId: string,
		proposalId: string,
		outcome: "created" | "dismissed",
		created?: { id?: string; name: string },
	) =>
		run(async () => {
			await window.ateam.tasks.clearProposal({
				taskId,
				proposalId,
				outcome,
				...(created ? { created } : {}),
			});
		});
	const decideLeadProposal = (
		item: LeadProposalItem & { source: string | null },
		outcome: "created" | "dismissed",
		taskId?: string,
	) =>
		run(async () => {
			await window.ateamLead.proposal(item.id, outcome, taskId, item.source);
		});
	// The Lead's proposal, in the New task or New loop dialog. Arriving while
	// another dialog is up (`auto`), it waits as its card in the chat.
	const openLeadProposal = (item: LeadProposalItem, auto: boolean) => {
		if (auto && dialogOpen) return;
		if (!projects.some((p) => p.id === item.projectId)) {
			if (!auto) setError(`${item.projectName} isn't on your board any more.`);
			return;
		}
		// The dialog creates in the active project (its machines, its remote) and
		// the new card lands on its board, so the proposal's project becomes the
		// active one. The view stays: the full-width Lead, or the sidebar beside it.
		if (!activeCard?.members.some((m) => m.projectId === item.projectId)) {
			if (allProjects) setActiveProjectId(item.projectId);
			else selectProject(item.projectId, view);
		}
		setLeadProposal({ ...item, source: leadHome.box });
	};
	// The Auto button. The grid fits itself (see MissionControl).
	const chooseAutoLayout = () => {
		if (mcGridShown && mcChoice === "auto" && mcCount != null) saveMcCount(null);
		setMcLayout("auto");
		goToView("mission");
	};
	// Loops of the active repo card (whichever engine holds them), or of every
	// card under All, and the task each one owns. Loop-owned tasks show under
	// LOOPS, not again under TASKS (they stay on the board: it's the status surface).
	const activeLoops = useMemo(() => {
		const memberIds = new Set(scopeMembers.map((m) => m.projectId));
		return loops.filter((l) => l.projectId != null && memberIds.has(l.projectId));
	}, [loops, scopeMembers]);
	// The loop an edit dialog targets. If it leaves scope (deleted elsewhere, or
	// the project switched) the dialog closes rather than edit a loop that's gone.
	const editingLoop = loopDialog?.editId
		? (activeLoops.find((l) => l.id === loopDialog.editId) ?? null)
		: null;
	useEffect(() => {
		if (loopDialog?.editId && !editingLoop) setLoopDialog(null);
	}, [loopDialog, editingLoop]);
	// A loop's own task, by id: what its status and "last updated" read from.
	const loopTaskById = useMemo(() => new Map(activeTasks.map((t) => [t.id, t])), [activeTasks]);
	const loopTaskOf = useCallback(
		(l: LoopDTO) => (l.taskId ? (loopTaskById.get(l.taskId) ?? null) : null),
		[loopTaskById],
	);
	// Every place loops are listed (sidebar, rail, Loops tab, Mission Control's
	// Loops mode): the order from the LOOPS view menu, paused loops last.
	const sortedLoops = useMemo(
		() => sortLoops(activeLoops, loopTaskOf, loopSort),
		[activeLoops, loopTaskOf, loopSort],
	);
	// What the filters let through, for the sidebar and rail. The Loops tab lists
	// every loop, like the Board does every task.
	const shownLoops = useMemo(
		() =>
			sortedLoops.filter((l) =>
				passesLoopFilters(l, loopTaskOf(l), loopsView, originOf(l.projectId ?? "")),
			),
		[sortedLoops, loopTaskOf, loopsView, originOf],
	);
	const loopMachines = useMemo(
		() =>
			[...new Set(activeLoops.map((l) => originOf(l.projectId ?? "")))].sort((a, b) =>
				a === null ? -1 : b === null ? 1 : a.localeCompare(b),
			),
		[activeLoops, originOf],
	);
	const loopTaskIds = useMemo(() => {
		const ids = new Set<string>();
		for (const l of loops) if (l.taskId) ids.add(l.taskId);
		return ids;
	}, [loops]);
	const pinAction = (id: string): MenuItem => {
		const pinned = pinnedIds.has(id);
		return {
			label: pinned ? "Unpin task" : "Pin task",
			icon: pinned ? PinOff : Pin,
			onClick: () => setPinned(id, !pinned),
		};
	};
	const selectedPinAction =
		selectedTask && !loopTaskIds.has(selectedTask.id) ? pinAction(selectedTask.id) : undefined;
	// Sidebar list shows all non-loop tasks, including merged/done ones, and the
	// archived ones while the Archived filter is on.
	const sidebarTasks = useMemo(
		() => [...activeTasks, ...archivedShown].filter((t) => !loopTaskIds.has(t.id)),
		[activeTasks, archivedShown, loopTaskIds],
	);

	// Sidebar ordering: by status (Review → Needs You → In Progress → Backlog),
	// most-recently-updated first, or a hand-dragged custom order.
	const setTaskSort = (mode: TaskSortMode) => {
		setTaskSortState(mode);
		localStorage.setItem("ateam.taskSort", mode);
	};
	useEffect(() => {
		if (!scopeKey) return;
		try {
			setCustomOrder(
				JSON.parse(localStorage.getItem(`ateam.taskOrder.${scopeKey}`) ?? "[]") as string[],
			);
		} catch {
			setCustomOrder([]);
		}
	}, [scopeKey]);
	const reorderTasks = (ids: string[]) => {
		setCustomOrder(ids);
		if (scopeKey) localStorage.setItem(`ateam.taskOrder.${scopeKey}`, JSON.stringify(ids));
	};
	const orderedSidebarTasks = useMemo(() => {
		const list = [...sidebarTasks];
		if (taskSort === "next") {
			list.sort(byWhatsNext);
		} else if (taskSort === "status") {
			list.sort((a, b) => STATUS_RANK[a.column] - STATUS_RANK[b.column]);
		} else if (taskSort === "updated") {
			list.sort(byLatestActivity);
		} else {
			const rank = new Map(customOrder.map((id, i) => [id, i]));
			list.sort(
				(a, b) =>
					(rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER),
			);
		}
		return list;
	}, [sidebarTasks, taskSort, customOrder]);
	// The view menu's filters and grouping, applied on top of the ordering, so
	// the order holds inside each group.
	const machineOf = useCallback((t: TaskDTO) => originOf(t.projectId), [originOf]);
	const projectOf = useCallback(
		(t: TaskDTO) => {
			const card = cardByProject.get(t.projectId);
			return card ? { key: card.key, name: card.name } : { key: t.projectId, name: "…" };
		},
		[cardByProject],
	);
	// The view the list is drawn with: All keeps a grouping of its own.
	const listView = useMemo(() => scopedView(sideView, allProjects), [sideView, allProjects]);
	// A wait comes due by the clock even when its engine cannot say so (a box
	// asleep), so look again at the next due moment: the row turns amber and
	// rises into To check on time. Each tick arms the next, and coming back to
	// the window looks again, since a timer set before the Mac slept runs late.
	const [waitTick, setWaitTick] = useState(Date.now);
	const nextDue = useMemo(() => nextWaitDue(sidebarTasks, waitTick), [sidebarTasks, waitTick]);
	useEffect(() => {
		if (nextDue == null) return;
		const look = () => setWaitTick(Date.now());
		// Focus only redraws once the wait is due: switching windows is constant.
		const lookIfDue = () => Date.now() >= nextDue && look();
		const timer = window.setTimeout(look, waitRecheckDelay(nextDue, waitTick, Date.now()));
		window.addEventListener("focus", lookIfDue);
		return () => {
			window.clearTimeout(timer);
			window.removeEventListener("focus", lookIfDue);
		};
	}, [nextDue, waitTick]);
	const sidebarGroups = useMemo(
		() =>
			groupTasks(
				orderedSidebarTasks.filter((t) => passesFilters(t, listView, machineOf)),
				listView.grouping,
				{
					machineOf,
					machineLabel: boxNameOf,
					projectOf,
					statusLabel: (c) => COLUMNS.find((col) => col.key === c)?.label ?? c,
					now: Math.max(Date.now(), waitTick),
				},
				pinnedIds,
			),
		[orderedSidebarTasks, listView, machineOf, boxNameOf, projectOf, pinnedIds, waitTick],
	);
	const sidebarOrderIds = useMemo(
		() => sidebarTileOrder(sidebarGroups, orderedSidebarTasks),
		[sidebarGroups, orderedSidebarTasks],
	);
	// Mission Control's own tile order, per project, independent of the
	// sidebar's. Fixed layouts hold still; Auto follows the sidebar.
	// It records the tiles as Mission Control last laid them out; the first
	// visit seeds it from the sidebar, new tiles join the end, a tile drag swaps two, and only
	// Sync re-applies the sidebar's order. Read during render (like mcLayout) so
	// a project switch mounts Mission Control with that project's order, not a
	// frame of the last one's.
	const [mcOrderSet, setMcOrderSet] = useState<Record<string, string[]>>({});
	const mcOrder = useMemo(() => {
		const savedOrder = mcOrderSet[viewKey];
		if (savedOrder) return savedOrder;
		for (const key of gridPreferenceKeys) {
			const saved = localStorage.getItem(`ateam.mcOrder.${key}`);
			if (!saved) continue;
			try {
				const ids: unknown = JSON.parse(saved);
				if (Array.isArray(ids) && ids.every((id) => typeof id === "string")) return ids as string[];
			} catch {
				// An invalid preference can still fall back to a member's saved order.
			}
		}
		return [];
	}, [mcOrderSet, viewKey, gridPreferenceKeys]);
	// Loops mode follows the sidebar's LOOPS list the way Tasks mode follows TASKS.
	const loopOrderIds = useMemo(
		() => sortedLoops.flatMap((l) => (l.taskId ? [l.taskId] : [])),
		[sortedLoops],
	);
	const missionTasks = useMemo(
		() => scopedTasks.filter((t) => loopTaskIds.has(t.id) === (mcMode === "loops")),
		[scopedTasks, loopTaskIds, mcMode],
	);
	const missionBaseIds = mcMode === "loops" ? loopOrderIds : sidebarOrderIds;
	// The rank Mission Control lays tiles out by when it mounts or syncs: its
	// saved order, then tasks it has never placed in the sidebar's order. Both
	// modes share the saved order; the other mode's ids sit in it tile-less.
	const missionOrderIds = useMemo(() => {
		const known = new Set(mcOrder);
		return [...mcOrder, ...missionBaseIds.filter((id) => !known.has(id))];
	}, [mcOrder, missionBaseIds]);
	const saveMcOrder = (ids: string[]) => {
		if (!scopeKey) return;
		setMcOrderSet((m) => ({ ...m, [viewKey]: ids }));
		localStorage.setItem(`ateam.mcOrder.${viewKey}`, JSON.stringify(ids));
	};
	// Mission Control reports the tiles' order whenever it changes; they lead
	// the saved order and everything else keeps its relative place behind them.
	const reorderMission = (tileIds: string[]) => {
		const onTiles = new Set(tileIds);
		const next = [...tileIds, ...mcOrder.filter((id) => !onTiles.has(id))];
		if (next.length === mcOrder.length && next.every((id, i) => id === mcOrder[i])) return;
		saveMcOrder(next);
	};
	// Sync: the sidebar's current order replaces Mission Control's. Deleted
	// tasks are dropped here so the saved order doesn't grow forever.
	const syncMission = () => {
		clearPositions();
		const inBase = new Set(missionBaseIds);
		const live = new Set(activeTasks.map((t) => t.id));
		saveMcOrder([...missionBaseIds, ...mcOrder.filter((id) => !inBase.has(id) && live.has(id))]);
		setMcSyncSeq((s) => s + 1);
	};

	// One box, two jobs, told apart by a leading `#`.
	//
	//   `#bug`   a FILTER — narrows the board and sidebar to bug-tagged work,
	//            which is the whole point of having a cross-cutting axis.
	//   `caret`  a SEARCH — answered in the popover (see TaskSearch), which
	//            lists matching tasks AND the sessions that discussed them.
	//
	// Words used to hide cards too. They no longer do: hiding answers "where is
	// it?" by removing everything else, which is a filter's answer to a search's
	// question, and it cannot show a session at all.
	const query = taskQuery.trim().toLowerCase();
	const tagFilter = query.startsWith("#") ? query : null;
	const matchesQuery = useCallback(
		(t: TaskDTO) => (tagFilter === null ? true : matchesTagQuery(tagFilter, t)),
		[tagFilter],
	);
	// Sidebar and board both honor the tag filter; Mission Control and the
	// selected task deliberately don't (a live agent tile / open panel shouldn't
	// vanish).
	const shownGroups = useMemo(
		() =>
			sidebarGroups
				.map((g) => ({ ...g, tasks: g.tasks.filter(matchesQuery) }))
				.filter((g) => g.tasks.length > 0),
		[sidebarGroups, matchesQuery],
	);
	const visibleSidebarTasks = useMemo(() => shownGroups.flatMap((g) => g.tasks), [shownGroups]);
	// The machines the listed projects are on, for the Machine filter: this Mac
	// first, then each box by name.
	const sidebarMachines = useMemo(
		() =>
			scopeMembers.length > 0
				? [...new Set(scopeMembers.map((m) => m.alias))].sort((a, b) =>
						a === null ? -1 : b === null ? 1 : a.localeCompare(b),
					)
				: activeProjectId
					? [originOf(activeProjectId)]
					: [],
		[scopeMembers, activeProjectId, originOf],
	);
	const filteredBoardTasks = useMemo(
		() => activeTasks.filter(matchesQuery),
		[activeTasks, matchesQuery],
	);

	// A first visit inherits the current tab, except that Settings opens onto the Lead.
	const visit = (key: string, tab?: View) => {
		setViews((prev) => {
			if (prev[key] && !tab) return prev;
			const saved = prev[key] ?? {
				...INITIAL_VIEW,
				view: view === "settings" ? DEFAULT_VIEW : view,
			};
			return { ...prev, [key]: tab ? { ...saved, view: tab, pending: undefined } : saved };
		});
	};
	const selectProject = (id: string, tab?: View, key = cardByProject.get(id)?.key) => {
		if (id === activeProjectId && !allProjects && !activeSelection.pending) return;
		if (key) visit(key, tab);
		setAllProjects(false);
		setActiveProjectId(id);
		setSwitchedTo(id);
	};
	const selectAll = () => {
		if (allProjects) return;
		visit("all");
		setAllProjects(true);
		const id = views.all?.taskId;
		const back = id && allTasks.find((t) => t.id === id);
		if (back) setActiveProjectId(back.projectId);
	};
	// A card stands for its repo on every machine; picking it shows this Mac's copy.
	const selectCard = (card: UnifiedProject) => {
		const primary = card.members.find((m) => m.alias === null) ?? card.members[0];
		if (primary) selectProject(primary.projectId);
	};
	// The scope shown before this one (a card key, or "all"), so a double-click on
	// the switcher goes back and forth between two projects without the menu.
	// Every way of switching counts, a task opened from the Lead or a
	// notification too.
	const scope = allProjects ? "all" : (activeCard?.key ?? null);
	const [previousScope, setPreviousScope] = useState<string | null>(null);
	const shownScope = useRef(scope);
	useEffect(() => {
		// No card for a moment (a switch to a project still loading) isn't a scope.
		if (!scope) return;
		const was = shownScope.current;
		shownScope.current = scope;
		if (was && was !== scope) setPreviousScope(was);
	}, [scope]);
	// Gone when its project was removed.
	const previousCard =
		previousScope && previousScope !== "all"
			? unifiedProjects.find((c) => c.key === previousScope)
			: undefined;
	const back =
		previousScope === "all"
			? { name: "All projects", go: selectAll }
			: previousCard
				? { name: previousCard.name, go: () => selectCard(previousCard) }
				: undefined;
	// Where new work goes. Under All only that changes and the lists stay put;
	// with one project shown, it switches to that project.
	const targetProject = (id: string) => (allProjects ? setActiveProjectId(id) : selectProject(id));
	// A task picked under All may be another project's: new work follows it.
	const follow = (t: TaskDTO | undefined) => {
		if (allProjects && t && !activeCard?.members.some((m) => m.projectId === t.projectId))
			setActiveProjectId(t.projectId);
	};
	// Opening a task IS reading it — the hooks set `isUnread` on Stop /
	// PermissionRequest and nothing ever cleared it. Only explicit user
	// selection clears it: restoring a remembered selection on a project
	// switch must not silently mark things read the user never looked at.
	const markRead = (id: string) => {
		// Skip the round trip (and its broadcast) for a task already read.
		const t = Object.values(tasksByProject)
			.flat()
			.find((x) => x.id === id);
		if (!t?.isUnread) return;
		void window.ateam.tasks.markRead(id).catch(() => {});
	};
	// Opening is not the only time you read it: a Stop or PermissionRequest that
	// lands while the task's panel is on screen sets `isUnread` again, and the
	// row stayed bold after you left even though you watched it happen. Clear it
	// while the panel is showing and the window has focus, and when the window
	// regains focus, so news that arrived while you were elsewhere stays bold.
	const panelUnreadId = panelTask?.isUnread ? panelTask.id : null;
	// biome-ignore lint/correctness/useExhaustiveDependencies: markRead reads the live board and is recreated each render
	useEffect(() => {
		if (!panelUnreadId) return;
		if (document.hasFocus()) markRead(panelUnreadId);
		const onFocus = () => markRead(panelUnreadId);
		window.addEventListener("focus", onFocus);
		return () => window.removeEventListener("focus", onFocus);
	}, [panelUnreadId]);
	// From the sidebar → open full width over whichever view you're already in
	// (the focused task covers Board / Mission Control / Loops alike, and closing
	// it lands you back there). From the board → open on the side.
	const openTask = (t: TaskDTO) => {
		// With one project shown, another project's task (from the Lead, a
		// notification) switches to its project. Under All the lists stay put.
		const key = allProjects ? "all" : cardByProject.get(t.projectId)?.key;
		if (!key) return;
		if (!allProjects && t.projectId !== activeProjectId) setSwitchedTo(t.projectId);
		setActiveProjectId(t.projectId);
		if (selectedTask?.id === t.id) void window.ateam.git.status(t.id).catch(() => {});
		changeView({ taskId: t.id, mode: "full", view }, key);
		markRead(t.id);
		wakeIfOffline(t);
	};
	const selectFromBoard = (id: string) => {
		changeView({ taskId: id, mode: "side" });
		markRead(id);
		const task = activeTasks.find((t) => t.id === id);
		follow(task);
		wakeIfOffline(task);
	};
	// Expanding a Mission Control tile opens that exact terminal full-width.
	// `view` stays "mission", so collapsing or closing the panel lands back on
	// the grid — while the same panel opened from the Board collapses to a
	// side panel there.
	const openFromMission = (task: TaskDTO, terminalId: string) => {
		setTermByTask((m) => ({ ...m, [task.id]: terminalId }));
		follow(task);
		changeView({ taskId: task.id, mode: "full" });
		markRead(task.id);
	};
	// Over the Mission Control grid a click on a task (a sidebar row, a Lead
	// chat pill) points at the task's tile (white edge, keyboard focus) rather
	// than covering the grid. A task with no live session has no tile, so
	// Mission Control hands it back and it opens full width as before (see
	// onJumpMissing).
	const pointAtTile = (t: TaskDTO) => {
		markRead(t.id);
		setMcHighlightId(t.id);
		setMcJump((j) => ({ id: t.id, seq: (j?.seq ?? 0) + 1 }));
	};
	// A sidebar row only ever opens its task: clicking the one already open
	// keeps it open (closing is the panel's ✕ or a view tab).
	const openFromSidebar = (t: TaskDTO) => {
		if (mcGridShown) return pointAtTile(t);
		openTask(t);
	};
	// A task pill in the Lead chat: its tile when the grid is showing beside
	// the chat, else the task itself.
	const openFromLead = (t: TaskDTO) => (mcGridShown ? pointAtTile(t) : openTask(t));
	// A Lead pill dropped on Mission Control for a task with no tile: wake its
	// agent so it joins the grid. The same pick as the task panel's "Resume
	// last conversation" (resumeLast): the newest agent tab a restart or the
	// reaper put to sleep, else the latest conversation in the worktree. True
	// once an agent is live, false when none could be started.
	const wakeIntoMission = async (task: TaskDTO): Promise<boolean> => {
		// A box that didn't come up has already said why (wakeBox).
		const alias = offlineAliasOf(task);
		if (alias && !(await wakeBox(alias))) return false;
		let woke = false;
		await run(async () => {
			const [live, restorable] = await Promise.all([
				window.ateam.pty.listForTask(task.id),
				window.ateam.pty.listRestorable(task.id),
			]);
			// Live after all (it woke between the drag and the drop): its tile is on its way.
			if (tileSessions(live).length === 0) {
				// The engine lists latest first.
				const newest = restorable.find((s) => s.agentId !== "shell");
				if (newest)
					await window.ateam.pty.restoreSession({ taskId: task.id, terminalId: newest.terminalId });
				else
					await window.ateam.pty.spawnAgent({
						taskId: task.id,
						agentId: task.agentId ?? agents.find((a) => a.available)?.id ?? "claude",
						yolo: false,
						resume: true,
					});
			}
			woke = true;
		});
		return woke;
	};
	// A sidebar row or rail tile. An archived one is brought back as it opens: the
	// engine sends a removal for every write to an archived task (a git-status
	// refresh is enough), and a removal closes the open panel.
	const openRow = (t: TaskDTO) => {
		if (t.archivedAt == null) return openFromSidebar(t);
		const pending = Symbol();
		changeView({ pending });
		setActiveProjectId(t.projectId);
		void window.ateam.tasks.setArchived(t.id, false).then(
			(task) => changeView({ taskId: task.id, mode: "full" }, viewKey, pending),
			(e) =>
				setError(`Couldn't bring back ${t.name}: ${e instanceof Error ? e.message : String(e)}`),
		);
	};
	// Mark all as read: every unread task the list shows, folded groups too.
	// Straight to the engine, since an archived task isn't on the board markRead
	// looks it up on.
	const markAllRead = () => {
		for (const t of visibleSidebarTasks) {
			if (t.isUnread) void window.ateam.tasks.markRead(t.id).catch(() => {});
		}
	};
	// A session-search hit opens the task it ran in, and the exact terminal it
	// ran in when that tab is still alive — the point of the search is to land
	// back where the work happened, not merely near it.
	const openSessionHit = (hit: SessionHitDTO) => {
		const task = activeTasks.find((t) => t.id === hit.taskId);
		if (!task) return;
		const terminalId = hit.terminalId;
		if (terminalId) {
			setTermByTask((m) => ({ ...m, [task.id]: terminalId }));
			if (mcGridShown)
				setMcShownByTask((m) => ({ ...m, [task.id]: { terminalId, pinned: true } }));
		}
		openFromSidebar(task);
		revealInSidebar(task.id);
	};
	// A task opened from the topbar search: bring its sidebar row (or rail tile)
	// into view, the way a click there would have found it. "nearest" scrolls the
	// least that shows the whole row, so one below the fold comes up to the
	// bottom edge, one above it down to the top edge, and one already in view
	// stays put. After the frame, so the open's own re-render has landed. A row
	// that isn't listed (filtered out, its group folded) is left alone.
	const sidebarRef = useRef<HTMLElement>(null);
	const revealInSidebar = (taskId: string) => {
		requestAnimationFrame(() => {
			const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
			sidebarRef.current
				?.querySelector(`[data-task-id="${CSS.escape(taskId)}"]`)
				?.scrollIntoView({ block: "nearest", behavior: reduced ? "auto" : "smooth" });
		});
	};
	const openFromSearch = (t: TaskDTO) => {
		openFromSidebar(t);
		revealInSidebar(t.id);
	};
	// Collapsing the focused task. Only the Board has somewhere to shrink *to*
	// (its side panel); Mission Control and Loops are single-column, so there
	// collapsing means "back to the view", same as closing.
	const collapseFocus = () => {
		if (view === "board") {
			setPanelMode("side");
			return;
		}
		changeView({ taskId: null, mode: "side" });
	};
	// Tabs mean "show me this view". The focused task covers the view it belongs
	// to, so switching tabs — including clicking the lit one — closes it.
	// Settings opened at a page from elsewhere: the Lead's header → Boxes, its
	// call button without an OpenAI key → that key's field, Get started → AI.
	const [settingsJump, setSettingsJump] = useState<SettingsJump | null>(null);
	const openSettingsAt = (section: SectionId, row?: string) => {
		setSettingsJump((j) => ({ section, row, n: (j?.n ?? 0) + 1 }));
		goToView("settings");
	};
	const openLeadSettings = () => openSettingsAt("boxes");
	const openAgentAccountsSettings = () => openSettingsAt("agents", "agents.accounts");
	const openCallKey = () => openSettingsAt("ai", "credentials.openAi");
	const goToView = (v: View) => {
		changeView({ view: v, ...(panelMode === "full" && { taskId: null }) });
	};
	// The menu's Settings… (⌘,) arrives from the main process. Held in a ref so
	// the one subscription always calls the goToView of the latest render.
	const goToViewRef = useRef(goToView);
	goToViewRef.current = goToView;
	useEffect(() => window.ateam.events.onOpenSettings?.(() => goToViewRef.current("settings")), []);
	// A wait's notification was clicked (main/wait-notify.ts): open that task.
	const [notificationTask, setNotificationTask] = useState<TaskDTO | null>(null);
	useEffect(() => window.ateam.events.onOpenTask?.(setNotificationTask), []);
	useEffect(() => {
		// A new dashboard can know its local projects before the box project
		// arrives. openTask needs that project's card to switch to it.
		if (!notificationTask || !projectsLoaded || !cardByProject.has(notificationTask.projectId)) return;
		setNotificationTask(null);
		openTask(notificationTask);
	});

	const addProject = () =>
		run(async () => {
			const path = await window.ateam.projects.pick();
			if (!path) return;
			let proj: ProjectDTO;
			try {
				proj = await window.ateam.projects.register(path);
			} catch (e) {
				const msg = e instanceof Error ? e.message : String(e);
				if (!/not a git repository/i.test(msg)) throw e;
				// GitHub-Desktop-style: offer to create a repository here instead.
				const ok = await confirm(
					"Not a git repository",
					"This folder isn't a git repository yet. Initialize one here? Ateam will run git init, add a starter .gitignore (if none exists), and make an initial commit of the current files.",
				);
				if (!ok) return;
				proj = await window.ateam.projects.register(path, { init: true });
			}
			await loadProjects();
			selectProject(proj.id, undefined, unifyProjects([proj], {})[0]?.key);
		});

	const newTask = () => {
		setComposerIssue(null);
		setComposerFiles([]);
		setSelectedIssue(null);
		if (activeProjectId) setComposerOpen(true);
	};

	// Drop files from Finder on a project (row or rail tile) to start a task in it
	// with them attached: switch to the project and open the composer, so the
	// user still writes the prompt and picks the agent before anything launches.
	const projectDropProps = (cardKey: string, projectId: string) => ({
		onDragOver: (e: React.DragEvent) => {
			if (!draggingFiles(e)) return;
			e.preventDefault();
			e.dataTransfer.dropEffect = "copy";
			setDropCardKey(cardKey);
		},
		onDragLeave: (e: React.DragEvent) => {
			// Moving onto the row's own dot or name is not leaving it.
			if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
			setDropCardKey((cur) => (cur === cardKey ? null : cur));
		},
		onDrop: (e: React.DragEvent) => {
			if (!draggingFiles(e)) return;
			e.preventDefault();
			setDropCardKey(null);
			const paths = Array.from(e.dataTransfer.files)
				.map((f) => window.ateam.utils.pathForFile(f))
				.filter(Boolean);
			if (!paths.length) return;
			targetProject(projectId);
			setComposerIssue(null);
			setSelectedIssue(null);
			setComposerFiles(paths);
			setComposerOpen(true);
		},
	});

	const removeProject = (member: EngineMember) =>
		run(async () => {
			const ok = await confirm(
				"Remove project?",
				`Remove "${member.project.name}" from Ateam on ${boxNameOf(member.alias)}? Its task history and loops will be removed from Ateam. Repository files, branches, and worktrees will stay on disk.`,
			);
			if (!ok) return;
			await window.ateam.projects.remove(member.projectId);
			const card = cardByProject.get(member.projectId);
			const removed = new Set(tasksByProject[member.projectId]?.map((t) => t.id));
			setViews((prev) => {
				const next = { ...prev };
				for (const [key, saved] of Object.entries(prev)) {
					if (key === card?.key && card.members.length === 1) delete next[key];
					else if (saved.taskId && removed.has(saved.taskId))
						next[key] = { ...saved, taskId: null };
				}
				return next;
			});
			setLoops((prev) => prev.filter((loop) => loop.projectId !== member.projectId));
			if (!card || card.members.length <= 1) {
				setActiveSelection((cur) => ({
					id: cur.id === member.projectId ? null : cur.id,
					pending: cur.pending?.projectId === member.projectId ? null : cur.pending,
				}));
			}
			await loadProjects();
		});

	// A task's wait, from its sidebar row's menu or the open task's ··· menu: park
	// it, move the date, or end it. The agent's own path is the `set_waiting`
	// board tool; both meet in the engine. A wait that came due is done in one
	// click: the reminder did its job, and there is nothing to lose.
	const endWait = (t: TaskDTO) =>
		run(async () => {
			await window.ateam.tasks.setWaiting(t.id, null);
		});
	const waitActions = (t: TaskDTO): MenuItem[] => {
		const state = waitState(t, Date.now());
		const edit = () => setWaitDialog(t);
		if (state === "none") return [{ label: "Wait on someone…", icon: Hourglass, onClick: edit }];
		if (state === "due") {
			return [
				{ label: "Done", icon: Check, onClick: () => void endWait(t) },
				{ label: "Remind me later…", icon: Clock, onClick: edit },
			];
		}
		return [
			{ label: "Change date…", icon: Clock, onClick: edit },
			{
				label: "Stop waiting",
				icon: Hourglass,
				onClick: () =>
					void run(async () => {
						const ok = await confirm("Stop waiting?", `"${t.name}" goes back to its normal place.`);
						if (ok) await window.ateam.tasks.setWaiting(t.id, null);
					}),
			},
		];
	};
	// Delete a task and its worktree, from the sidebar row's menu or the open
	// task's (both take a second click to confirm). The task leaves the board and
	// its panel closes right away: the engine's removal (kill the sessions, `git
	// worktree remove`, delete the branch) takes seconds, and minutes for a
	// worktree with seeded dependencies. It is only hidden until onTaskRemoved
	// drops it, so a delete that fails, or a Force delete the user turns down,
	// shows it again, and reopens its panel if nothing else was opened meanwhile.
	const deleteTask = (t: TaskDTO) => {
		if (deletingIds.has(t.id)) return;
		const wasOpen = selectedTaskId === t.id;
		setDeletingIds((s) => new Set(s).add(t.id));
		const pending = Symbol();
		if (wasOpen) changeView({ taskId: null, pending });
		const showAgain = () => {
			setDeletingIds((s) => {
				const next = new Set(s);
				next.delete(t.id);
				return next;
			});
			if (wasOpen) changeView({ taskId: t.id }, viewKey, pending);
		};
		void run(async () => {
			try {
				try {
					await window.ateam.tasks.remove({ id: t.id, deleteBranch: true });
				} catch (e) {
					const msg = e instanceof Error ? e.message : String(e);
					if (!/modified or untracked|not fully merged|use --force/i.test(msg)) throw e;
					// The row is gone already, so the question names the task.
					const force = await confirm(
						"Force delete?",
						`"${t.name}" has uncommitted/untracked changes or an unmerged branch. Delete it anyway?`,
					);
					if (!force) return showAgain();
					await window.ateam.tasks.remove({ id: t.id, deleteBranch: true, force: true });
				}
			} catch (e) {
				showAgain();
				throw e;
			}
			setPinned(t.id, false);
		});
	};

	// Land a task in whatever the user is actually looking at: a task open
	// full-width hands its panel to this one, the board opens it beside itself,
	// and Mission Control just grows a tile. The Lead has no panel beside it, so
	// there the task opens full-width and collapsing it goes back to the chat.
	// `panelMode` survives deselection, so "full" only counts while a task is
	// really on screen, otherwise the board would jump to a full-width panel
	// the user never opened.
	const landTask = (id: string, pending?: symbol) => {
		changeView(
			{
				taskId: id,
				mode: view === "lead" || (selectedTaskId && panelMode === "full") ? "full" : "side",
				view: view === "loops" ? "board" : view,
			},
			viewKey,
			pending,
		);
	};

	// Create the task and launch the chosen agent with the prompt as its first
	// instruction. `open` lands it on screen (see landTask); otherwise nothing
	// on screen moves, and a toast and a pulse on its row say where it went.
	// Before a repo is cloned onto a box: can the box's GitHub access push to it? A box
	// that can't see the repo fails the clone with a generic error, and one that can
	// only read it clones fine and fails at the first push, after the agent's work.
	const boxRepoAccess = async (alias: string, repo: string): Promise<RepoAccess> => {
		try {
			// Run on connects (and wakes) the box anyway; the check needs it held.
			await window.ateamHost.connect(alias, { wake: true });
			const [verdict] = await window.ateamHost.checkGithub(alias, [repo]);
			return verdict?.access ?? "unknown";
		} catch {
			return "unknown"; // an older box, or no answer: the clone says what's wrong
		}
	};
	// Back to the composer with a task that didn't start, filled in as it was asked.
	const reopenComposer = (input: ComposeInput) => {
		setComposerSeed(input);
		setComposerOpen(true);
	};

	/** `keepFiles`: files already on the machine the task runs on (attached in
	 *  the chat of a Lead that lives on that box), which aren't sent again. */
	const composeTask = (
		input: ComposeInput,
		onCreated?: (task: TaskDTO) => void,
		keepFiles?: string[],
	) =>
		run(async () => {
			const card = activeCard;
			if (!card) return;
			const sourceIssue = composerIssue;
			const pending = input.open ? Symbol() : undefined;
			if (pending) changeView({ pending });
			setSelectedIssue(null);
			// Still on screen (not a closed task's, nor a hidden tab's): back to it.
			const term = lastTerminalRef.current;
			if (!input.open && term?.isConnected && term.offsetParent !== null) term.focus();
			setComposerOpen(false);
			setComposerIssue(null);
			setComposerFiles([]);
			setComposerSeed(null);
			if (sourceIssue) {
				const existing = activeTasks.find(
					(task) => task.issueUrl?.toLowerCase() === sourceIssue.url.toLowerCase(),
				);
				if (existing) {
					if (input.open) selectFromBoard(existing.id);
					else announceStarted(existing.id, `#${sourceIssue.number} already has a task`);
					return;
				}
			}
			// Resolve the engine's project row for this repo on the chosen environment.
			let projectId: string;
			if (input.alias === null) {
				const localMember = card.members.find((m) => m.alias === null);
				if (!localMember) {
					setError("This repo isn't on your Mac.");
					return;
				}
				projectId = localMember.projectId;
			} else {
				// If the box already has this repo (it's a member of the card, surfaced by
				// aggregation), use it directly — no clone, no provision. This is the iOS
				// path: the box already has its repos, you just create tasks against them.
				const existing = card.members.find((m) => m.alias === input.alias);
				if (existing) {
					projectId = existing.projectId;
					// Its project is on the board from the box's last-seen board: wake
					// it, and the engine takes over the same ids (host.ts connect).
					if (!heldAliases?.has(input.alias)) {
						setInfo(`Waking ${boxNameOf(input.alias)}…`);
						setProvisioning(input.alias);
						try {
							await window.ateamHost.connect(input.alias, { wake: true });
						} finally {
							setInfo(null);
							setProvisioning(null);
						}
					}
				} else {
					// First task on this box for this repo: it isn't here yet, so clone +
					// register it from the repo's remote, then route the create to it.
					if (!activeRepoRemote) {
						setError("This repo has no git remote to clone onto a box.");
						return;
					}
					const boxLabel = composerEnvs.find((e) => e.alias === input.alias)?.label ?? input.alias;
					const repoName =
						card.githubOwner && card.githubName ? `${card.githubOwner}/${card.githubName}` : null;
					setInfo(`Setting up ${card.name} on ${boxLabel}…`);
					setProvisioning(input.alias);
					let proj: ProjectDTO;
					try {
						const access = repoName ? await boxRepoAccess(input.alias, repoName) : "unknown";
						if (repoName && access === "none") {
							setGithubFix({ alias: input.alias, label: boxLabel, repo: repoName, input });
							return;
						}
						if (
							repoName &&
							access === "read" &&
							!(await confirm(
								`${boxLabel} can't push to ${repoName}`,
								`git on ${boxLabel} can read ${repoName} but not push to it, so tasks there can't open a pull request or merge. Set the project up there anyway?`,
							))
						) {
							reopenComposer(input);
							return;
						}
						proj = await window.ateamHost.provision(input.alias, { cloneUrl: activeRepoRemote });
					} finally {
						setInfo(null);
						setProvisioning(null);
					}
					// Re-list so the aggregate learns proj.id → this box; then create routes there.
					await loadProjects();
					projectId = proj.id;
				}
			}
			const taskInput = { projectId, name: input.name, agentId: input.agentId };
			let task: TaskDTO;
			let created = true;
			if (sourceIssue) {
				try {
					const result = await window.ateam.tasks.createFromIssue({
						...taskInput,
						issueNumber: sourceIssue.number,
						description: input.prompt,
					});
					task = result.task;
					created = result.created;
				} catch (error) {
					if (/Unknown method/.test(String(error)))
						throw new Error("Update Ateam on the selected box to start tasks from GitHub issues.");
					throw error;
				}
			} else task = await window.ateam.tasks.create({ ...taskInput, nameAuto: input.nameAuto });
			// The task exists: what a proposal asked for is done, even if its agent
			// then fails to start (that error shows, and the task can be resumed).
			onCreated?.(task);
			// The created task's project is a member of the active card, so its tasks
			// are already unioned into the board once loaded.
			await loadTasks(task.projectId);
			if (input.open) landTask(task.id, pending);
			else setPulseId(task.id);
			if (!created) {
				if (!input.open) announceStarted(task.id, `${task.name} already has a task`);
				return;
			}
			const { terminalId, effort, model } = await window.ateam.pty.spawnAgent({
				taskId: task.id,
				agentId: input.agentId,
				...(input.accountId ? { accountId: input.accountId } : {}),
				model: input.model,
				effort: input.effort,
				yolo: input.yolo,
				prompt: input.prompt || undefined,
				files: input.files.length ? input.files : undefined,
				...(keepFiles?.length ? { keepFiles } : {}),
			});
			setTermByTask((m) => ({ ...m, [task.id]: terminalId }));
			// Only once the agent is really up: a failed launch shows its error instead.
			const notes: string[] = [];
			if (input.model && model !== input.model) {
				notes.push(`Model: ${modelLabel(model ?? null)}`);
			}
			if (input.effort && effort !== input.effort) {
				notes.push(`Effort: ${effortLabel(effort ?? null)}`);
			}
			if (notes.length > 0) {
				announceStarted(task.id, `Started ${task.name} · ${notes.join(" · ")}`);
			} else if (!input.open) announceStarted(task.id, `Started ${task.name}`);
		});

	// Cleanup reads a shape that changed in v6, so an older box would not degrade
	// here, it would throw inside the dialog's sort. Gate on the OWNING engine, not
	// on whatever box happens to be selected: the dialog runs against one project,
	// and that project lives on exactly one engine. Local is never skewed with
	// itself, so a project on this Mac is always allowed.
	const cleanupBlockedBy = useMemo(() => {
		if (!activeProjectId) return null;
		const owner = activeMembers.find((m) => m.projectId === activeProjectId);
		if (!owner?.alias) return null;
		const version = envProtocol[owner.alias];
		return version !== undefined && !boxSupports("cleanup", version) ? version : null;
	}, [activeProjectId, activeMembers, envProtocol]);

	// New task's and New loop's Project pill: under All the project is a choice
	// made in the dialog, and picking one re-points it (its machines, its remote).
	const projectPill = allProjects ? (
		<ProjectPicker
			cards={unifiedProjects}
			value={activeCard?.key ?? null}
			onChange={(card) => {
				const primary = card.members.find((m) => m.alias === null) ?? card.members[0];
				if (primary) setActiveProjectId(primary.projectId);
			}}
		/>
	) : undefined;

	const cleanup = () => {
		if (activeProjectId && !allProjects && cleanupBlockedBy === null) setCleanupOpen(true);
	};

	const quotaMachines = useMemo<QuotaMachineOption[]>(
		() =>
			accountsState.supportedAliases.map((a) => ({
				alias: a,
				label: a === null ? "This Mac" : boxNameOf(a),
			})),
		[accountsState.supportedAliases, boxNameOf],
	);

	const activeQuotaAlias = useMemo<Alias>(() => {
		const candidate = selectedTask
			? originOf(selectedTask.projectId)
			: activeProjectId
				? originOf(activeProjectId)
				: null;
		return candidate && accountsState.supportedAliases.includes(candidate) ? candidate : null;
	}, [selectedTask, activeProjectId, originOf, accountsState.supportedAliases]);

	const page = (
		<div
			className={`app ${rail ? "rail" : ""} ${leadShown ? "lead-open" : ""}`}
			style={{ "--sidebar-w": `${sidebarWidth}px`, "--lead-w": `${leadWidth}px` } as CSSProperties}
		>
			<aside className={`sidebar ${rail ? "rail" : ""}`} ref={sidebarRef}>
				<div className="side-header">
					{/* In rail mode the traffic lights own this strip; the toggle moves
					    below them as the first tile. */}
					<div className="side-top">
						{!rail && (
							<SideQuotaRings
								alias={activeQuotaAlias}
								machines={quotaMachines}
								accountsState={accountsState}
								envAgents={envAgents}
								onOpenAgentSettings={openAgentAccountsSettings}
							/>
						)}
						{!rail && (
							<IconButton
								icon={Settings}
								label="Settings"
								shortcut="⌘,"
								active={view === "settings"}
								attention={boxesNeedYou ? "a box needs you" : undefined}
								onClick={() => goToView("settings")}
							/>
						)}
						{!rail && <IconButton icon={PanelLeft} label="Collapse sidebar" onClick={toggleRail} />}
					</div>
					{/* The selector always sits below the top strip (in native full screen
					    too) so moving up to click it never triggers the macOS menu bar. A
					    detached window names its pinned project instead. */}
					{!rail && (
						<div className="side-project">
							<div className="side-project-label">Projects</div>
							{boundProjectId ? (
								<ProjectTitle
									name={boundProject?.name ?? "…"}
									owner={boundProject?.githubOwner ?? null}
									color={boundProject?.color ?? null}
									path={boundProject?.repoPath}
								/>
							) : !projectsLoaded ? (
								// The row's height, held until the list says whether it is a
								// switcher or an Add project button.
								<div className="h-8" />
							) : (
								<ProjectSwitcher
									cards={switcherCards}
									activeKey={activeCard?.key ?? null}
									all={allProjects}
									back={back}
									onSelect={selectCard}
									onSelectAll={selectAll}
									onAdd={addProject}
									onOpenWindow={(card) => {
										const primary = card.members.find((m) => m.alias === null) ?? card.members[0];
										if (primary) window.ateam.window.openProject(primary.projectId);
									}}
									onRemove={removeProject}
									drop={activeProjectId ? projectDropProps("switcher", activeProjectId) : undefined}
									dropping={dropCardKey === "switcher"}
								/>
							)}
						</div>
					)}
				</div>

				{rail ? (
					// The expanded sidebar's three sections as tile groups, each led
					// by the action its header carries (Add project, New task, New
					// loop), so collapsing the sidebar never takes a way to create
					// something. One provider: gliding down the strip opens each
					// tile's name at once instead of waiting out the delay again.
					<TooltipProvider delayDuration={150} skipDelayDuration={400} disableHoverableContent>
						<RailTile label="Expand sidebar" onClick={toggleRail}>
							<PanelLeft size={16} strokeWidth={1.75} />
						</RailTile>
						<div className="rail-divider" />
						{/* A detached window is one project, so like its expanded header
						    it offers no way to add another. */}
						{!boundProjectId && (
							<RailTile label="Add project" onClick={addProject}>
								<FolderPlus size={16} strokeWidth={1.75} />
							</RailTile>
						)}
						{!boundProjectId && (
							<RailTile label="All projects" active={allProjects} onClick={selectAll}>
								<Layers size={16} strokeWidth={1.75} />
							</RailTile>
						)}
						{/* Projects carry no status: a dot summing up every task in a repo
						    never said which one, or what it wanted. */}
						{unifiedProjects.map((card) => {
							const primary = card.members.find((m) => m.alias === null) ?? card.members[0];
							if (!primary) return null;
							const active =
								!allProjects && card.members.some((m) => m.projectId === activeProjectId);
							return (
								<RailTile
									key={card.key}
									label={card.name}
									hint={boundProjectId ? undefined : "Double-click to open in a new window"}
									active={active}
									className={dropCardKey === card.key ? "file-drop" : undefined}
									{...projectDropProps(card.key, primary.projectId)}
									onClick={() => selectProject(primary.projectId)}
									onDoubleClick={
										boundProjectId
											? undefined
											: () => window.ateam.window.openProject(primary.projectId)
									}
								>
									{card.name.charAt(0).toUpperCase()}
								</RailTile>
							);
						})}
						<div className="rail-divider" />
						<RailTile
							label="New task"
							hint={activeProjectId ? undefined : "Add a project first"}
							onClick={newTask}
							disabled={!activeProjectId}
						>
							<Plus size={16} strokeWidth={1.75} />
						</RailTile>
						{visibleSidebarTasks.map((t) => {
							const Icon = taskIcon(t.name);
							// One tile, one glyph: the first session tab, and a count when
							// there are more — the row and the card have room to show them all.
							const [glyph, ...rest] = taskGlyphs(t);
							return (
								<RailTile
									key={t.id}
									label={t.name}
									active={t.id === sidebarSelectedId}
									className={t.id === pulseId ? "just-started" : undefined}
									data-task-id={t.id}
									onClick={() => openRow(t)}
								>
									{glyph ? (
										<SessionIcon agentId={glyph} size={16} />
									) : (
										<Icon size={16} strokeWidth={1.75} />
									)}
									{rest.length > 0 && <span className="rail-count">{rest.length + 1}</span>}
									{/* No room for the row's status pill, so the one state worth a
									    dot gets it: a dot on every tile said nothing. */}
									{t.column === "needs_attention" && <span className="corner needs_attention" />}
								</RailTile>
							);
						})}
						<div className="rail-divider" />
						<RailTile
							label="New loop"
							hint={activeProjectId ? undefined : "Add a project first"}
							onClick={() => setLoopDialog({ editId: null })}
							disabled={!activeProjectId}
						>
							<Plus size={16} strokeWidth={1.75} />
						</RailTile>
						{shownLoops.map((l) => {
							// Same row as the LOOPS section: the loop's own task, or the
							// Loops tab before its first run.
							const task = loopTaskOf(l);
							return (
								<RailTile
									key={l.id}
									label={l.title}
									hint={l.enabled ? undefined : "Paused"}
									active={task != null && task.id === sidebarSelectedId}
									className={l.enabled ? undefined : "loop-paused"}
									data-task-id={task?.id}
									onClick={() => (task ? openFromSidebar(task) : goToView("loops"))}
								>
									<Repeat size={16} strokeWidth={1.75} />
									{task?.column === "needs_attention" && (
										<span className="corner needs_attention" />
									)}
								</RailTile>
							);
						})}
					</TooltipProvider>
				) : (
					<div className="side-sections" ref={sideSectionsRef}>
						{/* TASKS accordion — active tasks of the selected project */}
						<div className="side-section">
							<div className="section-head tasks-head">
								<button
									type="button"
									className="section-toggle"
									onClick={() => setTasksCollapsed((c) => !c)}
								>
									{tasksCollapsed ? (
										<ChevronRight size={14} strokeWidth={2} />
									) : (
										<ChevronDown size={14} strokeWidth={2} />
									)}
									<span>Tasks</span>
								</button>
								<span style={{ display: "flex", gap: 2 }}>
									<SidebarViewMenu
										view={listView}
										onView={(v) => setSideView(unscopedView(sideView, v, allProjects))}
										sort={taskSort}
										onSort={setTaskSort}
										statuses={COLUMNS}
										machines={sidebarMachines}
										groupKeys={listView.grouping === "none" ? [] : shownGroups.map((g) => g.key)}
										unread={visibleSidebarTasks.filter((t) => t.isUnread).length}
										onMarkAllRead={markAllRead}
										allProjects={allProjects}
									/>
									<IconButton
										icon={Plus}
										label="New task"
										onClick={newTask}
										disabled={!activeProjectId}
									/>
								</span>
							</div>
							{!tasksCollapsed && (
								<TaskPeekProvider>
									{/* Status updates move rows. Keep the scroll offset instead of
									    letting the browser follow an anchor row to its new position. */}
									<div className="side-list" style={{ overflowAnchor: "none" }}>
										{!activeProjectId ? (
											// activeProjectId is only empty while there is no project.
											projectsLoaded && <div className="tree-empty">Add a project first</div>
										) : visibleSidebarTasks.length === 0 ? (
											<div className="tree-empty">
												{sidebarTasks.length === 0
													? "No active tasks"
													: tagFilter
														? "No matching tasks"
														: "No tasks match the filters"}
											</div>
										) : (
											shownGroups.map((g) => {
												const grouped = listView.grouping !== "none";
												const folded = grouped && listView.collapsed.includes(g.key);
												const row = (t: TaskDTO) => (
													<TaskRow
														task={t}
														machine={machineOf(t)}
														now={activityNow}
														project={allProjects ? cardByProject.get(t.projectId) : undefined}
														offline={offlineAliasOf(t) !== null}
														selected={t.id === sidebarSelectedId}
														pulse={t.id === pulseId}
														onClick={() => openRow(t)}
														pinned={pinnedIds.has(t.id)}
														pinAction={pinAction(t.id)}
														waitActions={waitActions(t)}
														onDelete={() => deleteTask(t)}
													/>
												);
												return (
													<div key={g.key}>
														{grouped && (
															<button
																type="button"
																className="task-group-head"
																aria-expanded={!folded}
																onClick={() =>
																	setSideView({
																		...sideView,
																		collapsed: toggled(sideView.collapsed, g.key),
																	})
																}
															>
																{folded ? (
																	<ChevronRight size={12} strokeWidth={2} />
																) : (
																	<ChevronDown size={12} strokeWidth={2} />
																)}
																<span>{g.label}</span>
															</button>
														)}
														{folded ? null : taskSort === "custom" ? (
															// Custom order: drag rows up/down inside the group; Motion
															// animates the shuffle. A drag only trades the group's own
															// slots, so tasks in other groups, or hidden by a filter, keep
															// their place in the saved order.
															<Reorder.Group
																as="div"
																axis="y"
																values={g.tasks.map((t) => t.id)}
																onReorder={(ids) =>
																	reorderTasks(
																		spliceOrder(
																			orderedSidebarTasks.map((t) => t.id),
																			ids,
																		),
																	)
																}
															>
																{g.tasks.map((t) => (
																	<Reorder.Item
																		as="div"
																		key={t.id}
																		value={t.id}
																		transition={springy}
																	>
																		{row(t)}
																	</Reorder.Item>
																))}
															</Reorder.Group>
														) : (
															// Sorted modes: layout animation glides rows to their new spot
															// when a status change or update reorders them.
															g.tasks.map((t) => (
																<motion.div key={t.id} layout transition={springy}>
																	{row(t)}
																</motion.div>
															))
														)}
													</div>
												);
											})
										)}
									</div>
								</TaskPeekProvider>
							)}
						</div>

						{/* LOOPS accordion — the active repo's scheduled agent sessions.
						    Each loop owns one persistent task; clicking a row opens that
						    task's terminal (or the Loops tab before its first run). It
						    stacks right under Tasks like every other accordion, so a
						    collapsed Tasks brings it straight up. */}
						<div
							ref={loopsSectionRef}
							className={`side-section loops-section${loopsCapped ? " loops-capped" : ""}${loopsDragEdge ? " loops-dragging" : ""}`}
							style={
								loopsCapped
									? ({ "--loops-max-h": `${loopsMaxHeight}px` } as CSSProperties)
									: undefined
							}
						>
							{canResizeLoops && (
								<div
									className={`loops-resizer loops-resizer-top${loopsDragEdge === "top" ? " dragging" : ""}`}
									onMouseDown={(e) => startLoopsResize(e, "top")}
									onDoubleClick={resetLoopsMaxHeight}
									onKeyDown={onLoopsResizerKeyDown}
									role="separator"
									tabIndex={0}
									aria-orientation="horizontal"
									aria-label="Resize Loops section"
									aria-valuenow={loopsMaxHeight ?? undefined}
									title="Drag to resize Loops (double-click to reset)"
								/>
							)}
							<div className="section-head tasks-head">
								<button
									type="button"
									className="section-toggle"
									onClick={() => setLoopsCollapsed((c) => !c)}
								>
									{loopsCollapsed ? (
										<ChevronRight size={14} strokeWidth={2} />
									) : (
										<ChevronDown size={14} strokeWidth={2} />
									)}
									<span>Loops</span>
								</button>
								<span style={{ display: "flex", gap: 2 }}>
									<LoopsViewMenu
										view={loopsView}
										onView={setLoopsView}
										sort={loopSort}
										onSort={setLoopSort}
										statuses={COLUMNS}
										machines={loopMachines}
									/>
									<IconButton
										icon={Plus}
										label="New loop"
										onClick={() => setLoopDialog({ editId: null })}
										disabled={!activeProjectId}
									/>
								</span>
							</div>
							{!loopsCollapsed && (
								<div className="side-list">
									{shownLoops.length === 0 ? (
										<div className="tree-empty">
											{sortedLoops.length === 0 ? "No loops" : "No loops match the filters"}
										</div>
									) : (
										shownLoops.map((l) => {
											const task = loopTaskOf(l);
											return (
												<LoopRow
													key={l.id}
													loop={l}
													task={task}
													selected={task != null && task.id === sidebarSelectedId}
													onClick={() => (task ? openFromSidebar(task) : goToView("loops"))}
													onToggle={() =>
														window.ateam.loops.setEnabled(l.id, !l.enabled).then(
															() => refreshLoops(),
															(e) =>
																setError(
																	`Couldn't ${l.enabled ? "pause" : "resume"} ${l.title}: ${e instanceof Error ? e.message : String(e)}`,
																),
														)
													}
													onRunNow={() =>
														window.ateam.loops.runNow(l.id).then(
															(list) => {
																// A run that fails records its error on the loop rather
																// than throwing; the sidebar has no line for it, so say it.
																const after = list.find((x) => x.id === l.id);
																if (
																	after?.lastStatus === "error" &&
																	after.lastRunAt !== l.lastRunAt
																) {
																	setError(`${l.title} didn't run: ${after.lastError ?? "error"}`);
																}
																refreshLoops();
															},
															(e) =>
																setError(
																	`Couldn't run ${l.title}: ${e instanceof Error ? e.message : String(e)}`,
																),
														)
													}
												/>
											);
										})
									)}
								</div>
							)}
							{canResizeLoops && (
								<div
									className={`loops-resizer loops-resizer-bottom${loopsDragEdge === "bottom" ? " dragging" : ""}`}
									onMouseDown={(e) => startLoopsResize(e, "bottom")}
									onDoubleClick={resetLoopsMaxHeight}
									aria-hidden="true"
									title="Drag to resize Loops (double-click to reset)"
								/>
							)}
						</div>
					</div>
				)}
			</aside>

			{/* Drag the sidebar/main divider to resize. Hidden in rail mode, which
			    has a fixed width. */}
			{!rail && (
				<div
					className="sidebar-resizer"
					onMouseDown={startSidebarResize}
					role="separator"
					aria-orientation="vertical"
					aria-label="Resize sidebar"
				/>
			)}

			<main className="main">
				<div className="topbar">
					<div className="tabs">
						{/* The tab stays lit while a task is focused over it: the focused
						    task belongs to a view, and the lit tab is where closing it
						    lands you. The Lead has no tab: the app opens on it full
						    width, and the Lead sidebar's Expand button goes back there. */}
						<div
							className={`tab ${view === "board" ? "active" : ""}`}
							onClick={() => goToView("board")}
						>
							<BoardIcon filled={view === "board"} />
							Board
						</div>
						<div
							className={`tab ${view === "loops" ? "active" : ""}`}
							onClick={() => goToView("loops")}
						>
							<LoopsIcon filled={view === "loops"} />
							Loops
						</div>
					</div>
					{/* Centered task search: the topbar is a 1fr | search | 1fr grid, so
					    the tabs on the left and action buttons on the right don't shift
					    it while both fit, and it shrinks rather than covering them when
					    they don't. */}
					<TaskSearch
						query={taskQuery}
						onQuery={setTaskQuery}
						projectIds={searchProjectIds}
						tasks={activeTasks}
						describeTask={(t) => {
							const age = relativeAge(t.lastEventAt, Date.now());
							const box = originOf(t.projectId);
							return [
								allProjects && cardByProject.get(t.projectId)?.name,
								COLUMNS.find((c) => c.key === t.column)?.label,
								age && (age === "just now" ? age : `${age} ago`),
								box && boxNameOf(box),
							]
								.filter(Boolean)
								.join(" · ");
						}}
						onOpenTask={openFromSearch}
						onOpenSession={openSessionHit}
					/>
					<div className="topbar-right">
						{/* Mission Control's other option, only while its grid is up: what
						    the tiles show. */}
						{mcGridShown && (
							<div className="mclayout mcmodes" role="group" aria-label="Show">
								{(
									[
										["tasks", "Tasks"],
										["loops", "Loops"],
									] as const
								).map(([mode, label]) => (
									<button
										key={mode}
										type="button"
										className={`navbtn mcmode ${mcMode === mode ? "active" : ""}`}
										aria-pressed={mcMode === mode}
										onClick={() => setMcMode(mode)}
									>
										{label}
									</button>
								))}
							</div>
						)}
						{/* Always shown, and the way into Mission Control (it has no tab):
						    picking a layout opens the grid in it. Lit like a tab: only on
						    Mission Control (a task focused over it included), so from the
						    Board none of them reads as current. Under Auto only Auto is
						    lit. */}
						<div className="mclayout" role="group" aria-label="Mission Control layout">
							<button
								type="button"
								className={`navbtn icon ${view === "mission" && mcChoice === "auto" ? "active" : ""}`}
								title={
									mcGridShown && mcChoice === "auto" && mcCount != null
										? "Restore automatic terminals per page"
										: "Auto layout follows the sidebar order. Drag a tile to pin its position."
								}
								aria-label="Mission Control: Auto layout"
								aria-pressed={view === "mission" && mcChoice === "auto"}
								onClick={chooseAutoLayout}
							>
								<LayoutDashboard size={14} strokeWidth={1.75} />
							</button>
							{mcGridShown && mcChoice === "auto" && (
								<button
									type="button"
									className="navbtn icon"
									title={`Terminals per page: ${displayedCount}. Click for ${nextCount}.`}
									aria-label={`Terminals per page: ${displayedCount}. Set to ${nextCount}`}
									disabled={!scopeKey}
									onClick={() => saveMcCount(nextCount)}
								>
									{displayedCount}
								</button>
							)}
							{MC_LAYOUTS.map(([mode, Icon, label]) => (
								<button
									key={mode}
									type="button"
									className={`navbtn icon ${view === "mission" && mcChoice === mode ? "active" : ""}`}
									title={`Mission Control: ${label} layout`}
									aria-label={`Mission Control: ${label} layout`}
									aria-pressed={view === "mission" && mcChoice === mode}
									onClick={() => {
										setMcLayout(mode);
										goToView("mission");
									}}
								>
									<Icon size={14} strokeWidth={1.75} />
								</button>
							))}
							<button
								type="button"
								className="navbtn icon"
								title="Clear pinned positions and sync with the sidebar"
								aria-label="Refresh Mission Control order"
								disabled={!scopeKey}
								onClick={syncMission}
							>
								<RefreshCw size={14} strokeWidth={1.75} />
							</button>
						</div>
						<button
							type="button"
							className="navbtn"
							onClick={cleanup}
							disabled={!activeProjectId || allProjects || cleanupBlockedBy !== null}
							title={
								allProjects
									? "Clean up works on one project: pick it in the project menu"
									: cleanupBlockedBy !== null
										? `This project lives on a box running an older Ateam (protocol v${cleanupBlockedBy}). Cleanup needs v${FEATURE_MIN_VERSION.cleanup} or newer: update the box to use it here.`
										: undefined
							}
						>
							<Brush size={14} strokeWidth={1.75} />
							Clean up
							{archivedCount > 0 && <span className="muted">{archivedCount} archived</span>}
						</button>
						<button type="button" className="navbtn" onClick={newTask} disabled={!activeProjectId}>
							<Plus size={14} strokeWidth={1.75} />
							New task
						</button>
						{/* Opens the Lead as a sidebar on the right. Once open, the sidebar's
						    own strip holds the hide toggle in this same spot. From the
						    full-width Lead, the chat moves beside the board. */}
						{!leadShown && (
							<button
								type="button"
								className="navbtn icon"
								title="Show Lead sidebar"
								aria-label="Show Lead sidebar"
								onClick={() => {
									setLeadSide(true);
									if (view === "lead") goToView("board");
								}}
							>
								<PanelRight size={14} strokeWidth={1.75} />
							</button>
						)}
					</div>
				</div>

				<div className="content">
					{/* Focus: a task open full-width covers whichever view it was opened
					    from, rather than being a fourth view of its own. The view keeps
					    its tab lit, and collapsing or closing lands back on it — so
					    there is one panel here, not one per view. */}
					{selectedTask && panelMode === "full" && selectedOffline ? (
						<OfflineTaskPanel
							task={selectedTask}
							alias={selectedOffline}
							asleep={connections.some((c) => c.alias === selectedOffline && c.asleep)}
							waking={wakingAlias === selectedOffline}
							steps={connectSteps[selectedOffline]}
							mode={panelMode}
							onWake={() => void wakeBox(selectedOffline)}
							onClose={closeTask}
						/>
					) : selectedTask && panelMode === "full" ? (
						<TaskPanel
							task={selectedTask}
							agents={agents}
							envAgents={envAgents}
							alias={originOf(selectedTask.projectId)}
							engineProtocol={(() => {
								const a = originOf(selectedTask.projectId);
								return a ? envProtocol[a] : undefined;
							})()}
							accountsState={accountsState}
							quotaMachines={quotaMachines}
							onOpenAgentSettings={openAgentAccountsSettings}
							onInstallAgent={installAgentOn}
							onOpenProposal={(id) => setProposalOpen({ taskId: selectedTask.id, id })}
							waitActions={waitActions(selectedTask)}
							mode={panelMode}
							onSetMode={(m) => (m === "side" ? collapseFocus() : setPanelMode(m))}
							collapseLabel={FOCUS_COLLAPSE_LABEL[view]}
							terminalId={termByTask[selectedTask.id] ?? null}
							setTerminal={(tid) => setTermByTask((m) => ({ ...m, [selectedTask.id]: tid }))}
							run={run}
							ask={ask}
							confirm={confirm}
							pinAction={selectedPinAction}
							onDelete={() => deleteTask(selectedTask)}
							onAnnounce={(text) => announceStarted(selectedTask.id, text)}
							onClose={closeTask}
						/>
					) : (view === "board" || view === "lead") && showGetStarted ? (
						<GetStarted
							agents={agents}
							projects={unifiedProjects.map((p) => p.name)}
							onNewTask={activeProjectId ? newTask : undefined}
							onAdd={addProject}
							onRecheckAgents={recheckAgents}
							onOpenBoxes={openLeadSettings}
							onOpenAi={() => openSettingsAt("ai")}
						/>
					) : view === "board" ? (
						<>
							<Board
								tasks={filteredBoardTasks}
								issues={backlogIssues.filter(
									(issue) =>
										!query ||
										`${issue.title} #${issue.number} ${issue.labels.map((label) => `#${label}`).join(" ")}`
											.toLowerCase()
											.includes(query),
								)}
								issueActions={
									issueRepository && (
										<span className="issue-actions">
											<button
												type="button"
												className="iconbtn"
												aria-label="Refresh GitHub issues"
												title="Refresh GitHub issues"
												onClick={(event) => {
													event.stopPropagation();
													void issueSync.refresh(true);
												}}
											>
												<RotateCw size={12} className={issueSync.loading ? "spin" : undefined} />
											</button>
											<button
												type="button"
												className="iconbtn"
												aria-label="New GitHub issue"
												title="New GitHub issue"
												onClick={(event) => {
													event.stopPropagation();
													setNewIssueOpen(true);
												}}
											>
												<Plus size={13} />
											</button>
										</span>
									)
								}
								issueStatus={
									issueRepository && issueSync.error ? (
										<div className="issue-sync">
											<output>
												{issueSync.error}
												{issueSync.syncedAt ? " Showing last sync." : ""}
											</output>
										</div>
									) : null
								}
								selectedIssueNumber={visibleIssue?.number ?? null}
								onSelectIssue={(issue) => {
									closeTask();
									setSelectedIssue(issue);
								}}
								selectedId={selectedTaskId}
								pulseId={pulseId}
								onSelect={(id) => {
									setSelectedIssue(null);
									selectFromBoard(id);
								}}
								onDeselect={() => {
									closeTask();
									setSelectedIssue(null);
								}}
								projects={allProjects ? cardByProject : undefined}
								now={activityNow}
								machineOf={machineOf}
								offlineState={(t) => {
									const alias = offlineAliasOf(t);
									if (!alias) return null;
									return connections.some((c) => c.alias === alias && c.asleep)
										? "asleep"
										: "out of reach";
								}}
							/>
							{visibleIssue && (
								<GithubIssuePanel
									issue={visibleIssue}
									onClose={() => setSelectedIssue(null)}
									onStart={() => {
										setComposerIssue(visibleIssue);
										setComposerOpen(true);
									}}
								/>
							)}
							{selectedTask && selectedOffline ? (
								<OfflineTaskPanel
									task={selectedTask}
									alias={selectedOffline}
									asleep={connections.some((c) => c.alias === selectedOffline && c.asleep)}
									waking={wakingAlias === selectedOffline}
									steps={connectSteps[selectedOffline]}
									mode={panelMode}
									onWake={() => void wakeBox(selectedOffline)}
									onClose={closeTask}
								/>
							) : selectedTask ? (
								<TaskPanel
									task={selectedTask}
									agents={agents}
									envAgents={envAgents}
									alias={originOf(selectedTask.projectId)}
									engineProtocol={(() => {
										const a = originOf(selectedTask.projectId);
										return a ? envProtocol[a] : undefined;
									})()}
									accountsState={accountsState}
									quotaMachines={quotaMachines}
									onOpenAgentSettings={openAgentAccountsSettings}
									onInstallAgent={installAgentOn}
									onOpenProposal={(id) => setProposalOpen({ taskId: selectedTask.id, id })}
									waitActions={waitActions(selectedTask)}
									mode={panelMode}
									onSetMode={setPanelMode}
									terminalId={termByTask[selectedTask.id] ?? null}
									setTerminal={(tid) => setTermByTask((m) => ({ ...m, [selectedTask.id]: tid }))}
									run={run}
									ask={ask}
									confirm={confirm}
									pinAction={selectedPinAction}
									onDelete={() => deleteTask(selectedTask)}
									onAnnounce={(text) => announceStarted(selectedTask.id, text)}
									onClose={closeTask}
								/>
							) : null}
						</>
					) : view === "mission" ? (
						<MissionControl
							// One instance per project: tiles, page, pinned tabs and the
							// tile order all belong to the project, and the session
							// fetch runs on mount and on events only, so a project switch
							// that kept this instance showed the last project's tiles
							// until some agent happened to emit an event. Same for the
							// Tasks/Loops switch: a new mode is a new set of tiles.
							key={mcGridKey}
							page={position.page}
							onFlip={cancelPendingOpen}
							setPage={setMcPage}
							tasksReady={scopeMembers.every((m) => m.projectId in tasksByProject)}
							mode={mcMode}
							shownByTask={mcShownByTask}
							setShownByTask={setMcShownByTask}
							tasks={missionTasks}
							withBrowserRequest={withBrowserRequest}
							agents={agents}
							order={missionOrderIds}
							sidebarOrder={missionBaseIds}
							pins={mcPins}
							gridKey={mcGridKey}
							onPinEdit={edit}
							layout={mcChoice}
							autoCount={mcCount}
							onFitCount={setMcFitCount}
							syncSeq={mcSyncSeq}
							onExpand={openFromMission}
							highlightId={mcHighlightId}
							onHighlight={setMcHighlightId}
							jump={mcJump}
							onJumpMissing={(id) => {
								// allTasks, not activeTasks: a Lead chip can name another
								// project's task, which has no tile here.
								const t = allTasks.find((x) => x.id === id);
								if (t) openTask(t);
							}}
							onReorder={reorderMission}
							onWake={wakeIntoMission}
							onNewTask={activeProjectId ? newTask : undefined}
						/>
					) : view === "settings" ? (
						<SettingsPanel agents={agents} boxesNeedYou={boxesNeedYou} jumpTo={settingsJump} />
					) : view === "lead" ? (
						<LeadChat
							key={JSON.stringify([leadHome.box, leadHome.role?.active === null])}
							tasks={allTasks}
							projects={projects}
							onOpenTask={openFromLead}
							onOpenProposal={openLeadProposal}
							scope={boundProject?.name}
							home={leadHome}
							onLeadBox={onLeadBox}
							onOpenLeadSettings={openLeadSettings}
							onCallNeedsKey={openCallKey}
						/>
					) : (
						<LoopsPanel
							loops={sortedLoops}
							members={scopeMembers}
							projectName={allProjects ? (id) => cardByProject.get(id)?.name ?? null : undefined}
							envProtocol={envProtocol}
							onChanged={refreshLoops}
							onNew={() => setLoopDialog({ editId: null })}
							onEdit={(id) => setLoopDialog({ editId: id })}
						/>
					)}
				</div>
			</main>

			{leadShown && (
				<>
					{/* Its edge drags like the left sidebar's. */}
					<div
						className="lead-resizer"
						onMouseDown={startLeadResize}
						role="separator"
						aria-orientation="vertical"
						aria-label="Resize Lead sidebar"
					/>
					<aside className="lead-side" aria-label="Lead">
						<LeadChat
							key={JSON.stringify([leadHome.box, leadHome.role?.active === null])}
							tasks={allTasks}
							projects={projects}
							onOpenTask={openFromLead}
							onOpenProposal={openLeadProposal}
							onHide={() => setLeadSide(false)}
							// The full-width Lead: the sidebar steps aside while it shows,
							// and comes back on the other views.
							onExpand={() => goToView("lead")}
							scope={boundProject?.name}
							home={leadHome}
							onLeadBox={onLeadBox}
							onOpenLeadSettings={openLeadSettings}
							onCallNeedsKey={openCallKey}
						/>
					</aside>
				</>
			)}

			{cleanupOpen && activeProjectId && (
				<CleanupDialog
					onDeleted={(id) => setPinned(id, false)}
					projectId={activeProjectId}
					confirm={confirm}
					reload={() => activeProjectId && loadTasks(activeProjectId)}
					onClose={() => {
						setCleanupOpen(false);
						setArchivedTick((n) => n + 1);
					}}
				/>
			)}
			{newIssueOpen && issueRepository && (
				<NewIssueDialog
					repository={issueRepository}
					onClose={() => setNewIssueOpen(false)}
					onCreated={(issue) => {
						setNewIssueOpen(false);
						closeTask();
						setSelectedIssue(issue);
						void issueSync.refresh();
					}}
				/>
			)}
			{composerOpen && activeCard && (
				<PromptComposer
					agents={agents}
					initialName={
						composerSeed ? (composerSeed.nameAuto ? "" : composerSeed.name) : composerIssue?.title
					}
					initialPrompt={
						composerSeed
							? composerSeed.prompt
							: composerIssue
								? `${composerIssue.title}\n\n${composerIssue.url}\n\n${composerIssue.body}`
								: undefined
					}
					initialFiles={composerSeed?.files ?? composerFiles}
					defaultAgentId={composerSeed?.agentId}
					initialAccountId={composerSeed?.accountId}
					initialYolo={composerSeed?.yolo}
					initialModel={composerSeed?.model}
					initialEffort={composerSeed?.effort}
					effortMembers={activeMembers}
					initialAlias={composerSeed?.alias}
					project={projectPill}
					environments={composerEnvs}
					envAgents={envAgents}
					accountsByMachine={accountsState.snapshots}
					onAdd={addTailscaleBox}
					onInstall={installBox}
					onForget={forgetBox}
					onInstallAgent={installAgentOn}
					onClose={() => {
						setComposerOpen(false);
						setComposerIssue(null);
						setComposerFiles([]);
						setComposerSeed(null);
					}}
					onCreate={composeTask}
				/>
			)}
			{githubFix && (
				<Dialog
					open
					onOpenChange={(open) => {
						// Closing puts the task back in the composer rather than dropping it.
						if (open) return;
						const fix = githubFix;
						setGithubFix(null);
						reopenComposer(fix.input);
					}}
				>
					<DialogContent
						className="flex max-h-[calc(100vh-4rem)] flex-col gap-3 overflow-y-auto p-5 sm:max-w-[560px]"
						aria-describedby={undefined}
					>
						<DialogTitle className="pr-8 text-sm font-medium">
							{githubFix.label} can't see {githubFix.repo}
						</DialogTitle>
						<p className="gh-access-muted">
							Its GitHub access doesn't include this repository, so cloning it there would fail.
							Connect a token that includes it, then try again.
						</p>
						<GithubAccess
							alias={githubFix.alias}
							label={githubFix.label}
							repos={[githubFix.repo]}
						/>
						<div className="flex justify-end gap-2">
							<Button
								size="sm"
								variant="ghost"
								onClick={() => {
									const fix = githubFix;
									setGithubFix(null);
									reopenComposer(fix.input);
								}}
							>
								Back to the task
							</Button>
							<Button
								size="sm"
								onClick={() => {
									const fix = githubFix;
									setGithubFix(null);
									composeTask(fix.input);
								}}
							>
								Try again
							</Button>
						</div>
					</DialogContent>
				</Dialog>
			)}
			{waitDialog && (
				<WaitDialog
					taskName={waitDialog.name}
					reason={waitDialog.waitingReason ?? undefined}
					until={waitDialog.waitingUntil ?? undefined}
					onClose={() => setWaitDialog(null)}
					onSave={(reason, until) => {
						const t = waitDialog;
						setWaitDialog(null);
						void run(async () => {
							await window.ateam.tasks.setWaiting(t.id, { reason, until });
						});
					}}
				/>
			)}
			{loopDialog && activeCard && (loopDialog.editId === null || editingLoop) && (
				<LoopForm
					key={loopDialog.editId ?? "new"}
					editing={editingLoop ?? undefined}
					project={projectPill}
					// An edit is that loop's repo, which under All needn't be the active one.
					members={
						(editingLoop?.projectId && cardByProject.get(editingLoop.projectId)?.members) ||
						activeMembers
					}
					agents={agents}
					envProtocol={envProtocol}
					loopTask={
						editingLoop?.taskId ? allTasks.find((t) => t.id === editingLoop.taskId) : undefined
					}
					onInstallAgent={installAgentOn}
					onCancel={() => setLoopDialog(null)}
					onSaved={() => {
						refreshLoops();
						// The sidebar's Loops section starts collapsed: open it so a new
						// loop lands somewhere visible, whichever view is behind the dialog.
						if (loopDialog.editId === null) setLoopsCollapsed(false);
						setLoopDialog(null);
					}}
				/>
			)}
			{openTaskProposal &&
				activeCard &&
				(() => {
					const { task, proposal: p } = openTaskProposal;
					const note = (
						<ProposalNote
							from={task.name}
							proposal={p}
							waiting={(task.proposals?.length ?? 1) - 1}
							onDismiss={() => {
								setProposalOpen(null);
								void clearProposal(task.id, p.id, "dismissed");
							}}
						/>
					);
					return p.kind === "task" ? (
						<PromptComposer
							key={p.id}
							agents={agents}
							initialName={p.name}
							initialPrompt={p.prompt}
							defaultAgentId={p.agentId}
							initialYolo={false}
							effortMembers={activeMembers}
							// Where the proposing agent runs: what it knows holds there.
							initialAlias={originOf(task.projectId)}
							header={note}
							environments={composerEnvs}
							envAgents={envAgents}
							accountsByMachine={accountsState.snapshots}
							onAdd={addTailscaleBox}
							onInstall={installBox}
							onForget={forgetBox}
							onInstallAgent={installAgentOn}
							onClose={() => setProposalOpen(null)}
							onCreate={(input) => {
								setProposalOpen(null);
								void composeTask(
									input,
									(made) =>
										void clearProposal(task.id, p.id, "created", { id: made.id, name: made.name }),
								);
							}}
						/>
					) : (
						<LoopForm
							key={p.id}
							draft={{
								name: p.name,
								prompt: p.prompt,
								followUp: p.followUp,
								agentId: p.agentId,
								projectId: task.projectId,
								everyMinutes: p.everyMinutes,
								dailyAt: p.dailyAt,
							}}
							note={note}
							members={activeMembers}
							agents={agents}
							envProtocol={envProtocol}
							onInstallAgent={installAgentOn}
							onCancel={() => setProposalOpen(null)}
							onSaved={(saved) => {
								void clearProposal(task.id, p.id, "created", saved);
								refreshLoops();
								setLoopsCollapsed(false);
								setProposalOpen(null);
							}}
						/>
					);
				})()}
			{leadProposal &&
				activeCard &&
				(() => {
					const item = leadProposal;
					const p = { ...item.proposal, id: item.id, proposedAt: item.at };
					const note = (
						<ProposalNote
							from={item.projectName}
							byLead
							proposal={p}
							onDismiss={() => {
								setLeadProposal(null);
								void decideLeadProposal(item, "dismissed");
							}}
						/>
					);
					return p.kind === "task" ? (
						<PromptComposer
							key={item.id}
							agents={agents}
							initialName={p.name}
							initialPrompt={p.prompt}
							initialFiles={item.files}
							defaultAgentId={p.agentId}
							initialYolo={false}
							effortMembers={activeMembers}
							initialAlias={originOf(item.projectId)}
							header={note}
							environments={composerEnvs}
							envAgents={envAgents}
							accountsByMachine={accountsState.snapshots}
							onAdd={addTailscaleBox}
							onInstall={installBox}
							onForget={forgetBox}
							onInstallAgent={installAgentOn}
							onClose={() => setLeadProposal(null)}
							onCreate={(input) => {
								// Files attached in the chat of a Lead on a box are kept on that
								// box: they go with a task started there, and nowhere else.
								const kept =
									item.source && item.files?.length
										? item.files.filter((f) => input.files.includes(f))
										: [];
								if (kept.length && input.alias !== item.source) {
									setError(
										`Its files are on ${item.source}, where the Lead runs: start it there, or attach them again.`,
									);
									return;
								}
								setLeadProposal(null);
								void composeTask(
									input,
									(task) => void decideLeadProposal(item, "created", task.id),
									kept,
								);
							}}
						/>
					) : (
						<LoopForm
							key={item.id}
							draft={{
								name: p.name,
								prompt: p.prompt,
								followUp: p.followUp,
								agentId: p.agentId,
								projectId: item.projectId,
								everyMinutes: p.everyMinutes,
								dailyAt: p.dailyAt,
							}}
							note={note}
							members={activeMembers}
							agents={agents}
							envProtocol={envProtocol}
							onInstallAgent={installAgentOn}
							onCancel={() => setLeadProposal(null)}
							onSaved={() => {
								void decideLeadProposal(item, "created");
								refreshLoops();
								setLoopsCollapsed(false);
								setLeadProposal(null);
							}}
						/>
					);
				})()}
			{promptUi}
			{error && (
				<div className="toast" onClick={() => setError(null)}>
					{error}
				</div>
			)}
			{macPermission && !error && !info && (
				<output
					className="toast warn"
					onClick={() => setMacPermission(null)}
					onMouseEnter={() => setMacPermissionHeld(true)}
					onMouseLeave={() => setMacPermissionHeld(false)}
				>
					<strong>{macPermission.title}:</strong> {macPermission.body}
					{macPermission.taskId && (
						<button
							type="button"
							className="toast-action"
							onClick={(e) => {
								e.stopPropagation();
								const targetId = macPermission.taskId;
								setMacPermission(null);
								if (targetId) void window.ateamHost.openMacPermissionTask(targetId).catch(() => {});
							}}
						>
							Open
						</button>
					)}
				</output>
			)}
			{/* Box progress outranks it: the two share the toast's spot. Gone with the task
			    (deleted) or with the project (switched away), it has nothing to open. */}
			{started && !info && !macPermission && activeTasks.some((t) => t.id === started.taskId) && (
				<output
					className="toast info"
					onClick={() => setStarted(null)}
					onMouseEnter={() => setStartedHeld(true)}
					onMouseLeave={() => setStartedHeld(false)}
				>
					{started.text}
					<button
						type="button"
						className="toast-action"
						onClick={() => {
							markRead(started.taskId);
							landTask(started.taskId);
						}}
					>
						Open
					</button>
				</output>
			)}
			{info && (
				<div className="toast info" onClick={() => setInfo(null)}>
					{info}
					{/* Waking a box can take minutes: say which step it is on. */}
					{provisioning && connectSteps[provisioning]?.length ? (
						<ConnectSteps steps={connectSteps[provisioning]} />
					) : null}
				</div>
			)}
		</div>
	);
	return <BoxNameContext.Provider value={boxNameOf}>{page}</BoxNameContext.Provider>;
}

// The status pill's colour per column: the columns that want your eyes take
// the status colours, Backlog and Done stay neutral.
const COLUMN_TONE: Partial<Record<KanbanColumn, string>> = {
	running: "blue",
	needs_attention: "amber",
	review: "green",
};

/**
 * A task's status on its sidebar row: its board column, in the board's own
 * words. It replaced a coloured dot for the agent's state, which needed a
 * legend and said nothing at all once the agent was idle.
 */
function StatusPill({ column, title }: { column: KanbanColumn; title?: string }) {
	return (
		<span className={`pill ${COLUMN_TONE[column] ?? ""}`} title={title}>
			{COLUMNS.find((c) => c.key === column)?.label}
		</span>
	);
}

/**
 * What the row's trailing slot says: the state of the WORK, which is exactly
 * what `triage` answers, from the task row alone and with no git/gh calls. The
 * row's status pill says where the task stands; this says whether its branch
 * has a PR, landed, or holds uncommitted work.
 *
 * `active` and `not_started` fall through to null deliberately: "recently
 * touched" and "nothing here yet" are the row's resting state, and a glyph for
 * them would be noise on every row.
 */
function TriageGlyph({ triage }: { triage: TaskTriage }) {
	const props = { size: 12, strokeWidth: 2 } as const;
	const glyph = (() => {
		switch (triage.bucket) {
			case "merged_done":
				return { icon: <GitMerge {...props} />, tone: "done" };
			case "merged_unfinished":
				return { icon: <GitMerge {...props} />, tone: "attention" };
			case "open_pr":
				return { icon: <GitPullRequest {...props} />, tone: "open" };
			case "unmerged_no_pr":
				return { icon: <GitCommitVertical {...props} />, tone: "done" };
			case "uncommitted":
				return { icon: <GitCommitVertical {...props} />, tone: "attention" };
			case "orphan":
				return { icon: <CircleAlert {...props} />, tone: "alert" };
			default:
				return null;
		}
	})();
	if (!glyph) return null;
	return (
		<span className={`tstate ${glyph.tone}`} title={triage.reason}>
			{glyph.icon}
		</span>
	);
}

/**
 * The panel for a task whose box isn't held. Everything a TaskPanel shows lives
 * on the box (terminals, worktree, diff), so this stands in until the box answers:
 * waking it when the task was opened, or offering to when it wasn't (a selection
 * restored on launch must not wake a box by itself).
 */
function OfflineTaskPanel({
	task,
	alias,
	asleep,
	waking,
	steps,
	mode,
	onWake,
	onClose,
}: {
	task: TaskDTO;
	/** The box it is on, not held right now. */
	alias: string;
	asleep: boolean;
	waking: boolean;
	steps: ConnectStep[] | undefined;
	mode: "side" | "full";
	onWake: () => void;
	onClose: () => void;
}) {
	const label = useBoxName()(alias);
	return (
		<section className={`panel ${mode === "full" ? "full" : ""}`}>
			<div className="head">
				<div style={{ display: "flex", justifyContent: "space-between" }}>
					<span className="title">{task.name}</span>
					<IconButton icon={X} label="Close" onClick={onClose} />
				</div>
				<TaskSummary task={task} />
				<BranchLine task={task} machine={alias} />
			</div>
			<div className="empty">
				{waking ? (
					<>
						Waking {label}…{steps?.length ? <ConnectSteps steps={steps} /> : null}
					</>
				) : (
					<>
						{label} is {asleep ? "asleep" : "out of reach"}, so this task is as it was last seen.
						<br />
						<button type="button" className="navbtn" onClick={onWake}>
							Wake {label}
						</button>
					</>
				)}
			</div>
		</section>
	);
}

/**
 * A task's mark where it is listed by name: one glyph per session tab, or the
 * icon inferred from its name while no agent has touched it. The sidebar row
 * and the Mission Control tile draw this same one, so a tile is found by the
 * look of its row.
 */
function TaskMark({ task }: { task: TaskDTO }) {
	const glyphs = taskGlyphs(task);
	if (glyphs.length > 0)
		return (
			<span className="ticon glyphs">
				<SessionGlyphs ids={glyphs} size={14} />
			</span>
		);
	const Icon = taskIcon(task.name);
	return <Icon className="ticon" size={14} strokeWidth={1.75} />;
}

function TaskMachineIcon({ machine }: { machine: Alias }) {
	const name = useBoxName()(machine);
	const Icon = machine === null ? Monitor : Server;
	return <Icon size={12} strokeWidth={1.75} role="img" aria-label={name} />;
}

function TaskRowGitIcons({ task }: { task: TaskDTO }) {
	const { prNumber, prState, prUrl, triage } = task;
	if (prNumber == null && !prState && !prUrl) return <TriageGlyph triage={triage} />;

	const Icon =
		prState === "merged" ? GitMerge : prState === "closed" ? GitPullRequestClosed : GitPullRequest;
	const label = [prNumber != null ? `PR #${prNumber}` : "Pull request", prState]
		.filter(Boolean)
		.join(" · ");
	const triageShowsPr = ["open_pr", "merged_done", "merged_unfinished"].includes(triage.bucket);
	return (
		<>
			<span className={`tstate ${prState === "open" ? "open" : ""}`} title={label}>
				<Icon size={12} role="img" aria-label={label} />
			</span>
			{!triageShowsPr && <TriageGlyph triage={triage} />}
		</>
	);
}

function TaskSubtitle({
	task,
	project,
	now,
}: {
	task: TaskDTO;
	project?: UnifiedProject;
	now: number;
}) {
	if (project) {
		const repo =
			project.githubOwner && project.githubName
				? `${project.githubOwner}/${project.githubName}`
				: project.name;
		return (
			<span className="task-subtitle" title={repo}>
				{repo}
			</span>
		);
	}
	if (task.lastEventAt == null) return null;
	const age = relativeAge(task.lastEventAt, now);
	return (
		<span className="task-subtitle" title={new Date(task.lastEventAt).toLocaleString()}>
			{age === "just now" ? age : `${age} ago`}
		</span>
	);
}

function TaskRow({
	task: t,
	machine,
	now,
	project,
	offline,
	selected,
	pulse,
	pinned,
	pinAction,
	waitActions,
	onClick,
	onDelete,
}: {
	task: TaskDTO;
	/** The machine it runs on (null: this Mac). The peek always names it. */
	machine: Alias;
	now: number;
	/** The owning project, shown when browsing All projects. */
	project?: UnifiedProject;
	/** Its box isn't held: the row is its last-seen state, not a live one. */
	offline: boolean;
	selected: boolean;
	/** Just created in the background: blink once so it can be found. */
	pulse: boolean;
	pinned: boolean;
	pinAction: MenuItem;
	waitActions: MenuItem[];
	onClick: () => void;
	onDelete: () => void;
}) {
	// Grey while it waits, amber (the Needs You pill's colour) once it is due.
	const wait = waitState(t, Date.now());
	return (
		<div className="tasknode-row" data-task-id={t.id}>
			<TaskPeek
				task={t}
				machine={machine}
				note={offline ? "Its box is asleep or out of reach. Open it to wake the box." : undefined}
			>
				<button
					type="button"
					className={`tasknode two-line ${selected ? "selected" : ""} ${offline ? "offline" : ""} ${pulse ? "just-started" : ""}`}
					onClick={onClick}
				>
					<span className={`tname ${t.isUnread ? "unread-row" : ""}`}>{t.name}</span>
					<TaskMark task={t} />
					<TaskSubtitle task={t} project={project} now={now} />
					<span className="row-icons">
						{wait !== "none" && (
							<span className={`row-wait ${wait}`} title={waitingTitle(t, Date.now()) ?? undefined}>
								<Clock
									size={12}
									strokeWidth={1.75}
									role="img"
									aria-label={wait === "due" ? "Wait came due" : "Waiting"}
								/>
							</span>
						)}
						{pinned && <Pin size={12} strokeWidth={1.75} role="img" aria-label="Pinned" />}
						<TaskRowGitIcons task={t} />
						{/* Work not on base yet: commits on the branch, or changes only in the worktree. */}
						{((t.gitStatus?.hasBranchCommits && t.gitStatus.dirty > 0) ||
							(t.gitStatus?.uncommitted ?? 0) > 0) && (
							<Diff
								className="row-commits"
								size={12}
								strokeWidth={2.5}
								role="img"
								aria-label="Branch has changes not on its base"
							/>
						)}
						<TaskMachineIcon machine={machine} />
					</span>
					{/* Listed under the Archived filter: it says so in the status's spot. */}
					{t.archivedAt != null ? (
						<span className="pill" title="Archived. Opening it brings it back to the board.">
							archived
						</span>
					) : (
						<StatusPill column={t.column} title={t.triage.reason} />
					)}
				</button>
			</TaskPeek>
			<span className="row-menu flex self-stretch">
				<Menu
					label={`Actions for ${t.name}`}
					icon={EllipsisVertical}
					className="h-full w-5 [&_svg:not([class*='size-'])]:size-3.5"
					items={[
						...waitActions,
						pinAction,
						{
							label: "Delete task",
							icon: Trash2,
							danger: true,
							confirm: "Click again to delete",
							onClick: onDelete,
						},
					]}
				/>
			</span>
		</div>
	);
}

/** Sidebar row for a loop — mirrors TaskRow, with the loop's task supplying
 *  the status pill. A paused loop renders dimmed. */
function LoopRow({
	loop,
	task,
	selected,
	onClick,
	onToggle,
	onRunNow,
}: {
	loop: LoopDTO;
	task: TaskDTO | null;
	selected: boolean;
	onClick: () => void;
	/** Pause or resume scheduled runs, like the Loops tab's toggle. */
	onToggle: () => Promise<void>;
	/** Run it now, off schedule, like the Loops tab's Run now. */
	onRunNow: () => Promise<void>;
}) {
	// Starting a run can take seconds (the first one creates the task's
	// worktree), so the row's icon spins until the engine answers.
	const [starting, setStarting] = useState(false);
	const [toggling, setToggling] = useState(false);
	const toggle = () => {
		setToggling(true);
		void onToggle().finally(() => setToggling(false));
	};
	const runNow = () => {
		setStarting(true);
		void onRunNow().finally(() => setStarting(false));
	};
	return (
		<div className="tasknode-row" data-task-id={task?.id}>
			<button
				type="button"
				className={`tasknode ${selected ? "selected" : ""} ${loop.enabled ? "" : "loop-paused"}`}
				onClick={onClick}
			>
				<span className="ticon">
					{starting ? (
						<RefreshCw size={14} strokeWidth={1.75} className="spin" />
					) : (
						<Repeat size={14} strokeWidth={1.75} />
					)}
				</span>
				<span className="tname">{loop.title}</span>
				{task && <StatusPill column={task.column} title={task.triage.reason} />}
			</button>
			{/* TaskRow's menu, in the same column: hidden at rest, shown on hover. */}
			<span className="row-menu">
				<Menu
					label={`Actions for ${loop.title}`}
					icon={EllipsisVertical}
					className="size-5 [&_svg:not([class*='size-'])]:size-3.5"
					items={[
						{ label: "Run now", icon: Play, disabled: starting, onClick: runNow },
						{
							label: loop.enabled ? "Pause" : "Resume",
							icon: loop.enabled ? Pause : Play,
							disabled: toggling,
							onClick: toggle,
						},
					]}
				/>
			</span>
		</div>
	);
}

function Board({
	tasks,
	issues,
	issueActions,
	issueStatus,
	selectedIssueNumber,
	onSelectIssue,
	selectedId,
	pulseId,
	onSelect,
	onDeselect,
	projects,
	now,
	machineOf,
	offlineState,
}: {
	tasks: TaskDTO[];
	issues: GithubIssueDTO[];
	issueActions: ReactNode;
	issueStatus: ReactNode;
	selectedIssueNumber: number | null;
	onSelectIssue: (issue: GithubIssueDTO) => void;
	selectedId: string | null;
	/** A task just created in the background: its card blinks once. */
	pulseId: string | null;
	onSelect: (id: string) => void;
	onDeselect: () => void;
	projects?: ReadonlyMap<string, UnifiedProject>;
	now: number;
	/** The machine a task runs on (null: this Mac), for its peek. */
	machineOf: (t: TaskDTO) => Alias;
	/** Its box isn't held: the card is its last-seen state, not a live one. */
	offlineState: (t: TaskDTO) => "asleep" | "out of reach" | null;
}) {
	// The side panel is sticky over the right edge of the board (the board keeps
	// its full width rather than reflowing), so a selected card in a right-hand
	// column sits underneath it. Scroll it clear: `.card.selected` reserves the
	// panel's width as scroll-margin-right, and "nearest" then no-ops whenever
	// the card is already in the clear, so we never yank a board the user placed.
	const selectedRef = useRef<HTMLDivElement | null>(null);
	const revealSelected = useCallback(() => {
		const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
		selectedRef.current?.scrollIntoView({
			behavior: reduced ? "auto" : "smooth",
			block: "nearest",
			inline: "nearest",
		});
	}, []);
	// Selecting doesn't move the card, so reveal it in the same commit that opens
	// the panel. A task that later changes status animates to its new column, and
	// mid-flight the card's box is a transform of the old spot — scrolling then
	// would chase a moving target, so that case waits for the layout animation
	// to land (below) instead of keying this effect on the column.
	useEffect(() => {
		if (selectedId) revealSelected();
	}, [selectedId, revealSelected]);

	return (
		// Clicking empty board space deselects; card clicks stopPropagation.
		<TaskPeekProvider>
			<div className="board" onClick={onDeselect}>
				{COLUMNS.map((col) => {
					// Latest activity on top, the sidebar's "Recently updated" order: a
					// task that just finished a turn is the first card in its column, not
					// wherever its creation date (or its machine) put it.
					const items = tasks.filter((t) => t.column === col.key).sort(byLatestActivity);
					return (
						<div className="col" key={col.key}>
							<h3>
								{col.label}{" "}
								<span className="count">
									{items.length + (col.key === "todo" ? issues.length : 0)}
								</span>
								{col.key === "todo" && issueActions}
							</h3>
							{col.key === "todo" && issueStatus}
							{col.key === "todo" && issues.length > 0 && (
								<>
									{issues.map((issue) => (
										<GithubIssueCard
											key={issue.number}
											issue={issue}
											selected={issue.number === selectedIssueNumber}
											onSelect={() => onSelectIssue(issue)}
										/>
									))}
								</>
							)}
							{items.map((t) => {
								const machine = machineOf(t);
								const offline = offlineState(t);
								const isSelected = t.id === selectedId;
								return (
									<TaskPeek
										task={t}
										machine={machine}
										key={t.id}
										note={offline ? `Its box is ${offline}. Open it to wake the box.` : undefined}
									>
										<motion.div
											layout
											transition={springy}
											ref={isSelected ? selectedRef : undefined}
											// Fires after any layout animation settles — a status change
											// carrying the card to another column, or cards above it coming
											// and going. Re-check from the card's final resting box.
											onLayoutAnimationComplete={isSelected ? revealSelected : undefined}
											className={`card ${isSelected ? "selected" : ""} ${offline ? "offline" : ""} ${t.id === pulseId ? "just-started" : ""}`}
											onClick={(e) => {
												e.stopPropagation();
												onSelect(t.id);
											}}
										>
											<div className={`name card-title ${t.isUnread ? "unread-row" : ""}`}>
												{t.name}
											</div>
											<div className="card-context">
												<TaskMark task={t} />
												<TaskSubtitle task={t} project={projects?.get(t.projectId)} now={now} />
												<TaskMachineIcon machine={machine} />
											</div>
											{/* Why this card is where it is — the triage verdict that until now
								    was computed on every refresh and shown only to the MCP tool. */}
											{/* Parked on an outside party: the wait IS why the card is where it
								    is, so it takes the triage line over until it ends. */}
											{/* A proposal waiting on you is why it sits in Needs You, so it
								    says so first. */}
											<div
												className={`triage wait-${waitState(t, Date.now())}`}
												title={proposalLabel(t) ?? waitingTitle(t, Date.now()) ?? t.triage.reason}
											>
												{proposalLabel(t) ?? waitingLabel(t, Date.now()) ?? t.triage.reason}
											</div>
											<div className="meta">
												<WorkSize task={t} files />
												<span className="card-git">
													<TriageGlyph triage={t.triage} />
													{t.prNumber && <span>PR #{t.prNumber}</span>}
												</span>
												{t.issueUrl && (
													<a
														className="issue-link"
														href={t.issueUrl}
														target="_blank"
														rel="noreferrer"
														onClick={(event) => event.stopPropagation()}
													>
														Issue #{t.issueUrl.split("/").pop()}
													</a>
												)}
												{t.mergeStatus && (
													<span className={`merge-status ${t.mergeStatus}`}>
														{t.mergeStatus === "conflict" ? "merge conflict" : t.mergeStatus}
													</span>
												)}
											</div>
										</motion.div>
									</TaskPeek>
								);
							})}
						</div>
					);
				})}
			</div>
		</TaskPeekProvider>
	);
}

/**
 * How big a task's work is: `+N -M` lines, as the task panel's button counts
 * them (the same diff, read from the git sweep's snapshot). `files` adds the
 * file count, for the card. Nothing until the sweep has measured the lines,
 * which an older engine never does.
 */
function WorkSize({ task, files = false }: { task: TaskDTO; files?: boolean }) {
	const g = task.gitStatus;
	if (!g) return null;
	const lines = g.additions != null && g.deletions != null && g.additions + g.deletions > 0;
	const showFiles = files && g.dirty > 0;
	if (!lines && !showFiles) return null;
	return (
		<span className="work-size">
			{lines && (
				<>
					<span className="add">+{g.additions}</span> <span className="del">-{g.deletions}</span>
				</>
			)}
			{lines && showFiles && " · "}
			{showFiles && `${g.dirty} ${g.dirty === 1 ? "file" : "files"}`}
		</span>
	);
}

/**
 * The open task's branch, the one place it shows: here is where you act on
 * git, so a click copies it. Commits ahead of / behind the pushed branch ride
 * along when there are any. It leads with the machine the task runs on,
 * Local included.
 */
function BranchLine({ task, machine }: { task: TaskDTO; machine: Alias }) {
	const box = useBoxName()(machine);
	const [copied, setCopied] = useState(false);
	const ahead = task.gitStatus?.ahead ?? 0;
	const behind = task.gitStatus?.behind ?? 0;
	const copy = () => {
		void navigator.clipboard.writeText(task.branch).then(
			() => {
				setCopied(true);
				window.setTimeout(() => setCopied(false), 1200);
			},
			() => {},
		);
	};
	return (
		<div className="branch-line muted">
			<span className="branch-machine" title={`Runs on ${box}`}>
				{machine === null ? (
					<Monitor size={12} strokeWidth={1.75} aria-hidden />
				) : (
					<Server size={12} strokeWidth={1.75} aria-hidden />
				)}
				<span className="machine-name">{box}</span>
			</span>
			<button
				type="button"
				className="branch-copy"
				title={copied ? "Copied" : "Copy branch name"}
				aria-label={`Copy branch name ${task.branch}`}
				onClick={copy}
			>
				<GitBranch size={12} strokeWidth={1.75} />
				<span className="branch-name">{task.branch}</span>
				{copied ? <Check size={11} /> : <Copy size={11} className="copy-icon" />}
			</button>
			<span className="branch-base">← {task.baseBranch}</span>
			{(ahead > 0 || behind > 0) && (
				<span title="Commits not yet pushed / commits on the pushed branch you don't have">
					↑{ahead} ↓{behind}
				</span>
			)}
		</div>
	);
}

/**
 * Where the open task stands, in a sentence or two the engine writes once its
 * agent has gone quiet (server/task-summaries.ts). Nothing until the first one,
 * and nothing from an engine older than v23.
 */
function TaskSummary({ task }: { task: TaskDTO }) {
	if (!task.summary) return null;
	return (
		<p className="task-summary" title={task.summary}>
			{task.summary}
		</p>
	);
}

/**
 * An agent live in the open task that never reached the board tools
 * (TaskDTO.boardToolsMissing, server/board-connections.ts): it looks fine,
 * but its questions, messages and pages will never come. The engine writes the
 * sentence, with what to do about it.
 */
function BoardToolsNote({ task }: { task: TaskDTO }) {
	if (!task.boardToolsMissing) return null;
	return (
		<p className="board-tools-note" title={task.boardToolsMissing}>
			{task.boardToolsMissing}
		</p>
	);
}

/**
 * A message from the Lead or the user that did not reach the open task's agent
 * (TaskDTO.undelivered, server/peer-messages.ts), which filed it in Needs You.
 * It goes once an agent of the task shows up again.
 */
function UndeliveredNote({ task }: { task: TaskDTO }) {
	if (!task.undelivered) return null;
	const text = undeliveredText(task.undelivered);
	return (
		<p className={`undelivered-note ${task.undelivered.state}`} title={text}>
			{text}
		</p>
	);
}

// Whether an artifact tab was opened or hidden. Hiding keeps the saved artifact;
// the + menu can reopen it. Choices survive panel remounts and app restarts.
const PAGE_CHOICES_KEY = "ateam.pageChoices";
const pageChoices = new Map<string, boolean>(
	(() => {
		try {
			const v: unknown = JSON.parse(localStorage.getItem(PAGE_CHOICES_KEY) ?? "[]");
			return Array.isArray(v)
				? v.filter(
						(e): e is [string, boolean] =>
							Array.isArray(e) && typeof e[0] === "string" && e[1] === false,
					)
				: [];
		} catch {
			return [];
		}
	})(),
);
const choosePage = (pageId: string, open: boolean) => {
	// Only hidden tabs need a stored choice. Never evict another hidden tab
	// just because the user has accumulated more task artifacts.
	if (open) pageChoices.delete(pageId);
	else pageChoices.set(pageId, false);
	try {
		localStorage.setItem(PAGE_CHOICES_KEY, JSON.stringify([...pageChoices]));
	} catch {
		/* full or unavailable: the choice still holds until the app quits */
	}
};
// Narrower than this, the panel body has no room for the page beside the
// terminal, and the page fills it instead (the 480px side panel always does).
const PAGE_SPLIT_MIN = 880;

type TaskCompanion = { taskId: string; kind: "page" | "terminal"; id: string };
const taskCompanions = new Map<string, TaskCompanion>();
// Remember the open pane across task switches and remounts. Resolve a fresh
// browser URL on each visit, since the box connection may have changed.
const openTaskBrowsers = new Set<string>();
// Waits between asks for the browser miniature's view; the last repeats. A box
// that just woke misses for a while; one with no browser keeps it hidden.
const MINI_RETRY_MS = [2_000, 5_000, 15_000, 30_000];

export function TaskPanel({
	task,
	agents,
	envAgents,
	alias,
	engineProtocol,
	accountsState,
	quotaMachines,
	onOpenAgentSettings,
	onInstallAgent,
	onOpenProposal,
	waitActions,
	mode,
	onSetMode,
	collapseLabel = "Show beside the board",
	terminalId,
	setTerminal,
	run,
	ask,
	confirm,
	pinAction,
	onDelete,
	onAnnounce,
	onClose,
}: {
	task: TaskDTO;
	agents: AgentDTO[];
	/** Agent ids each engine actually has, keyed by alias ("local" for this Mac) —
	 *  so the session composer only offers what this task's engine can run. */
	envAgents: Record<string, string[]>;
	/** The engine this task runs on; null = this Mac. */
	alias: Alias;
	/** Protocol version of the box this task runs on; undefined for this Mac. */
	engineProtocol?: number;
	/** Live accounts and quotas across connected machines, for the toolbar and composer. */
	accountsState?: MachineAccountsState;
	quotaMachines?: QuotaMachineOption[];
	onOpenAgentSettings?: () => void;
	/** Install a coding agent's CLI on this task's environment (the picker's flow). */
	onInstallAgent: (alias: Alias, agentId: string) => Promise<{ loginCommand?: string }>;
	/** Open a task or loop this task's agent proposed, in its filled-in dialog. */
	onOpenProposal: (proposalId: string) => void;
	/** Park this task on an outside party, move the date, or end the wait. */
	waitActions: MenuItem[];
	mode: "side" | "full";
	onSetMode: (m: "side" | "full") => void;
	/** Tooltip for the minimize button — where collapsing takes you. */
	collapseLabel?: string;
	terminalId: string | null;
	setTerminal: (tid: string | null) => void;
	run: (fn: () => Promise<void>) => Promise<void>;
	ask: (title: string, initial?: string) => Promise<string | null>;
	confirm: (title: string, body?: string) => Promise<boolean>;
	pinAction?: MenuItem;
	/** Delete this task and its worktree (App's deleteTask). */
	onDelete: () => void;
	/** Show a launch fallback notice (e.g. unavailable model or stepped-down effort). */
	onAnnounce?: (text: string) => void;
	onClose: () => void;
}) {
	// Which agent a relaunch uses when nothing is chosen: the one already on this
	// task, else the first installed. Picking a different one is the composer's job.
	const browser = useMacBrowserSessions();
	const fallbackAgentId = task.agentId ?? agents.find((a) => a.available)?.id ?? "claude";
	// The Skills menu's "Add skill…": link a skill folder into this Mac's agent
	// skill folders. Shows where the link really lands first, since a skills
	// folder is often a link into a dotfiles repo.
	const addSkill = () =>
		run(async () => {
			const path = await window.ateam.skills.pick();
			if (!path) return;
			const plan = await window.ateam.skills.link({ path, dryRun: true });
			const fresh = plan.links.filter((l) => l.status === "create");
			if (!fresh.length) {
				await confirm(
					`"${plan.name}" is already linked`,
					"Every agent folder already points at this skill.",
				);
				return;
			}
			const where = fresh
				.map((l) => (l.path.startsWith(`${l.realDir}/`) ? l.path : `${l.path} (in ${l.realDir})`))
				.join(" and ");
			const ok = await confirm(
				`Link "${plan.name}" for your agents?`,
				`Adds a link at ${where}, pointing at ${plan.source}. Edits there reach the agents with nothing to sync. Claude Code and Codex pick it up in running sessions, OpenCode at its next start.`,
			);
			if (ok) await window.ateam.skills.link({ path });
		});
	const [sessionComposerOpen, setSessionComposerOpen] = useState(false);
	// "+ → Continue with another agent…": the session composer, filled in with
	// the handoff prompt and an agent other than the one the work comes from.
	const [handoff, setHandoff] = useState<{ prompt: string; agentId: string } | null>(null);
	const [diff, setDiff] = useState<DiffResultDTO | null>(null);
	const [changesOpen, setChangesOpen] = useState(false);
	// The in-app editor (VS Code on the task's machine). Once loaded, the iframe
	// stays mounted and is only hidden — unmounting would drop unsaved buffers.
	const [editorSrc, setEditorSrc] = useState<string | null>(null);
	const [editorOpen, setEditorOpen] = useState(false);
	const [editorBusy, setEditorBusy] = useState<string | null>(null);
	// The browser on the task's box (its Chrome in noVNC). Kept mounted once
	// loaded, like the editor, so hiding it doesn't drop the VNC session.
	const [browserSrc, setBrowserSrc] = useState<string | null>(null);
	const [browserOpen, setBrowserOpenState] = useState(false);
	const [browserBusy, setBrowserBusy] = useState<string | null>(null);
	const browserVisit = useRef<{ taskId: string; signal: AbortSignal } | null>(null);
	const setBrowserOpen = useCallback(
		(open: boolean) => {
			if (open) openTaskBrowsers.add(task.id);
			else openTaskBrowsers.delete(task.id);
			if (browserVisit.current?.taskId === task.id) setBrowserOpenState(open);
		},
		[task.id],
	);
	// This task's live PTY sessions — agents and shells alike — supply its
	// terminal tabs. The daemon already owns as many per task as you like. Tagged with the task they were read for, because the render
	// right after you switch tasks still holds the previous task's list — reading
	// that as this task's would put a foreign terminal in the panel. `null` means
	// "not read yet", which the tab-fallback effect below must not mistake for
	// "this task has no sessions".
	const [loaded, setLoaded] = useState<{ taskId: string; sessions: SessionDTO[] } | null>(null);
	const sessions = loaded?.taskId === task.id ? loaded.sessions : null;
	const browserSession = sessions?.find((session) => session.terminalId === terminalId);
	const browserRoute = browserSession?.browserRoute;
	const ownBrowserTerminal = browserRoute === "own" || browserRoute === "own-unavailable" ? terminalId ?? undefined : undefined;
	const macSessions = browser.sessions.filter((s) => s.taskId === task.id && s.box === alias);
	const activeGrant = macSessions.find((s) => s.state === "allowed" && s.terminalId === terminalId);
	const usesMacBrowser = !ownBrowserTerminal && task.browserHost?.startsWith("mac:");
	const browserHostName = ownBrowserTerminal ? alias : task.browserHost?.replace(/^wss?:\/\//, "");
	const loadBrowser = useCallback(
		(signal: AbortSignal, offerInstall?: () => Promise<boolean>) =>
			run(async () => {
				setBrowserBusy("Opening the browser…");
				try {
					let view: { url: string };
					try {
						view = await window.ateam.browser.view(task.id, ownBrowserTerminal);
					} catch (e) {
						if (signal.aborted) return;
						// Only clicking the globe can prompt for an install.
						if (
							task.browserHost ||
							!offerInstall ||
							!String(e).includes(BROWSER_NOT_INSTALLED_ERROR)
						)
							throw e;
						const ok = await offerInstall();
						if (signal.aborted) return;
						if (!ok) {
							setBrowserOpen(false);
							return;
						}
						setBrowserBusy(`Installing the browser on "${alias}". This takes a few minutes…`);
						await window.ateam.browser.install(task.id).catch((err) => {
							// Older boxes include the manual install command in the original error.
							throw /Unknown method/.test(String(err)) ? e : err;
						});
						if (signal.aborted) return;
						view = await window.ateam.browser.view(task.id, ownBrowserTerminal);
					}
					if (!signal.aborted) setBrowserSrc(view.url);
				} catch (e) {
					if (signal.aborted) return;
					if (offerInstall) setBrowserOpen(false);
					else setBrowserOpenState(false);
					if (/Unknown method/.test(String(e)))
						throw new Error(`Update Ateam on "${alias}" to open its browser here.`);
					throw e;
				} finally {
					if (!signal.aborted) setBrowserBusy(null);
				}
			}),
		[alias, run, setBrowserOpen, task.id, task.browserHost, ownBrowserTerminal],
	);
	useLayoutEffect(() => {
		const visit = new AbortController();
		browserVisit.current = { taskId: task.id, signal: visit.signal };
		const open = alias !== null && !usesMacBrowser && openTaskBrowsers.has(task.id);
		// Discard the previous task's iframe before the panel paints.
		setBrowserSrc(null);
		setBrowserBusy(null);
		setBrowserOpenState(open);
		if (open) void loadBrowser(visit.signal);
		return () => visit.abort();
	}, [alias, task.id, loadBrowser, usesMacBrowser]);
	// Dock the agent terminal as a right sidebar while the editor or the changes
	// view owns the main area — the agent keeps working in view instead of
	// vanishing behind it. Default on; the left-sidebar variant was left out.
	const [termSide, setTermSide] = useState(() => localStorage.getItem("ateam.termSide") !== "0");
	const toggleTermSide = () =>
		setTermSide((s) => {
			localStorage.setItem("ateam.termSide", s ? "0" : "1");
			return !s;
		});
	const [viewFile, setViewFile] = useState<string | null>(null);
	const [savedPages, setSavedPages] = useState<{ taskId: string; pages: TaskPageDTO[] } | null>(
		null,
	);

	const [companion, setCompanionState] = useState<TaskCompanion | null>(
		() => taskCompanions.get(task.id) ?? null,
	);
	const setCompanion = (next: TaskCompanion | null) => {
		if (next) taskCompanions.set(task.id, next);
		else taskCompanions.delete(task.id);
		setCompanionState(next);
	};
	const [, rerender] = useReducer((n: number) => n + 1, 0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: only artifact identity/revision changes require a reload; hook events recreate task.page too.
	useEffect(() => {
		let cancelled = false;
		const latest = task.page;
		void (window.ateam.tasks.pages?.(task.id) ?? Promise.resolve(latest ? [latest] : []))
			.then((pages) => {
				if (!cancelled) setSavedPages({ taskId: task.id, pages });
			})
			.catch((error) => {
				// Older engines know only the latest page. Other failures reach the toast.
				if (cancelled) return;
				setSavedPages({ taskId: task.id, pages: latest ? [latest] : [] });
				if (!String(error).includes("Unknown method"))
					void run(async () => {
						throw error;
					});
			});
		return () => {
			cancelled = true;
		};
	}, [task.id, task.page?.id, task.page?.at, run]);
	const pages = savedPages?.taskId === task.id ? [...savedPages.pages] : [];
	if (task.page) {
		const at = pages.findIndex((page) => page.id === task.page?.id);
		if (at < 0) pages.push(task.page);
		else pages[at] = task.page;
	}
	const questionPages = new Set([
		task.question?.pageId,
		...(task.queuedQuestions ?? []).map((q) => q.pageId),
	]);
	// A question's page is the form for answering it, drawn by the question's card:
	// its buttons answer nothing in a tab. So it is never one, pending or not (an
	// answered one is deleted by the engine, but an older engine keeps it, and
	// this list can be older than the engine's).
	const isQuestionPage = (page: TaskPageDTO) => !!page.fromQuestion || questionPages.has(page.id);
	const pageTabs = pages.filter(
		(page) => !isQuestionPage(page) && pageChoices.get(page.id) !== false,
	);
	const side = companion?.taskId === task.id ? companion : null;

	// Tabs that were open when the app last went down. Same tagging rule as
	// `loaded`: the render right after a task switch still holds the previous
	// task's list. An empty array is the honest default here — unlike `sessions`,
	// nothing decides anything from "this task has none".
	const [dead, setDead] = useState<{ taskId: string; sessions: SessionDTO[] } | null>(null);
	const restorable = dead?.taskId === task.id ? dead.sessions : [];

	// Selecting another task closes the changes view — and leaves the previous
	// task's editor behind: the panel isn't remounted per task, so the iframe
	// would keep showing the old worktree (worst after a rename, where that
	// folder no longer exists). Close both; the next open resolves the new
	// task's own URL.
	// biome-ignore lint/correctness/useExhaustiveDependencies: task.id is the trigger, not a value the body reads — the resets must run on every task switch.
	useEffect(() => {
		setChangesOpen(false);
		setViewFile(null);
		setCompanionState(taskCompanions.get(task.id) ?? null);
		setEditorOpen(false);
		setEditorSrc(null);
		setEditorBusy(null);
	}, [task.id]);

	const refreshSessions = useCallback(async () => {
		const taskId = task.id;
		const [live, stranded] = await Promise.all([
			window.ateam.pty.listForTask(taskId),
			window.ateam.pty.listRestorable(taskId),
		]);
		// The engine hands these back latest-first; reverse so the strip reads
		// oldest → newest — a new session then appends on the right instead of
		// shuffling the tabs already open.
		const ordered = live.reverse();
		const orderedDead = stranded.reverse();
		setLoaded({ taskId, sessions: ordered });
		setDead({ taskId, sessions: orderedDead });
		return { live: ordered, restorable: orderedDead };
	}, [task.id]);

	useEffect(() => {
		void refreshSessions();
		// A session opened in another window is announced as a task update (see the
		// engine's spawn handlers), and one ending anywhere arrives as a pty exit.
		const offUpdated = window.ateam.events.onTaskUpdated((t) => {
			if (t.id === task.id) void refreshSessions();
		});
		const offExit = window.ateam.pty.onExit(() => void refreshSessions());
		return () => {
			offUpdated();
			offExit();
		};
	}, [task.id, refreshSessions]);

	const diffSeqRef = useRef(0);
	const fetchDiff = useCallback(() => {
		const seq = ++diffSeqRef.current;
		void window.ateam.git.diff(task.id).then(
			(d) => {
				if (diffSeqRef.current === seq) setDiff(d);
			},
			() => {},
		);
	}, [task.id]);

	const refreshDiff = useCallback(() => {
		fetchDiff();
		void window.ateam.git.status(task.id).catch(() => {});
	}, [task.id, fetchDiff]);

	useEffect(() => {
		setDiff(null);
		refreshDiff();
	}, [refreshDiff]);

	// Keep the focused panel's diff fresh while staying on the task: re-fetch
	// when the agent finishes a turn, when the server writes a newer gitStatus
	// snapshot (Stop, background sweep, external merge, another window's git
	// action), or when the app window regains focus.
	const prevDiffSignalRef = useRef<{
		taskId: string;
		busy: boolean;
		gitUpdatedAt: number | undefined;
	}>({
		taskId: task.id,
		busy: task.agentStatus === "running",
		gitUpdatedAt: task.gitStatus?.updatedAt,
	});
	useEffect(() => {
		const prev = prevDiffSignalRef.current;
		const busy = task.agentStatus === "running";
		const gitUpdatedAt = task.gitStatus?.updatedAt;
		prevDiffSignalRef.current = { taskId: task.id, busy, gitUpdatedAt };
		if (prev.taskId !== task.id) return;
		if ((prev.busy && !busy) || (gitUpdatedAt !== undefined && gitUpdatedAt !== prev.gitUpdatedAt)) {
			fetchDiff();
		}
	}, [task.id, task.agentStatus, task.gitStatus?.updatedAt, fetchDiff]);

	useEffect(() => {
		window.addEventListener("focus", refreshDiff);
		return () => window.removeEventListener("focus", refreshDiff);
	}, [refreshDiff]);

	const launch = useCallback(
		(yolo: boolean, resume = false, agent = fallbackAgentId) =>
			run(async () => {
				const { terminalId: tid } = await window.ateam.pty.spawnAgent({
					taskId: task.id,
					agentId: agent,
					yolo,
					resume,
				});
				await refreshSessions();
				setTerminal(tid);
			}),
		[task.id, fallbackAgentId, run, setTerminal, refreshSessions],
	);

	/**
	 * Bring a stranded tab back: a new terminal running the SAME conversation.
	 * Mirrors `launch` in using `setTerminal` rather than `showTerminal` — this
	 * also runs from the fallback effect below, which must not yank you out of
	 * the editor.
	 */
	const restoreTab = useCallback(
		(session: SessionDTO) =>
			run(async () => {
				const { terminalId: tid } = await window.ateam.pty.restoreSession({
					taskId: task.id,
					terminalId: session.terminalId,
				});
				await refreshSessions();
				setTerminal(tid);
			}),
		[task.id, run, setTerminal, refreshSessions],
	);

	/**
	 * "Resume last conversation": the newest tab a restart stranded, brought back
	 * by id, and failing that the newest conversation in the worktree. Same choice
	 * the tab-fallback effect makes below — this is the button for when that
	 * effect has already had its one go, or the task's column rules it out.
	 * Leaves the editor, like every other user gesture that shows a terminal.
	 */
	const resumeLast = useCallback(() => {
		setEditorOpen(false);
		setBrowserOpen(false);
		const newest = [...restorable].reverse().find((s) => s.agentId !== "shell");
		if (newest) void restoreTab(newest);
		else void launch(false, true);
	}, [restorable, restoreTab, launch, setBrowserOpen]);

	// Keep the active tab pointed at something real. Covers (re)opening a task
	// with surviving daemon sessions, and a session ending — its tab disappears
	// and the newest survivor takes focus. With no agent left, resume the agent's
	// last conversation if the task is still active work (running or awaiting
	// input). With shells still open that happens only on opening the task, or
	// for the agent tab you were looking at, never in place of a live tab you
	// are on (conversationToResume). Terminal columns (review/merged) are left
	// alone: there a relaunch is a deliberate act via the + menu, not a side
	// effect of opening the task.
	//
	// The one thing `sessions` alone must never settle is "this task has none".
	// A spawn announces itself as a task update — the very event that flips the
	// column to "running" — and that render arrives BEFORE the listForTask it
	// also triggers comes back. Concluding "running, nothing alive" from that
	// stale-empty list is how creating a task opened a second, redundant
	// "--continue" tab beside the one the composer had just launched. So an empty
	// list is re-read before anything is torn down or relaunched, and only when
	// the answer can still change something — otherwise every task that
	// legitimately has no sessions would re-read itself in a loop.
	const autoResumedRef = useRef<string | null>(null);
	useEffect(() => {
		if (!sessions) return; // list not read yet — don't judge the task by it
		const next = activeTerminal(sessions, terminalId);
		const resumable =
			(task.column === "running" || task.column === "needs_attention") &&
			autoResumedRef.current !== task.id;
		// Something to bring back instead of settling on `next`: judged on this
		// list, and re-read below before anything is spawned.
		const wake = resumable && conversationToResume(sessions, restorable, terminalId) !== null;
		if (next && !wake) {
			if (next !== terminalId) setTerminal(next);
			return;
		}
		if (!next && terminalId === null && !resumable) return;
		let cancelled = false;
		void refreshSessions().then(({ live, restorable: stranded }) => {
			if (cancelled) return;
			if (!live.length && terminalId !== null) setTerminal(null);
			if (!resumable) return;
			// Prefer the newest tab that was actually open when it went down or
			// was reaped: it resumes THAT conversation by id. "latest" is the
			// fallback for a task with nothing at all left, and can only reach the
			// newest conversation in the worktree, whichever tab that was.
			const target = conversationToResume(live, stranded, terminalId);
			if (!target) return; // settled after all: the next run shows what is live
			autoResumedRef.current = task.id;
			if (target === "latest") void launch(false, true);
			else void restoreTab(target);
		});
		return () => {
			cancelled = true;
		};
	}, [
		task.id,
		task.column,
		sessions,
		restorable,
		terminalId,
		setTerminal,
		launch,
		restoreTab,
		refreshSessions,
	]);

	// The agent the work comes from: the selected tab's, else the newest agent tab's.
	const continueWithAnother = () => {
		const tabs = (sessions ?? []).filter((s) => runsAgent(s));
		const from = tabs.find((s) => s.terminalId === terminalId) ?? tabs[0];
		const label = agents.find((a) => a.id === from?.agentId)?.label ?? null;
		const envAvailable = envAgents[alias ?? "local"];
		const to =
			agents.find(
				(a) => (envAvailable ? envAvailable.includes(a.id) : a.available) && a.id !== from?.agentId,
			)?.id ?? fallbackAgentId;
		setHandoff({ prompt: handoffPrompt({ from: label }), agentId: to });
		setSessionComposerOpen(true);
	};

	// "+ → New agent session…": the task-creation composer minus name/branch/machine.
	// Launches into THIS task's worktree, so the prompt, attachments, agent and YOLO
	// all mean the same as they do on a new task — only the branch isn't new.
	const composeSession = (input: {
		prompt: string;
		agentId: string;
		accountId?: string;
		model?: string;
		effort?: Effort;
		yolo: boolean;
		files: string[];
	}) =>
		run(async () => {
			setSessionComposerOpen(false);
			setHandoff(null);
			const {
				terminalId: tid,
				model,
				effort,
			} = await window.ateam.pty.spawnAgent({
				taskId: task.id,
				agentId: input.agentId,
				...(input.accountId ? { accountId: input.accountId } : {}),
				model: input.model,
				effort: input.effort,
				yolo: input.yolo,
				prompt: input.prompt || undefined,
				files: input.files.length ? input.files : undefined,
			});
			await refreshSessions();
			showTerminal(tid);
			const notes: string[] = [];
			if (input.model && model !== input.model) {
				notes.push(`Model: ${modelLabel(model ?? null)}`);
			}
			if (input.effort && effort !== input.effort) {
				notes.push(`Effort: ${effortLabel(effort ?? null)}`);
			}
			if (notes.length > 0) {
				onAnnounce?.(`Started session · ${notes.join(" · ")}`);
			}
		});

	const shell = () =>
		run(async () => {
			const { terminalId: tid } = await window.ateam.pty.spawnShell({
				taskId: task.id,
			});
			await refreshSessions();
			showCompanionTerminal(tid);
		});

	const commit = () =>
		run(async () => {
			const msg = await ask("Commit message");
			if (!msg) return;
			await window.ateam.git.commit(task.id, msg);
			refreshDiff();
		});

	/**
	 * Selecting a tab means "show me that terminal" — so it leaves whatever view
	 * is covering the terminal. Clicking a tab and seeing nothing change (because
	 * the editor still covered it) left no obvious way back out.
	 */
	const showTerminal = (tid: string | null) => {
		setCompanion(null);
		setTerminal(tid);
		setEditorOpen(false);
		setBrowserOpen(false);
		setChangesOpen(false);
	};

	const showCompanionTerminal = (tid: string) => {
		if (!terminalId || tid === terminalId) {
			showTerminal(tid);
			return;
		}
		setCompanion({ taskId: task.id, kind: "terminal", id: tid });
		setEditorOpen(false);
		setBrowserOpen(false);
		setChangesOpen(false);
	};
	const openPage = (page: TaskPageDTO) => {
		choosePage(page.id, true);
		setCompanion({ taskId: task.id, kind: "page", id: page.id });
		setEditorOpen(false);
		setBrowserOpen(false);
		setChangesOpen(false);
	};
	const hidePage = (id: string) => {
		choosePage(id, false);
		if (side?.kind === "page" && side.id === id) setCompanion(null);
		rerender();
	};

	// The question card folded to one line, to read the terminal behind it. Held
	// by question id (a UUID), so the agent's next question opens unfolded.
	const [foldedQuestion, setFoldedQuestion] = useState<string | null>(null);
	const questionFolded = !!task.question && foldedQuestion === task.question.id;
	const toggleQuestion = () =>
		setFoldedQuestion(questionFolded ? null : (task.question?.id ?? null));

	const toggleChanges = () => {
		if (changesOpen) {
			setChangesOpen(false);
			return;
		}
		refreshDiff();
		setChangesOpen(true);
		setEditorOpen(false);
		setBrowserOpen(false);
		if (!viewFile && diff?.files[0]) setViewFile(diff.files[0].path);
	};

	const tabs = sessionTabs(sessions ?? [], agents, restorable);
	const activeSession =
		tabs.find(({ session }) => session.terminalId === terminalId)?.session ?? null;
	// The shown terminal runs an agent (not a shell): it gets the grammar check and skills.
	const agentTerminal = Boolean(activeSession && activeSession.agentId !== "shell");

	// A box task's browser beside its terminal: tabs to pick between the box's own
	// Chrome and the task's preferred one (Chrome on the Mac, or one a box shares),
	// and the box's Chrome as a miniature in the terminal's top right once the agent
	// has used it. Chrome on the Mac has no view to show, so its tab stands alone.
	const browserChoice =
		alias !== null &&
		!!task.browserHost &&
		!!terminalId &&
		(!!browserRoute || !!activeGrant || (agentTerminal && task.browserUsedAt != null));
	const browserMini =
		alias !== null &&
		!usesMacBrowser &&
		(!!ownBrowserTerminal || (agentTerminal && task.browserUsedAt != null));
	const browserLead = task.browserHost?.startsWith("mac:")
		? "Mac"
		: (task.browserHost?.replace(/^wss?:\/\//, "").replace(/:\d+$/, "") ?? "");
	// The miniature asks for the view quietly and keeps asking while the box's
	// browser may still be starting, as the phone does; a box that says it has no
	// browser, or an engine too old to show one, is not asked again. Only the globe
	// offers to install a browser.
	useEffect(() => {
		const visit = browserVisit.current;
		if (!browserMini || browserSrc || browserBusy || !visit || visit.taskId !== task.id) return;
		let live = true;
		let misses = 0;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const ask = () =>
			window.ateam.browser.view(task.id, ownBrowserTerminal).then(
				(view) => {
					if (live && !visit.signal.aborted) setBrowserSrc(view.url);
				},
				(e) => {
					if (!live || visit.signal.aborted) return;
					if (String(e).includes(BROWSER_NOT_INSTALLED_ERROR) || /Unknown method/.test(String(e)))
						return;
					timer = setTimeout(ask, MINI_RETRY_MS[Math.min(misses++, MINI_RETRY_MS.length - 1)]);
				},
			);
		void ask();
		return () => {
			live = false;
			clearTimeout(timer);
		};
	}, [browserMini, browserSrc, browserBusy, task.id, ownBrowserTerminal]);
	const openBrowserPanel = () => {
		setBrowserOpen(true);
		setEditorOpen(false);
		setChangesOpen(false);
	};

	// Whether a view covers the terminal, and whether the terminal instead docks
	// beside it (both open at once). Only when the toggle wants it.
	const mainViewOpen = editorOpen || browserOpen || changesOpen;
	const termDocked = termSide && mainViewOpen;

	const page = side?.kind === "page" ? pageTabs.find((page) => page.id === side.id) : undefined;
	const companionSession =
		side?.kind === "terminal" && side.id !== terminalId
			? tabs.find(({ session, live }) => live && session.terminalId === side.id)
			: undefined;
	const companionShown = !!(page || companionSession) && !mainViewOpen;
	const bodyRef = useRef<HTMLDivElement>(null);
	const [bodyWide, setBodyWide] = useState(false);
	useLayoutEffect(() => {
		const el = bodyRef.current;
		if (!el) return;
		const check = () => setBodyWide(el.clientWidth >= PAGE_SPLIT_MIN);
		check();
		const ro = new ResizeObserver(check);
		ro.observe(el);
		return () => ro.disconnect();
	}, []);
	const companionFills = companionShown && (!bodyWide || !terminalId);
	// Over the terminal, and only while the terminal is what the panel shows.
	const browserFloats =
		!mainViewOpen && !companionFills && (browserChoice || (browserMini && !!browserSrc));
	useLayoutEffect(() => {
		// A narrow pane covers the session. Typing must not reach a hidden agent.
		const active = document.activeElement;
		if (
			companionFills &&
			active instanceof HTMLElement &&
			bodyRef.current?.querySelector(".term-wrap")?.contains(active)
		)
			active.blur();
	}, [companionFills]);

	// Closing a tab kills its PTY — tabs are exactly the live sessions, so there
	// is no "closed but still running" state to explain. Confirm first when the
	// agent is mid-turn or holding a permission prompt, where a stray click would
	// throw away work in progress.
	const closeSession = (s: SessionDTO, label: string) =>
		run(async () => {
			if (s.status === "running" || s.status === "awaiting_input") {
				const ok = await confirm(
					`Close ${label}?`,
					"This session is still working. Closing kills it, and anything mid-turn is lost.",
				);
				if (!ok) return;
			}
			await window.ateam.pty.kill(s.terminalId);
			await refreshSessions();
		});

	// After toggling side/full, hand focus to the terminal so Enter goes to
	// the agent — not back into the toggle button.
	const setModeAndFocusTerm = (m: "side" | "full") => {
		onSetMode(m);
		requestAnimationFrame(() =>
			window.dispatchEvent(new CustomEvent("ateam:focus-terminal", { detail: terminalId })),
		);
	};

	return (
		<section className={`panel ${mode === "full" ? "full" : ""}`}>
			<div className="head">
				<div style={{ display: "flex", justifyContent: "space-between" }}>
					<span className="title">{task.name}</span>
					<span style={{ display: "flex", gap: 2 }}>
						{mode === "full" ? (
							<IconButton
								icon={Minimize2}
								label={collapseLabel}
								onClick={() => setModeAndFocusTerm("side")}
							/>
						) : (
							<IconButton
								icon={Maximize2}
								label="Expand to full width"
								onClick={() => setModeAndFocusTerm("full")}
							/>
						)}
						<IconButton icon={X} label="Close" onClick={onClose} />
					</span>
				</div>
				<TaskSummary task={task} />
				<BoardToolsNote task={task} />
				<UndeliveredNote task={task} />
				<BranchLine task={task} machine={alias} />
			</div>

			<div className="actions group/tab-row">
				{/* Left: this task's sessions and saved docs, and the `+` for another tab. What kind
				    of agent session you get is the composer's question, not a row of
				    buttons — so the row stays legible however many tabs are open. */}
				<div
					className="sess-tabs"
					role="tablist"
					aria-label="Task workspace"
					aria-multiselectable="true"
				>
					{tabs.map(({ session, label, live }) => (
						<div
							key={session.terminalId}
							className={`sess-tab ${!mainViewOpen && (session.terminalId === terminalId || companionSession?.session.terminalId === session.terminalId) ? "active" : ""} ${
								live ? "" : "restorable"
							}`}
						>
							<button
								type="button"
								role="tab"
								aria-selected={
									live &&
									!mainViewOpen &&
									(session.terminalId === terminalId ||
										companionSession?.session.terminalId === session.terminalId)
								}
								className="sess-tab-name"
								title={live ? label : `${label} — closed by a restart. Click to resume it.`}
								onClick={() => {
									// The tab already on screen folds the question card over it.
									if (
										live &&
										task.question &&
										session.terminalId === terminalId &&
										!mainViewOpen &&
										!companionShown
									) {
										toggleQuestion();
										return;
									}
									if (live) {
										if (session.agentId === "shell") showCompanionTerminal(session.terminalId);
										else showTerminal(session.terminalId);
										return;
									}
									setEditorOpen(false);
									setBrowserOpen(false);
									setChangesOpen(false);
									void restoreTab(session);
								}}
							>
								<span className="sess-tab-icon">
									<SessionIcon agentId={session.agentId} size={14} />
								</span>
								<span>{label}</span>
							</button>
							{live && terminalId && session.terminalId !== terminalId && (
								<button
									type="button"
									className="sess-tab-close"
									title={`Open ${label} beside the last session`}
									aria-label={`Open ${label} beside the last session`}
									onClick={() => showCompanionTerminal(session.terminalId)}
								>
									<Columns2 size={13} />
								</button>
							)}
							{/* A stranded tab has no process to kill, and it retires itself
							    after one run of the app — so it carries no close button. */}
							{live && (
								<button
									type="button"
									className="sess-tab-close"
									aria-label={`Close ${label}`}
									title={`Close ${label}`}
									onClick={() => closeSession(session, label)}
								>
									<X size={14} />
								</button>
							)}
						</div>
					))}
					{pageTabs.map((page) => (
						<div
							key={page.id}
							className={`sess-tab ${companionShown && side?.kind === "page" && side.id === page.id ? "active" : ""}`}
						>
							<button
								type="button"
								role="tab"
								className="sess-tab-name"
								aria-selected={companionShown && side?.kind === "page" && side.id === page.id}
								title={`Open ${page.title} beside the last session`}
								onClick={() => openPage(page)}
							>
								<FileText size={14} />
								<span>{page.title}</span>
							</button>
							<button
								type="button"
								className="sess-tab-close"
								title={`Hide ${page.title} tab (keeps the saved doc)`}
								aria-label={`Hide ${page.title} tab`}
								onClick={() => hidePage(page.id)}
							>
								<X size={14} />
							</button>
						</div>
					))}
				</div>
				<Menu
					icon={Plus}
					label="New tab"
					className="ml-2 opacity-0 group-hover/tab-row:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100"
					items={[
						{
							label: "New agent session…",
							icon: Play,
							onClick: () => setSessionComposerOpen(true),
						},
						{
							label: "Continue with another agent…",
							icon: Forward,
							onClick: continueWithAnother,
						},
						{ label: "Terminal", icon: SquareTerminal, onClick: shell },
						{ label: "Resume last conversation", icon: History, onClick: resumeLast },
						...pages
							.filter((page) => pageChoices.get(page.id) === false && !isQuestionPage(page))
							.map((page) => ({
								label: `Reopen ${page.title}`,
								icon: FileText,
								onClick: () => openPage(page),
							})),
					]}
				/>

				<span className="spacer" />

				<IconButton
					icon={VscodeLogo}
					active={editorOpen}
					label={editorOpen ? "Back to terminal" : "Edit files (VS Code on the task's machine)"}
					onClick={() => {
						if (editorOpen) {
							setEditorOpen(false);
							return;
						}
						void run(async () => {
							// Resolve on every open — never trust the cached src. The
							// worktree can move (a rename leaves the old ?folder= pointing
							// nowhere, and a stale cache would reopen that missing folder
							// for every task after it). Setting an identical src is a
							// React no-op, so a plain re-open doesn't reload the iframe.
							setEditorOpen(true);
							setBrowserOpen(false);
							setChangesOpen(false);
							setEditorBusy("Opening the editor…");
							try {
								let res = await window.ateam.editor.open(task.id);
								if ("needsInstall" in res) {
									// Inline coding is optional — nothing is installed without a yes.
									const where = alias === null ? "this Mac" : `"${alias}"`;
									const ok = await confirm(
										"Install the inline editor?",
										`Inline coding runs VS Code (code-server) on ${where} — a one-time, user-space install (~200 MB, no root). Install it now? It takes about a minute.`,
									);
									if (!ok) {
										setEditorOpen(false);
										return;
									}
									setEditorBusy(`Installing the inline editor on ${where}…`);
									await window.ateam.editor.install(task.id);
									res = await window.ateam.editor.open(task.id);
									if ("needsInstall" in res)
										throw new Error("Install finished but the editor is still missing.");
								}
								setEditorSrc(`${res.url}/?folder=${encodeURIComponent(task.worktreePath)}`);
							} catch (e) {
								// Back to the terminal — a blank editor pane would hide it.
								setEditorOpen(false);
								throw e;
							} finally {
								setEditorBusy(null);
							}
						});
					}}
				/>
				{/* The terminal only docks BESIDE something. With no view over it, it is
				    already full width (`termDocked || !mainViewOpen` below), so the
				    toggle changes nothing and offering it says otherwise. */}
				{mainViewOpen && (
					<IconButton
						icon={termSide ? PanelRightFilled : PanelRight}
						active={termSide}
						label={termSide ? "Hide terminal sidebar" : "Show terminal sidebar"}
						onClick={toggleTermSide}
					/>
				)}
				{/* Handing the worktree to the real VS Code belongs to the editor, so it
				    appears with it rather than sitting in the toolbar of a task nobody
				    is editing. */}
				{editorOpen && (
					<IconButton
						icon={ExternalLink}
						label={
							alias === null
								? "Open worktree in your editor"
								: `Open worktree in your editor (Remote-SSH: ${alias})`
						}
						onClick={() =>
							run(async () => {
								// Optional on the API surface (the phone omits it) — the desktop
								// preload always provides it.
								const res = await window.ateam.utils.openInEditor?.(task.worktreePath, alias);
								if (res && !res.ok) throw new Error(res.reason);
							})
						}
					/>
				)}
				{/* After the editor and its controls, not between them: each app keeps its
				    own controls beside it. This is the browser half of "hand this task to
				    a real app" — your own Chrome, so every session it holds is already
				    signed in and an agent never meets a login wall on its first useful
				    step. Its own controls will land to the right of it in turn. */}
				{/* Offered only where it can work, which is what the optional binding
				    means (see the protocol's note on `openBrowser`). Without this the
				    `?.` call swallows a missing binding and the button just does
				    nothing when clicked — which is exactly how it looks when a dev
				    session hot-reloads this file while the preload stays behind. */}
				{/* A task on a box drives the box's own Chrome, so there the button
				    opens that browser in a panel instead of raising this Mac's. */}
				{usesMacBrowser ? null : alias !== null ? (
					<IconButton
						icon={Globe}
						active={browserOpen}
						label={
							browserOpen ? "Back to terminal" : `Open the browser on "${browserHostName ?? alias}"`
						}
						onClick={() => {
							if (browserOpen) {
								setBrowserOpen(false);
								return;
							}
							setBrowserOpen(true);
							setEditorOpen(false);
							setChangesOpen(false);
							const visit = browserVisit.current;
							if (!visit || browserSrc || browserBusy) return;
							void loadBrowser(visit.signal, () =>
								confirm(
									`Install a browser on "${alias}"?`,
									`The agents on "${alias}" get a Chrome of their own, which you can watch and take over in this panel. Ateam installs Chrome, a virtual desktop and noVNC there with apt, so the box needs passwordless sudo and x86_64 Debian or Ubuntu. It takes a few minutes.`,
								),
							);
						}}
					/>
				) : (
					window.ateam.utils.openBrowser && (
						<IconButton
							icon={Globe}
							label="Open Chrome (the browser your agents drive)"
							onClick={() =>
								run(async () => {
									const res = await window.ateam.utils.openBrowser?.(alias);
									if (res && !res.ok) throw new Error(res.reason);
								})
							}
						/>
					)
				)}
				<IconButton icon={GitCommitVertical} label="Commit all changes" onClick={commit} />
				<IconButton
					icon={ArrowUp}
					label="Push branch to origin"
					onClick={() =>
						run(async () => {
							await window.ateam.git.push(task.id);
							refreshDiff();
						})
					}
				/>
				<IconButton
					icon={ArrowDownToLine}
					label="Update from base branch"
					onClick={() =>
						run(async () => {
							const r = await window.ateam.git.update(task.id);
							refreshDiff();
							if (r.status === "conflicts") {
								throw new Error(
									`Update hit conflicts in ${r.conflicts.join(", ")}. Resolve them in the worktree.`,
								);
							}
						})
					}
				/>
				<IconButton
					icon={GitMerge}
					label="Merge via PR (squash) + update local main"
					onClick={() =>
						run(async () => {
							const r = await window.ateam.git.merge(task.id, "squash");
							refreshDiff();
							// \`run\` shows a thrown error as the toast; a merge that did not
							// happen used to come back as a value and vanish.
							if (!r.ok) throw new Error(describeMergeResult(r).replace(/^Ateam: /, ""));
						})
					}
				/>
				<Menu
					items={[
						...waitActions,
						...(pinAction ? [pinAction] : []),
						{
							label: "Remove task & worktree",
							icon: Trash2,
							danger: true,
							confirm: "Click again to delete",
							onClick: onDelete,
						},
					]}
				/>

				<DiffStat diff={diff} open={changesOpen} onToggle={toggleChanges} />
			</div>

			<MacBrowserRequests
				sessions={macSessions.filter((s) => s.state === "pending")}
				loadError={browser.error}
				onAllowed={(id) => {
					if (id !== terminalId) showTerminal(id);
				}}
			/>
			{task.question && (
				<div className="panel-question">
					<QuestionCard
						key={task.question.id}
						task={task}
						folded={questionFolded}
						onFold={toggleQuestion}
					/>
				</div>
			)}
			{!!task.proposals?.length && (
				<ProposalStrip
					proposals={task.proposals}
					onOpen={onOpenProposal}
					onDismiss={(proposalId) =>
						void run(async () => {
							await window.ateam.tasks.clearProposal({
								taskId: task.id,
								proposalId,
								outcome: "dismissed",
							});
						})
					}
				/>
			)}
			{!!task.terminalProposals?.length && (
				<TerminalProposalStrip
					proposals={task.terminalProposals}
					shellTabs={tabs
						.filter((t) => t.live && t.session.agentId === "shell")
						.map((t) => ({ terminalId: t.session.terminalId, label: t.label }))}
					onRun={(proposalId, command, targetTerminalId) =>
						run(async () => {
							const { terminalId: tid } = await window.ateam.tasks.runTerminalProposal({
								taskId: task.id,
								proposalId,
								command,
								terminalId: targetTerminalId,
							});
							await refreshSessions();
							showCompanionTerminal(tid);
						})
					}
					onDismiss={(proposalId) =>
						void run(async () => {
							await window.ateam.tasks.dismissTerminalProposal({
								taskId: task.id,
								proposalId,
							});
						})
					}
				/>
			)}
			<div className={`panel-body${termDocked ? " docked-term" : ""}`} ref={bodyRef}>
				{/* Keep the terminal mounted (xterm state survives) while the
				    changes view is open — just hide it, or dock it beside the
				    view when the sidebar toggle is on. */}
				<div
					className="term-wrap"
					style={{ display: (termDocked || !mainViewOpen) && !companionFills ? "flex" : "none" }}
				>
					{terminalId ? (
						<TerminalView
							terminalId={terminalId}
							autoFocus={!companionShown && !mainViewOpen}
							grammar={agentTerminal}
							skills={agentTerminal}
							onAddSkill={alias === null ? addSkill : undefined}
							quotaSlot={
								agentTerminal && activeSession && accountsState && quotaMachines ? (
									<TerminalQuotaBar
										alias={alias}
										agentId={activeSession.agentId}
										accountId={activeSession.accountId}
										machines={quotaMachines}
										accountsState={accountsState}
										envAgents={envAgents}
										onOpenAgentSettings={onOpenAgentSettings}
									/>
								) : undefined
							}
							showDone={task.column === "review"}
							onDone={() =>
								run(async () => {
									await window.ateam.tasks.setColumn(task.id, "merged");
								})
							}
						/>
					) : (
						<>
							<div className="term term-empty">
								<button type="button" onClick={resumeLast}>
									<History size={13} />
									Resume last conversation
								</button>
								<span className="muted">or open a tab with + to start a terminal</span>
							</div>
						</>
					)}
				</div>

				{sessionComposerOpen && (
					<PromptComposer
						agents={agents}
						variant="session"
						sessionAlias={alias}
						sessionProjectId={task.projectId}
						sessionTaskId={task.id}
						sessionSkew={engineProtocol}
						defaultAgentId={handoff?.agentId ?? fallbackAgentId}
						initialPrompt={handoff?.prompt}
						envAgents={envAgents}
						accountsByMachine={accountsState?.snapshots}
						onInstallAgent={onInstallAgent}
						onClose={() => {
							setSessionComposerOpen(false);
							setHandoff(null);
						}}
						onCreate={composeSession}
					/>
				)}

				{(editorSrc || editorBusy) && (
					<div className="editor-wrap" style={{ display: editorOpen ? "flex" : "none" }}>
						{/* VS Code web (code-server) on the task's engine, scoped to the worktree. */}
						{editorSrc ? (
							<iframe className="editor-frame" src={editorSrc} title="Editor" />
						) : (
							<div className="muted" style={{ display: "grid", placeItems: "center", flex: 1 }}>
								{editorBusy}
							</div>
						)}
					</div>
				)}

				{(browserSrc || browserBusy || browserChoice) && (
					// One iframe whichever way it shows (the panel, or the miniature over
					// the terminal), so switching only restyles it and noVNC never reconnects.
					<div
						className={
							browserOpen
								? "editor-wrap browser-wrap"
								: `browser-float${companionShown ? " beside-companion" : ""}`
						}
						style={{ display: browserOpen || browserFloats ? "flex" : "none" }}
					>
						{browserChoice && terminalId ? (
							<BrowserTabs
								key={terminalId}
								route={browserRoute}
								fallback={browserSession?.browserFallback}
								lead={browserLead}
								mac={!!task.browserHost?.startsWith("mac:")}
								grant={activeGrant}
								onSelect={async (target) => {
									await window.ateam.browser.selectSession(task.id, terminalId, target);
								}}
								onStop={() => {
									if (activeGrant)
										void run(() => window.ateamHost.macBrowserDecide(activeGrant.id, false));
								}}
							/>
						) : browserOpen && !ownBrowserTerminal && browserHostName ? (
							<div className="muted">Shared browser on {browserHostName}</div>
						) : null}
						{/* The box's Chrome, on its virtual desktop, in noVNC. */}
						{browserSrc ? (
							<div
								className={browserOpen ? "browser-frame" : "browser-mini"}
								style={browserOpen || browserMini ? undefined : { display: "none" }}
							>
								<iframe className="editor-frame" src={browserSrc} title="Browser" />
								{!browserOpen && (
									<button
										type="button"
										className="browser-mini-open"
										aria-label="Open the browser"
										title={`Open the browser on "${browserHostName ?? alias}"`}
										onClick={openBrowserPanel}
									/>
								)}
							</div>
						) : browserOpen ? (
							<div className="muted" style={{ display: "grid", placeItems: "center", flex: 1 }}>
								{browserBusy}
							</div>
						) : null}
					</div>
				)}

				{changesOpen && (
					<div className="changes-view">
						<ChangesPane
							taskId={task.id}
							diff={diff}
							selected={viewFile}
							onSelect={setViewFile}
							onRefresh={refreshDiff}
						/>
						<div className="changes-diff">
							{viewFile ? (
								<FileDiffView
									taskId={task.id}
									file={viewFile}
									split={mode === "full"}
									onClose={() => setChangesOpen(false)}
								/>
							) : (
								<div className="muted" style={{ display: "grid", placeItems: "center", flex: 1 }}>
									Select a file to see its diff
								</div>
							)}
						</div>
					</div>
				)}

				{page && companionShown && (
					<div className={`page-pane${companionFills ? " fills" : ""}`}>
						<PageFrame
							key={`${page.id}:${page.at}`}
							taskId={task.id}
							pageId={page.id}
							title={page.title}
							onClose={() => setCompanion(null)}
						/>
					</div>
				)}
				{companionSession && companionShown && (
					<div className={`page-pane terminal-companion${companionFills ? " fills" : ""}`}>
						<div className="page-head">
							<SessionIcon agentId={companionSession.session.agentId} size={14} />
							<span className="page-title">{companionSession.label}</span>
							<IconButton
								icon={Maximize2}
								label="Focus this session"
								onClick={() => showTerminal(companionSession.session.terminalId)}
							/>
							<IconButton icon={X} label="Close split view" onClick={() => setCompanion(null)} />
						</div>
						<TerminalView
							terminalId={companionSession.session.terminalId}
							grammar={companionSession.session.agentId !== "shell"}
							skills={companionSession.session.agentId !== "shell"}
							onAddSkill={alias === null ? addSkill : undefined}
							quotaSlot={
								companionSession.session.agentId !== "shell" && accountsState && quotaMachines ? (
									<TerminalQuotaBar
										alias={alias}
										agentId={companionSession.session.agentId}
										accountId={companionSession.session.accountId}
										machines={quotaMachines}
										accountsState={accountsState}
										envAgents={envAgents}
										onOpenAgentSettings={onOpenAgentSettings}
									/>
								) : undefined
							}
						/>
					</div>
				)}
			</div>
		</section>
	);
}

/**
 * Which session a Mission Control tile is showing. `pinned` marks a tab the
 * viewer clicked, which is then kept for as long as that session lives. An
 * unpinned entry is resolved the moment the tile arrives on the visible page,
 * and absent (or pointing at a session that has since died) falls back to
 * activeTerminal.
 */
type TileTab = { terminalId: string; pinned: boolean };

export function MissionControl({
	page,
	onFlip,
	setPage,
	tasksReady,
	mode,
	shownByTask,
	setShownByTask,
	tasks,
	withBrowserRequest,
	agents,
	order,
	sidebarOrder,
	pins,
	gridKey,
	onPinEdit,
	layout,
	autoCount,
	onFitCount,
	syncSeq,
	onExpand,
	highlightId,
	onHighlight,
	jump,
	onJumpMissing,
	onReorder,
	onWake,
	onNewTask,
}: {
	page: number;
	onFlip?: () => void;
	setPage: Dispatch<SetStateAction<number>>;
	tasksReady: boolean;
	/** Which list `tasks` was drawn from; only the empty state and the New
	 *  task slot differ. */
	mode: "tasks" | "loops";
	/** Each tile's tab, keyed by task. Owned by App so it outlives this instance,
	 *  which is remounted on every project or mode switch. */
	shownByTask: Record<string, TileTab>;
	setShownByTask: Dispatch<SetStateAction<Record<string, TileTab>>>;
	tasks: TaskDTO[];
	withBrowserRequest?: (task: TaskDTO) => TaskDTO;
	/** Agent catalog, for naming a session's tab the way the task panel does. */
	agents: AgentDTO[];
	/** The rank tiles take on mount and on Sync; read at no other time. */
	order: string[];
	/** Current Tasks or Loops sidebar order for Auto. */
	sidebarOrder: string[];
	/** Manually placed slots, retained across visits until Refresh. */
	pins: McPins;
	gridKey: string;
	onPinEdit: (edit: PinEdit) => void;
	/** A fixed layout, or "auto": each page shaped to the grid's own size. */
	layout: McChoice;
	autoCount?: number | null;
	onFitCount?: (count: number) => void;
	/** Bumped by the Sync button: re-sort the tiles to `order` once. */
	syncSeq: number;
	onExpand: (task: TaskDTO, terminalId: string) => void;
	/** The tile drawn with the white edge. */
	highlightId: string | null;
	onHighlight: (taskId: string) => void;
	/** A sidebar click: page to this task's tile and focus its terminal. */
	jump: { id: string; seq: number } | null;
	/** The jumped-to task has no tile (no live session). */
	onJumpMissing: (taskId: string) => void;
	/** The tiles' order changed (a tile arrived, died, or was dragged). */
	onReorder: (tileIds: string[]) => void;
	/** Wakes the agent of a task dropped here with no tile; false if none started. */
	onWake: (task: TaskDTO) => Promise<boolean>;
	/** Opens the task composer. Absent when there is no project to create in. */
	onNewTask?: () => void;
}) {
	// One tile per TASK, not per session: a task with an agent and two shells is
	// one piece of work, and splaying it across three identically-titled tiles
	// told you nothing. The tile shows one session at a time and its tabs switch
	// between them. Creating and closing sessions stays in the task panel, where
	// the + and the ✕ live; a tile is a viewport onto work that already exists.
	const [placedTiles, setTiles] = useState<{ task: TaskDTO; sessions: SessionDTO[] }[]>([]);
	const [dragOrder, setDragOrder] = useState<string[] | null>(null);
	const dragging = dragOrder !== null;
	// Session discovery owns membership, while current task props own status
	// and recency. A slow session fetch cannot restore stale task metadata.
	const freshTiles = useMemo(() => {
		const current = new Map(tasks.map((t) => [t.id, t]));
		return placedTiles.flatMap((tile) => {
			const task = current.get(tile.task.id);
			if (!task) return [];
			const displayed = withBrowserRequest?.(task) ?? task;
			return [displayed === tile.task ? tile : { ...tile, task: displayed }];
		});
	}, [placedTiles, tasks, withBrowserRequest]);
	const pendingFocusRef = useRef<string | null>(null);
	const wakeTokens = useRef(new Map<string, string>());
	// Only a tab the viewer clicked outlives this grid. The ones it resolved by
	// itself are re-read when the next grid's tiles arrive, and left in place
	// they would paint the old tab for a frame before that.
	useEffect(
		() => () =>
			setShownByTask((m) => Object.fromEntries(Object.entries(m).filter(([, t]) => t.pinned))),
		[setShownByTask],
	);
	const tasksRef = useRef(tasks);
	tasksRef.current = tasks;

	// Auto shapes each page to the grid's size, so the grid measures itself:
	// once before the first paint, so no terminal mounts at a size Auto is
	// about to leave, then each time a resize settles. Mid-resize the tiles
	// just stretch, as they always have; the shape and the page size move once
	// the size holds still, because a refit redraws every agent and can
	// re-page the tiles. Measured under any layout, so picking Auto fits at once.
	const wrapRef = useRef<HTMLDivElement>(null);
	const [fit, setFit] = useState<{ area: McArea; capacity: number } | null>(null);
	useLayoutEffect(() => {
		const el = wrapRef.current;
		if (!el) return;
		const measure = () => {
			const area = { width: el.clientWidth, height: el.clientHeight };
			if (area.width === 0 || area.height === 0) return;
			setFit((f) =>
				f && f.area.width === area.width && f.area.height === area.height
					? f
					: { area, capacity: mcCapacity(area, f?.capacity) },
			);
		};
		measure();
		let timer = 0;
		const observer = new ResizeObserver(() => {
			window.clearTimeout(timer);
			timer = window.setTimeout(measure, MC_RESIZE_SETTLE_MS);
		});
		observer.observe(el);
		return () => {
			observer.disconnect();
			window.clearTimeout(timer);
		};
	}, []);

	// Pages instead of a scroll area: each layout shows a fixed number of tiles
	// at once (Auto, as many as its grid fits), and the rest live on further pages.
	const taskIds = useMemo(() => tasks.map((t) => t.id).sort().join(" "), [tasks]);
	const [loadedIds, setLoadedIds] = useState<string | null>(null);
	const loaded = loadedIds !== null;
	const pageReady = tasksReady && loadedIds === taskIds && (layout !== "auto" || fit !== null);
	const fitCount = Math.min(fit?.capacity ?? 1, MAX_MC_COUNT);
	useLayoutEffect(() => {
		onFitCount?.(fitCount);
	}, [fitCount, onFitCount]);
	const pageSize = layout === "auto" ? (autoCount ?? fitCount) : MC_PAGE_SIZE[layout];
	const pageCount = Math.max(1, Math.ceil(freshTiles.length / pageSize));
	// Clamp in-render (sessions can die, the layout can change page size) so a
	// stale page never shows an empty grid, then sync the state.
	const clampedPage = Math.min(page, pageCount - 1);
	useEffect(() => {
		if (pageReady && page !== clampedPage) setPage(clampedPage);
	}, [pageReady, page, clampedPage, setPage]);
	// Capture the committed slots so a sidebar change can hold the terminal
	// selected on this page. Refresh and switching layouts start a fresh order.
	const previousGrid = useRef({ ids: [] as string[], layout, syncSeq, pins });
	const tiles = useMemo(() => {
		if (layout !== "auto") return freshTiles;
		if (dragOrder) return orderMcTiles(freshTiles, {}, dragOrder);
		const prev = previousGrid.current;
		// Explicitly releasing the selected tile also releases its temporary focus hold.
		const released =
			highlightId && prev.pins[highlightId] !== undefined && pins[highlightId] === undefined;
		const held =
			prev.layout === layout && prev.syncSeq === syncSeq && !released
				? holdMcTile(pins, prev.ids, highlightId, clampedPage, pageSize)
				: pins;
		return orderMcTiles(freshTiles, held, sidebarOrder);
	}, [
		freshTiles,
		layout,
		dragOrder,
		syncSeq,
		pins,
		highlightId,
		clampedPage,
		pageSize,
		sidebarOrder,
	]);
	useLayoutEffect(() => {
		previousGrid.current = { ids: tiles.map((t) => t.task.id), layout, syncSeq, pins };
	}, [tiles, layout, syncSeq, pins]);
	const tilesRef = useRef(tiles);
	tilesRef.current = tiles;
	const pageRef = useRef(clampedPage);
	pageRef.current = clampedPage;
	const pageSizeRef = useRef(pageSize);
	pageSizeRef.current = pageSize;
	const pageCountRef = useRef(pageCount);
	pageCountRef.current = pageCount;
	// Last flip direction, read by the page transition so it slides the way a
	// scroll would have gone.
	const dirRef = useRef(0);
	const flip = useCallback(
		(d: number) => {
			dirRef.current = d;
			onFlip?.();
			setPage((p) => Math.max(0, Math.min(pageCountRef.current - 1, p + d)));
		},
		[setPage, onFlip],
	);
	// Ctrl+Up/Down flips pages, and Cmd+Up/Down too: a PC keyboard's "ctrl" is
	// macOS Control, but people read it as Cmd, so either works. Capture phase
	// so it wins over the focused xterm textarea, which means a tile's shell
	// never sees these while Mission Control is open. macOS binds Ctrl+Up/Down
	// to Mission Control / App Exposé by default and swallows them before the
	// app; remapping those in System Settings frees them.
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
			if (e.key === "ArrowDown") flip(1);
			else if (e.key === "ArrowUp") flip(-1);
			else return;
			e.preventDefault();
			e.stopPropagation();
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [flip]);

	// The base order for fixed layouts. Read on mount and when Sync is pressed; between those, tiles hold their slots however
	// the sidebar shuffles (agents finishing, statuses changing), so the tile
	// you are reaching for is the one you get. Tasks not in the rank sort last.
	const [rank, setRank] = useState(() => new Map(order.map((id, i) => [id, i])));
	// Snapshot during render, not in an effect, so the render that carries a
	// new syncSeq already carries the new rank and the forced re-sort uses it.
	const [syncSeen, setSyncSeen] = useState(syncSeq);
	if (syncSeen !== syncSeq) {
		setSyncSeen(syncSeq);
		setRank(new Map(order.map((id, i) => [id, i])));
	}

	// Latest unsorted tile list, kept so a re-sort (Sync) doesn't need a fresh
	// round of listForTask calls.
	const sessionsRef = useRef<{ task: TaskDTO; sessions: SessionDTO[] }[]>([]);
	const rankRef = useRef(rank);
	// Where the tile of a task dropped here with no tile goes once its agent is
	// up: before this tile, or at the end for null. Cleared when it arrives.
	const placeRef = useRef(new Map<string, string | null>());
	// The tasks whose wake is still under way (dropTask).
	const wakingTasksRef = useRef(new Set<string>());

	// Lay the collected sessions out. `force` (mount, Sync) sorts every tile by
	// the rank. Otherwise tiles keep the slots they have: a tile whose session
	// died leaves, and a task that just got a live session joins at the end
	// (by rank among ones arriving together), or where it was dropped, so
	// nothing already on screen moves except to close a gap or make room for it.
	const resort = useCallback((force = false) => {
		const r = rankRef.current;
		const byRank = (a: { task: TaskDTO }, b: { task: TaskDTO }): number =>
			(r.get(a.task.id) ?? Number.MAX_SAFE_INTEGER) - (r.get(b.task.id) ?? Number.MAX_SAFE_INTEGER);
		setTiles((prev) => {
			let next: { task: TaskDTO; sessions: SessionDTO[] }[];
			if (force) {
				// Stable sort; V8's stable sort keeps equal-rank ties in encounter order.
				next = [...sessionsRef.current].sort(byRank);
			} else {
				// Take the fresh tile objects, which carry the newly fetched task
				// DTOs and session lists, in the slots the old ones held.
				const fresh = new Map(sessionsRef.current.map((t) => [t.task.id, t]));
				const kept = prev.flatMap((t) => {
					const f = fresh.get(t.task.id);
					return f ? [f] : [];
				});
				const had = new Set(kept.map((t) => t.task.id));
				const arrived = sessionsRef.current.filter((t) => !had.has(t.task.id)).sort(byRank);
				next = placeArrivals(kept, arrived, (t) => t.task.id, placeRef.current);
			}
			// Keep the previous array when nothing moved so downstream renders
			// (and their terminals) see a stable identity.
			if (prev.length === next.length && prev.every((t, i) => t === next[i])) return prev;
			return next;
		});
	}, []);

	// A new rank (mount, Sync) is an explicit request for its order, so it
	// shows even when it only permutes the tiles already on screen. rankRef is
	// synced here (not at render time) so the effect legitimately depends on it.
	useEffect(() => {
		rankRef.current = rank;
		placeRef.current.clear();
		pendingFocusRef.current = null;
		resort(true);
	}, [rank, resort]);

	// Report the tiles' order so it outlives this visit: the next visit (or a
	// project switch back) lays them out exactly as they were left.
	const onReorderRef = useRef(onReorder);
	onReorderRef.current = onReorder;
	useEffect(() => {
		if (loaded) onReorderRef.current(tiles.map((t) => t.task.id));
		for (const t of tiles) placeRef.current.delete(t.task.id);
	}, [tiles, loaded]);

	// App already receives task updates, and reloads the task lists after a box
	// reconnects. Use those same DTOs for discovery so both paths stay in sync.
	const discovery = useRef<ReturnType<typeof watchMcSessions> | null>(null);
	useEffect(() => {
		const watcher = watchMcSessions(window.ateam.pty.listForTask, (tiles, ready) => {
			sessionsRef.current = tiles;
			resort();
			if (ready !== null) setLoadedIds(ready);
		});
		discovery.current = watcher;
		const offExit = window.ateam.pty.onExit(({ terminalId }) => watcher.exit(terminalId));
		return () => {
			offExit();
			watcher.dispose();
			discovery.current = null;
		};
	}, [resort]);
	useEffect(() => {
		discovery.current?.sync(tasks, taskIds);
	}, [tasks, taskIds]);

	// The tiles this page actually shows. Computed before the empty-state return
	// so the arrival effect below runs on every render, as hooks must.
	const visible = tiles.slice(clampedPage * pageSize, clampedPage * pageSize + pageSize);
	const visibleRef = useRef(visible);
	visibleRef.current = visible;
	// Task ids on screen, in order: the effect's dependency, so it fires exactly
	// when the visible set changes and not on every session refresh.
	const onScreen = visible.map((t) => t.task.id).join(" ");
	const onScreenRef = useRef<Set<string>>(new Set());

	// A tile ARRIVING on the visible page — promoted by a reorder, or paged to —
	// lands on the session that most recently did something (activeTerminal with
	// no pick). That resolution is then held while the tile stays on screen: the
	// tab must not swap under someone reading it, or worse, mid-sentence into it,
	// because the task's other agent stirred. So this is deliberately not live:
	// it re-reads the room only at the moment the room changes.
	useEffect(() => {
		const ids = onScreen ? onScreen.split(" ") : [];
		const arriving = ids.filter((id) => !onScreenRef.current.has(id));
		onScreenRef.current = new Set(ids);
		if (arriving.length === 0) return;
		const sessionsById = new Map(visibleRef.current.map((t) => [t.task.id, t.sessions]));
		setShownByTask((m) => {
			let next = m;
			for (const id of arriving) {
				const sessions = sessionsById.get(id);
				if (!sessions) continue;
				const cur = m[id];
				// A tab the viewer chose outranks the news, until its session dies.
				if (cur?.pinned && sessions.some((s) => s.terminalId === cur.terminalId)) continue;
				const pick = activeTerminal(sessions, null);
				if (!pick || cur?.terminalId === pick) continue;
				if (next === m) next = { ...m };
				next[id] = { terminalId: pick, pinned: false };
			}
			return next;
		});
	}, [onScreen, setShownByTask]);

	// Each tile's changes, for its +N -N and its changes view. Kept per task for
	// the grid's life, so flipping pages doesn't run git again for tiles already
	// counted.
	const [diffs, setDiffs] = useState<Record<string, DiffResultDTO>>({});
	// The tiles showing their changes instead of their terminal, each with the
	// file whose diff is open (null: the file list).
	const [changesOf, setChangesOf] = useState<Record<string, string | null>>({});
	const diffSeqRef = useRef(new Map<string, number>());
	const fetchDiff = useCallback((taskId: string) => {
		// Numbered, so an older answer landing after a newer one is dropped.
		const seq = (diffSeqRef.current.get(taskId) ?? 0) + 1;
		diffSeqRef.current.set(taskId, seq);
		window.ateam.git.diff(taskId).then(
			(d) => {
				if (diffSeqRef.current.get(taskId) === seq) setDiffs((m) => ({ ...m, [taskId]: d }));
			},
			// An unreachable box or an engine without git: the tile shows no stat.
			() => {},
		);
	}, []);
	// Deduplicate back-to-back pointerDown + focus on a single tile click.
	const tileTouchRef = useRef(new Map<string, number>());
	const refreshTile = useCallback(
		(taskId: string, opts?: { force?: boolean }) => {
			const now = Date.now();
			if (!opts?.force && now - (tileTouchRef.current.get(taskId) ?? 0) < 1000) return;
			tileTouchRef.current.set(taskId, now);
			fetchDiff(taskId);
			void window.ateam.git.status(taskId).catch(() => {});
		},
		[fetchDiff],
	);
	const touchTile = useCallback(
		(taskId: string) => {
			onHighlight(taskId);
			refreshTile(taskId);
		},
		[onHighlight, refreshTile],
	);
	// When to count a tile's changes: the first time it is on screen, when its
	// agent finishes a turn (leaves "running"), or when the server writes a
	// newer gitStatus snapshot (Stop, background sweep, git action). Turns and
	// gitStatus are read from `tasks`, the app's live list.
	const busyRef = useRef(new Map<string, boolean>());
	const gitUpdatedAtRef = useRef(new Map<string, number | undefined>());
	const countedRef = useRef(new Set<string>());
	const statusSeededRef = useRef(new Set<string>());
	useEffect(() => {
		for (const task of tasks) {
			const busy = task.agentStatus === "running";
			if (busyRef.current.get(task.id) && !busy) countedRef.current.delete(task.id);
			busyRef.current.set(task.id, busy);
			const updatedAt = task.gitStatus?.updatedAt;
			if (
				gitUpdatedAtRef.current.has(task.id) &&
				updatedAt !== undefined &&
				updatedAt !== gitUpdatedAtRef.current.get(task.id)
			) {
				countedRef.current.delete(task.id);
			}
			gitUpdatedAtRef.current.set(task.id, updatedAt);
		}
		for (const id of onScreen ? onScreen.split(" ") : []) {
			if (countedRef.current.has(id)) continue;
			countedRef.current.add(id);
			fetchDiff(id);
			if (!statusSeededRef.current.has(id)) {
				statusSeededRef.current.add(id);
				void window.ateam.git.status(id).catch(() => {});
			}
		}
	}, [tasks, onScreen, fetchDiff]);
	useEffect(() => {
		const onWindowFocus = () => {
			if (!highlightId) return;
			if (onScreen && onScreen.split(" ").includes(highlightId)) refreshTile(highlightId);
		};
		window.addEventListener("focus", onWindowFocus);
		return () => window.removeEventListener("focus", onWindowFocus);
	}, [highlightId, onScreen, refreshTile]);
	const toggleChanges = (taskId: string) => {
		if (taskId in changesOf) {
			setChangesOf((m) => Object.fromEntries(Object.entries(m).filter(([id]) => id !== taskId)));
			return;
		}
		refreshTile(taskId, { force: true }); // opening is asking for the current state
		setChangesOf((m) => ({ ...m, [taskId]: null }));
	};
	// The questions folded to their head row, to read the terminal behind them.
	// Held by question id, as on the task panel, so the agent's next question
	// takes the tile again.
	const [foldedQuestions, setFoldedQuestions] = useState<ReadonlySet<string>>(() => new Set());
	const toggleQuestion = (questionId: string) =>
		setFoldedQuestions((s) => {
			const next = new Set(s);
			if (!next.delete(questionId)) next.add(questionId);
			return next;
		});

	// A sidebar click lands here: flip to the page holding that task's tile and
	// focus its terminal once the tile is on screen. Only jumps sent while
	// mounted count; the one left over from a previous visit is not a request.
	const handledJumpRef = useRef(jump?.seq ?? 0);
	const onJumpMissingRef = useRef(onJumpMissing);
	onJumpMissingRef.current = onJumpMissing;
	const tileEls = useRef(new Map<string, HTMLDivElement>());
	useEffect(() => {
		if (!jump || jump.seq === handledJumpRef.current) return;
		handledJumpRef.current = jump.seq;
		const i = tilesRef.current.findIndex((t) => t.task.id === jump.id);
		if (i < 0) {
			onJumpMissingRef.current(jump.id);
			return;
		}
		const target = Math.floor(i / pageSizeRef.current);
		dirRef.current = Math.sign(target - pageRef.current);
		setPage(target);
		pendingFocusRef.current = jump.id;
		refreshTile(jump.id);
	}, [jump, setPage, refreshTile]);
	// Every render, cheaply: runs after the flipped page's terminals mounted
	// (children's effects run first, and each focuses itself on mount), so this
	// focus is the one that sticks.
	useEffect(() => {
		const id = pendingFocusRef.current;
		const el = id ? tileEls.current.get(id) : undefined;
		if (!el) return;
		pendingFocusRef.current = null;
		// A question over the terminal hides it, so its answer box takes the focus.
		el.querySelector<HTMLTextAreaElement>(
			".mc-question.open textarea, .xterm-helper-textarea",
		)?.focus();
	});

	// Drag a tile by its bar onto another tile and the two trade places;
	// nothing else moves, so the rest of the page stays where the eye left it.
	// The tiles' order is reported (and saved) like any other change.
	const dragIdRef = useRef<string | null>(null);
	const [dropTarget, setDropTarget] = useState<string | null>(null);
	const swapTiles = (a: string, b: string) => {
		const ta = tiles.find((t) => t.task.id === a);
		const tb = tiles.find((t) => t.task.id === b);
		if (!ta || !tb || ta === tb) return;
		if (layout === "auto")
			onPinEdit({ type: "swap", grid: gridKey, ids: tiles.map((t) => t.task.id), id: a, onto: b });
		setTiles(tiles.map((t) => (t === ta ? tb : t === tb ? ta : t)));
	};
	// Dragging across pages: while a tile is dragged, strips along the grid's
	// top and bottom edges flip the page when it is held over them (again every
	// FLIP_HOLD_MS while it stays), so it can be dropped onto a tile on another
	// page; the two still trade places. The
	// flip unmounts the dragged tile's page, so its own dragend may never
	// reach us: the drag is over at the first drop, dragend or mouse move
	// anywhere (no mouse events fire mid-drag).
	const flipTimerRef = useRef<number | null>(null);
	const stopFlipTimer = useCallback(() => {
		if (flipTimerRef.current !== null) window.clearTimeout(flipTimerRef.current);
		flipTimerRef.current = null;
	}, []);
	useEffect(() => {
		if (!dragging) return;
		const end = () => {
			dragIdRef.current = null;
			stopFlipTimer();
			setDropTarget(null);
			setDragOrder(null);
		};
		window.addEventListener("drop", end, true);
		window.addEventListener("dragend", end, true);
		window.addEventListener("mousemove", end, true);
		return () => {
			window.removeEventListener("drop", end, true);
			window.removeEventListener("dragend", end, true);
			window.removeEventListener("mousemove", end, true);
			stopFlipTimer();
		};
	}, [dragging, stopFlipTimer]);
	const flipOnHold = (d: number) => ({
		onDragOver: () => {
			if (!dragging || flipTimerRef.current !== null) return;
			flipTimerRef.current = window.setTimeout(() => {
				flipTimerRef.current = null;
				flip(d);
			}, FLIP_HOLD_MS);
		},
		onDragLeave: stopFlipTimer,
	});

	// A task pill dragged from the Lead chat (task-drag.ts). On a tile, a task
	// that has a tile trades places with it, as a dragged tile does; one with
	// no tile has its agent woken and its tile takes that slot, the tiles from
	// there on moving along one. Off the tiles (an empty grid, the New task
	// slot) only a task with no tile lands, at the end. Either way it ends up
	// highlighted and focused. Tasks outside this grid (another project, a
	// loop in Tasks mode) aren't taken.
	const pillTask = (e: React.DragEvent): string | null => {
		const id = draggedTaskId(e);
		return id && tasksRef.current.some((t) => t.id === id) ? id : null;
	};
	const hasTile = (id: string) => tilesRef.current.some((t) => t.task.id === id);
	const dropTask = (id: string, onto: string | null) => {
		const task = tasksRef.current.find((t) => t.id === id);
		if (!task) return;
		onHighlight(id);
		pendingFocusRef.current = id;
		if (hasTile(id)) {
			if (onto) swapTiles(id, onto);
			return;
		}
		placeRef.current.set(id, onto);
		if (layout === "auto") {
			const token = wakeTokens.current.get(id) ?? crypto.randomUUID();
			wakeTokens.current.set(id, token);
			onPinEdit({ type: "reserve", grid: gridKey, token, id, onto, ids: tiles.map((t) => t.task.id) });
		}
		// Its agent is already waking from an earlier drop: this one only moves
		// the spot. A second wake could start a second agent on the same
		// conversation, since the engine only joins a resume by id (sessions.ts).
		// Once the wake returns its agent is live, and a later wake sees it.
		if (wakingTasksRef.current.has(id)) return;
		wakingTasksRef.current.add(id);
		void onWake(task).then((woke) => {
			wakingTasksRef.current.delete(id);
			const token = wakeTokens.current.get(id);
			if (token) onPinEdit({ type: "settle", token, success: woke });
			wakeTokens.current.delete(id);
			if (woke) return;
			placeRef.current.delete(id);
			if (pendingFocusRef.current === id) pendingFocusRef.current = null;
		});
	};
	const offTile = (e: React.DragEvent) => !(e.target as Element).closest(".tile");
	const wrapDropProps = {
		onDragOver: (e: React.DragEvent) => {
			const id = pillTask(e);
			if (!id) return;
			// The page-flip strips, as for a dragged tile.
			if (!dragging) setDragOrder(tilesRef.current.map((t) => t.task.id));
			if (!offTile(e)) return; // the tile under it answers
			const takes = !hasTile(id);
			if (takes) {
				e.preventDefault();
				e.dataTransfer.dropEffect = "move";
			}
			if (dropTarget !== (takes ? "" : null)) setDropTarget(takes ? "" : null);
		},
		onDragLeave: (e: React.DragEvent) => {
			if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
			setDropTarget((d) => (d === "" ? null : d));
		},
		onDrop: (e: React.DragEvent) => {
			if (!offTile(e)) return;
			const id = e.dataTransfer.getData(TASK_DRAG_MIME);
			if (!id || hasTile(id)) return;
			e.preventDefault();
			setDropTarget(null);
			dropTask(id, null);
		},
	};
	// The wrap itself is the drop target off the tiles ("" in dropTarget).
	const wrapClass = dropTarget === "" ? "mc-wrap drop" : "mc-wrap";

	// Tasks only: a loop's session is started by the loop, not from here.
	const newTaskButton =
		mode === "tasks" && onNewTask ? (
			<button type="button" className="navbtn" onClick={onNewTask}>
				<Plus size={14} strokeWidth={1.75} />
				New task
			</button>
		) : null;

	// Every return is inside the same .mc-wrap, so the element Auto measures
	// stays put from the first fetch to the last tile.
	if (tiles.length === 0) {
		if (!loaded)
			return (
				<div className={wrapClass} ref={wrapRef} {...wrapDropProps}>
					<div className="mc" data-layout={layout} />
				</div>
			);
		// mc-none: centered in the whole area, not in the layout's first cell.
		return (
			<div className={wrapClass} ref={wrapRef} {...wrapDropProps}>
				<div className="mc mc-none" data-layout={layout}>
					{mode === "loops" ? (
						<div className="empty">
							No loop sessions running.
							<br />A loop shows up here while its session is live.
						</div>
					) : (
						<div className="empty">
							No live agents yet.
							<br />
							Start a task to watch its agent work here.
							{newTaskButton && (
								<>
									<br />
									{newTaskButton}
								</>
							)}
						</div>
					)}
				</div>
			</div>
		);
	}
	// Auto without a size yet: hold the terminals until it has one.
	if (layout === "auto" && !fit)
		return (
			<div className={wrapClass} ref={wrapRef} {...wrapDropProps}>
				<div className="mc" data-layout={layout} />
			</div>
		);
	// Auto's page: lines of tiles that fill the grid, every tile a cell and
	// every cell a tile. The last page is shaped for the tiles it has.
	const layoutGrid =
		layout === "auto"
			? fit && mcShapeGrid(bestMcShape(visible.length, fit.area))
			: mcShapeGrid(fixedMcShape(layout));

	return (
		<div className={wrapClass} ref={wrapRef} {...wrapDropProps}>
			{/* Keyed by page: flipping remounts the grid, and TerminalView replays
			    its ring-buffer snapshot on mount, so a page flip is a clean swap.
			    The slide follows the flip direction, a "perfect scroll" to the
			    next set of terminals. */}
			<motion.div
				key={clampedPage}
				className="mc"
				data-layout={layout}
				style={layoutGrid?.container}
				initial={dirRef.current === 0 ? false : { y: dirRef.current * 32, opacity: 0.3 }}
				animate={{ y: 0, opacity: 1 }}
				transition={springy}
			>
				{visible.map(({ task, sessions }, i) => {
					const shown = activeTerminal(sessions, shownByTask[task.id]?.terminalId ?? null);
					if (!shown) return null; // a task with no live session is not a tile
					const tabs = sessionTabs(sessions, agents);
					const agentShown = sessions.some((s) => s.terminalId === shown && s.agentId !== "shell");
					const diff = diffs[task.id];
					const changesOpen = task.id in changesOf;
					const openFile = changesOf[task.id] ?? null;
					const question = task.question;
					const questionOpen = !!question && !foldedQuestions.has(question.id);
					return (
						<motion.div
							key={task.id}
							ref={(el: HTMLDivElement | null) => {
								if (el) tileEls.current.set(task.id, el);
								else tileEls.current.delete(task.id);
							}}
							className={`tile ${task.id === highlightId ? "highlighted" : ""} ${
								task.id === dropTarget ? "drop" : ""
							}`}
							// A reorder swaps terminals in and out of a page in silence — the
							// same four boxes, different work inside them — so the change had
							// to be announced. Tiles that keep their place glide to it (the
							// sidebar's treatment), and a tile arriving in a slot fades up
							// from nothing, which is the part you actually notice. Position
							// only: `layout` alone would scale a terminal mid-flight when the
							// page holds a different number of tiles than it did before.
							layout="position"
							style={layoutGrid?.tiles[i]}
							initial={{ opacity: 0 }}
							animate={{ opacity: 1 }}
							transition={{ layout: springy, opacity: { duration: 0.22 } }}
							// React's onFocus bubbles (focusin), so this fires when the
							// xterm textarea inside the tile gains focus.
							onFocus={() => touchTile(task.id)}
							// The bar isn't focusable, so a click on it highlights here.
							onPointerDown={() => touchTile(task.id)}
							onDragOver={(e) => {
								const pill = pillTask(e);
								if (!pill && !e.dataTransfer.types.includes(MC_TILE_MIME)) return;
								e.preventDefault();
								e.dataTransfer.dropEffect = "move";
								const over = (pill ?? dragIdRef.current) === task.id ? null : task.id;
								if (dropTarget !== over) setDropTarget(over);
							}}
							onDragLeave={(e) => {
								if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
								setDropTarget((d) => (d === task.id ? null : d));
							}}
							onDrop={(e) => {
								const from = e.dataTransfer.getData(MC_TILE_MIME);
								const pill = e.dataTransfer.getData(TASK_DRAG_MIME);
								if (!from && !pill) return;
								e.preventDefault();
								setDropTarget(null);
								if (from) swapTiles(from, task.id);
								else dropTask(pill, task.id);
							}}
						>
							{/* biome-ignore lint/a11y/noStaticElementInteractions: a pointer drag handle; the sidebar's Custom order is the same ordering. */}
							<div
								className="bar movable"
								draggable
								title={
									layout === "auto"
										? mode === "tasks"
											? "Drag onto another tile to pin this task in the sidebar and keep its grid position"
											: "Drag onto another tile to pin this position until Refresh"
										: "Drag onto another tile to swap them"
								}
								onDragStart={(e) => {
									dragIdRef.current = task.id;
									// Next tick: changing the DOM inside dragstart can make
									// Chromium cancel the drag it is starting.
									window.setTimeout(() => setDragOrder(tilesRef.current.map((t) => t.task.id)), 0);
									e.dataTransfer.setData(MC_TILE_MIME, task.id);
									e.dataTransfer.effectAllowed = "move";
								}}
								onDragEnd={() => {
									dragIdRef.current = null;
									setDropTarget(null);
								}}
							>
								{/* The task as its sidebar row lists it: the row's mark, and
								    the name in the row's type, bold while unread. A loop's
								    row leads with the loop icon, so its tile does too. */}
								{mode === "loops" ? (
									<span className="ticon">
										<Repeat size={14} strokeWidth={1.75} />
									</span>
								) : (
									<TaskMark task={task} />
								)}
								<span className={`tname ${task.isUnread ? "unread-row" : ""}`}>{task.name}</span>
								{layout === "auto" && pins[task.id] !== undefined && (
									<Pin size={12} strokeWidth={1.75} role="img" aria-label="Pinned position" />
								)}
								{/* What the terminal below can't show: whether it has a PR (its
								    size is the +N -M on the right). The branch used to sit here,
								    but it is the name again as a slug. */}
								{task.prNumber && <span className="bar-pr">PR #{task.prNumber}</span>}
								<span style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 6 }}>
									{diff && (
										<DiffStat
											diff={diff}
											open={changesOpen && !questionOpen}
											onToggle={() => {
												// The changes are behind the question: fold it away.
												if (question && questionOpen) {
													toggleQuestion(question.id);
													if (changesOpen) return;
												}
												toggleChanges(task.id);
											}}
										/>
									)}
									{task.agentStatus && <span className={`tstatus ${task.agentStatus}`} />}
									<IconButton
										icon={Maximize2}
										label="Expand to full width"
										size={13}
										onClick={() => onExpand(task, shown)}
									/>
								</span>
							</div>
							{/* Only worth the row when there is a choice to make. */}
							{tabs.length > 1 && (
								<div className="mc-tabs" role="tablist" aria-label={`${task.name} sessions`}>
									{tabs.map(({ session, label }) => (
										<button
											key={session.terminalId}
											type="button"
											role="tab"
											aria-selected={session.terminalId === shown}
											className={`mc-tab ${session.terminalId === shown ? "active" : ""}`}
											title={label}
											onClick={() => {
												setShownByTask((m) => ({
													...m,
													[task.id]: { terminalId: session.terminalId, pinned: true },
												}));
												// A tab means "show me that terminal", as in the task panel.
												pendingFocusRef.current = task.id;
												if (changesOpen) toggleChanges(task.id);
												if (question && questionOpen) toggleQuestion(question.id);
											}}
										>
											{label}
										</button>
									))}
								</div>
							)}
							{/* A question the agent asked fills the tile: the terminal can't
							    show it, and a strip above a tile's terminal would leave neither
							    readable. Folded, it is one line above the terminal, as on the
							    task panel. */}
							{question && (
								<div className={`mc-question${questionOpen ? " open" : ""}`}>
									<QuestionCard
										key={question.id}
										task={task}
										folded={!questionOpen}
										onFold={() => toggleQuestion(question.id)}
									/>
								</div>
							)}
							{/* Hidden, not unmounted, under the changes view or a question, so
							    the xterm survives (the task panel does the same). */}
							<div
								className="term-wrap"
								style={{ display: changesOpen || questionOpen ? "none" : "flex" }}
							>
								{/* An agent's tile gets the task panel's grammar and skills, but
								    only the skills already sent there get a button: every pin
								    would crowd a tile. Adding a skill stays in the panel. */}
								<TerminalView
									terminalId={shown}
									autoFocus={false}
									grammar={agentShown}
									skills={agentShown}
									skillButtons="sent"
								/>
							</div>
							{/* A tile is too narrow for the panel's list-beside-diff, so the
							    list fills it and a file's diff opens in its place. */}
							{changesOpen && !questionOpen && (
								<div className="mc-changes">
									{openFile ? (
										<FileDiffView
											taskId={task.id}
											file={openFile}
											split={false}
											closeLabel="Back to files"
											onClose={() => setChangesOf((m) => ({ ...m, [task.id]: null }))}
										/>
									) : (
										<ChangesList
											diff={diff ?? null}
											selected={null}
											onSelect={(path) => setChangesOf((m) => ({ ...m, [task.id]: path }))}
											onRefresh={() => refreshTile(task.id, { force: true })}
										/>
									)}
								</div>
							)}
						</motion.div>
					);
				})}
				{/* A page with room left (only ever the last one) offers a new task
				    in its first open slot; the tile that task grows takes the slot,
				    and the offer moves on to the next one, gliding like the tiles.
				    Auto leaves no open slot: its tiles fill the page. */}
				{newTaskButton && layout !== "auto" && visible.length < pageSize && (
					<motion.div
						key="mc-slot"
						className="mc-slot"
						layout="position"
						transition={{ layout: springy }}
					>
						{newTaskButton}
					</motion.div>
				)}
			</motion.div>
			{dragging && clampedPage > 0 && (
				<div className="mcflip top" {...flipOnHold(-1)}>
					<ChevronUp size={14} strokeWidth={1.75} /> Previous page
				</div>
			)}
			{dragging && clampedPage < pageCount - 1 && (
				<div className="mcflip bottom" {...flipOnHold(1)}>
					<ChevronDown size={14} strokeWidth={1.75} /> Next page
				</div>
			)}
			{pageCount > 1 && (
				<div className="mcpager">
					<IconButton
						icon={ChevronUp}
						label="Previous terminals"
						shortcut="⌃↑"
						size={14}
						disabled={clampedPage === 0}
						onClick={() => flip(-1)}
					/>
					<span className="count">
						{clampedPage + 1}/{pageCount}
					</span>
					<IconButton
						icon={ChevronDown}
						label="Next terminals"
						shortcut="⌃↓"
						size={14}
						disabled={clampedPage === pageCount - 1}
						onClick={() => flip(1)}
					/>
					<span className="keys" aria-hidden="true">
						⌃↑↓
					</span>
				</div>
			)}
		</div>
	);
}
