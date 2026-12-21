import type { AteamApi, SessionDTO } from "@ateam/protocol";
import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { C } from "./theme";

/** The task's preferred browser by name: Chrome on the Mac, or one a box shares. */
const statusFor = (mac: boolean) => ({
	unavailable: mac
		? "Mac Chrome is unavailable. The Mac may be locked or asleep."
		: "The shared browser is unavailable.",
	setup: mac
		? "Check Mac Chrome sharing and TaskWindow pairing on the Mac."
		: "Check sharing and TaskWindow pairing on the shared browser.",
	own: "Using this box’s Chrome.",
	"own-unavailable": "This box’s Chrome is unavailable. Check Chrome and TaskWindow on the box.",
	preferred: mac ? "Mac Chrome is ready." : "The shared browser is ready.",
});

export function BrowserSessionChoice({
	api,
	taskId,
	terminalId,
	route,
	host,
}: {
	api: AteamApi;
	taskId: string;
	terminalId: string;
	route: NonNullable<SessionDTO["browserRoute"]>;
	/** The task's browserHost: `mac:<device>` for Chrome on the Mac. */
	host: string | null | undefined;
}) {
	const mac = host?.startsWith("mac:") ?? false;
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
				{checking ? "Checking browser…" : statusFor(mac)[route]}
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
						<Text style={styles.label}>{mac ? "Retry Mac Chrome" : "Retry shared browser"}</Text>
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
