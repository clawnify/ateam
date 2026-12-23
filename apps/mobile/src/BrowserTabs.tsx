// The browser a box task session drives, as two tabs over the terminal's top
// right: Own (the box's Chrome) and the task's preferred browser (Chrome on the
// Mac, or the one a box shares). Tapping the other tab switches once that browser
// answers; tapping the selected one while it is unavailable retries it. The
// desktop shows the same tabs (MacBrowserRequests.tsx BrowserTabs).
import type { AteamApi, SessionDTO } from "@ateam/protocol";
import { useEffect, useState } from "react";
import { Pressable, type StyleProp, StyleSheet, Text, View, type ViewStyle } from "react-native";
import { GlassPill } from "./GlassPill";
import { C } from "./theme";

const INK_ON_WHITE = "#15151a";

type Target = "own" | "preferred";

/** The preferred browser's tab: "Mac" for Chrome on the Mac, else the box that shares one. */
export function browserLeadName(host: string): string {
	return host.startsWith("mac:") ? "Mac" : host.replace(/^wss?:\/\//, "").replace(/:\d+$/, "");
}

/** What a session's browser problem says, by the tab that fixes it. */
function browserProblem(route: SessionDTO["browserRoute"], lead: string, mac: boolean) {
	if (route === "unavailable")
		return mac
			? "Mac Chrome is unavailable: the Mac may be locked or asleep. Tap Mac to retry."
			: `The browser on ${lead} is unavailable. Tap ${lead} to retry.`;
	if (route === "setup")
		return mac
			? "Check Mac Chrome sharing and TaskWindow pairing on the Mac."
			: `Check browser sharing and TaskWindow pairing on ${lead}.`;
	if (route === "own-unavailable")
		return "This box’s Chrome is unavailable. Check Chrome and TaskWindow on the box, then tap Own to retry.";
	return "";
}

export function BrowserTabs({
	api,
	taskId,
	terminalId,
	route,
	fallback,
	host,
	style,
}: {
	api: AteamApi;
	taskId: string;
	terminalId: string;
	route: SessionDTO["browserRoute"];
	/** On Own because the preferred browser was unavailable, not by choice. */
	fallback?: boolean;
	/** The task's browserHost: `mac:<device>` for Chrome on the Mac. */
	host: string;
	style?: StyleProp<ViewStyle>;
}) {
	const mac = host.startsWith("mac:");
	const lead = browserLeadName(host);
	const [checking, setChecking] = useState<Target | null>(null);
	const [error, setError] = useState("");
	// Known only once Own was tried: nothing tells a client whether a box has Chrome.
	const [noOwnBrowser, setNoOwnBrowser] = useState(false);
	const own = route === "own" || route === "own-unavailable";
	const ownDown = route === "own-unavailable";
	const leadDown = route === "unavailable" || route === "setup" || !!fallback;
	// A failed switch's reason holds until the session's browser changes.
	// biome-ignore lint/correctness/useExhaustiveDependencies: route and fallback are the trigger
	useEffect(() => setError(""), [route, fallback]);
	async function select(target: Target) {
		setChecking(target);
		setError("");
		try {
			await api.browser.selectSession(taskId, terminalId, target);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (target === "own" && /install the browser/i.test(message)) {
				setNoOwnBrowser(true);
				setError("No browser on this box.");
			} else setError(message);
		} finally {
			setChecking(null);
		}
	}
	const problem = browserProblem(route, lead, mac);
	const status = checking
		? `Checking ${checking === "own" ? "this box’s Chrome" : mac ? "Mac Chrome" : `the browser on ${lead}`}…`
		: error || problem;
	const tabs = [
		{
			target: "own" as const,
			label: "Own",
			on: own,
			down: ownDown,
			off: noOwnBrowser,
			acts: !own || ownDown,
		},
		{
			target: "preferred" as const,
			label: lead,
			on: !own,
			down: leadDown,
			off: false,
			acts: own || leadDown,
		},
	];
	return (
		<View style={[styles.wrap, style]} pointerEvents="box-none">
			<GlassPill style={styles.track}>
				<View style={styles.row} accessibilityRole="tablist">
					{tabs.map((t) => (
						<Pressable
							key={t.target}
							style={[styles.seg, t.on && styles.segOn, t.off && styles.segOff]}
							disabled={!!checking || t.off}
							onPress={() => {
								if (t.acts) void select(t.target);
							}}
							hitSlop={8}
							accessibilityRole="tab"
							accessibilityState={{ selected: t.on, disabled: !!checking || t.off }}
							accessibilityLabel={
								t.off ? "Own, no browser on this box" : t.down ? `${t.label}, unavailable` : t.label
							}
						>
							<Text style={[styles.text, t.on && styles.textOn]}>{t.label}</Text>
							{t.down ? <View style={styles.warn} /> : null}
						</Pressable>
					))}
				</View>
			</GlassPill>
			{status ? (
				<Text
					accessibilityLiveRegion="polite"
					style={[styles.status, (error || problem) && styles.problem]}
				>
					{status}
				</Text>
			) : null}
		</View>
	);
}

const styles = StyleSheet.create({
	wrap: { alignItems: "flex-end", gap: 6, maxWidth: 260 },
	// The composer's Task | Lead switch, smaller: the same track, segments and ink.
	track: {
		backgroundColor: C.sunken,
		borderRadius: 999,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		padding: 3,
		shadowColor: "#000",
		shadowOpacity: 0.45,
		shadowRadius: 12,
		shadowOffset: { width: 0, height: 4 },
	},
	row: { flexDirection: "row", gap: 2 },
	seg: {
		flexDirection: "row",
		alignItems: "center",
		gap: 5,
		paddingHorizontal: 11,
		paddingVertical: 5,
		borderRadius: 999,
	},
	segOn: { backgroundColor: C.ink },
	segOff: { opacity: 0.45 },
	text: { color: C.muted, fontSize: 12.5, fontWeight: "600" },
	textOn: { color: INK_ON_WHITE },
	warn: { width: 6, height: 6, borderRadius: 3, backgroundColor: C.amber },
	status: {
		color: C.muted,
		fontSize: 12,
		lineHeight: 16,
		textAlign: "right",
		backgroundColor: C.surface,
		borderRadius: 6,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		paddingHorizontal: 8,
		paddingVertical: 4,
		overflow: "hidden",
	},
	problem: { color: C.amber },
});
