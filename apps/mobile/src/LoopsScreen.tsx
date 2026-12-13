// Loops tab: every loop on the selected project, with the desktop's controls
// (Run now, enable/pause, edit, delete) and the same status line. Creating and
// editing goes through LoopForm, which App renders as a modal so Home's plus
// can open it too.
import type { AgentDTO, AteamApi, Effort, LoopDTO, TaskDTO } from "@ateam/protocol";
import { boxSupports, loopScheduleLabel } from "@ateam/protocol";
import Feather from "@expo/vector-icons/Feather";
import { useEffect, useState } from "react";
import {
	ActivityIndicator,
	Alert,
	KeyboardAvoidingView,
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
import { EffortPicker, useAgentCapabilities } from "./EffortPicker";
import { ModelPicker } from "./ModelPicker";
import type { ProjectRow } from "./HomeScreen";
import { ProjectMark } from "./ProjectSwitcher";
import { C, CONTENT_MAX } from "./theme";

/** "in 45s" / "in 2m" / "now", or "—" when no next run is scheduled. */
function untilLabel(nextRunAt: number | null, now: number): string {
	if (nextRunAt == null) return "—";
	const ms = nextRunAt - now;
	if (ms <= 0) return "now";
	const s = Math.round(ms / 1000);
	if (s < 60) return `in ${s}s`;
	if (s < 5400) return `in ${Math.round(s / 60)}m`;
	return `in ${Math.round(s / 3600)}h`;
}

/** "12s ago" / "3m ago" / "never". */
function agoLabel(lastRunAt: number | null, now: number): string {
	if (lastRunAt == null) return "never";
	const s = Math.round((now - lastRunAt) / 1000);
	if (s < 60) return `${s}s ago`;
	if (s < 3600) return `${Math.round(s / 60)}m ago`;
	return `${Math.round(s / 3600)}h ago`;
}

/** This device's zone: a loop's "daily 09:00" names its zone only when it differs. */
const LOCAL_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;

export function LoopsScreen({
	api,
	loops,
	tasks,
	projectName,
	onOpenTask,
	onCreate,
	onEdit,
	onChanged,
	topInset = 0,
	bottomInset = 0,
}: {
	api: AteamApi;
	loops: LoopDTO[];
	tasks: TaskDTO[];
	/** Owning project name, shown on loop cards while browsing All projects. */
	projectName?: (projectId: string | null) => string | null;
	onOpenTask: (task: TaskDTO) => void;
	onCreate: () => void;
	onEdit: (loop: LoopDTO) => void;
	onChanged: (loops: LoopDTO[]) => void;
	/** The floating top bar's height: the list scrolls under it and starts below it. */
	topInset?: number;
	/** The floating bottom dock's height: the list scrolls under it and clears it at the end. */
	bottomInset?: number;
}) {
	const [busy, setBusy] = useState<string | null>(null);
	const [now, setNow] = useState(Date.now());
	useEffect(() => {
		const t = setInterval(() => setNow(Date.now()), 5000);
		return () => clearInterval(t);
	}, []);

	const run = async (l: LoopDTO, op: () => Promise<LoopDTO[]>) => {
		setBusy(l.id);
		try {
			onChanged(await op());
		} catch (err) {
			Alert.alert("Loop", err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(null);
		}
	};
	const remove = (l: LoopDTO) =>
		Alert.alert("Delete loop", `Delete "${l.title}"? Its task stays on the board.`, [
			{ text: "Cancel", style: "cancel" },
			{
				text: "Delete",
				style: "destructive",
				onPress: () => void run(l, () => api.loops.remove(l.id)),
			},
		]);

	// Active (enabled) loops first, paused ones after, as on the desktop.
	const sorted = [...loops].sort((a, b) => Number(b.enabled) - Number(a.enabled));

	return (
		<ScrollView
			style={styles.root}
			contentContainerStyle={[
				styles.content,
				{ paddingTop: topInset + 12, paddingBottom: bottomInset + 24 },
			]}
			scrollIndicatorInsets={{ top: topInset, bottom: bottomInset }}
		>
			<View style={styles.column}>
				<View style={styles.head}>
					<Text style={styles.title}>Loops</Text>
					<Pressable style={styles.newBtn} onPress={onCreate} hitSlop={6}>
						<Feather name="plus" size={14} color="#15151a" />
						<Text style={styles.newText}>New loop</Text>
					</Pressable>
				</View>
				{loops.length === 0 && (
					<Text style={styles.empty}>No loops on this project. Create one.</Text>
				)}
				{sorted.map((l) => {
					const task = l.taskId ? (tasks.find((t) => t.id === l.taskId) ?? null) : null;
					return (
						<View key={l.id} style={[styles.card, !l.enabled && styles.cardOff]}>
							<Pressable onPress={() => task && onOpenTask(task)} disabled={!task}>
								<View style={styles.cardTitleRow}>
									<AgentIcon agentId={l.agentId ?? "claude"} size={14} />
									<Text style={styles.cardTitle} numberOfLines={1}>
										{l.title}
									</Text>
									{l.yolo ? <Text style={styles.autoChip}>auto</Text> : null}
									<Text style={styles.cadence}>{loopScheduleLabel(l, LOCAL_TZ)}</Text>
								</View>
								{l.prompt ? (
									<Text style={styles.prompt} numberOfLines={2}>
										{l.prompt}
									</Text>
								) : null}
								<Text style={styles.meta} numberOfLines={2}>
									{projectName?.(l.projectId) ? `${projectName(l.projectId)} · ` : ""}
									{l.lastStatus === "error" ? (
										<Text style={styles.err}>{l.lastError ?? "error"}</Text>
									) : (
										<Text style={styles.ok}>{l.lastSummary ?? "not run yet"}</Text>
									)}
									{`  · ran ${agoLabel(l.lastRunAt, now)} · ${l.runs} runs`}
									{l.enabled ? ` · next ${untilLabel(l.nextRunAt, now)}` : ""}
								</Text>
							</Pressable>
							<View style={styles.actions}>
								<Pressable
									style={styles.action}
									onPress={() => void run(l, () => api.loops.runNow(l.id))}
									disabled={busy === l.id}
									hitSlop={4}
								>
									{busy === l.id ? (
										<ActivityIndicator size="small" color={C.ink} />
									) : (
										<Feather name="play" size={14} color={C.ink} />
									)}
									<Text style={styles.actionText}>Run now</Text>
								</Pressable>
								<View style={styles.spacer} />
								<Pressable style={styles.iconAction} onPress={() => onEdit(l)} hitSlop={6}>
									<Feather name="edit-2" size={15} color={C.muted} />
								</Pressable>
								<Pressable style={styles.iconAction} onPress={() => remove(l)} hitSlop={6}>
									<Feather name="trash-2" size={15} color={C.muted} />
								</Pressable>
								<Switch
									value={l.enabled}
									onValueChange={(v) => void run(l, () => api.loops.setEnabled(l.id, v))}
									trackColor={{ true: C.ink, false: C.line }}
									thumbColor={C.bg}
								/>
							</View>
						</View>
					);
				})}
			</View>
		</ScrollView>
	);
}

// ── Create / edit form ──

/** A loop the box's Lead proposed: the New loop form opens filled in from it.
 *  `dailyAt` ("09:00") is saved as a daily schedule in this phone's time zone,
 *  as the desktop saves it. Auto mode stays off; `yolo` is only shown as the
 *  Lead's suggestion. */
export interface LoopDraft {
	name: string;
	prompt: string;
	agentId?: string;
	followUp?: string;
	everyMinutes?: number;
	dailyAt?: string;
	yolo?: boolean;
}

/** "09:00" as a 5-field cron that runs every day at that time. */
export const dailyCron = (hhmm: string): string => {
	const [h = "9", m = "0"] = hhmm.split(":");
	return `${Number(m)} ${Number(h)} * * *`;
};

export function LoopForm({
	api,
	agents,
	projectId,
	projectPicker,
	boxProtocol,
	editing,
	draft,
	onClose,
	onSaved,
}: {
	api: AteamApi;
	agents: AgentDTO[];
	projectId: string | null;
	/** Target project choice while browsing All projects (new manual loop only). */
	projectPicker?: {
		options: ProjectRow[];
		value: string | null;
		onChange: (key: string) => void;
	};
	/** The box's protocol version, which gates Auto mode (a v9 box would store
	 *  the flag and still launch permission-prompted, wedging an unattended run). */
	boxProtocol: number;
	editing: LoopDTO | null;
	/** A new loop filled in from the Lead's proposal (ignored when editing). */
	draft?: LoopDraft | null;
	onClose: () => void;
	onSaved: (loops: LoopDTO[]) => void;
}) {
	const from = editing ? null : (draft ?? null);
	const pickable = agents.length
		? agents
		: [{ id: "claude", label: "Claude Code", available: true } as AgentDTO];
	const [name, setName] = useState(editing?.title ?? from?.name ?? "");
	const [prompt, setPrompt] = useState(editing?.prompt ?? from?.prompt ?? "");
	const [followUp, setFollowUp] = useState(editing?.followUp ?? from?.followUp ?? "");
	const [model, setModel] = useState<string | null>(editing?.model ?? null);
	const [effort, setEffort] = useState<Effort | null>(editing?.effort ?? null);
	const [agentId, setAgentId] = useState(
		editing?.agentId ??
			(from?.agentId && pickable.some((a) => a.id === from.agentId && a.available)
				? from.agentId
				: undefined) ??
			pickable.find((a) => a.available)?.id ??
			pickable[0]?.id ??
			"claude",
	);
	const [everyMin, setEveryMin] = useState(
		editing?.intervalMs
			? String(Math.round(editing.intervalMs / 60_000))
			: from?.everyMinutes
				? String(from.everyMinutes)
				: "60",
	);
	const [yolo, setYolo] = useState(editing?.yolo ?? false);
	const autoSupported = boxSupports("loopAutoMode", boxProtocol);
	const effortSupported = boxSupports("agentEffort", boxProtocol);
	const modelSupported = boxSupports("agentModel", boxProtocol);
	const [pickerOpen, setPickerOpen] = useState(false);
	const [projectPickerOpen, setProjectPickerOpen] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const current = editing
		? (pickable.find((a) => a.id === agentId) ??
			({ id: agentId, label: agentId, available: true } as AgentDTO))
		: (pickable.find((a) => a.id === agentId && a.available) ??
			pickable.find((a) => a.available) ??
			pickable[0]);
	// Revalidate the chosen agent for new loops when switching the target project onto another box.
	useEffect(() => {
		if (editing) return;
		if (current && current.id !== agentId) {
			setAgentId(current.id);
			setModel(null);
		}
	}, [editing, current, agentId]);
	const capabilities = useAgentCapabilities(
		api,
		effortSupported ? (editing?.projectId ?? projectId) : undefined,
		agentId,
		editing?.id,
	);
	const showProjectPicker = !editing && !from && projectPicker && projectPicker.options.length > 1;
	const currentProject = showProjectPicker
		? (projectPicker.options.find((p) => p.key === projectPicker.value) ?? projectPicker.options[0])
		: null;
	// A calendar ("daily 09:00") is set on the desktop: shown read-only here, and
	// a save sends no interval, which would silently turn it into one.
	const onCalendar = !!editing?.cron;
	// The Lead's daily proposal: a calendar too, set from here this once.
	const daily = from?.dailyAt && /^\d{1,2}:\d{2}$/.test(from.dailyAt) ? from.dailyAt : null;
	const ready =
		prompt.trim().length > 0 &&
		(onCalendar || daily !== null || Number(everyMin) >= 1) &&
		(editing || projectId);

	const save = async () => {
		if (!ready) return;
		setSaving(true);
		setError(null);
		try {
			const config = {
				prompt: prompt.trim(),
				agentId: current?.id ?? agentId,
				followUp: followUp.trim(),
				...(autoSupported ? { yolo } : {}),
				...(modelSupported && (editing || model) ? { model } : {}),
				...(effortSupported && (editing || effort) ? { effort } : {}),
			};
			const intervalMs = Number(everyMin) * 60_000;
			const loops = editing
				? await api.loops.update({
						id: editing.id,
						name: name.trim() || "Loop",
						...(onCalendar ? {} : { intervalMs }),
						config,
					})
				: await api.loops.create({
						templateId: "agent-session",
						name: name.trim() || "Loop",
						projectId: projectId ?? undefined,
						...(daily ? { cron: dailyCron(daily), timeZone: LOCAL_TZ } : { intervalMs }),
						config,
						enabled: true,
					});
			onSaved(loops);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setSaving(false);
		}
	};

	return (
		<Modal visible animationType="slide" onRequestClose={onClose}>
			<KeyboardAvoidingView
				style={styles.formRoot}
				behavior={Platform.OS === "ios" ? "padding" : undefined}
			>
				<View style={styles.formHead}>
					<Pressable onPress={onClose} hitSlop={8}>
						<Text style={styles.formCancel}>Cancel</Text>
					</Pressable>
					<Text style={styles.formTitle}>{editing ? "Edit loop" : "New loop"}</Text>
					<Pressable onPress={() => void save()} disabled={!ready || saving} hitSlop={8}>
						<Text style={[styles.formSave, (!ready || saving) && styles.formSaveOff]}>
							{saving ? "Saving…" : "Save"}
						</Text>
					</Pressable>
				</View>
				<ScrollView contentContainerStyle={styles.formContent} keyboardShouldPersistTaps="handled">
					<View style={styles.column}>
						{showProjectPicker && currentProject && (
							<>
								<Text style={styles.label}>PROJECT</Text>
								<Pressable
									style={styles.agentPill}
									onPress={() => setProjectPickerOpen(true)}
									accessibilityRole="button"
									accessibilityLabel={`Project, ${currentProject.name}`}
								>
									<ProjectMark owner={currentProject.githubOwner} size={15} />
									<Text style={styles.agentText} numberOfLines={1}>
										{currentProject.name}
									</Text>
									<Text style={styles.caret}>▾</Text>
								</Pressable>
								<Modal
									visible={projectPickerOpen}
									transparent
									animationType="fade"
									onRequestClose={() => setProjectPickerOpen(false)}
								>
									<Pressable style={styles.backdrop} onPress={() => setProjectPickerOpen(false)}>
										<View style={styles.popover}>
											{projectPicker.options.map((p) => (
												<Pressable
													key={p.key}
													style={styles.popRow}
													onPress={() => {
														projectPicker.onChange(p.key);
														setProjectPickerOpen(false);
													}}
												>
													<ProjectMark owner={p.githubOwner} size={16} />
													<Text style={styles.popText} numberOfLines={1}>
														{p.name}
													</Text>
													{p.key === currentProject.key ? (
														<Text style={styles.popCheck}>✓</Text>
													) : null}
												</Pressable>
											))}
										</View>
									</Pressable>
								</Modal>
							</>
						)}
						<Text style={styles.label}>NAME</Text>
						<TextInput
							style={styles.input}
							value={name}
							onChangeText={setName}
							placeholder="Loop"
							placeholderTextColor={C.faint}
						/>
						<Text style={styles.label}>AGENT</Text>
						<Pressable style={styles.agentPill} onPress={() => setPickerOpen(true)}>
							<AgentIcon agentId={current?.id} size={14} />
							<Text style={styles.agentText}>{current?.label ?? "Agent"}</Text>
							<Text style={styles.caret}>▾</Text>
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
												if (a.id !== agentId) setModel(null);
												setAgentId(a.id);
												setPickerOpen(false);
											}}
										>
											<AgentIcon agentId={a.id} size={16} />
											<Text style={[styles.popText, !a.available && styles.popTextOff]}>
												{a.label}
												{a.available ? "" : "  (not installed)"}
											</Text>
											{a.id === agentId ? <Text style={styles.popCheck}>✓</Text> : null}
										</Pressable>
									))}
								</View>
							</Pressable>
						</Modal>
						{effortSupported && (
							<View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 8 }}>
								<ModelPicker
									capabilities={capabilities}
									supported={modelSupported}
									value={model}
									onChange={setModel}
								/>
								<EffortPicker
									api={api}
									projectId={editing?.projectId ?? projectId}
									agentId={agentId}
									loopId={editing?.id}
									capabilities={capabilities}
									selectedModel={model}
									value={effort}
									onChange={setEffort}
								/>
							</View>
						)}
						{autoSupported ? (
							<>
								<Text style={styles.label}>MODE</Text>
								<Pressable
									style={[styles.agentPill, yolo && styles.pillOn]}
									onPress={() => setYolo((v) => !v)}
								>
									<Text style={styles.agentText}>{yolo ? "auto: on" : "auto: off"}</Text>
								</Pressable>
								<Text style={styles.help}>
									Auto runs the agent in its automatic mode, the composer's Auto mode. Off, an
									unattended run can stall on its first permission ask.
									{from?.yolo
										? " The Lead suggested it; it stays off unless you switch it on."
										: ""}
								</Text>
							</>
						) : null}
						<Text style={styles.label}>PROMPT</Text>
						<TextInput
							style={[styles.input, styles.multiline]}
							value={prompt}
							onChangeText={setPrompt}
							placeholder="What each run should do"
							placeholderTextColor={C.faint}
							multiline
						/>
						<Text style={styles.label}>FOLLOW-UP (OPTIONAL)</Text>
						<TextInput
							style={[styles.input, styles.multiline]}
							value={followUp}
							onChangeText={setFollowUp}
							placeholder="Sent once after the agent's first reply"
							placeholderTextColor={C.faint}
							multiline
						/>
						{onCalendar && editing ? (
							<>
								<Text style={styles.label}>SCHEDULE</Text>
								<Text style={styles.meta}>
									{loopScheduleLabel(editing, LOCAL_TZ)}. Change it on the desktop.
								</Text>
							</>
						) : daily ? (
							<>
								<Text style={styles.label}>SCHEDULE</Text>
								<Text style={styles.meta}>
									Every day at {daily}, your time, as the Lead proposed. Change it on the desktop
									once it's saved.
								</Text>
							</>
						) : (
							<>
								<Text style={styles.label}>EVERY (MINUTES)</Text>
								<TextInput
									style={styles.input}
									value={everyMin}
									onChangeText={setEveryMin}
									keyboardType="number-pad"
									placeholder="60"
									placeholderTextColor={C.faint}
								/>
							</>
						)}
						{error ? <Text style={styles.formError}>{error}</Text> : null}
						{!editing && !projectId ? (
							<Text style={styles.formError}>Pick a project first.</Text>
						) : null}
					</View>
				</ScrollView>
			</KeyboardAvoidingView>
		</Modal>
	);
}

const styles = StyleSheet.create({
	root: { flex: 1, backgroundColor: C.bg },
	content: { padding: 12, paddingBottom: 30 },
	column: { width: "100%", maxWidth: CONTENT_MAX, alignSelf: "center", gap: 10 },
	head: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
		marginBottom: 4,
	},
	title: { color: C.ink, fontSize: 18, fontWeight: "700" },
	newBtn: {
		flexDirection: "row",
		alignItems: "center",
		gap: 5,
		backgroundColor: C.ink,
		paddingHorizontal: 12,
		height: 32,
		borderRadius: 8,
	},
	newText: { color: "#15151a", fontSize: 13, fontWeight: "800" },
	empty: { color: C.faint, fontSize: 13, paddingVertical: 20, textAlign: "center" },
	card: {
		backgroundColor: C.surface,
		borderWidth: 1,
		borderColor: C.line,
		borderRadius: 12,
		padding: 12,
		gap: 8,
	},
	cardOff: { opacity: 0.6 },
	cardTitleRow: { flexDirection: "row", alignItems: "center", gap: 8 },
	cardTitle: { flex: 1, color: C.ink, fontSize: 15, fontWeight: "700" },
	cadence: { color: C.muted, fontSize: 12 },
	autoChip: {
		color: C.amber,
		fontSize: 10,
		fontWeight: "700",
		paddingHorizontal: 6,
		paddingVertical: 2,
		borderRadius: 5,
		backgroundColor: "rgba(251,191,36,0.13)",
		overflow: "hidden",
	},
	prompt: { color: C.muted, fontSize: 13, marginTop: 6 },
	meta: { color: C.faint, fontSize: 12, marginTop: 6 },
	ok: { color: C.muted },
	err: { color: C.red },
	actions: { flexDirection: "row", alignItems: "center", gap: 8 },
	action: {
		flexDirection: "row",
		alignItems: "center",
		gap: 6,
		height: 32,
		paddingHorizontal: 10,
		borderRadius: 8,
		backgroundColor: C.sunken,
		borderWidth: 1,
		borderColor: C.line,
	},
	actionText: { color: C.ink, fontSize: 12, fontWeight: "600" },
	iconAction: { width: 32, height: 32, alignItems: "center", justifyContent: "center" },
	spacer: { flex: 1 },
	// form
	formRoot: { flex: 1, backgroundColor: C.bg, paddingTop: 56 },
	formHead: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
		paddingHorizontal: 16,
		paddingBottom: 12,
		borderBottomWidth: 1,
		borderBottomColor: C.line,
	},
	formTitle: { color: C.ink, fontSize: 16, fontWeight: "700" },
	formCancel: { color: C.muted, fontSize: 15 },
	formSave: { color: C.ink, fontSize: 15, fontWeight: "700" },
	formSaveOff: { opacity: 0.35 },
	formContent: { padding: 16, paddingBottom: 40 },
	label: { color: C.ink, fontSize: 10, fontWeight: "700", letterSpacing: 1.1, marginTop: 6 },
	input: {
		color: C.ink,
		fontSize: 15,
		backgroundColor: C.sunken,
		borderWidth: 1,
		borderColor: C.line,
		borderRadius: 10,
		paddingHorizontal: 12,
		paddingVertical: 10,
		minHeight: 42,
	},
	multiline: { minHeight: 90, textAlignVertical: "top" },
	agentPill: {
		flexDirection: "row",
		alignItems: "center",
		gap: 8,
		alignSelf: "flex-start",
		paddingHorizontal: 12,
		height: 36,
		borderRadius: 8,
		backgroundColor: C.sunken,
		borderWidth: 1,
		borderColor: C.line,
	},
	agentText: { color: C.ink, fontSize: 14 },
	pillOn: { borderColor: C.amber, backgroundColor: "rgba(251,191,36,0.13)" },
	help: { color: C.faint, fontSize: 12 },
	caret: { color: C.muted, fontSize: 10 },
	backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.5)", justifyContent: "center", padding: 24 },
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
	popText: { flex: 1, color: C.ink, fontSize: 15 },
	popTextOff: { color: C.faint },
	popCheck: { color: C.ink, fontSize: 15, fontWeight: "700" },
	formError: { color: C.red, fontSize: 13 },
});
