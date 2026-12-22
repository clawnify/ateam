import { type AgentEffort, type AgentModelOption, modelLabel } from "@ateam/protocol";
import { useMemo, useState } from "react";
import {
	KeyboardAvoidingView,
	Modal,
	Platform,
	Pressable,
	ScrollView,
	StyleSheet,
	Text,
	TextInput,
	View,
} from "react-native";
import { C } from "./theme";

const SEARCH_THRESHOLD = 12;
const MAX_VISIBLE_SEARCH = 50;
const MAX_VISIBLE_UNGROUPED = 30;

export function useAgentModels(
	capabilities: AgentEffort | null,
	supported: boolean,
	value: string | null,
) {
	const models = supported ? (capabilities?.models ?? []) : [];
	const available = supported && (models.length > 0 || value !== null);
	const defaultSub = useMemo(() => {
		if (!capabilities) return undefined;
		const matched = models.find((m) => m.isDefault);
		return matched?.label || capabilities.model || undefined;
	}, [capabilities, models]);
	const valueMissing = Boolean(value && capabilities && !models.some((m) => m.id === value));
	const searchable = models.length > SEARCH_THRESHOLD;
	const favorites = useMemo(
		() => (searchable ? models.filter((m) => m.group === "favorite") : []),
		[models, searchable],
	);
	const recents = useMemo(
		() => (searchable ? models.filter((m) => m.group === "recent") : []),
		[models, searchable],
	);
	return {
		models,
		available,
		defaultSub,
		valueMissing,
		searchable,
		favorites,
		recents,
		label: modelLabel(value, models),
	};
}

export function filterAgentModels(
	models: readonly AgentModelOption[],
	query: string,
): AgentModelOption[] | null {
	const q = query.trim().toLowerCase();
	if (!q) return null;
	const hits: AgentModelOption[] = [];
	for (const m of models) {
		if (
			m.label.toLowerCase().includes(q) ||
			m.id.toLowerCase().includes(q) ||
			(m.description?.toLowerCase().includes(q) ?? false)
		) {
			hits.push(m);
		}
	}
	return hits;
}

export function ModelPicker({
	capabilities,
	supported = true,
	value,
	onChange,
	compact = false,
}: {
	capabilities: AgentEffort | null;
	supported?: boolean;
	value: string | null;
	onChange: (value: string | null) => void;
	compact?: boolean;
}) {
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const state = useAgentModels(capabilities, supported, value);
	const filtered = useMemo(() => filterAgentModels(state.models, query), [state.models, query]);

	if (!state.available) return null;

	const close = () => {
		setOpen(false);
		setQuery("");
	};
	const pick = (next: string | null) => {
		onChange(next);
		close();
	};
	const hasGroups = state.favorites.length > 0 || state.recents.length > 0;
	const preview =
		state.searchable && !hasGroups ? state.models.slice(0, MAX_VISIBLE_UNGROUPED) : state.models;

	const renderOption = (m: AgentModelOption) => (
		<Pressable
			key={m.id}
			style={styles.row}
			accessibilityRole="radio"
			accessibilityState={{ selected: m.id === value }}
			onPress={() => pick(m.id)}
		>
			<View style={styles.rowText}>
				<Text style={styles.label} numberOfLines={1}>
					{m.label}
				</Text>
				{m.description ? (
					<Text style={styles.sub} numberOfLines={1}>
						{m.description}
					</Text>
				) : null}
			</View>
			{m.id === value && <Text style={styles.label}>✓</Text>}
		</Pressable>
	);

	return (
		<>
			<Pressable
				style={[styles.chip, compact && styles.chipPill]}
				onPress={() => setOpen(true)}
				hitSlop={4}
				accessibilityRole="button"
				accessibilityLabel={`Model, ${state.label}`}
			>
				<Text
					style={[styles.chipText, compact && !value && styles.chipTextMuted]}
					numberOfLines={1}
				>
					{compact ? (value ? state.label : "Model") : `Model · ${state.label}`}
				</Text>
			</Pressable>
			<Modal visible={open} transparent animationType="fade" onRequestClose={close}>
				<KeyboardAvoidingView
					style={styles.backdrop}
					behavior={Platform.OS === "ios" ? "padding" : undefined}
				>
					<Pressable
						style={StyleSheet.absoluteFill}
						onPress={close}
						accessibilityLabel="Close model picker"
					/>
					<View style={styles.menu}>
						<Text style={styles.heading}>Model</Text>
						{state.searchable ? (
							<TextInput
								style={styles.search}
								value={query}
								onChangeText={setQuery}
								placeholder={`Search ${state.models.length} models…`}
								placeholderTextColor={C.faint}
								autoCapitalize="none"
								autoCorrect={false}
							/>
						) : null}
						<ScrollView style={styles.list} keyboardShouldPersistTaps="handled">
							{filtered ? (
								filtered.length > 0 ? (
									filtered.slice(0, MAX_VISIBLE_SEARCH).map(renderOption)
								) : (
									<Text style={styles.empty}>No matching models</Text>
								)
							) : (
								<>
									<Pressable
										style={styles.row}
										accessibilityRole="radio"
										accessibilityState={{ selected: value === null }}
										onPress={() => pick(null)}
									>
										<View style={styles.rowText}>
											<Text style={styles.label}>Default</Text>
											{state.defaultSub ? (
												<Text style={styles.sub} numberOfLines={1}>
													{state.defaultSub}
												</Text>
											) : null}
										</View>
										{value === null && <Text style={styles.label}>✓</Text>}
									</Pressable>
									{value && state.valueMissing ? (
										<Pressable
											style={styles.row}
											accessibilityRole="radio"
											accessibilityState={{ selected: true }}
											onPress={() => pick(value)}
										>
											<View style={styles.rowText}>
												<Text style={styles.label} numberOfLines={1}>
													{value}
												</Text>
												<Text style={styles.warn}>Unavailable · uses Default</Text>
											</View>
											<Text style={styles.label}>✓</Text>
										</Pressable>
									) : null}
									{state.searchable && hasGroups ? (
										<>
											{state.favorites.length > 0 ? (
												<>
													<Text style={styles.section}>Favorites</Text>
													{state.favorites.map(renderOption)}
												</>
											) : null}
											{state.recents.length > 0 ? (
												<>
													<Text style={styles.section}>Recent</Text>
													{state.recents.map(renderOption)}
												</>
											) : null}
											<Text style={styles.hint}>
												Search above to browse all {state.models.length} models
											</Text>
										</>
									) : (
										<>
											{preview.map(renderOption)}
											{state.searchable && state.models.length > MAX_VISIBLE_UNGROUPED ? (
												<Text style={styles.hint}>
													Search above to browse all {state.models.length} models
												</Text>
											) : null}
										</>
									)}
								</>
							)}
						</ScrollView>
					</View>
				</KeyboardAvoidingView>
			</Modal>
		</>
	);
}

const styles = StyleSheet.create({
	chip: {
		alignSelf: "flex-start",
		maxWidth: 200,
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
		width: 290,
		maxHeight: "75%",
		backgroundColor: C.surface,
		borderColor: C.line,
		borderWidth: 1,
		borderRadius: 12,
		padding: 8,
	},
	heading: { color: C.muted, fontSize: 12, paddingHorizontal: 10, paddingVertical: 8 },
	section: {
		color: C.muted,
		fontSize: 11,
		textTransform: "uppercase",
		paddingHorizontal: 10,
		paddingTop: 10,
		paddingBottom: 4,
	},
	search: {
		marginHorizontal: 6,
		marginBottom: 6,
		paddingHorizontal: 10,
		paddingVertical: 7,
		borderRadius: 8,
		borderWidth: 1,
		borderColor: C.line,
		backgroundColor: C.sunken,
		color: C.ink,
		fontSize: 13,
	},
	list: { flexGrow: 0 },
	row: {
		minHeight: 44,
		paddingHorizontal: 10,
		paddingVertical: 6,
		flexDirection: "row",
		justifyContent: "space-between",
		alignItems: "center",
		gap: 8,
	},
	rowText: { flex: 1, minWidth: 0 },
	label: { color: C.ink, fontSize: 14 },
	sub: { color: C.muted, fontSize: 12, marginTop: 1 },
	warn: { color: C.amber, fontSize: 12, marginTop: 1 },
	hint: { color: C.muted, fontSize: 11.5, paddingHorizontal: 10, paddingVertical: 8 },
	empty: { color: C.muted, fontSize: 13, paddingHorizontal: 10, paddingVertical: 12 },
});
