// Bottom composer on the board — mobile counterpart to the desktop
// NewTaskComposer. Type a prompt, pick the agent + launch mode, send: it creates
// a task (worktree on the box) and launches the agent, and you stay on the board
// (a snackbar above the composer then offers the way in). Agents mode opens the
// task instead: its board starts with no prompt and waits for you there.
// Or, with the switch floating above it on Lead, the text goes to the box's
// Lead chat instead, and the chat opens to show the answer; the row then holds
// the Lead's own controls. The switch remembers the last choice; a box without
// its own Lead (before v24) shows no switch.
// Long-press send to choose between that and opening the new task (or, on
// Lead, staying here instead of opening the chat). When the project is on more
// than one box, a Run on line under the field picks the box the task starts on,
// as the desktop's Run on does.
// Auto mode = the agent's automatic mode (yolo); Agent mode = the tool's own multi-agent
// board (`claude agents`) in that worktree. The paperclip attaches photos or
// files, held here and uploaded on send to where the message goes (attach.tsx).

import type { AccountsSnapshotDTO, AgentDTO, AteamApi, Effort, LeadClient } from "@ateam/protocol";
import {
	accountsForAgent,
	defaultAccountForAgent,
	effortLabel,
	formatQuotaPercent,
	formatResetCountdown,
	isManagedAccountAgent,
	leadSubmission,
	quotaForAccount,
	tightestQuotaWindow,
} from "@ateam/protocol";
import Feather from "@expo/vector-icons/Feather";
import { randomUUID } from "expo-crypto";
import { useEffect, useRef, useState } from "react";
import {
	ActionSheetIOS,
	Alert,
	Animated,
	findNodeHandle,
	Keyboard,
	Modal,
	Platform,
	Pressable,
	ScrollView,
	StyleSheet,
	Switch,
	Text,
	TextInput,
	View,
} from "react-native";
import { AgentIcon } from "./AgentIcon";
import {
	AttachmentStrip,
	chooseAttachments,
	filesToLead,
	type PickedFile,
	useLeadAuto,
} from "./attach";
import { EffortPicker, useAgentCapabilities, useAgentEffort } from "./EffortPicker";
import { filterAgentModels, ModelPicker, useAgentModels } from "./ModelPicker";
import { GLASS, GlassPill } from "./GlassPill";
import type { ProjectRow } from "./HomeScreen";
import { ProjectMark } from "./ProjectSwitcher";
import { MobileQuotaRing } from "./QuotaWidgets";
import { type ComposerTarget, loadComposerTarget, saveComposerTarget } from "./storage";
import { type TaskPreferences, taskAgentOptions } from "./task-preferences";
import { useKeyboardVisible } from "./useKeyboardVisible";

// The last choice, read once from storage and then kept here, so a composer
// that remounts (a tab switch or reopening from +) starts on it with no flicker.
let lastTarget: ComposerTarget | null = null;

// Preserved across overlay close/reopen so dismissing by accident never drops a draft.
let savedDrafts: Record<string, { text: string; files: PickedFile[] }> = {};

// The newest "new task" ask a composer has answered (its `newTaskSeq` prop).
let answeredNewTask = 0;

const C = {
	surface: "#141418",
	sunken: "#1c1c22",
	line: "#2a2a33",
	ink: "#e6e6ea",
	muted: "#9a9aa6",
	faint: "#6a6a75",
	amber: "#fbbf24",
};

const INK_ON_WHITE = "#15151a";

// Match App's CONTENT_MAX: center + cap the composer content on iPad (no-op on iPhone).
const CONTENT_MAX = 720;

export interface ComposerSubmit {
	/** The agent's first instruction (normal mode). Empty in agent mode. */
	prompt: string;
	/** Explicit task/worktree name — set in agent mode, where there's no prompt to derive one from. */
	name?: string;
	agentId: string;
	accountId?: string;
	model?: string;
	effort?: Effort;
	yolo: boolean;
	agentMode: boolean;
	/** false: start it in the background and stay on the board (a tap on send);
	 *  true: open it (long-press send, "Start and open"). */
	open: boolean;
	/** Attached on this phone; the caller puts them on the box for the agent. */
	files: PickedFile[];
}

/** The floating switch's band, laid over the bottom of the content above. */
const FLOAT = 48;

/** Which project a new task starts in while browsing All projects. */
export interface ProjectChoice {
	options: ProjectRow[];
	value: string | null;
	onChange: (key: string) => void;
}

/** Which box a new task starts on, when its project is on more than one. */
export interface RunOn {
	/** `away`: why the box isn't up right now (boxes.ts awayOf), null while it is. */
	options: { key: string; label: string; away: "asleep" | "offline" | null }[];
	value: string;
	onChange: (key: string) => void;
}

/** The floating toast ("Started …", "Sent to the Lead", or a task's question)
 *  shown above whichever bottom bar is currently visible. */
export function ComposerSnack({
	snack,
	onOpen,
	onDismiss,
	gap = true,
}: {
	snack: string;
	onOpen: () => void;
	onDismiss: () => void;
	gap?: boolean;
}) {
	return (
		<View pointerEvents="box-none" style={styles.snackAnchor}>
			<View style={[styles.snack, gap && styles.snackGap]} accessibilityLiveRegion="polite">
				<Pressable style={styles.snackMain} onPress={onDismiss}>
					<Text style={styles.snackText} numberOfLines={1}>
						{snack}
					</Text>
				</Pressable>
				<Pressable onPress={onOpen} hitSlop={10} accessibilityRole="button">
					<Text style={styles.snackAction}>Open</Text>
				</Pressable>
			</View>
		</View>
	);
}

export function Composer({
	agents,
	accountsSnapshot,
	preferences,
	api,
	effortProjectId,
	modelSupported = true,
	busy,
	onSubmit,
	lead,
	leadNotice,
	leadChatKey,
	onLeadSent,
	switchFaded = false,
	snack,
	onOpenSnack,
	onDismissSnack,
	runOn,
	projectPicker,
	newTaskSeq = 0,
	autoFocus = false,
	keyboardUp: keyboardUpProp,
	onClose,
}: {
	agents: AgentDTO[];
	/** Per-box accounts and live quotas for the Run on box (absent on older boxes). */
	accountsSnapshot?: AccountsSnapshotDTO | null;
	preferences: TaskPreferences;
	api: AteamApi;
	effortProjectId?: string;
	modelSupported?: boolean;
	busy: boolean;
	/** Start the task. Resolves with why it couldn't, null once it has started. */
	onSubmit: (input: ComposerSubmit) => Promise<string | null>;
	/** The box's own Lead. Absent when it has none: no switch, it starts tasks. */
	lead?: LeadClient;
	leadNotice?: string;
	leadChatKey?: string | null;
	/** A message went to the Lead (`open`: show the chat). */
	onLeadSent?: (open: boolean) => void;
	/** The list under the floating switch is scrolling: it fades out of the way. */
	switchFaded?: boolean;
	/** What was just done in the background ("Started …", "Sent to the Lead"). */
	snack: string | null;
	onOpenSnack: () => void;
	onDismissSnack: () => void;
	/** The Run on choice; absent when the project is on one box. */
	runOn?: RunOn;
	/** Target project choice while browsing All projects. */
	projectPicker?: ProjectChoice;
	/** Counts asks for a new task from elsewhere (the + bubble or sidebar's +): each one
	 *  turns the switch to Task and takes the keyboard. */
	newTaskSeq?: number;
	/** Take focus immediately when mounted on demand. */
	autoFocus?: boolean;
	/** Overrides the internal keyboard listener when a parent already tracks it. */
	keyboardUp?: boolean;
	/** Present when opened on demand from the + bubble: adds a close button and
	 *  dismisses itself once a task starts. */
	onClose?: () => void;
}) {
	const { options: pickable, current } = taskAgentOptions(agents, preferences.agentId);
	const agentId = current.id;
	const yolo = preferences.auto;
	// One field, two roles: the agent's first instruction (normal), or the task
	// name (agent mode, which drives its own interactive board with no prompt).

	const [model, setModel] = useState<string | null>(null);
	const [modelQuery, setModelQuery] = useState("");
	const [effort, setEffort] = useState<Effort | null>(null);
	const [accountId, setAccountId] = useState<string | null>(null);
	const [accountModalOpen, setAccountModalOpen] = useState(false);
	const prevAgentRef = useRef(agentId);
	const prevRunOnRef = useRef(runOn?.value);
	useEffect(() => {
		if (prevAgentRef.current === agentId) return;
		prevAgentRef.current = agentId;
		setModel(null);
		setModelQuery("");
		setAccountId(null);
	}, [agentId]);
	useEffect(() => {
		if (prevRunOnRef.current === runOn?.value) return;
		prevRunOnRef.current = runOn?.value;
		setAccountId(null);
	}, [runOn?.value]);
	const managedAccounts = isManagedAccountAgent(agentId)
		? accountsForAgent(accountsSnapshot, agentId)
		: [];
	const hasMultiAccount = managedAccounts.length >= 2;
	const selectedAccount = hasMultiAccount
		? ((accountId ? managedAccounts.find((a) => a.id === accountId) : undefined) ??
			defaultAccountForAgent(accountsSnapshot, agentId) ??
			null)
		: null;
	const selectedAccountTightest = selectedAccount
		? tightestQuotaWindow(quotaForAccount(accountsSnapshot, agentId, selectedAccount.id))
		: null;
	const [agentMode, setAgentMode] = useState(false);
	const [pickerOpen, setPickerOpen] = useState(false);
	const [sheetPage, setSheetPage] = useState<
		"main" | "account" | "model" | "effort" | "runOn" | "project"
	>("main");
	const directProjectRef = useRef(false);
	const capabilities = useAgentCapabilities(
		api,
		effortProjectId,
		agentId,
		undefined,
		true,
		hasMultiAccount ? accountId : null,
	);
	const modelState = useAgentModels(capabilities, modelSupported, model);
	const filteredModels = filterAgentModels(modelState.models, modelQuery);
	const effortState = useAgentEffort(
		api,
		effortProjectId,
		agentId,
		undefined,
		effort,
		model,
		capabilities,
	);
	const activeProject =
		projectPicker && projectPicker.options.length > 1
			? (projectPicker.options.find((p) => p.key === projectPicker.value) ??
				projectPicker.options[0])
			: null;
	const openOptions = (page: "main" | "model" | "effort" | "runOn" | "project" = "main") => {
		directProjectRef.current = page === "project";
		setSheetPage(page);
		Keyboard.dismiss();
		setPickerOpen(true);
	};
	const closeOptions = () => {
		directProjectRef.current = false;
		setPickerOpen(false);
		setSheetPage("main");
		setModelQuery("");
	};
	const localKeyboardUp = useKeyboardVisible();
	const keyboardUp = keyboardUpProp ?? localKeyboardUp;
	const [target, setTargetState] = useState<ComposerTarget>(lastTarget ?? "task");
	useEffect(() => {
		if (lastTarget) return;
		void loadComposerTarget().then((t) => {
			lastTarget = t;
			setTargetState(t);
		});
	}, []);
	const setTarget = (t: ComposerTarget) => {
		lastTarget = t;
		setTargetState(t);
		void saveComposerTarget(t);
	};
	const offersLead = !!lead || !!leadNotice;
	const toLead = target === "lead" && offersLead;
	// The composer may only be mounting now (the ask came from + or a terminal), so
	// what was already answered is kept outside it. Not saved as the remembered target.
	const inputRef = useRef<TextInput>(null);
	useEffect(() => {
		if (!autoFocus) return;
		const timer = setTimeout(() => {
			if (!inputRef.current?.isFocused()) inputRef.current?.focus();
		}, 60);
		return () => clearTimeout(timer);
	}, [autoFocus]);
	useEffect(() => {
		if (newTaskSeq <= answeredNewTask) return;
		answeredNewTask = newTaskSeq;
		setTargetState("task");
		inputRef.current?.focus();
	}, [newTaskSeq]);
	const switchOpacity = useRef(new Animated.Value(1)).current;
	useEffect(() => {
		Animated.timing(switchOpacity, {
			toValue: switchFaded ? 0 : 1,
			duration: switchFaded ? 120 : 200,
			useNativeDriver: true,
		}).start();
	}, [switchFaded, switchOpacity]);
	const [leadAuto, toggleLeadAuto] = useLeadAuto(lead, toLead);
	// Keep an unfinished message across automatic switches and overlay dismissals.
	const [drafts, setDraftsState] =
		useState<Record<string, { text: string; files: PickedFile[] }>>(savedDrafts);
	const setDrafts = (
		updater: (
			all: Record<string, { text: string; files: PickedFile[] }>,
		) => Record<string, { text: string; files: PickedFile[] }>,
	) =>
		setDraftsState((all) => {
			const next = updater(all);
			savedDrafts = next;
			return next;
		});
	const submissions = useRef(new Map<string, ReturnType<typeof leadSubmission>>());
	const key = toLead ? `lead:${leadChatKey ?? ""}` : "task";
	const { text, files } = drafts[key] ?? { text: "", files: [] };
	const setText = (value: string | ((text: string) => string)) =>
		setDrafts((all) => {
			const current = all[key] ?? { text: "", files: [] };
			return {
				...all,
				[key]: { ...current, text: typeof value === "string" ? value : value(current.text) },
			};
		});
	const setFiles = (value: PickedFile[] | ((files: PickedFile[]) => PickedFile[])) =>
		setDrafts((all) => {
			const current = all[key] ?? { text: "", files: [] };
			return {
				...all,
				[key]: { ...current, files: Array.isArray(value) ? value : value(current.files) },
			};
		});
	const [note, setNote] = useState<string | null>(null);
	const [sending, setSending] = useState(false);
	// Agent mode starts the tool's own board with no prompt to hang files on.
	const canAttach = toLead ? !!lead : !agentMode;

	// Always need something: a prompt (normal) or a task name (agent mode). The
	// Lead also takes files alone.
	const canSubmit = toLead
		? !!lead && !sending && (text.trim().length > 0 || files.length > 0)
		: !busy && text.trim().length > 0;

	const attach = async () => {
		const picked = await chooseAttachments();
		if (picked.files.length) setFiles((cur) => [...cur, ...picked.files]);
		setNote(picked.note);
	};

	const submit = async (open: boolean) => {
		if (!canSubmit) return;
		const value = text.trim();
		setNote(null);
		if (toLead && lead) {
			setSending(true);
			try {
				const receipt = leadSubmission(
					submissions.current.get(key),
					value,
					files.map((f) => f.uri),
					randomUUID,
				);
				submissions.current.set(key, receipt);
				await lead.send(value, await filesToLead(lead, files), receipt.id);
				if (submissions.current.get(key) === receipt) submissions.current.delete(key);
				setDrafts((all) => {
					const current = all[key];
					if (!current || current.text !== text || current.files !== files) return all;
					return { ...all, [key]: { text: "", files: [] } };
				});
				onLeadSent?.(open);
				onClose?.();
			} catch (e) {
				setNote(e instanceof Error ? e.message : String(e));
			} finally {
				setSending(false);
			}
			return;
		}
		const sent = agentMode ? [] : files;
		const kept = { text, files };
		setText("");
		setFiles([]);
		const failed = await onSubmit(
			agentMode
				? {
						prompt: "",
						name: value,
						agentId,
						...(hasMultiAccount && accountId ? { accountId } : {}),
						yolo,
						agentMode: true,
						open,
						files: sent,
					}
				: {
						prompt: value,
						agentId,
						...(hasMultiAccount && accountId ? { accountId } : {}),
						model: modelSupported && model ? model : undefined,
						effort: effort ?? undefined,
						yolo,
						agentMode: false,
						open,
						files: sent,
					},
		);
		if (!failed) {
			setModel(null);
			setEffort(null);
			onClose?.();
			return;
		}
		// Not started: say why, with what was typed back in the field to send again
		// (unless something else has been typed there since).
		setNote(failed);
		setText((cur) => cur || kept.text);
		setFiles((cur) => (cur.length ? cur : kept.files));
	};

	// Long-press send: choose between opening and staying here. A tap starts a
	// task in the background and stays on the board, as the desktop's ⌘⏎ does.
	// It opens where there is something to do there: the Lead chat, where its
	// answer shows, and an agents-mode task, whose board waits for your input.
	const tapOpens = toLead || agentMode;
	const sendRef = useRef<View>(null);
	const runOnRef = useRef<View>(null);
	const chooseRunOn = () => {
		if (!runOn) return;
		// A box that isn't answering still starts the task: it is woken first.
		const labels = runOn.options.map((o) => (o.away ? `${o.label} (${o.away})` : o.label));
		const pick = (i: number) => {
			const o = runOn.options[i];
			if (o) runOn.onChange(o.key);
		};
		if (Platform.OS === "ios") {
			const anchor = runOnRef.current ? findNodeHandle(runOnRef.current) : null;
			ActionSheetIOS.showActionSheetWithOptions(
				{
					title: "Run on",
					options: [...labels, "Cancel"],
					cancelButtonIndex: labels.length,
					anchor: anchor ?? undefined,
				},
				pick,
			);
			return;
		}
		Alert.alert("Run on", undefined, [
			...labels.map((text, i) => ({ text, onPress: () => pick(i) })),
			{ text: "Cancel", style: "cancel" as const },
		]);
	};
	const runOnPick = runOn?.options.find((o) => o.key === runOn.value);
	const runOnLabel = runOnPick?.label;

	const chooseLanding = () => {
		if (!canSubmit) return;
		const options = toLead
			? ["Send and open the Lead", "Send, stay here"]
			: ["Start and open", "Start, stay on board"];
		if (Platform.OS === "ios") {
			const anchor = sendRef.current ? findNodeHandle(sendRef.current) : null;
			ActionSheetIOS.showActionSheetWithOptions(
				// iPad shows the sheet as a popover, pointing at the send button.
				{ options: [...options, "Cancel"], cancelButtonIndex: 2, anchor: anchor ?? undefined },
				(i) => {
					if (i === 0) void submit(true);
					if (i === 1) void submit(false);
				},
			);
			return;
		}
		Alert.alert(toLead ? "Ask the Lead" : "Start task", undefined, [
			{ text: options[0], onPress: () => void submit(true) },
			{ text: options[1], onPress: () => void submit(false) },
			{ text: "Cancel", style: "cancel" },
		]);
	};

	return (
		// With the switch, the composer reaches FLOAT up over the content above,
		// where the switch floats centred; only the switch and the panel take touches.
		<View pointerEvents="box-none" style={offersLead ? styles.floatRoot : undefined}>
			{/* Above the switch (or the panel, with no Lead), over the bottom of the
			    board. It hangs off a zero-height anchor ahead of both rather than off
			    the panel with bottom: "100%": that percentage resolves against the
			    panel's content box here, which put it under the input. */}
			{snack ? (
				<ComposerSnack snack={snack} onOpen={onOpenSnack} onDismiss={onDismissSnack} gap={!lead} />
			) : null}
			{offersLead ? (
				<Animated.View
					pointerEvents={switchFaded ? "none" : "box-none"}
					// On glass the pill dissolves its glass and only its contents fade
					// (GlassPill says why).
					style={[styles.floatBand, !GLASS && { opacity: switchOpacity }]}
				>
					<GlassPill style={styles.switch} hidden={switchFaded}>
						<Animated.View
							style={[styles.switchRow, GLASS && { opacity: switchOpacity }]}
							accessibilityRole="tablist"
						>
							{(["task", "lead"] as const).map((t) => {
								const on = (t === "lead") === toLead;
								return (
									<Pressable
										key={t}
										style={[styles.switchSeg, on && styles.switchSegOn]}
										onPress={() => setTarget(t)}
										hitSlop={4}
										accessibilityRole="tab"
										accessibilityState={{ selected: on }}
									>
										<Feather
											name={t === "lead" ? "message-circle" : "plus-square"}
											size={13}
											color={on ? INK_ON_WHITE : C.muted}
										/>
										<Text style={[styles.switchText, on && styles.switchTextOn]}>
											{t === "lead" ? "Lead" : "Task"}
										</Text>
									</Pressable>
								);
							})}
						</Animated.View>
					</GlassPill>
				</Animated.View>
			) : null}
			<View
				style={[
					styles.wrap,
					onClose && styles.wrapFloating,
					keyboardUp && (onClose ? styles.wrapFloatingKeyboard : styles.wrapKeyboard),
				]}
			>
				<View style={[styles.inner, onClose && styles.card]}>
					{toLead && leadNotice ? (
						<Text style={[styles.note, onClose && styles.noteCard]}>{leadNotice}</Text>
					) : null}
					{note ? <Text style={[styles.note, onClose && styles.noteCard]}>{note}</Text> : null}
					<AttachmentStrip
						style={[styles.strip, onClose && styles.stripCard]}
						files={files}
						onRemove={(f) => setFiles((cur) => cur.filter((x) => x !== f))}
					/>
					{/* Agent mode passes no prompt — but we still need to name the worktree, so
			    the field becomes an explicit task-name input (clearly labelled). */}
					{agentMode && !toLead ? (
						<Text style={[styles.fieldLabel, onClose && styles.fieldLabelCard]}>TASK NAME</Text>
					) : null}
					<TextInput
						ref={inputRef}
						style={[styles.input, onClose && styles.inputBorderless]}
						placeholder={
							toLead ? "Ask the Lead" : agentMode ? "Name this task" : "What do you want to do?"
						}
						placeholderTextColor={C.faint}
						value={text}
						onChangeText={setText}
						multiline={toLead || !agentMode}
						editable={toLead ? !!lead : !busy}
						autoFocus={autoFocus}
					/>
					{/* On its own line in docked mode (in floating mode, Run on lives in the options sheet
					    and is shown inline on the pill when multiple boxes exist). */}
					{!toLead && !onClose && runOn && runOnLabel ? (
						<Pressable
							ref={runOnRef}
							style={styles.runOn}
							onPress={chooseRunOn}
							hitSlop={4}
							accessibilityRole="button"
							accessibilityLabel={`Run on ${runOnLabel}${runOnPick?.away ? `, ${runOnPick.away}` : ""}`}
							accessibilityHint="Picks the box this task starts on"
						>
							<Feather name="server" size={12} color={C.muted} />
							<Text style={styles.runOnLabel}>Run on</Text>
							<Text style={styles.runOnBox} numberOfLines={1}>
								{runOnLabel}
							</Text>
							{/* As its task rows say it: the task still starts, the box reached first. */}
							{runOnPick?.away ? <Text style={styles.runOnAway}>{runOnPick.away}</Text> : null}
							<Text style={styles.caret}>▾</Text>
						</Pressable>
					) : null}
					<View style={[styles.row, onClose && styles.rowCard]}>
						<Pressable
							style={[styles.iconBtn, onClose && styles.circleBtn, !canAttach && styles.sendOff]}
							onPress={() => void attach()}
							disabled={!canAttach}
							hitSlop={4}
							accessibilityRole="button"
							accessibilityLabel="Attach photos or files"
						>
							<Feather name="paperclip" size={16} color={C.ink} />
						</Pressable>
						{toLead && lead && (
							// The Lead's own ⚡: Claude's auto mode for the box's Lead, kept
							// across conversations (the chat has the same switch).
							<Pressable
								style={[styles.iconBtn, onClose && styles.circleBtn]}
								onPress={toggleLeadAuto}
								hitSlop={4}
								accessibilityRole="switch"
								accessibilityLabel="Lead auto mode"
								accessibilityState={{ checked: leadAuto }}
							>
								<Feather name="zap" size={16} color={leadAuto ? C.amber : C.muted} />
							</Pressable>
						)}
						{/* The agent and how it starts are a task's. */}
						{!toLead && onClose && (
							<>
								{activeProject && (
									<Pressable
										style={[styles.chip, styles.pillChip, styles.projectChip]}
										onPress={() => openOptions("project")}
										hitSlop={4}
										accessibilityRole="button"
										accessibilityLabel={`Project, ${activeProject.name}`}
									>
										<ProjectMark owner={activeProject.githubOwner} size={14} />
										<Text style={styles.chipTextOn} numberOfLines={1}>
											{activeProject.name}
										</Text>
										<Feather name="chevron-down" size={12} color={C.muted} />
									</Pressable>
								)}
								{/* Single combined options pill (matches iOS 26 sheet trigger): agent,
								    effort / agents mode, auto zap indicator, and optional box name. */}
								<Pressable
									style={[styles.chip, styles.pillChip, styles.optionsTrigger]}
									onPress={() => openOptions("main")}
									hitSlop={4}
									accessibilityRole="button"
									accessibilityLabel={`Task options, ${current.label}${modelSupported && model && !agentMode ? `, ${modelState.label}` : ""}${effort && !agentMode ? `, ${effortLabel(effort)}` : ""}${yolo ? ", auto mode" : ""}${agentMode ? ", agents mode" : ""}`}
								>
									<AgentIcon agentId={current.id} size={14} />
									<Text style={styles.chipTextOn} numberOfLines={1}>
										{current.label.replace(/ Code$/, "")}
									</Text>
									{selectedAccount ? (
										<Text style={styles.pillSecondary} numberOfLines={1}>
											{selectedAccount.label}
											{selectedAccountTightest
												? ` ${formatQuotaPercent(selectedAccountTightest.usedPercent)}`
												: ""}
										</Text>
									) : null}
									{agentMode ? (
										<Text style={styles.pillSecondary} numberOfLines={1}>
											Agents
										</Text>
									) : (modelSupported && model) || effort ? (
										<Text style={styles.pillSecondary} numberOfLines={1}>
											{[
												modelSupported && model ? modelState.label : null,
												effort ? effortLabel(effort) : null,
											]
												.filter(Boolean)
												.join(" · ")}
										</Text>
									) : null}
									{yolo ? <Feather name="zap" size={12} color={C.amber} /> : null}
									{runOnLabel ? (
										<Text style={styles.pillBox} numberOfLines={1}>
											· {runOnLabel}
										</Text>
									) : null}
								</Pressable>
								<View style={styles.spacer} />
								<Modal
									visible={pickerOpen}
									transparent
									animationType="slide"
									onRequestClose={closeOptions}
									onDismiss={() => inputRef.current?.focus()}
								>
									<View style={styles.sheetBackdrop}>
										<Pressable
											style={StyleSheet.absoluteFill}
											onPress={closeOptions}
											accessibilityRole="button"
											accessibilityLabel="Close options"
										/>
										<View style={styles.sheetContainer}>
											<View style={styles.sheetGrabber} />
											<View style={styles.sheetHeader}>
												<Pressable
													style={styles.sheetCircleBtn}
													onPress={() => {
														if (
															sheetPage === "main" ||
															(sheetPage === "project" && directProjectRef.current)
														) {
															closeOptions();
														} else {
															if (sheetPage === "model") setModelQuery("");
															setSheetPage("main");
														}
													}}
													hitSlop={8}
													accessibilityRole="button"
													accessibilityLabel={
														sheetPage === "main" ||
														(sheetPage === "project" && directProjectRef.current)
															? "Close"
															: "Back"
													}
												>
													<Feather
														name={
															sheetPage === "main" ||
															(sheetPage === "project" && directProjectRef.current)
																? "x"
																: "chevron-left"
														}
														size={18}
														color={C.ink}
													/>
												</Pressable>
												<Text style={styles.sheetHeaderTitle}>
													{sheetPage === "main"
														? "Select agent"
														: sheetPage === "project"
															? "Project"
															: sheetPage === "account"
																? "Account"
																: sheetPage === "model"
																	? "Model"
																	: sheetPage === "effort"
																		? "Effort"
																		: "Run on"}
												</Text>
												<View style={styles.sheetHeaderSpacer} />
											</View>
											<ScrollView
												bounces={false}
												showsVerticalScrollIndicator={false}
												keyboardShouldPersistTaps="handled"
												contentContainerStyle={styles.sheetBody}
											>
												{sheetPage === "main" && (
													<>
														{activeProject && (
															<Pressable
																style={[styles.sheetCard, styles.sheetNavRow]}
																onPress={() => setSheetPage("project")}
																accessibilityRole="button"
																accessibilityLabel={`Project, ${activeProject.name}`}
															>
																<Text style={styles.sheetRowTitle}>Project</Text>
																<View style={styles.sheetNavRight}>
																	<ProjectMark owner={activeProject.githubOwner} size={16} />
																	<Text style={styles.sheetNavValue} numberOfLines={1}>
																		{activeProject.name}
																	</Text>
																	<Feather name="chevron-right" size={17} color={C.faint} />
																</View>
															</Pressable>
														)}
														<View style={styles.sheetCard}>
															{pickable.map((a, idx) => (
																<View key={a.id}>
																	{idx > 0 && <View style={styles.sheetDivider} />}
																	<Pressable
																		style={styles.sheetRow}
																		disabled={!a.available}
																		onPress={() => preferences.pickAgent(a.id)}
																		accessibilityRole="radio"
																		accessibilityState={{
																			selected: a.id === agentId && a.available,
																			disabled: !a.available,
																		}}
																	>
																		<AgentIcon agentId={a.id} size={18} />
																		<View style={styles.sheetRowText}>
																			<Text
																				style={[
																					styles.sheetRowTitle,
																					!a.available && styles.popTextOff,
																				]}
																			>
																				{a.label}
																			</Text>
																			{!a.available ? (
																				<Text style={styles.sheetRowSub}>
																					Not installed on this box
																				</Text>
																			) : null}
																		</View>
																		{a.id === agentId && a.available ? (
																			<Feather name="check" size={18} color={C.ink} />
																		) : null}
																	</Pressable>
																</View>
															))}
														</View>
														{selectedAccount ? (
															<Pressable
																style={[styles.sheetCard, styles.sheetNavRow]}
																onPress={() => setSheetPage("account")}
																accessibilityRole="button"
																accessibilityLabel={`Account, ${selectedAccount.label}`}
															>
																<Text style={styles.sheetRowTitle}>Account</Text>
																<View style={styles.sheetNavRight}>
																	<MobileQuotaRing
																		usedPercent={selectedAccountTightest?.usedPercent ?? null}
																		size={15}
																		strokeWidth={2}
																	/>
																	<Text style={styles.sheetNavValue} numberOfLines={1}>
																		{selectedAccount.label}
																		{selectedAccountTightest
																			? ` · ${formatQuotaPercent(selectedAccountTightest.usedPercent)}`
																			: ""}
																	</Text>
																	<Feather name="chevron-right" size={17} color={C.faint} />
																</View>
															</Pressable>
														) : null}
														{!agentMode && modelState.available ? (
															<Pressable
																style={[styles.sheetCard, styles.sheetNavRow]}
																onPress={() => setSheetPage("model")}
																accessibilityRole="button"
																accessibilityLabel={`Model, ${modelState.label}`}
															>
																<Text style={styles.sheetRowTitle}>Model</Text>
																<View style={styles.sheetNavRight}>
																	<Text style={styles.sheetNavValue} numberOfLines={1}>
																		{modelState.label}
																	</Text>
																	<Feather name="chevron-right" size={17} color={C.faint} />
																</View>
															</Pressable>
														) : null}
														{!agentMode && effortState.available ? (
															<Pressable
																style={[styles.sheetCard, styles.sheetNavRow]}
																onPress={() => setSheetPage("effort")}
																accessibilityRole="button"
																accessibilityLabel={`Effort, ${effortLabel(effort)}`}
															>
																<Text style={styles.sheetRowTitle}>Effort</Text>
																<View style={styles.sheetNavRight}>
																	<Text style={styles.sheetNavValue}>{effortLabel(effort)}</Text>
																	<Feather name="chevron-right" size={17} color={C.faint} />
																</View>
															</Pressable>
														) : null}
														{runOn && runOnLabel ? (
															<Pressable
																style={[styles.sheetCard, styles.sheetNavRow]}
																onPress={() => setSheetPage("runOn")}
																accessibilityRole="button"
																accessibilityLabel={`Run on, ${runOnLabel}`}
															>
																<Text style={styles.sheetRowTitle}>Run on</Text>
																<View style={styles.sheetNavRight}>
																	<Text style={styles.sheetNavValue} numberOfLines={1}>
																		{runOnLabel}
																		{runOnPick?.away ? ` (${runOnPick.away})` : ""}
																	</Text>
																	<Feather name="chevron-right" size={17} color={C.faint} />
																</View>
															</Pressable>
														) : null}
														<View style={styles.sheetCard}>
															<View style={styles.sheetRow}>
																<View style={styles.sheetRowText}>
																	<Text style={styles.sheetRowTitle}>Auto mode</Text>
																	<Text style={styles.sheetRowSub}>
																		Run without confirmation prompts
																	</Text>
																</View>
																<Switch
																	value={yolo}
																	onValueChange={(v) => preferences.setAuto(v)}
																	trackColor={{ true: C.amber, false: C.line }}
																	thumbColor="#ffffff"
																/>
															</View>
															<View style={styles.sheetDivider} />
															<View style={styles.sheetRow}>
																<View style={styles.sheetRowText}>
																	<Text style={styles.sheetRowTitle}>Agents mode</Text>
																	<Text style={styles.sheetRowSub}>
																		Start a multi-agent board by name
																	</Text>
																</View>
																<Switch
																	value={agentMode}
																	onValueChange={setAgentMode}
																	trackColor={{ true: C.ink, false: C.line }}
																	thumbColor={agentMode ? INK_ON_WHITE : "#ffffff"}
																/>
															</View>
														</View>
													</>
												)}
												{sheetPage === "account" && hasMultiAccount && (
													<View style={styles.sheetCard}>
														{managedAccounts.map((acct, idx) => {
															const q = quotaForAccount(accountsSnapshot, agentId, acct.id);
															const tightest = tightestQuotaWindow(q);
															const reset = tightest ? formatResetCountdown(tightest.resetsAt) : null;
															const needsAuth = acct.authChecked && !acct.loggedIn;
															const sub = needsAuth
																? "Not signed in"
																: [
																		tightest
																			? `${tightest.label} ${formatQuotaPercent(tightest.usedPercent)}${reset ? ` (${reset})` : ""}`
																			: null,
																		acct.email || acct.plan,
																	]
																		.filter(Boolean)
																		.join(" · ");
															const isSelected = selectedAccount?.id === acct.id;
															return (
																<View key={acct.id}>
																	{idx > 0 && <View style={styles.sheetDivider} />}
																	<Pressable
																		style={styles.sheetRow}
																		onPress={() => {
																			setAccountId(acct.id);
																			setSheetPage("main");
																		}}
																		accessibilityRole="radio"
																		accessibilityState={{ selected: isSelected }}
																	>
																		<MobileQuotaRing
																			usedPercent={tightest?.usedPercent ?? null}
																			size={18}
																			strokeWidth={2.2}
																		/>
																		<View style={styles.sheetRowText}>
																			<Text style={styles.sheetRowTitle}>
																				{acct.label}
																				{acct.isDefault ? " · Default" : ""}
																			</Text>
																			{sub ? (
																				<Text
																					style={[
																						styles.sheetRowSub,
																						needsAuth && { color: C.amber },
																					]}
																					numberOfLines={1}
																				>
																					{sub}
																				</Text>
																			) : null}
																		</View>
																		{isSelected ? (
																			<Feather name="check" size={18} color={C.ink} />
																		) : null}
																	</Pressable>
																</View>
															);
														})}
													</View>
												)}
												{sheetPage === "model" && (
													<>
														{modelState.searchable ? (
															<TextInput
																style={styles.sheetSearch}
																value={modelQuery}
																onChangeText={setModelQuery}
																placeholder={`Search ${modelState.models.length} models…`}
																placeholderTextColor={C.faint}
																autoCapitalize="none"
																autoCorrect={false}
															/>
														) : null}
														<View style={styles.sheetCard}>
															{filteredModels ? (
																filteredModels.length > 0 ? (
																	filteredModels.slice(0, 50).map((m, idx) => (
																		<View key={m.id}>
																			{idx > 0 && <View style={styles.sheetDivider} />}
																			<Pressable
																				style={styles.sheetRow}
																				onPress={() => {
																					setModel(m.id);
																					setModelQuery("");
																					setSheetPage("main");
																				}}
																				accessibilityRole="radio"
																				accessibilityState={{ selected: m.id === model }}
																			>
																				<View style={styles.sheetRowText}>
																					<Text style={styles.sheetRowTitle} numberOfLines={1}>
																						{m.label}
																					</Text>
																					{m.description ? (
																						<Text style={styles.sheetRowSub} numberOfLines={1}>
																							{m.description}
																						</Text>
																					) : null}
																				</View>
																				{m.id === model ? (
																					<Feather name="check" size={18} color={C.ink} />
																				) : null}
																			</Pressable>
																		</View>
																	))
																) : (
																	<View style={styles.sheetRow}>
																		<Text style={styles.sheetRowSub}>No matching models</Text>
																	</View>
																)
															) : (
																(() => {
																	const hasGroups =
																		modelState.favorites.length > 0 ||
																		modelState.recents.length > 0;
																	const shownModels =
																		modelState.searchable && hasGroups
																			? [...modelState.favorites, ...modelState.recents]
																			: modelState.searchable
																				? modelState.models.slice(0, 30)
																				: modelState.models;
																	return (
																		<>
																			<Pressable
																				style={styles.sheetRow}
																				onPress={() => {
																					setModel(null);
																					setSheetPage("main");
																				}}
																				accessibilityRole="radio"
																				accessibilityState={{ selected: model === null }}
																			>
																				<View style={styles.sheetRowText}>
																					<Text style={styles.sheetRowTitle}>Default</Text>
																					{modelState.defaultSub ? (
																						<Text style={styles.sheetRowSub} numberOfLines={1}>
																							{modelState.defaultSub}
																						</Text>
																					) : null}
																				</View>
																				{model === null ? (
																					<Feather name="check" size={18} color={C.ink} />
																				) : null}
																			</Pressable>
																			{model && modelState.valueMissing ? (
																				<View>
																					<View style={styles.sheetDivider} />
																					<Pressable
																						style={styles.sheetRow}
																						onPress={() => setSheetPage("main")}
																						accessibilityRole="radio"
																						accessibilityState={{ selected: true }}
																					>
																						<View style={styles.sheetRowText}>
																							<Text style={styles.sheetRowTitle} numberOfLines={1}>
																								{model}
																							</Text>
																							<Text style={styles.sheetRowSub}>
																								Unavailable · uses Default
																							</Text>
																						</View>
																						<Feather name="check" size={18} color={C.ink} />
																					</Pressable>
																				</View>
																			) : null}
																			{shownModels.map((m) => (
																				<View key={m.id}>
																					<View style={styles.sheetDivider} />
																					<Pressable
																						style={styles.sheetRow}
																						onPress={() => {
																							setModel(m.id);
																							setSheetPage("main");
																						}}
																						accessibilityRole="radio"
																						accessibilityState={{ selected: m.id === model }}
																					>
																						<View style={styles.sheetRowText}>
																							<Text style={styles.sheetRowTitle} numberOfLines={1}>
																								{m.label}
																							</Text>
																							{m.description ? (
																								<Text style={styles.sheetRowSub} numberOfLines={1}>
																									{m.description}
																								</Text>
																							) : null}
																						</View>
																						{m.id === model ? (
																							<Feather name="check" size={18} color={C.ink} />
																						) : null}
																					</Pressable>
																				</View>
																			))}
																		</>
																	);
																})()
															)}
														</View>
														{!filteredModels && modelState.searchable ? (
															<Text style={styles.sheetSearchHint}>
																Search above to browse all {modelState.models.length} models
															</Text>
														) : null}
													</>
												)}
												{sheetPage === "effort" && (
													<View style={styles.sheetCard}>
														{effortState.options.map((level, idx) => (
															<View key={level ?? "default"}>
																{idx > 0 && <View style={styles.sheetDivider} />}
																<Pressable
																	style={styles.sheetRow}
																	onPress={() => {
																		setEffort(level);
																		setSheetPage("main");
																	}}
																	accessibilityRole="radio"
																	accessibilityState={{ selected: level === effort }}
																>
																	<View style={styles.sheetRowText}>
																		<Text style={styles.sheetRowTitle}>{effortLabel(level)}</Text>
																		{effortState.data &&
																		level &&
																		level === effort &&
																		level !== effortState.applied ? (
																			<Text style={styles.sheetRowSub}>
																				Uses {effortLabel(effortState.applied)}
																			</Text>
																		) : null}
																	</View>
																	{level === effort ? (
																		<Feather name="check" size={18} color={C.ink} />
																	) : null}
																</Pressable>
															</View>
														))}
													</View>
												)}
												{sheetPage === "project" && projectPicker && (
													<View style={styles.sheetCard}>
														{projectPicker.options.map((p, idx) => (
															<View key={p.key}>
																{idx > 0 && <View style={styles.sheetDivider} />}
																<Pressable
																	style={styles.sheetRow}
																	onPress={() => {
																		projectPicker.onChange(p.key);
																		if (directProjectRef.current) closeOptions();
																		else setSheetPage("main");
																	}}
																	accessibilityRole="radio"
																	accessibilityState={{ selected: p.key === activeProject?.key }}
																>
																	<ProjectMark owner={p.githubOwner} size={20} />
																	<View style={styles.sheetRowText}>
																		<Text style={styles.sheetRowTitle} numberOfLines={1}>
																			{p.name}
																		</Text>
																		{p.on ? (
																			<Text style={styles.sheetRowSub} numberOfLines={1}>
																				{p.on}
																			</Text>
																		) : null}
																	</View>
																	{p.key === activeProject?.key ? (
																		<Feather name="check" size={18} color={C.ink} />
																	) : null}
																</Pressable>
															</View>
														))}
													</View>
												)}
												{sheetPage === "runOn" && runOn && (
													<View style={styles.sheetCard}>
														{runOn.options.map((o, idx) => (
															<View key={o.key}>
																{idx > 0 && <View style={styles.sheetDivider} />}
																<Pressable
																	style={styles.sheetRow}
																	onPress={() => {
																		runOn.onChange(o.key);
																		setSheetPage("main");
																	}}
																	accessibilityRole="radio"
																	accessibilityState={{ selected: o.key === runOn.value }}
																>
																	<View style={styles.sheetRowText}>
																		<Text style={styles.sheetRowTitle}>{o.label}</Text>
																		{o.away ? (
																			<Text style={styles.sheetRowSub}>{o.away}</Text>
																		) : null}
																	</View>
																	{o.key === runOn.value ? (
																		<Feather name="check" size={18} color={C.ink} />
																	) : null}
																</Pressable>
															</View>
														))}
													</View>
												)}
											</ScrollView>
										</View>
									</View>
								</Modal>
							</>
						)}
						{!toLead && !onClose && (
							<>
								{/* Agent picker: show only the current agent; tap to open the popover. */}
								<Pressable
									style={styles.chip}
									onPress={() => setPickerOpen(true)}
									hitSlop={4}
									accessibilityRole="button"
									accessibilityLabel={`Agent, ${current.label}`}
								>
									<AgentIcon agentId={current.id} size={14} />
									<Text style={styles.chipTextOn}>{current.label.replace(/ Code$/, "")}</Text>
									{pickable.length > 1 ? <Text style={styles.caret}>▾</Text> : null}
								</Pressable>
								<Modal
									visible={pickerOpen}
									transparent
									animationType="fade"
									onRequestClose={() => setPickerOpen(false)}
								>
									<Pressable style={styles.backdrop} onPress={() => setPickerOpen(false)}>
										<View style={styles.popover}>
											{pickable.map((a) => (
												<Pressable
													key={a.id}
													style={styles.popRow}
													disabled={!a.available}
													onPress={() => {
														preferences.pickAgent(a.id);
														setPickerOpen(false);
													}}
												>
													<AgentIcon agentId={a.id} size={16} />
													<View style={styles.popTextWrap}>
														<Text style={[styles.popText, !a.available && styles.popTextOff]}>
															{a.label}
														</Text>
														{/* Listed but unpickable, rather than hidden: the box either has
											    this agent or can be given it, and a row that quietly vanishes
											    reads as "Ateam dropped support" instead of "install it here". */}
														{!a.available ? (
															<Text style={styles.popSub}>not installed on this box</Text>
														) : null}
													</View>
													{a.id === agentId && a.available ? (
														<Text style={styles.popCheck}>✓</Text>
													) : null}
												</Pressable>
											))}
										</View>
									</Pressable>
								</Modal>
								{selectedAccount && (
									<>
										<Pressable
											style={styles.chip}
											onPress={() => setAccountModalOpen(true)}
											hitSlop={4}
											accessibilityRole="button"
											accessibilityLabel={`Account, ${selectedAccount.label}`}
										>
											<MobileQuotaRing
												usedPercent={selectedAccountTightest?.usedPercent ?? null}
												size={13}
												strokeWidth={2}
											/>
											<Text style={styles.chipTextOn} numberOfLines={1}>
												{selectedAccount.label}
												{selectedAccountTightest
													? ` · ${formatQuotaPercent(selectedAccountTightest.usedPercent)}`
													: ""}
											</Text>
										</Pressable>
										<Modal
											visible={accountModalOpen}
											transparent
											animationType="fade"
											onRequestClose={() => setAccountModalOpen(false)}
										>
											<Pressable
												style={styles.backdrop}
												onPress={() => setAccountModalOpen(false)}
											>
												<View style={styles.popover}>
													{managedAccounts.map((acct) => {
														const q = quotaForAccount(accountsSnapshot, agentId, acct.id);
														const tightest = tightestQuotaWindow(q);
														const isSelected = selectedAccount.id === acct.id;
														return (
															<Pressable
																key={acct.id}
																style={styles.popRow}
																onPress={() => {
																	setAccountId(acct.id);
																	setAccountModalOpen(false);
																}}
															>
																<MobileQuotaRing
																	usedPercent={tightest?.usedPercent ?? null}
																	size={16}
																	strokeWidth={2}
																/>
																<View style={styles.popTextWrap}>
																	<Text style={styles.popText}>
																		{acct.label}
																		{acct.isDefault ? " · Default" : ""}
																	</Text>
																	{tightest ? (
																		<Text style={styles.popSub}>
																			{tightest.label} {formatQuotaPercent(tightest.usedPercent)}
																		</Text>
																	) : null}
																</View>
																{isSelected ? <Text style={styles.popCheck}>✓</Text> : null}
															</Pressable>
														);
													})}
												</View>
											</Pressable>
										</Modal>
									</>
								)}
								{!agentMode && (
									<>
										<ModelPicker
											capabilities={capabilities}
											supported={modelSupported}
											value={model}
											onChange={setModel}
											compact
										/>
										<EffortPicker
											api={api}
											projectId={effortProjectId}
											agentId={agentId}
											capabilities={capabilities}
											selectedModel={model}
											value={effort}
											onChange={setEffort}
											compact
										/>
									</>
								)}
								<View style={styles.spacer} />
								{/* Auto mode (yolo) */}
								<Pressable
									style={[styles.mode, yolo && styles.modeAuto]}
									onPress={() => preferences.setAuto(!yolo)}
									accessibilityRole="switch"
									accessibilityLabel="Auto mode"
									accessibilityState={{ checked: yolo }}
									hitSlop={4}
								>
									<Text style={[styles.modeText, yolo && { color: C.amber }]}>auto</Text>
								</Pressable>
								{/* Agent mode (claude agents) */}
								<Pressable
									style={[styles.mode, agentMode && styles.modeAgents]}
									onPress={() => setAgentMode((v) => !v)}
									hitSlop={4}
								>
									<Text style={[styles.modeText, agentMode && { color: C.ink }]}>agents</Text>
								</Pressable>
							</>
						)}
						{toLead && <View style={styles.spacer} />}
						{/* Send */}
						<Pressable
							ref={sendRef}
							style={[styles.send, onClose && styles.sendCircle, !canSubmit && styles.sendOff]}
							onPress={() => void submit(tapOpens)}
							onLongPress={chooseLanding}
							disabled={!canSubmit}
							hitSlop={6}
							accessibilityRole="button"
							accessibilityLabel={toLead ? "Ask the Lead" : "Start task"}
							accessibilityHint={
								toLead
									? "Opens the Lead chat. Long press to send and stay here."
									: agentMode
										? "Opens the new task. Long press to start it and stay on the board."
										: "Starts the task and stays on the board. Long press to start it and open it."
							}
						>
							{/* What a tap does, as on the desktop: ↑ opens, + stays here. */}
							{tapOpens ? (
								<Feather name="arrow-up" size={18} color={INK_ON_WHITE} />
							) : (
								<Feather name="plus" size={20} color={INK_ON_WHITE} />
							)}
						</Pressable>
					</View>
				</View>
			</View>
		</View>
	);
}

const styles = StyleSheet.create({
	inner: { width: "100%", maxWidth: CONTENT_MAX, alignSelf: "center" },
	floatRoot: { marginTop: -FLOAT },
	floatBand: { height: FLOAT, alignItems: "center", justifyContent: "center" },
	// Task | Lead: the header's tab pill, small, floating over the content. On
	// glass, GlassPill drops the fill, rim and shadow.
	switch: {
		backgroundColor: C.sunken,
		borderRadius: 999,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		padding: 3,
		shadowColor: "#000",
		shadowOpacity: 0.45,
		shadowRadius: 12,
		shadowOffset: { width: 0, height: 4 },
	},
	switchRow: { flexDirection: "row", gap: 2 },
	strip: { marginBottom: 8 },
	stripCard: { paddingHorizontal: 8, paddingTop: 6, marginBottom: 2 },
	iconBtn: { width: 30, height: 30, alignItems: "center", justifyContent: "center" },
	note: { color: "#f87171", fontSize: 12.5, marginBottom: 6 },
	noteCard: { paddingHorizontal: 8, paddingTop: 6, marginBottom: 2 },
	switchSeg: {
		flexDirection: "row",
		alignItems: "center",
		gap: 5,
		paddingHorizontal: 11,
		paddingVertical: 5,
		borderRadius: 999,
	},
	switchSegOn: { backgroundColor: C.ink },
	switchText: { color: C.muted, fontSize: 12.5, fontWeight: "600" },
	switchTextOn: { color: INK_ON_WHITE },
	wrap: {
		borderTopWidth: 1,
		borderTopColor: C.line,
		backgroundColor: C.surface,
		paddingHorizontal: 12,
		paddingTop: 10,
		// Extra bottom padding clears the iOS home indicator so the mode buttons
		// aren't hidden behind it — but drop it when the keyboard is up (it already
		// covers that area).
		paddingBottom: 42,
		gap: 8,
	},
	wrapFloating: {
		borderTopWidth: 0,
		backgroundColor: "transparent",
		paddingHorizontal: 10,
		paddingTop: 0,
		paddingBottom: 28,
		gap: 0,
	},
	wrapFloatingKeyboard: { paddingBottom: 8 },
	wrapKeyboard: { paddingBottom: 10 },
	card: {
		backgroundColor: C.surface,
		borderRadius: 24,
		borderWidth: 1,
		borderColor: C.line,
		paddingTop: 6,
		paddingBottom: 10,
		paddingHorizontal: 10,
		shadowColor: "#000",
		shadowOpacity: 0.45,
		shadowRadius: 16,
		shadowOffset: { width: 0, height: 6 },
	},
	circleBtn: {
		width: 34,
		height: 34,
		borderRadius: 17,
		backgroundColor: C.sunken,
	},
	inputBorderless: {
		backgroundColor: "transparent",
		borderWidth: 0,
		borderRadius: 0,
		fontSize: 16,
		lineHeight: 22,
		paddingHorizontal: 8,
		paddingTop: 8,
		paddingBottom: 10,
		minHeight: 44,
		maxHeight: 130,
	},
	fieldLabelCard: { paddingLeft: 8, paddingTop: 6, marginBottom: -4 },
	rowCard: { marginTop: 4, gap: 6 },
	pillChip: {
		height: 34,
		borderRadius: 999,
		borderWidth: 0,
		paddingHorizontal: 13,
		gap: 6,
	},
	optionsTrigger: { flexShrink: 1 },
	pillSecondary: { color: C.muted, fontSize: 13, fontWeight: "500" },
	pillBox: { color: C.faint, fontSize: 12.5, flexShrink: 1 },
	sendCircle: {
		width: 36,
		height: 36,
		borderRadius: 18,
	},
	// Floating iOS 26 options sheet
	sheetBackdrop: {
		flex: 1,
		backgroundColor: "rgba(0,0,0,0.48)",
		justifyContent: "flex-end",
		paddingHorizontal: 8,
		paddingBottom: 12,
	},
	sheetContainer: {
		width: "100%",
		maxWidth: CONTENT_MAX,
		alignSelf: "center",
		maxHeight: "82%",
		backgroundColor: C.surface,
		borderRadius: 34,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		paddingTop: 8,
		paddingHorizontal: 16,
		paddingBottom: 18,
		shadowColor: "#000",
		shadowOpacity: 0.55,
		shadowRadius: 24,
		shadowOffset: { width: 0, height: 10 },
	},
	sheetGrabber: {
		width: 36,
		height: 4,
		borderRadius: 2,
		backgroundColor: C.line,
		alignSelf: "center",
		marginBottom: 10,
	},
	sheetHeader: {
		flexDirection: "row",
		alignItems: "center",
		marginBottom: 16,
	},
	sheetCircleBtn: {
		width: 36,
		height: 36,
		borderRadius: 18,
		backgroundColor: C.sunken,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		alignItems: "center",
		justifyContent: "center",
	},
	sheetHeaderTitle: {
		flex: 1,
		textAlign: "center",
		color: C.ink,
		fontSize: 17,
		fontWeight: "700",
	},
	sheetHeaderSpacer: { width: 36 },
	sheetBody: { gap: 12 },
	sheetCard: {
		backgroundColor: C.sunken,
		borderRadius: 22,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		overflow: "hidden",
	},
	sheetRow: {
		flexDirection: "row",
		alignItems: "center",
		gap: 12,
		paddingHorizontal: 16,
		paddingVertical: 14,
		minHeight: 54,
	},
	sheetRowText: { flex: 1, minWidth: 0, gap: 2 },
	sheetRowTitle: { color: C.ink, fontSize: 16, fontWeight: "500" },
	sheetRowSub: { color: C.muted, fontSize: 13 },
	sheetDivider: {
		height: StyleSheet.hairlineWidth,
		backgroundColor: C.line,
		marginHorizontal: 16,
	},
	sheetNavRow: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
		paddingHorizontal: 16,
		minHeight: 54,
		gap: 12,
	},
	sheetNavRight: {
		flexDirection: "row",
		alignItems: "center",
		gap: 6,
		flexShrink: 1,
	},
	sheetNavValue: { color: C.muted, fontSize: 15, flexShrink: 1 },
	// agent popover
	backdrop: {
		flex: 1,
		backgroundColor: "rgba(0,0,0,0.5)",
		justifyContent: "flex-end",
		padding: 16,
		paddingBottom: 90,
	},
	popover: {
		backgroundColor: C.surface,
		borderWidth: 1,
		borderColor: C.line,
		borderRadius: 12,
		paddingVertical: 6,
	},
	popRow: {
		flexDirection: "row",
		alignItems: "center",
		gap: 10,
		paddingHorizontal: 14,
		paddingVertical: 12,
	},
	popTextWrap: { flex: 1 },
	popText: { color: C.ink, fontSize: 15 },
	popTextOff: { color: C.faint },
	popSub: { color: C.faint, fontSize: 11, marginTop: 2 },
	popCheck: { color: C.ink, fontSize: 15, fontWeight: "700" },
	caret: { color: C.muted, fontSize: 10, marginLeft: 2 },
	input: {
		color: C.ink,
		fontSize: 15,
		backgroundColor: C.sunken,
		borderWidth: 1,
		borderColor: C.line,
		borderRadius: 10,
		paddingHorizontal: 12,
		paddingVertical: 10,
		minHeight: 40,
		maxHeight: 120,
	},
	fieldLabel: {
		color: C.ink,
		fontSize: 10,
		fontWeight: "700",
		letterSpacing: 1.1,
		paddingLeft: 2,
		marginBottom: -2,
	},
	// Breathing room between the prompt field and the controls under it.
	row: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 6 },
	spacer: { flex: 1 },
	chip: {
		flexDirection: "row",
		gap: 5,
		paddingHorizontal: 10,
		height: 30,
		borderRadius: 8,
		backgroundColor: C.sunken,
		borderWidth: 1,
		borderColor: C.line,
		alignItems: "center",
		justifyContent: "center",
	},
	projectChip: { maxWidth: 132, flexShrink: 1 },
	chipOn: { borderColor: C.ink, backgroundColor: "rgba(230,230,234,0.12)" },
	runOn: {
		flexDirection: "row",
		alignItems: "center",
		alignSelf: "flex-start",
		gap: 6,
		paddingHorizontal: 4,
		paddingTop: 8,
		paddingBottom: 2,
		maxWidth: "100%",
	},
	runOnLabel: { color: C.muted, fontSize: 12, fontWeight: "600" },
	runOnBox: { flexShrink: 1, color: C.ink, fontSize: 12, fontWeight: "600" },
	runOnAway: { color: C.faint, fontSize: 12 },
	chipText: { color: C.muted, fontSize: 12, fontWeight: "600" },
	chipTextOn: { color: C.ink },
	mode: {
		paddingHorizontal: 10,
		height: 30,
		borderRadius: 8,
		backgroundColor: C.sunken,
		borderWidth: 1,
		borderColor: C.line,
		alignItems: "center",
		justifyContent: "center",
	},
	modeAuto: { borderColor: C.amber, backgroundColor: "rgba(251,191,36,0.13)" },
	modeAgents: { borderColor: C.ink, backgroundColor: "rgba(230,230,234,0.12)" },
	modeText: { color: C.muted, fontSize: 12, fontWeight: "600" },
	send: {
		width: 34,
		height: 34,
		borderRadius: 8,
		backgroundColor: C.ink,
		alignItems: "center",
		justifyContent: "center",
	},
	sendOff: { opacity: 0.35 },
	snackAnchor: { height: 0 },
	// Floats just above the composer, over the bottom of the board. The switch's
	// band already keeps it off the switch; with no switch it needs its own gap.
	snack: {
		position: "absolute",
		bottom: 0,
		left: 12,
		right: 12,
		flexDirection: "row",
		alignItems: "center",
		gap: 12,
		backgroundColor: C.sunken,
		borderWidth: 1,
		borderColor: C.line,
		borderRadius: 10,
		paddingHorizontal: 14,
		paddingVertical: 11,
	},
	snackGap: { bottom: 8 },
	snackMain: { flex: 1 },
	snackText: { color: C.ink, fontSize: 14 },
	snackAction: { color: C.ink, fontSize: 14, fontWeight: "700" },
	sendText: { color: "#15151a", fontSize: 18, fontWeight: "800" },
	sheetSearch: {
		backgroundColor: C.sunken,
		borderWidth: 1,
		borderColor: C.line,
		borderRadius: 10,
		paddingHorizontal: 12,
		paddingVertical: 9,
		color: C.ink,
		fontSize: 14,
	},
	sheetSearchHint: { color: C.muted, fontSize: 12, textAlign: "center", paddingTop: 2 },
});
