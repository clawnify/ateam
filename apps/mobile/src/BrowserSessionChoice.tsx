import type { AteamApi, SessionDTO } from "@ateam/protocol";
import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { C } from "./theme";

const status = {
	unavailable: "The shared browser is unavailable.",
	setup: "Check sharing and TaskWindow pairing on the shared browser.",
	own: "Using this box’s Chrome.",
	"own-unavailable": "This box’s Chrome is unavailable. Check Chrome and TaskWindow on the box.",
	preferred: "The shared browser is ready.",
};

export function BrowserSessionChoice({
	api,
	taskId,
	terminalId,
	route,
}: {
	api: AteamApi;
	taskId: string;
	terminalId: string;
	route: NonNullable<SessionDTO["browserRoute"]>;
}) {
	const [checking, setChecking] = useState(false);
	const [error, setError] = useState("");
	async function select(target: "own" | "preferred") {
		setChecking(true);
		setError("");
		try {
			await api.browser.selectSession(taskId, terminalId, target);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setChecking(false);
		}
	}
	return (
		<View style={styles.bar}>
			<Text accessibilityLiveRegion="polite" style={styles.status}>
				{checking ? "Checking browser…" : status[route]}
			</Text>
			{error ? (
				<Text accessibilityRole="alert" style={styles.status}>
					{error}
				</Text>
			) : null}
			<View style={styles.actions}>
				{(route === "unavailable" || route === "setup") && (
					<Pressable
						accessibilityRole="button"
						disabled={checking}
						style={styles.button}
						onPress={() => void select("own")}
					>
						<Text style={styles.label}>Use own browser</Text>
					</Pressable>
				)}
				{route !== "preferred" && (
					<Pressable
						accessibilityRole="button"
						disabled={checking}
						style={styles.button}
						onPress={() => void select("preferred")}
					>
						<Text style={styles.label}>Retry shared browser</Text>
					</Pressable>
				)}
			</View>
		</View>
	);
}
const styles = StyleSheet.create({
	bar: { paddingHorizontal: 12, paddingVertical: 4, backgroundColor: C.surface },
	status: { color: C.muted },
	actions: { flexDirection: "row", flexWrap: "wrap", columnGap: 16 },
	button: { minHeight: 44, justifyContent: "center" },
	label: { color: C.ink, fontWeight: "600" },
});
