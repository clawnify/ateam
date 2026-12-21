// The secrets this phone keeps for `ateam secret NAME` on your boxes (src/secrets.ts):
// a name and a pasted value, in the iPhone keychain behind Face ID. Reached from the
// Boxes page: a secret is the phone's, for every box paired with it, not one box's.
// A value is typed once and never shown again; only the names are listed.
import Feather from "@expo/vector-icons/Feather";
import { useState } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { deleteSecret, nameProblem, saveSecret, useSecretNames } from "./secrets";
import { C, CONTENT_MAX } from "./theme";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function SecretsScreen({ onClose }: { onClose: () => void }) {
	const names = useSecretNames();
	const [name, setName] = useState("");
	const [value, setValue] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [saved, setSaved] = useState<string | null>(null);
	const trimmed = name.trim();
	const problem = trimmed ? nameProblem(trimmed) : null;
	const replacing = !!trimmed && !!names?.includes(trimmed);

	const save = async () => {
		setBusy(true);
		setError(null);
		setSaved(null);
		try {
			await saveSecret(trimmed, value);
			setSaved(trimmed);
			setName("");
			setValue("");
		} catch (e) {
			setError(message(e));
		} finally {
			setBusy(false);
		}
	};

	const remove = (n: string) =>
		Alert.alert(`Remove ${n}?`, "Your boxes can't get it from this phone any more.", [
			{ text: "Cancel", style: "cancel" },
			{
				text: "Remove",
				style: "destructive",
				onPress: () => void deleteSecret(n).catch((e) => setError(message(e))),
			},
		]);

	return (
		<View style={styles.root}>
			<View style={styles.header}>
				<Pressable onPress={onClose} hitSlop={8} accessibilityRole="button">
					<Text style={styles.back}>Back</Text>
				</Pressable>
				<Text style={styles.title}>Secrets</Text>
				<Text style={styles.back} />
			</View>
			<ScrollView
				contentContainerStyle={styles.scroll}
				keyboardShouldPersistTaps="handled"
				keyboardDismissMode="interactive"
			>
				<View style={styles.column}>
					<Text style={styles.body}>
						An agent or shell on a box paired with this phone can ask for one of these with{" "}
						<Text style={styles.code}>ateam secret NAME</Text>. You see the box, the task and the
						name, and only Face ID sends it.
					</Text>

					<View style={styles.card}>
						<Text style={styles.cardTitle}>Add a secret</Text>
						<TextInput
							style={styles.input}
							value={name}
							onChangeText={(v) => {
								setName(v);
								setError(null);
								setSaved(null);
							}}
							placeholder="Name, like API_TOKEN"
							placeholderTextColor={C.faint}
							autoCapitalize="none"
							autoCorrect={false}
							autoComplete="off"
							spellCheck={false}
							editable={!busy}
							accessibilityLabel="Secret name"
						/>
						{problem ? <Text style={styles.problem}>{problem}</Text> : null}
						<TextInput
							style={styles.input}
							value={value}
							onChangeText={(v) => {
								setValue(v);
								setError(null);
							}}
							placeholder="Paste the value"
							placeholderTextColor={C.faint}
							secureTextEntry
							autoCapitalize="none"
							autoCorrect={false}
							autoComplete="off"
							textContentType="none"
							spellCheck={false}
							editable={!busy}
							accessibilityLabel="Secret value"
						/>
						{replacing ? (
							<Text style={styles.note}>This replaces the {trimmed} kept on this phone.</Text>
						) : null}
						<Pressable
							style={[styles.primary, (busy || !trimmed || !value || !!problem) && styles.disabled]}
							onPress={() => void save()}
							disabled={busy || !trimmed || !value || !!problem}
							accessibilityRole="button"
						>
							<Text style={styles.primaryText}>{busy ? "Saving…" : "Save"}</Text>
						</Pressable>
						{saved ? <Text style={styles.note}>Saved {saved}.</Text> : null}
						{error ? <Text style={styles.problem}>{error}</Text> : null}
					</View>

					{names?.length ? (
						<View style={styles.list}>
							{names.map((n, i) => (
								<View key={n} style={[styles.row, i > 0 && styles.divider]}>
									<Feather name="lock" size={15} color={C.muted} />
									<Text style={styles.name} numberOfLines={1}>
										{n}
									</Text>
									<Pressable
										onPress={() => remove(n)}
										hitSlop={8}
										accessibilityRole="button"
										accessibilityLabel={`Remove ${n}`}
									>
										<Text style={styles.removeText}>Remove</Text>
									</Pressable>
								</View>
							))}
						</View>
					) : names ? (
						<Text style={styles.note}>No secrets on this phone yet.</Text>
					) : null}

					<Text style={styles.note}>
						Kept in this iPhone's keychain, on this device only: not in a backup, not on another
						phone. Your boxes learn the names, never a value until you send it. A box asks only when
						it is private (paired with your devices). If you change Face ID, save the values again.
					</Text>
				</View>
			</ScrollView>
		</View>
	);
}

const styles = StyleSheet.create({
	root: { flex: 1, backgroundColor: C.bg, paddingTop: 60 },
	header: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
		paddingHorizontal: 16,
		paddingBottom: 12,
		borderBottomWidth: 1,
		borderBottomColor: C.line,
	},
	back: { color: C.muted, fontSize: 15, width: 54 },
	title: { color: C.ink, fontSize: 16, fontWeight: "700" },
	scroll: { paddingBottom: 60 },
	column: {
		width: "100%",
		maxWidth: CONTENT_MAX,
		alignSelf: "center",
		paddingHorizontal: 16,
		paddingTop: 16,
		gap: 12,
	},
	body: { color: C.ink, fontSize: 15, lineHeight: 21 },
	code: { fontFamily: "Menlo", fontSize: 14 },
	problem: { color: C.amber, fontSize: 13, lineHeight: 19 },
	note: { color: C.muted, fontSize: 12, lineHeight: 17 },
	card: {
		gap: 8,
		padding: 14,
		borderRadius: 10,
		borderWidth: 1,
		borderColor: C.line,
		backgroundColor: C.surface,
		alignItems: "flex-start",
	},
	cardTitle: { color: C.ink, fontSize: 15, fontWeight: "600" },
	input: {
		alignSelf: "stretch",
		color: C.ink,
		backgroundColor: C.sunken,
		fontSize: 15,
		paddingHorizontal: 12,
		paddingVertical: 10,
		borderRadius: 8,
	},
	primary: {
		backgroundColor: C.ink,
		paddingHorizontal: 16,
		paddingVertical: 10,
		borderRadius: 8,
		alignItems: "center",
	},
	primaryText: { color: "#15151a", fontSize: 14, fontWeight: "700" },
	disabled: { opacity: 0.5 },
	list: {
		borderRadius: 10,
		borderWidth: 1,
		borderColor: C.line,
		backgroundColor: C.surface,
	},
	row: {
		flexDirection: "row",
		alignItems: "center",
		gap: 10,
		paddingHorizontal: 14,
		paddingVertical: 12,
	},
	divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: C.line },
	name: { flex: 1, color: C.ink, fontSize: 15, fontFamily: "Menlo" },
	removeText: { color: C.red, fontSize: 14 },
});
