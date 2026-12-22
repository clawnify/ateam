// Connecting the secrets manager this phone reads for `ateam secret NAME`
// (src/secret-managers.ts): where to make a credential, the fields it takes, and a
// sign-in that shows it works before anything is saved. Reached from the Secrets page.
import Feather from "@expo/vector-icons/Feather";
import { useState } from "react";
import { Alert, Linking, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { styles } from "./SecretsScreen.styles";
import type { ManagerValues, SecretManager } from "./secret-managers";
import { type ConnectedManager, connectManager, disconnectManager } from "./secrets";
import { C } from "./theme";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function SecretManagerScreen({
	manager,
	connected,
	onClose,
}: {
	manager: SecretManager;
	/** Its settings as they are now, when this phone already reads it. */
	connected: ConnectedManager | null;
	onClose: () => void;
}) {
	const [values, setValues] = useState<ManagerValues>(() =>
		Object.fromEntries(
			manager.fields.map((f) => [f.key, connected?.values[f.key] ?? f.initial ?? ""]),
		),
	);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [count, setCount] = useState<number | null>(null);
	const site = manager.site(values);
	const ready = manager.fields.every((f) => values[f.key]?.trim() || (f.secret && connected));

	const connect = async () => {
		setBusy(true);
		setError(null);
		setCount(null);
		try {
			setCount(await connectManager(manager, values));
			// Kept in the keychain now, not on this page.
			setValues((v) => ({
				...v,
				...Object.fromEntries(manager.fields.filter((f) => f.secret).map((f) => [f.key, ""])),
			}));
		} catch (e) {
			setError(message(e));
		} finally {
			setBusy(false);
		}
	};

	const disconnect = () =>
		Alert.alert(
			`Disconnect ${manager.label}?`,
			`This phone deletes its credential, and your boxes can't get ${manager.label}'s secrets from it any more. Revoke the credential in ${manager.label} too if you won't use it again.`,
			[
				{ text: "Cancel", style: "cancel" },
				{
					text: "Disconnect",
					style: "destructive",
					onPress: () => void disconnectManager().then(onClose, (e) => setError(message(e))),
				},
			],
		);

	return (
		<View style={styles.root}>
			<View style={styles.header}>
				<Pressable onPress={onClose} hitSlop={8} accessibilityRole="button">
					<Text style={styles.back}>Back</Text>
				</Pressable>
				<Text style={styles.title}>{manager.label}</Text>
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
						When a box asks for a secret by name, Face ID unlocks this credential, the phone reads
						that one value from {manager.label} and sends it to that box. The value is never kept
						here, so it is always the current one.
					</Text>

					<View style={styles.card}>
						<Text style={styles.cardTitle}>Get a credential</Text>
						{manager.steps.map((step, i) => (
							<Text key={step} style={styles.step}>
								{i + 1}. {step}
							</Text>
						))}
						<View style={styles.buttons}>
							<LinkButton label={`Open ${manager.label}`} url={site} />
							<LinkButton label={manager.guide.label} url={manager.guide.url} />
						</View>
					</View>

					<View style={styles.card}>
						<Text style={styles.cardTitle}>{connected ? "Connected" : "Connect"}</Text>
						{manager.fields.map((f) => (
							<View key={f.key} style={styles.field}>
								<Text style={styles.label}>{f.label}</Text>
								<TextInput
									style={styles.input}
									value={values[f.key]}
									onChangeText={(v) => {
										setValues((now) => ({ ...now, [f.key]: v }));
										setError(null);
										setCount(null);
									}}
									placeholder={
										f.secret && connected ? "Leave empty to keep the saved one" : f.placeholder
									}
									placeholderTextColor={C.faint}
									secureTextEntry={f.secret}
									autoCapitalize="none"
									autoCorrect={false}
									autoComplete="off"
									textContentType="none"
									spellCheck={false}
									editable={!busy}
									accessibilityLabel={f.label}
									accessibilityHint={f.help}
								/>
								<Text style={styles.note}>{f.help}</Text>
							</View>
						))}
						<Pressable
							style={[styles.primary, (busy || !ready) && styles.disabled]}
							onPress={() => void connect()}
							disabled={busy || !ready}
							accessibilityRole="button"
						>
							<Text style={styles.primaryText}>
								{busy ? "Checking…" : connected ? "Save changes" : "Connect"}
							</Text>
						</Pressable>
						{count === 0 ? (
							<Text style={styles.problem}>
								Connected, but it shows no secrets there. Check the folder, and that the credential
								may read it.
							</Text>
						) : count !== null ? (
							<Text style={styles.note}>
								Connected. Your boxes can ask for {count === 1 ? "1 secret" : `${count} secrets`}.
							</Text>
						) : null}
						{error ? <Text style={styles.problem}>{error}</Text> : null}
					</View>

					{connected ? (
						<Pressable
							style={busy && styles.disabled}
							onPress={disconnect}
							disabled={busy}
							hitSlop={8}
							accessibilityRole="button"
						>
							<Text style={styles.removeText}>Disconnect {manager.label}</Text>
						</Pressable>
					) : null}

					<Text style={styles.note}>
						The credential is kept in this iPhone's keychain, on this device only, and goes only to{" "}
						{site.replace("https://", "")}. If you change Face ID, connect again with a new one.
					</Text>
				</View>
			</ScrollView>
		</View>
	);
}

function LinkButton({ label, url }: { label: string; url: string }) {
	return (
		<Pressable
			style={styles.secondary}
			onPress={() => void Linking.openURL(url)}
			accessibilityRole="link"
			accessibilityHint={`Opens ${url}`}
		>
			<Text style={styles.secondaryText}>{label}</Text>
			<Feather name="external-link" size={13} color={C.ink} />
		</Pressable>
	);
}
