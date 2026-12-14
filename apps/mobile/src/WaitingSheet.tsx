// Every agent waiting on the user, in a bottom sheet: the phone's counterpart of
// the desktop Lead's "Waiting on you" tray. One tab per task (newest first), one
// question in view. A newer question adds a tab and never takes the card from
// under an answer being typed; the other cards stay mounted (hidden) so a
// half-typed answer survives a tab switch. Styled like the composer's
// "Select agent" sheet (Composer.tsx, "Floating iOS 26 options sheet").
import type { TaskDTO } from "@ateam/protocol";
import Feather from "@expo/vector-icons/Feather";
import { useCallback, useEffect, useState } from "react";
import {
	KeyboardAvoidingView,
	Modal,
	Platform,
	Pressable,
	ScrollView,
	StyleSheet,
	Text,
	View,
} from "react-native";
import { AgentIcon } from "./AgentIcon";
import { type QuestionAnswer, QuestionCard } from "./QuestionCard";
import { C, CONTENT_MAX } from "./theme";

export function WaitingSheet({
	visible,
	tasks,
	onClose,
	onOpenTask,
	onAnswer,
}: {
	visible: boolean;
	/** Tasks with a question, newest first. */
	tasks: TaskDTO[];
	onClose: () => void;
	/** Leave out where the task is already open. */
	onOpenTask?: (task: TaskDTO) => void;
	onAnswer: (input: QuestionAnswer) => Promise<unknown>;
}) {
	const [sel, setSel] = useState<string | null>(null);
	const shown = tasks.find((t) => t.id === sel) ?? tasks[0];
	useEffect(() => {
		if (shown && shown.id !== sel) setSel(shown.id);
	}, [shown, sel]);
	// The last question answered: nothing left to show.
	useEffect(() => {
		if (visible && tasks.length === 0) onClose();
	}, [visible, tasks.length, onClose]);

	return (
		<Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
			<KeyboardAvoidingView
				style={styles.backdrop}
				behavior={Platform.OS === "ios" ? "padding" : undefined}
			>
				<Pressable
					style={StyleSheet.absoluteFill}
					onPress={onClose}
					accessibilityRole="button"
					accessibilityLabel="Close"
				/>
				<View style={styles.container}>
					<View style={styles.grabber} />
					<View style={styles.header}>
						<Pressable
							style={styles.circleBtn}
							onPress={onClose}
							hitSlop={8}
							accessibilityRole="button"
							accessibilityLabel="Close"
						>
							<Feather name="x" size={18} color={C.ink} />
						</Pressable>
						<Text style={styles.title}>Waiting on you</Text>
						<View style={styles.headerSpacer} />
					</View>
					{tasks.length > 1 && (
						<ScrollView
							horizontal
							showsHorizontalScrollIndicator={false}
							style={styles.tabsScroll}
							contentContainerStyle={styles.tabs}
							accessibilityRole="tablist"
						>
							{tasks.map((t) => {
								const on = t.id === shown?.id;
								return (
									<Pressable
										key={t.id}
										style={[styles.tab, on && styles.tabOn]}
										onPress={() => setSel(t.id)}
										accessibilityRole="tab"
										accessibilityState={{ selected: on }}
									>
										<AgentIcon agentId={t.agentId} size={13} />
										<Text style={[styles.tabText, on && styles.tabTextOn]} numberOfLines={1}>
											{t.name}
										</Text>
									</Pressable>
								);
							})}
						</ScrollView>
					)}
					<ScrollView
						bounces={false}
						showsVerticalScrollIndicator={false}
						keyboardShouldPersistTaps="handled"
					>
						{tasks.map((t) => (
							<View key={t.question?.id ?? t.id} style={t.id !== shown?.id && styles.hidden}>
								<QuestionCard
									task={t}
									onOpenTask={
										onOpenTask
											? (task) => {
													onClose();
													onOpenTask(task);
												}
											: undefined
									}
									onAnswer={onAnswer}
								/>
							</View>
						))}
					</ScrollView>
				</View>
			</KeyboardAvoidingView>
		</Modal>
	);
}

/** A line naming who is waiting on the user ("Waiting on you · N", the newest
 *  question's first line); tapping it opens them in the sheet. Above the Lead's
 *  composer for every task, and above a task's terminal for that task. */
export function WaitingBar({
	tasks,
	onOpenTask,
	onAnswer,
}: {
	/** Tasks with a question, newest first. */
	tasks: TaskDTO[];
	onOpenTask?: (task: TaskDTO) => void;
	onAnswer: (input: QuestionAnswer) => Promise<unknown>;
}) {
	const [open, setOpen] = useState(false);
	const close = useCallback(() => setOpen(false), []);
	const first = tasks[0];
	if (!first?.question) return null;
	const headline = first.question.text.split("\n").find((l) => l.trim()) ?? "";
	return (
		<View style={styles.bar}>
			<Pressable
				style={styles.barHead}
				onPress={() => setOpen(true)}
				accessibilityRole="button"
				accessibilityHint="Opens the questions"
			>
				<View style={styles.barDot} />
				<Text style={styles.barTitle}>Waiting on you · {tasks.length}</Text>
				<Text style={styles.barLine} numberOfLines={1}>
					{onOpenTask ? `${first.name}: ` : ""}
					{headline.replace(/[*_`#]/g, "")}
				</Text>
				<Feather name="chevron-up" size={15} color={C.muted} />
			</Pressable>
			<WaitingSheet
				visible={open}
				tasks={tasks}
				onClose={close}
				onOpenTask={onOpenTask}
				onAnswer={onAnswer}
			/>
		</View>
	);
}

const styles = StyleSheet.create({
	bar: {
		borderTopWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		backgroundColor: C.surface,
		paddingHorizontal: 12,
		paddingVertical: 8,
	},
	barHead: { flexDirection: "row", alignItems: "center", gap: 8 },
	barDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: C.amber },
	barTitle: { color: C.ink, fontSize: 13, fontWeight: "700" },
	barLine: { flex: 1, color: C.muted, fontSize: 13 },
	backdrop: {
		flex: 1,
		backgroundColor: "rgba(0,0,0,0.48)",
		justifyContent: "flex-end",
		paddingHorizontal: 8,
		paddingBottom: 12,
	},
	container: {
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
	grabber: {
		width: 36,
		height: 4,
		borderRadius: 2,
		backgroundColor: C.line,
		alignSelf: "center",
		marginBottom: 10,
	},
	header: { flexDirection: "row", alignItems: "center", marginBottom: 12 },
	circleBtn: {
		width: 36,
		height: 36,
		borderRadius: 18,
		backgroundColor: C.sunken,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		alignItems: "center",
		justifyContent: "center",
	},
	title: { flex: 1, textAlign: "center", color: C.ink, fontSize: 17, fontWeight: "700" },
	headerSpacer: { width: 36 },
	tabsScroll: { flexGrow: 0, marginBottom: 12 },
	tabs: { gap: 6 },
	tab: {
		flexDirection: "row",
		alignItems: "center",
		gap: 6,
		maxWidth: 200,
		paddingHorizontal: 12,
		paddingVertical: 7,
		borderRadius: 16,
		backgroundColor: C.sunken,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
	},
	tabOn: { borderColor: C.ink },
	tabText: { color: C.muted, fontSize: 13, fontWeight: "600", flexShrink: 1 },
	tabTextOn: { color: C.ink },
	hidden: { display: "none" },
});
