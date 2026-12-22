// The secrets this phone keeps for `ateam secret NAME` on your boxes (src/secrets.ts):
// a secrets manager it reads (SecretManagerScreen), and for what lives in none, a name
// and a pasted value, in the iPhone keychain behind Face ID. Reached from the
// Boxes page: a secret is the phone's, for every box paired with it, not one box's.
// A value is typed once and never shown again; only the names are listed.
import Feather from "@expo/vector-icons/Feather";
import { useState } from "react";
import { Alert, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { SecretManagerScreen } from "./SecretManagerScreen";
import { styles } from "./SecretsScreen.styles";
import { SECRET_MANAGERS, type SecretManager } from "./secret-managers";
import { deleteSecret, nameProblem, saveSecret, useSecretsHeld } from "./secrets";
import { C } from "./theme";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function SecretsScreen({ onClose }: { onClose: () => void }) {
	const held = useSecretsHeld();
	const names = held?.names;
	const connected = held?.manager ?? null;
	const [setup, setSetup] = useState<SecretManager | null>(null);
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

	if (setup)
		return (
			<SecretManagerScreen
				manager={setup}
				connected={connected?.manager.id === setup.id ? connected : null}
				onClose={() => setSetup(null)}
			/>
		);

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
				automaticallyAdjustKeyboardInsets
				keyboardShouldPersistTaps="handled"
				keyboardDismissMode="interactive"
			>
				<View style={styles.column}>
					<Text style={styles.body}>
						An agent or shell on a box paired with this phone can ask for one of these with{" "}
						<Text style={styles.code}>ateam secret NAME</Text>. You see the box, the task and the
						name, and only Face ID sends it.
					</Text>

					<Text style={styles.label}>Secrets manager</Text>
					<View style={styles.list}>
						{SECRET_MANAGERS.map((m, i) => {
							const on = connected?.manager.id === m.id ? connected : null;
							return (
								<Pressable
									key={m.id}
									style={[styles.row, i > 0 && styles.divider]}
									// The page starts from what is connected, so not before that is known.
									disabled={!held}
									onPress={() => setSetup(m)}
									accessibilityRole="button"
								>
									<View style={styles.rowText}>
										<Text style={styles.rowTitle}>{m.label}</Text>
										<Text style={styles.note}>
											{on
												? `Connected: ${m.where(on.values)}`
												: "Connect it to send its current values, with nothing to paste again"}
										</Text>
									</View>
									<Feather name="chevron-right" size={18} color={C.muted} />
								</Pressable>
							);
						})}
					</View>
					{connected ? (
						<Text style={styles.note}>
							A box asks for these once its Ateam is up to date. A name also kept below is sent from
							this phone instead.
						</Text>
					) : null}

					<Text style={styles.label}>Kept on this phone</Text>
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
									<View style={styles.rowText}>
										<Text style={styles.name} numberOfLines={1}>
											{n}
										</Text>
										{connected ? (
											<Text style={styles.note}>Sent instead of {connected.manager.label}'s</Text>
										) : null}
									</View>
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
