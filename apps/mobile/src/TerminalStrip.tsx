// The thin bar above a terminal: agent icon, task name, status dot, and the
// expand / collapse toggle. Mission Control tiles and the full-width view share
// it, so a terminal reads the same in both places. The full view swaps the icon
// for the agent / Shell switch (the desktop's tabs); the box terminal uses StripBar.
import type { TaskDTO } from "@ateam/protocol";
import Feather from "@expo/vector-icons/Feather";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { AgentIcon } from "./AgentIcon";
import { statusColor } from "./HomeScreen";
import { C } from "./theme";

export function TerminalStrip({
	task,
	place,
	expanded,
	onToggle,
	shell = false,
	onShell,
}: {
	task: TaskDTO;
	/** The box it runs on, when there is more than one to tell apart. */
	place?: string | null;
	/** Full-width view shows a collapse icon; a tile shows expand. */
	expanded: boolean;
	onToggle: () => void;
	/** Whether the worktree's shell is showing instead of the agent. */
	shell?: boolean;
	/** Switch between the agent and the shell. Tiles, and tasks with no agent, leave it out. */
	onShell?: (shell: boolean) => void;
}) {
	return (
		<StripBar
			lead={<AgentIcon agentId={task.agentId} size={13} />}
			title={task.name}
			place={place}
			dotColor={statusColor(task)}
			trailing={
				onShell ? (
					<Pressable
						style={[styles.shellBtn, shell && styles.shellBtnOn]}
						onPress={() => onShell(!shell)}
						hitSlop={8}
						accessibilityRole="button"
						accessibilityLabel={shell ? "Back to agent" : "Open worktree shell"}
						accessibilityState={{ selected: shell }}
					>
						<Feather name="terminal" size={13} color={shell ? C.ink : C.muted} />
					</Pressable>
				) : undefined
			}
			expanded={expanded}
			onToggle={onToggle}
		/>
	);
}

/** The bar itself. The box terminal, which belongs to no task, uses it directly. */
export function StripBar({
	lead,
	title,
	place,
	dotColor,
	trailing,
	expanded,
	onToggle,
}: {
	lead: ReactNode;
	title: string;
	/** Where it runs, dimmer, beside the title. */
	place?: string | null;
	dotColor?: string;
	/** Optional action sitting just to the left of the expand / collapse toggle. */
	trailing?: ReactNode;
	expanded: boolean;
	onToggle: () => void;
}) {
	return (
		// Not one accessibility element, so VoiceOver can reach the controls inside.
		<Pressable style={styles.strip} onPress={onToggle} accessible={false}>
			{lead}
			<Text style={styles.name} numberOfLines={1}>
				{title}
			</Text>
			{place ? (
				<Text style={styles.place} numberOfLines={1} accessibilityLabel={`Runs on ${place}`}>
					{place}
				</Text>
			) : null}
			{dotColor ? <View style={[styles.dot, { backgroundColor: dotColor }]} /> : null}
			{trailing}
			<Pressable
				style={styles.toggle}
				onPress={onToggle}
				hitSlop={8}
				accessibilityRole="button"
				accessibilityLabel={expanded ? "Back to board" : "Expand"}
			>
				<Feather name={expanded ? "minimize-2" : "maximize-2"} size={13} color={C.muted} />
			</Pressable>
		</Pressable>
	);
}

const styles = StyleSheet.create({
	strip: {
		flexDirection: "row",
		alignItems: "center",
		gap: 6,
		paddingHorizontal: 12,
		height: 32,
		backgroundColor: C.surface,
		borderTopWidth: 1,
		borderTopColor: C.line,
		borderBottomWidth: 1,
		borderBottomColor: C.line,
	},
	name: { flex: 1, color: C.ink, fontSize: 12, fontWeight: "600" },
	place: { flexShrink: 1, maxWidth: "40%", color: C.muted, fontSize: 11 },
	dot: { width: 6, height: 6, borderRadius: 3 },
	shellBtn: {
		marginLeft: 6,
		width: 24,
		height: 22,
		borderRadius: 6,
		alignItems: "center",
		justifyContent: "center",
	},
	shellBtnOn: { backgroundColor: C.line },
	toggle: { marginLeft: 4 },
});
