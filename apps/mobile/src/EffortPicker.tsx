import {
	type AgentEffort,
	type AteamApi,
	EFFORT_LEVELS,
	type Effort,
	effortForModel,
	effortLabel,
	resolveEffort,
} from "@ateam/protocol";
import { useEffect, useState } from "react";
import { Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { C } from "./theme";

export function useAgentCapabilities(
	api: AteamApi,
	projectId: string | null | undefined,
	agentId: string,
	loopId?: string,
	enabled = true,
	accountId?: string | null,
): AgentEffort | null {
	const key = JSON.stringify([projectId, agentId, loopId, accountId ?? null]);
	const [loaded, setLoaded] = useState<{ key: string; data: AgentEffort | null }>();
	useEffect(() => {
		if (!enabled || !projectId) return;
		let current = true;
		void api.agents
			.effort({ projectId, agentId, loopId, ...(accountId ? { accountId } : {}) })
			.then(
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
	}, [api, enabled, key, projectId, agentId, loopId, accountId]);

	return enabled && loaded?.key === key ? loaded.data : null;
}

export function useAgentEffort(
	api: AteamApi,
	projectId: string | null | undefined,
	agentId: string,
	loopId: string | undefined,
	value: Effort | null,
	selectedModel: string | null = null,
	capabilities?: AgentEffort | null,
) {
	const fetched = useAgentCapabilities(api, projectId, agentId, loopId, capabilities === undefined);
	const data = capabilities !== undefined ? capabilities : fetched;
	const resolved = effortForModel(data, selectedModel);
	const levels = resolved.levels;
	const available = levels.length > 0 || value !== null;
	const applied = value ? resolveEffort(value, levels) : null;
	const options: (Effort | null)[] = [
		null,
		...EFFORT_LEVELS.filter((level) => level === value || levels.includes(level)),
	];
	return { data, activeModel: resolved.model, levels, applied, options, available };
}

export function EffortPicker({
	api,
	projectId,
	agentId,
	loopId,
	capabilities,
	selectedModel = null,
	value,
	onChange,
	compact = false,
}: {
	api: AteamApi;
	projectId?: string | null;
	agentId: string;
	loopId?: string;
	capabilities?: AgentEffort | null;
	selectedModel?: string | null;
	value: Effort | null;
	onChange: (value: Effort | null) => void;
	compact?: boolean;
}) {
	const [open, setOpen] = useState(false);
	const { data, activeModel, applied, options, available } = useAgentEffort(
		api,
		projectId,
		agentId,
		loopId,
		value,
		selectedModel,
		capabilities,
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
						<Text style={styles.heading}>{activeModel ? `Effort · ${activeModel}` : "Effort"}</Text>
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
