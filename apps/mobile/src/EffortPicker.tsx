import {
	type AgentEffort,
	type AteamApi,
	EFFORT_LEVELS,
	type Effort,
	effortLabel,
	resolveEffort,
} from "@ateam/protocol";
import { useEffect, useState } from "react";
import { Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { C } from "./theme";

export function useAgentEffort(
	api: AteamApi,
	projectId: string | null | undefined,
	agentId: string,
	loopId: string | undefined,
	value: Effort | null,
) {
	const key = JSON.stringify([projectId, agentId, loopId]);
	const [loaded, setLoaded] = useState<{ key: string; data: AgentEffort | null }>();
	useEffect(() => {
		if (!projectId) return;
		let current = true;
		void api.agents.effort({ projectId, agentId, loopId }).then(
			(data) => {
				if (current) setLoaded({ key, data });
			},
			() => {
				if (current) setLoaded({ key, data: null });
			},
		);
		return () => {
			current = false;
		};
	}, [api, key, projectId, agentId, loopId]);

	const data = loaded?.key === key ? loaded.data : null;
	const levels = data?.levels ?? [];
	const available = levels.length > 0 || value !== null;
	const applied = value ? resolveEffort(value, levels) : null;
	const options: (Effort | null)[] = [
		null,
		...EFFORT_LEVELS.filter((level) => level === value || levels.includes(level)),
	];
	return { data, levels, applied, options, available };
}

export function EffortPicker({
	api,
	projectId,
	agentId,
	loopId,
	value,
	onChange,
	compact = false,
}: {
	api: AteamApi;
	projectId?: string | null;
	agentId: string;
	loopId?: string;
	value: Effort | null;
	onChange: (value: Effort | null) => void;
	compact?: boolean;
}) {
	const [open, setOpen] = useState(false);
	const { data, applied, options, available } = useAgentEffort(
		api,
		projectId,
		agentId,
		loopId,
		value,
	);
	if (!available) return null;
	const close = () => setOpen(false);
	return (
		<>
			<Pressable
				style={[styles.chip, compact && styles.chipPill]}
				onPress={() => setOpen(true)}
				hitSlop={4}
				accessibilityRole="button"
				accessibilityLabel={`Effort, ${effortLabel(value)}`}
			>
				<Text style={[styles.chipText, compact && !value && styles.chipTextMuted]}>
					{compact ? (value ? effortLabel(value) : "Effort") : `Effort · ${effortLabel(value)}`}
				</Text>
			</Pressable>
			<Modal visible={open} transparent animationType="fade" onRequestClose={close}>
				<View style={styles.backdrop}>
					<Pressable
						style={StyleSheet.absoluteFill}
						onPress={close}
						accessibilityLabel="Close effort picker"
					/>
					<View style={styles.menu}>
						<Text style={styles.heading}>{data ? `Effort · ${data.model}` : "Effort"}</Text>
						{options.map((level) => (
							<Pressable
								key={level ?? "default"}
								style={styles.row}
								accessibilityRole="radio"
								accessibilityState={{ selected: level === value }}
								onPress={() => {
									onChange(level);
									close();
								}}
							>
								<Text style={styles.label}>
									{effortLabel(level)}
									{data && level && level === value && level !== applied
										? ` (uses ${effortLabel(applied)})`
										: ""}
								</Text>
								{level === value && <Text style={styles.label}>✓</Text>}
							</Pressable>
						))}
					</View>
				</View>
			</Modal>
		</>
	);
}

const styles = StyleSheet.create({
	chip: {
		alignSelf: "flex-start",
		borderRadius: 8,
		paddingHorizontal: 7,
		paddingVertical: 5,
		backgroundColor: C.sunken,
	},
	chipPill: {
		height: 34,
		borderRadius: 999,
		paddingHorizontal: 11,
		paddingVertical: 0,
		justifyContent: "center",
	},
	chipText: { color: C.ink, fontSize: 12.5, fontWeight: "600" },
	chipTextMuted: { color: C.muted },
	backdrop: { flex: 1, justifyContent: "center", alignItems: "center", backgroundColor: "#0007" },
	menu: {
		width: 250,
		backgroundColor: C.surface,
		borderColor: C.line,
		borderWidth: 1,
		borderRadius: 12,
		padding: 8,
	},
	heading: { color: C.muted, fontSize: 12, padding: 10 },
	row: {
		minHeight: 44,
		paddingHorizontal: 10,
		flexDirection: "row",
		justifyContent: "space-between",
		alignItems: "center",
	},
	label: { color: C.ink, fontSize: 14 },
});
