// Desktop and native share geometry, capacity, tile ordering, and session selection.
// Only the visible page attaches terminals. Opening this overview never restores
// or launches an agent; it watches sessions that are already live.
import {
	bestMcShape,
	fixedMcShape,
	MC_CHOICES,
	MC_PAGE_SIZE,
	MC_RESIZE_SETTLE_MS,
	type McArea,
	type McChoice,
	mcCapacity,
	mcShapeRects,
} from "@ateam/panes";
import {
	type AgentDTO,
	type AteamApi,
	activeTerminal,
	holdMcTile,
	orderMcTiles,
	type SessionDTO,
	sessionTabs,
	type TaskDTO,
	tileSessions,
} from "@ateam/protocol";
import Feather from "@expo/vector-icons/Feather";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	ActivityIndicator,
	Alert,
	Keyboard,
	Pressable,
	ScrollView,
	StyleSheet,
	Text,
	View,
} from "react-native";
import {
	type SwiftTermHandle,
	SwiftTermView,
} from "../modules/expo-swiftterm/src/ExpoSwifttermView";
import { chooseAttachments, escapeShellPath, filesToBox } from "./attach";
import { BrowserSessionChoice } from "./BrowserSessionChoice";
import { GlassPill } from "./GlassPill";
import { KeyBar, KeyboardIcon, keyStyles } from "./KeyBar";
import type { LeadBadge } from "./lead-badge";
import { MissionLayoutIcon } from "./MissionLayoutIcon";
import { MC_NATIVE_FONT_SIZE, MC_NATIVE_METRICS } from "./mission-metrics";
import { TAB_PILL_HEIGHT } from "./TabStrip";
import { TerminalStrip } from "./TerminalStrip";
import { C } from "./theme";
import { useKeyboardVisible } from "./useKeyboardVisible";
import { usePty } from "./useTaskPty";

type LiveTile = { task: TaskDTO; sessions: SessionDTO[] };
type Writer = (data: string) => void;
interface TileControl {
	write: Writer;
	focusKeyboard: () => void;
	blurKeyboard: () => void;
	resetInputBuffer: () => void;
}

/** Kept by Shell while a terminal covers Mission Control, separately per scope. */
export interface MissionViewState {
	layout?: McChoice;
	page?: number;
	focusedId?: string | null;
	order?: string[];
	sessions: Record<string, string>;
}

function LiveTerminal({
	api,
	terminalId,
	autoCorrect = false,
	register,
}: {
	api: AteamApi;
	terminalId: string;
	autoCorrect?: boolean;
	register: (ctrl: TileControl | null) => void;
}) {
	const termRef = useRef<SwiftTermHandle>(null);
	const feed = useCallback((data: string) => termRef.current?.feed(data), []);
	const open = useCallback(async () => terminalId, [terminalId]);
	const pty = usePty({ api, open, feed, resizePty: true });
	useEffect(() => {
		register({
			write: pty.write,
			focusKeyboard: () => termRef.current?.focusKeyboard(),
			blurKeyboard: () => termRef.current?.blurKeyboard(),
			resetInputBuffer: () => termRef.current?.resetInputBuffer(),
		});
		return () => register(null);
	}, [pty.write, register]);
	return (
		<View style={styles.tileBody} pointerEvents="none">
			{pty.status === "live" ? (
				<SwiftTermView
					ref={termRef}
					style={styles.term}
					fontSize={MC_NATIVE_FONT_SIZE}
					autoCorrect={autoCorrect}
					onInput={pty.write}
					onSizeChange={pty.onSizeChange}
				/>
			) : (
				<Text style={styles.note}>{pty.detail}</Text>
			)}
		</View>
	);
}

function Tile({
	api,
	task,
	place,
	sessions,
	agents,
	focused,
	onFocus,
	onExpand,
	controls,
	memory,
}: {
	api: AteamApi;
	task: TaskDTO;
	/** Owning project name, shown on the tile strip while browsing All projects. */
	place?: string | null;
	sessions: SessionDTO[];
	agents: AgentDTO[];
	focused: boolean;
	onFocus: () => void;
	onExpand: (session: SessionDTO) => void;
	controls: Map<string, TileControl>;
	memory: MissionViewState;
}) {
	// Hold the arrival's tab: activity on another session must not switch it.
	const [picked, setPicked] = useState(() =>
		activeTerminal(sessions, memory.sessions[task.id] ?? null),
	);
	const shown = activeTerminal(sessions, picked);
	const shownSession = sessions.find((s) => s.terminalId === shown);
	const isAgentSession = Boolean(shownSession?.agentId && shownSession.agentId !== "shell");
	useEffect(() => {
		if (shown !== picked) setPicked(shown);
	}, [shown, picked]);
	const register = useCallback(
		(ctrl: TileControl | null) => {
			if (ctrl) controls.set(task.id, ctrl);
			else controls.delete(task.id);
		},
		[controls, task.id],
	);
	return (
		<View style={[styles.tile, focused && styles.tileFocused]}>
			<TerminalStrip
				task={task}
				place={place}
				expanded={false}
				onToggle={() => {
					if (shownSession) {
						memory.sessions[task.id] = shownSession.terminalId;
						onExpand(shownSession);
					}
				}}
			/>
			{sessions.length > 1 && (
				<ScrollView horizontal style={styles.sessions} contentContainerStyle={styles.sessionRow}>
					{sessionTabs(sessions, agents).map(({ session, label }) => (
						<Pressable
							key={session.terminalId}
							style={styles.session}
							accessibilityRole="button"
							accessibilityLabel={`${task.name}: ${label}`}
							accessibilityState={{ selected: shown === session.terminalId }}
							onPress={() => {
								memory.sessions[task.id] = session.terminalId;
								setPicked(session.terminalId);
								onFocus();
							}}
						>
							<Text style={[styles.controlText, shown === session.terminalId && styles.selected]}>
								{label}
							</Text>
						</Pressable>
					))}
				</ScrollView>
			)}
			{shownSession?.browserRoute && (
				<BrowserSessionChoice
					key={shownSession.terminalId}
					api={api}
					taskId={task.id}
					terminalId={shownSession.terminalId}
					route={shownSession.browserRoute}
					host={task.browserHost}
				/>
			)}
			<Pressable
				style={styles.terminalHit}
				onPress={onFocus}
				accessibilityRole="button"
				accessibilityLabel={`Select ${task.name}`}
				accessibilityState={{ selected: focused }}
			>
				{shown && (
					<LiveTerminal
						key={shown}
						api={api}
						terminalId={shown}
						autoCorrect={isAgentSession}
						register={register}
					/>
				)}
			</Pressable>
		</View>
	);
}

export function MissionScreen({
	api,
	apiForTask,
	projectName,
	tasks,
	agents,
	scope,
	mode,
	onMode,
	onExpand,
	onClose,
	backIcon,
	onNewTask,
	onNewLoop,
	onOpenLead,
	onCall = false,
	leadBadge = null,
	jump,
	onJumpMissing,
	memory,
}: {
	api: AteamApi;
	/** Owning box API for a task, used to upload attachments to the focused tile's box. */
	apiForTask?: (taskId: string) => AteamApi | null;
	/** Owning project name for a task, shown on tile strips while browsing All projects. */
	projectName?: (projectId: string) => string | null;
	tasks: TaskDTO[];
	agents: AgentDTO[];
	scope: string;
	mode: "tasks" | "loops";
	onMode: (mode: "tasks" | "loops") => void;
	onExpand: (task: TaskDTO, session: SessionDTO) => void;
	/** Return to the section Mission Control was opened from. */
	onClose: () => void;
	/** Icon for the KeyBar button returning to the previous section. */
	backIcon?: ReactNode;
	onNewTask: () => void;
	onNewLoop: () => void;
	onOpenLead?: () => void;
	onCall?: boolean;
	leadBadge?: LeadBadge;
	jump: { id: string; seq: number } | null;
	onJumpMissing: (taskId: string) => void;
	memory: MissionViewState;
}) {
	const [layout, setLayout] = useState<McChoice>(memory.layout ?? "auto");
	const [page, setPage] = useState(memory.page ?? 0);
	const [size, setSize] = useState<McArea>({ width: 0, height: 0 });
	const [fit, setFit] = useState<{ area: McArea; capacity: number } | null>(null);
	const [placed, setPlaced] = useState<LiveTile[]>([]);
	const [loaded, setLoaded] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [syncSeq, setSyncSeq] = useState(0);
	const [focusedId, setFocusedId] = useState<string | null>(memory.focusedId ?? null);
	const [attaching, setAttaching] = useState(false);
	const keyboardUp = useKeyboardVisible();
	const controls = useRef(new Map<string, TileControl>());
	const pagerRef = useRef<ScrollView>(null);
	const layoutChosen = useRef(false);
	const layoutKey = `ateam.mcLayout.${scope}.${mode}`;
	const resetOrder = useRef(!memory.order?.length);
	const tasksRef = useRef(tasks);
	tasksRef.current = tasks;

	useEffect(() => {
		let cancelled = false;
		void AsyncStorage.getItem(layoutKey)
			.then((saved) => {
				if (!cancelled && !layoutChosen.current && MC_CHOICES.some((c) => c.value === saved)) {
					memory.layout = saved as McChoice;
					setLayout(saved as McChoice);
				}
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [layoutKey, memory]);

	useEffect(() => {
		if (!size.width || !size.height) return;
		const timer = setTimeout(
			() =>
				setFit((prev) => ({
					area: size,
					capacity: mcCapacity(size, prev?.capacity, MC_NATIVE_METRICS),
				})),
			MC_RESIZE_SETTLE_MS,
		);
		return () => clearTimeout(timer);
	}, [size]);

	// Session discovery owns membership; current task props own status/recency.
	// Preserve existing slots on arrival/exit, and snapshot list order on Refresh.
	const taskIds = tasks
		.map((t) => t.id)
		.sort()
		.join(" ");
	// biome-ignore lint/correctness/useExhaustiveDependencies: explicit refresh and membership trigger discovery; metadata is read from the ref.
	useEffect(() => {
		let cancelled = false;
		let running = false;
		let again = false;
		const refresh = async () => {
			if (running) {
				again = true;
				return;
			}
			running = true;
			do {
				again = false;
				const requestedTasks = tasksRef.current;
				const results = await Promise.allSettled(
					requestedTasks.map(async (task) => ({
						task,
						sessions: tileSessions(await api.pty.listForTask(task.id)).reverse(),
					})),
				);
				if (cancelled) return;
				const live = results.flatMap((r) =>
					r.status === "fulfilled" && r.value.sessions.length ? [r.value] : [],
				);
				const failed = new Set(
					results.flatMap((r, i) => (r.status === "rejected" ? [requestedTasks[i]?.id] : [])),
				);
				const reset = resetOrder.current;
				resetOrder.current = false;
				setPlaced((prev) => {
					const found = new Map(live.map((t) => [t.task.id, t]));
					for (const t of prev) if (failed.has(t.task.id)) found.set(t.task.id, t);
					const ids = reset
						? tasksRef.current.map((t) => t.id)
						: prev.length
							? prev.map((t) => t.task.id)
							: (memory.order ?? []);
					const kept = ids.flatMap((id) => {
						const t = found.get(id);
						found.delete(id);
						return t ? [t] : [];
					});
					return [...kept, ...found.values()];
				});
				setError(failed.size ? "Some machines could not be reached. Refresh to retry." : null);
				setLoaded(true);
			} while (again && !cancelled);
			running = false;
		};
		void refresh();
		const offTask = api.events.onTaskUpdated(() => void refresh());
		const offExit = api.pty.onExit(() => void refresh());
		return () => {
			cancelled = true;
			offTask();
			offExit();
		};
	}, [api, taskIds, syncSeq]);

	const fresh = useMemo(() => {
		const current = new Map(tasks.map((t) => [t.id, t]));
		return placed.flatMap((tile) => {
			const task = current.get(tile.task.id);
			return task ? [{ ...tile, task }] : [];
		});
	}, [placed, tasks]);
	const pageSize = layout === "auto" ? (fit?.capacity ?? 1) : MC_PAGE_SIZE[layout];
	const pageCount = Math.max(1, Math.ceil(fresh.length / pageSize));
	const current = Math.min(page, pageCount - 1);
	const previousGrid = useRef({ ids: memory.order ?? [], layout, syncSeq });
	const tiles = useMemo(() => {
		if (layout !== "auto") return fresh;
		const prev = previousGrid.current;
		const held =
			prev.layout === layout && prev.syncSeq === syncSeq
				? holdMcTile({}, prev.ids, focusedId, current, pageSize)
				: {};
		return orderMcTiles(
			fresh,
			held,
			tasks.map((t) => t.id),
		);
	}, [fresh, layout, syncSeq, focusedId, current, pageSize, tasks]);
	const ready = loaded && fit !== null;
	useLayoutEffect(() => {
		if (ready) previousGrid.current = { ids: tiles.map((t) => t.task.id), layout, syncSeq };
	}, [ready, tiles, layout, syncSeq]);
	useEffect(() => {
		if (!ready) return;
		setPage(current);
		pagerRef.current?.scrollTo({ y: current * size.height, animated: false });
	}, [current, size.height, ready]);
	const displayedOrder = tiles.map((t) => t.task.id).join(" ");
	useEffect(() => {
		if (!ready) return;
		memory.page = current;
		memory.focusedId = focusedId;
		memory.order = displayedOrder ? displayedOrder.split(" ") : [];
	}, [ready, current, focusedId, displayedOrder, memory]);
	const handledJump = useRef<number | null>(null);
	useEffect(() => {
		if (!jump || !ready || handledJump.current === jump.seq) return;
		handledJump.current = jump.seq;
		const index = tiles.findIndex((t) => t.task.id === jump.id);
		if (index >= 0) {
			setPage(Math.floor(index / pageSize));
			setFocusedId(jump.id);
		} else {
			onJumpMissing(jump.id);
		}
	}, [jump, ready, tiles, pageSize, onJumpMissing]);

	const visible = tiles.slice(current * pageSize, (current + 1) * pageSize);
	const focusedVisible = visible.some((t) => t.task.id === focusedId);
	const activeId = focusedVisible ? focusedId : (visible[0]?.task.id ?? null);
	const blurAllKeyboards = useCallback(() => {
		for (const ctrl of controls.current.values()) ctrl.blurKeyboard();
		Keyboard.dismiss();
	}, []);
	const selectTile = (id: string) => {
		if (activeId && activeId !== id) controls.current.get(activeId)?.blurKeyboard();
		setFocusedId(id);
		if (keyboardUp) controls.current.get(id)?.focusKeyboard();
	};
	const sendKey = useCallback(
		(bytes: string, focus?: boolean) => {
			if (!activeId) return;
			const ctrl = controls.current.get(activeId);
			if (!ctrl) return;
			ctrl.resetInputBuffer();
			ctrl.write(bytes);
			if (focus) ctrl.focusKeyboard();
		},
		[activeId],
	);
	const attachFiles = useCallback(async () => {
		if (!activeId || attaching) return;
		const ctrl = controls.current.get(activeId);
		const boxApi = apiForTask?.(activeId) ?? null;
		if (!ctrl || !boxApi) {
			Alert.alert("Couldn't attach", "This task's box is offline.");
			return;
		}
		try {
			blurAllKeyboards();
			const picked = await chooseAttachments();
			if (picked.note) Alert.alert("Attachment", picked.note);
			if (!picked.files.length) return;
			setAttaching(true);
			const paths = await filesToBox(boxApi, picked.files);
			if (paths.length) {
				ctrl.resetInputBuffer();
				ctrl.write(`${paths.map(escapeShellPath).join(" ")} `);
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : "couldn't attach file";
			Alert.alert("Couldn't attach", msg);
		} finally {
			setAttaching(false);
		}
	}, [activeId, apiForTask, attaching, blurAllKeyboards]);
	const cycleLayout = () => {
		const index = MC_CHOICES.findIndex((c) => c.value === layout);
		const next = MC_CHOICES[(index + 1) % MC_CHOICES.length]?.value ?? "auto";
		layoutChosen.current = true;
		memory.layout = next;
		setLayout(next);
		setPage(0);
		void AsyncStorage.setItem(layoutKey, next).catch(() => {});
	};
	const shape =
		layout === "auto"
			? bestMcShape(visible.length, fit?.area ?? size, MC_NATIVE_METRICS)
			: fixedMcShape(layout);
	const rects = mcShapeRects(shape, size);
	return (
		<View style={styles.root}>
			{error && <Text style={styles.note}>{error}</Text>}
			<View
				style={styles.pagerWrap}
				onLayout={(e) => {
					const { width, height } = e.nativeEvent.layout;
					setSize((s) => (s.width === width && s.height === height ? s : { width, height }));
				}}
			>
				{!tiles.length ? (
					<View style={styles.empty}>
						<Text style={styles.note}>
							{loaded ? `No running agents in ${mode}.` : "Finding live sessions…"}
						</Text>
					</View>
				) : (
					size.height > 0 &&
					fit && (
						<ScrollView
							ref={pagerRef}
							pagingEnabled
							showsVerticalScrollIndicator={false}
							onMomentumScrollEnd={(e) =>
								setPage(
									Math.max(
										0,
										Math.min(
											pageCount - 1,
											Math.round(e.nativeEvent.contentOffset.y / size.height),
										),
									),
								)
							}
							style={styles.pager}
							keyboardShouldPersistTaps="always"
						>
							{Array.from({ length: pageCount }, (_, p) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: page numbers are stable slots, not task identities.
								<View key={p} style={size}>
									{p === current &&
										visible.map(({ task, sessions }, i) => (
											<View key={task.id} style={[styles.frame, rects[i]]}>
												<Tile
													api={api}
													task={task}
													place={projectName?.(task.projectId)}
													sessions={sessions}
													agents={agents}
													focused={task.id === activeId}
													onFocus={() => selectTile(task.id)}
													onExpand={(session) => {
														blurAllKeyboards();
														onExpand(task, session);
													}}
													controls={controls.current}
													memory={memory}
												/>
											</View>
										))}
								</View>
							))}
						</ScrollView>
					)
				)}
				{pageCount > 1 && (
					<View style={styles.pagerCtl}>
						<Pressable
							style={styles.pagerBtn}
							disabled={current === 0}
							onPress={() => setPage(current - 1)}
							accessibilityRole="button"
							accessibilityLabel="Previous terminals"
							accessibilityState={{ disabled: current === 0 }}
						>
							<Feather name="chevron-up" size={18} color={current === 0 ? C.faint : C.ink} />
						</Pressable>
						<Text style={styles.controlText}>
							{current + 1}/{pageCount}
						</Text>
						<Pressable
							style={styles.pagerBtn}
							disabled={current === pageCount - 1}
							onPress={() => setPage(current + 1)}
							accessibilityRole="button"
							accessibilityLabel="Next terminals"
							accessibilityState={{ disabled: current === pageCount - 1 }}
						>
							<Feather
								name="chevron-down"
								size={18}
								color={current === pageCount - 1 ? C.faint : C.ink}
							/>
						</Pressable>
					</View>
				)}
			</View>
			{/* Compact bottom padding always: either the floating dock or the soft keyboard sits below KeyBar. */}
			<KeyBar
				keyboardUp
				disabled={!activeId}
				onKey={sendKey}
				leading={
					<Pressable
						style={[keyStyles.key, (!activeId || attaching) && keyStyles.keyDisabled]}
						onPress={() => void attachFiles()}
						disabled={!activeId || attaching}
						hitSlop={4}
						accessibilityRole="button"
						accessibilityLabel="Attach photos or files"
					>
						{attaching ? (
							<ActivityIndicator color={C.ink} size="small" />
						) : (
							<Feather name="paperclip" size={16} color={C.ink} />
						)}
					</Pressable>
				}
				pinnedEnd={
					<Pressable
						style={[
							keyStyles.key,
							keyboardUp && keyStyles.keyActive,
							!activeId && !keyboardUp && keyStyles.keyDisabled,
						]}
						disabled={!activeId && !keyboardUp}
						onPress={() => {
							if (keyboardUp) blurAllKeyboards();
							else if (activeId) controls.current.get(activeId)?.focusKeyboard();
						}}
						hitSlop={4}
						accessibilityRole="button"
						accessibilityLabel={keyboardUp ? "Hide keyboard" : "Show keyboard"}
						accessibilityState={{ selected: keyboardUp }}
					>
						<KeyboardIcon size={18} color={keyboardUp ? "#15151a" : C.ink} />
					</Pressable>
				}
			/>
			{!keyboardUp && (
				<View style={styles.bottomDock}>
					<GlassPill style={styles.circleBubble}>
						<Pressable
							style={styles.circleHit}
							onPress={() => {
								blurAllKeyboards();
								onClose();
							}}
							hitSlop={6}
							accessibilityRole="button"
							accessibilityLabel="Back to previous section"
						>
							{backIcon ?? <Feather name="home" size={18} color={C.ink} />}
						</Pressable>
					</GlassPill>
					<GlassPill style={styles.modeTrack}>
						{(["tasks", "loops"] as const).map((m) => {
							const active = mode === m;
							return (
								<Pressable
									key={m}
									style={[styles.modeSegment, active && styles.modeSegmentActive]}
									onPress={() => {
										blurAllKeyboards();
										onMode(m);
									}}
									accessibilityRole="tab"
									accessibilityLabel={`Mission Control ${m}`}
									accessibilityState={{ selected: active }}
									hitSlop={4}
								>
									<Text style={[styles.modeLabel, active && styles.modeLabelActive]}>
										{m === "tasks" ? "Tasks" : "Loops"}
									</Text>
								</Pressable>
							);
						})}
					</GlassPill>
					<GlassPill style={styles.utilTrack}>
						<Pressable
							style={styles.utilBtn}
							onPress={cycleLayout}
							hitSlop={4}
							accessibilityRole="button"
							accessibilityLabel={`Mission Control layout: ${MC_CHOICES.find((c) => c.value === layout)?.label}`}
							accessibilityHint="Tap to switch to the next layout"
						>
							<MissionLayoutIcon layout={layout} color={C.ink} />
						</Pressable>
						<Pressable
							style={styles.utilBtn}
							onPress={() => {
								resetOrder.current = true;
								setSyncSeq((s) => s + 1);
							}}
							hitSlop={4}
							accessibilityRole="button"
							accessibilityLabel="Refresh Mission Control"
						>
							<Feather name="refresh-cw" size={16} color={C.ink} />
						</Pressable>
					</GlassPill>
					{onOpenLead && (
						<GlassPill style={styles.circleBubble}>
							<Pressable
								style={styles.circleHit}
								onPress={() => {
									blurAllKeyboards();
									onOpenLead();
								}}
								hitSlop={6}
								accessibilityRole="button"
								accessibilityLabel={
									onCall
										? "Lead chat, on a call"
										: leadBadge === "waiting"
											? "Lead chat, waiting on you"
											: leadBadge === "new"
												? "Lead chat, new messages"
												: "Lead chat"
								}
							>
								<View>
									{onCall ? (
										<Feather name="phone" size={18} color={C.green} />
									) : (
										<Feather name="message-circle" size={19} color={C.ink} />
									)}
									{leadBadge && (
										<View
											style={[
												styles.leadDot,
												leadBadge === "waiting" && { backgroundColor: C.amber },
											]}
										/>
									)}
								</View>
							</Pressable>
						</GlassPill>
					)}
					<GlassPill style={styles.circleBubble}>
						<Pressable
							style={styles.circleHit}
							onPress={() => {
								blurAllKeyboards();
								if (mode === "loops") onNewLoop();
								else onNewTask();
							}}
							hitSlop={6}
							accessibilityRole="button"
							accessibilityLabel={mode === "loops" ? "New loop" : "New task"}
						>
							<Feather name="plus" size={20} color={C.ink} />
						</Pressable>
					</GlassPill>
				</View>
			)}
		</View>
	);
}

const INK_ON_WHITE = "#15151a";

const styles = StyleSheet.create({
	root: { flex: 1, backgroundColor: "#000" },
	bottomDock: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "center",
		gap: 6,
		paddingHorizontal: 8,
		paddingTop: 2,
		paddingBottom: 28,
		backgroundColor: "#000",
	},
	modeTrack: {
		flexDirection: "row",
		alignItems: "center",
		height: TAB_PILL_HEIGHT,
		backgroundColor: C.sunken,
		borderRadius: 999,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		padding: 4,
		gap: 2,
		shadowColor: "#000",
		shadowOpacity: 0.45,
		shadowRadius: 12,
		shadowOffset: { width: 0, height: 4 },
	},
	modeSegment: {
		height: TAB_PILL_HEIGHT - 8,
		paddingHorizontal: 11,
		borderRadius: 999,
		alignItems: "center",
		justifyContent: "center",
	},
	modeSegmentActive: { backgroundColor: C.ink },
	modeLabel: { color: C.muted, fontSize: 13.5, fontWeight: "600" },
	modeLabelActive: { color: INK_ON_WHITE, fontWeight: "700" },
	circleBubble: {
		width: TAB_PILL_HEIGHT,
		height: TAB_PILL_HEIGHT,
		borderRadius: 999,
		backgroundColor: C.sunken,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		shadowColor: "#000",
		shadowOpacity: 0.45,
		shadowRadius: 12,
		shadowOffset: { width: 0, height: 4 },
	},
	circleHit: { flex: 1, alignItems: "center", justifyContent: "center" },
	leadDot: {
		position: "absolute",
		top: -2,
		right: -3,
		width: 9,
		height: 9,
		borderRadius: 5,
		backgroundColor: C.ink,
		borderWidth: 2,
		borderColor: C.bg,
	},
	utilTrack: {
		flexDirection: "row",
		alignItems: "center",
		height: TAB_PILL_HEIGHT,
		backgroundColor: C.sunken,
		borderRadius: 999,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		paddingHorizontal: 4,
		gap: 2,
		shadowColor: "#000",
		shadowOpacity: 0.45,
		shadowRadius: 12,
		shadowOffset: { width: 0, height: 4 },
	},
	utilBtn: {
		width: 34,
		height: 34,
		borderRadius: 17,
		alignItems: "center",
		justifyContent: "center",
	},
	controlText: { color: C.muted, fontSize: 12 },
	selected: { color: C.ink, fontWeight: "700" },
	pagerWrap: { flex: 1 },
	pager: { flex: 1 },
	frame: { position: "absolute" },
	tile: { flex: 1, backgroundColor: "#000", borderWidth: 1, borderColor: "#000" },
	tileFocused: { borderColor: C.ink },
	sessions: { flexGrow: 0, maxHeight: 44, backgroundColor: C.surface },
	sessionRow: { alignItems: "center" },
	session: { minHeight: 44, paddingHorizontal: 12, justifyContent: "center" },
	terminalHit: { flex: 1 },
	tileBody: { flex: 1, backgroundColor: "#000", alignItems: "center", justifyContent: "center" },
	term: { flex: 1, alignSelf: "stretch", backgroundColor: "#000" },
	note: { color: C.faint, fontSize: 12, padding: 8, textAlign: "center" },
	pagerCtl: {
		position: "absolute",
		right: 12,
		bottom: 22,
		alignItems: "center",
		backgroundColor: C.surface,
		borderWidth: 1,
		borderColor: C.line,
		borderRadius: 9,
		opacity: 0.9,
	},
	pagerBtn: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
	empty: { flex: 1, alignItems: "center", justifyContent: "center" },
});
