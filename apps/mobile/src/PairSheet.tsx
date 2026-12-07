// Guided pairing sheet + one-tap Paste pairing link control.
// Replaces bare Alert.alert for `ateamgo://pair` / `ateamgo-dev://pair` links:
// shows friendly box names, checks Tailscale before dialing, and reports live
// per-box progress with inline retry instead of hiding behind a dismissed alert.
import Feather from "@expo/vector-icons/Feather";
import { requireOptionalNativeModule } from "expo-modules-core";
import { useState } from "react";
import {
	ActivityIndicator,
	Modal,
	Pressable,
	ScrollView,
	StyleSheet,
	Text,
	View,
} from "react-native";
import { boxKey } from "./boxes";
import { type PairLink, parsePairLinks } from "./pair-link";
import { openTailscale, useTailnet } from "./tailnet";
import { C, CONTENT_MAX } from "./theme";

const INK_ON_WHITE = "#15151a";

type ClipboardMod = typeof import("expo-clipboard");

function loadClipboard(): ClipboardMod | null {
	if (!requireOptionalNativeModule("ExpoClipboard")) return null;
	return require("expo-clipboard") as ClipboardMod;
}

const clipboard = loadClipboard();
const NativePasteButton = clipboard?.isPasteButtonAvailable ? clipboard.ClipboardPasteButton : null;

/** One-tap Paste pairing link: uses iOS's native UIPasteControl when available (zero
 *  "Allow Paste" prompt, works seamlessly with Universal Clipboard from Mac), falling
 *  back to Clipboard.getStringAsync() elsewhere. */
export function PastePairButton({
	onLink,
	onInvalid,
}: {
	onLink: (url: string) => void;
	onInvalid?: (message: string) => void;
}) {
	const handleText = (raw: string) => {
		const trimmed = raw.trim();
		if (parsePairLinks(trimmed)) {
			onLink(trimmed);
			return;
		}
		onInvalid?.(
			"That clipboard text isn't a pairing link. Copy one from Ateam on your Mac: Settings > Boxes > Pair a phone.",
		);
	};

	if (NativePasteButton) {
		return (
			<NativePasteButton
				style={styles.nativePaste}
				acceptedContentTypes={["plain-text"]}
				displayMode="iconAndLabel"
				cornerStyle="capsule"
				backgroundColor={C.sunken}
				foregroundColor={C.ink}
				onPress={(data) => {
					if (data.type === "text") handleText(data.text);
					else onInvalid?.("Copy a pairing link on your Mac first.");
				}}
			/>
		);
	}

	if (!clipboard) return null;
	return (
		<Pressable
			style={styles.fallbackPaste}
			onPress={() => {
				void clipboard.getStringAsync().then(handleText);
			}}
			accessibilityRole="button"
			accessibilityLabel="Paste pairing link"
		>
			<Feather name="clipboard" size={15} color={C.ink} />
			<Text style={styles.fallbackPasteText}>Paste</Text>
		</Pressable>
	);
}

type EntryState = { status: "idle" | "connecting" | "done" | "error"; error?: string };

export function PairSheet({
	entries,
	onConnectEntry,
	onDone,
	onClose,
}: {
	entries: PairLink[] | null;
	/** Pair or connect a single entry; throws with an explanation on failure. */
	onConnectEntry: (entry: PairLink) => Promise<void>;
	/** Called once every entry connected cleanly. */
	onDone: () => void;
	onClose: () => void;
}) {
	const tailnet = useTailnet();
	const [progress, setProgress] = useState<{
		entries: PairLink[] | null;
		states: Record<string, EntryState>;
	}>({ entries, states: {} });
	const [running, setRunning] = useState(false);

	if (!entries?.length) return null;

	const states = progress.entries === entries ? progress.states : {};
	const setEntryState = (k: string, next: EntryState) =>
		setProgress((prev) => ({
			entries,
			states: { ...(prev.entries === entries ? prev.states : {}), [k]: next },
		}));

	const keyOf = (entry: PairLink) => boxKey(entry.box);
	const allDone = entries.every((e) => states[keyOf(e)]?.status === "done");
	const hasError = entries.some((e) => states[keyOf(e)]?.status === "error");
	const single = entries.length === 1 ? entries[0] : null;
	const title = single
		? single.code
			? "Pair with this box"
			: "Add this box"
		: `Connect ${entries.length} boxes`;

	const start = async () => {
		if (running) return;
		setRunning(true);
		let anyFailed = false;
		for (const entry of entries) {
			const k = keyOf(entry);
			if (states[k]?.status === "done") continue;
			setEntryState(k, { status: "connecting" });
			try {
				await onConnectEntry(entry);
				setEntryState(k, { status: "done" });
			} catch (e) {
				anyFailed = true;
				const msg = e instanceof Error ? e.message : String(e);
				setEntryState(k, { status: "error", error: msg });
			}
		}
		setRunning(false);
		if (!anyFailed) onDone();
	};

	const actionLabel = running
		? "Connecting…"
		: hasError
			? "Try again"
			: allDone
				? "Done"
				: single
					? single.code
						? "Pair"
						: "Connect"
					: `Connect ${entries.length} boxes`;

	return (
		<Modal visible transparent animationType="slide" onRequestClose={running ? undefined : onClose}>
			<View style={styles.backdrop}>
				<Pressable
					style={StyleSheet.absoluteFill}
					disabled={running}
					onPress={onClose}
					accessibilityRole="button"
					accessibilityLabel="Close pairing sheet"
				/>
				<View style={styles.sheet}>
					<View style={styles.grabber} />
					<View style={styles.header}>
						<Pressable
							style={styles.circleBtn}
							disabled={running}
							onPress={onClose}
							hitSlop={8}
							accessibilityRole="button"
							accessibilityLabel="Close"
						>
							<Feather name="x" size={18} color={running ? C.faint : C.ink} />
						</Pressable>
						<Text style={styles.title}>{title}</Text>
						<View style={styles.headerSpacer} />
					</View>

					<ScrollView
						bounces={false}
						showsVerticalScrollIndicator={false}
						contentContainerStyle={styles.body}
					>
						<Text style={styles.subtitle}>
							Only continue if you just created this pairing link on your Mac.
						</Text>

						{tailnet === false ? (
							<View style={styles.warnCard}>
								<View style={styles.warnRow}>
									<Feather name="alert-triangle" size={16} color={C.amber} />
									<Text style={styles.warnText}>
										Tailscale is off on this phone. Turn it on first so Ateam Go can reach your
										boxes.
									</Text>
								</View>
								<Pressable
									style={styles.warnBtn}
									onPress={openTailscale}
									accessibilityRole="button"
								>
									<Text style={styles.warnBtnText}>Turn on Tailscale</Text>
								</Pressable>
							</View>
						) : null}

						<View style={styles.card}>
							{entries.map((entry, idx) => {
								const k = keyOf(entry);
								const st = states[k]?.status ?? "idle";
								const err = states[k]?.error;
								const displayName = entry.box.label ?? entry.box.host;
								const addr = `${entry.box.host}:${entry.box.port}`;
								const detail = [
									entry.box.label ? addr : `port ${entry.box.port}`,
									entry.code ? "private" : "open",
								].join(" · ");
								return (
									<View key={k}>
										{idx > 0 && <View style={styles.divider} />}
										<View style={styles.row}>
											<View style={styles.rowIcon}>
												<Feather
													name={entry.code ? "lock" : "server"}
													size={16}
													color={st === "done" ? C.green : C.muted}
												/>
											</View>
											<View style={styles.rowText}>
												<Text style={styles.rowTitle} numberOfLines={1}>
													{displayName}
												</Text>
												<Text style={styles.rowSub} numberOfLines={1}>
													{detail}
												</Text>
												{err ? <Text style={styles.rowErr}>{err}</Text> : null}
											</View>
											<View style={styles.rowStatus}>
												{st === "connecting" ? (
													<ActivityIndicator size="small" color={C.ink} />
												) : st === "done" ? (
													<Feather name="check" size={18} color={C.green} />
												) : st === "error" ? (
													<Feather name="alert-circle" size={18} color={C.red} />
												) : null}
											</View>
										</View>
									</View>
								);
							})}
						</View>
					</ScrollView>

					<Pressable
						style={[styles.primaryBtn, running && styles.primaryBtnBusy]}
						disabled={running}
						onPress={() => (allDone ? onDone() : void start())}
						accessibilityRole="button"
					>
						<Text style={styles.primaryBtnText}>{actionLabel}</Text>
					</Pressable>
				</View>
			</View>
		</Modal>
	);
}

const styles = StyleSheet.create({
	nativePaste: { width: 108, height: 44 },
	fallbackPaste: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "center",
		gap: 6,
		height: 44,
		paddingHorizontal: 16,
		borderRadius: 22,
		backgroundColor: C.sunken,
		borderWidth: 1,
		borderColor: C.line,
	},
	fallbackPasteText: { color: C.ink, fontSize: 14, fontWeight: "600" },
	backdrop: {
		flex: 1,
		backgroundColor: "rgba(0,0,0,0.52)",
		justifyContent: "flex-end",
		paddingHorizontal: 8,
		paddingBottom: 12,
	},
	sheet: {
		width: "100%",
		maxWidth: CONTENT_MAX,
		alignSelf: "center",
		maxHeight: "82%",
		backgroundColor: C.surface,
		borderRadius: 34,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		paddingTop: 8,
		paddingHorizontal: 16,
		paddingBottom: 18,
		gap: 14,
		shadowColor: "#000",
		shadowOpacity: 0.55,
		shadowRadius: 24,
		shadowOffset: { width: 0, height: 10 },
	},
	grabber: {
		width: 36,
		height: 4,
		borderRadius: 2,
		backgroundColor: C.line,
		alignSelf: "center",
	},
	header: { flexDirection: "row", alignItems: "center" },
	circleBtn: {
		width: 36,
		height: 36,
		borderRadius: 18,
		backgroundColor: C.sunken,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		alignItems: "center",
		justifyContent: "center",
	},
	title: { flex: 1, textAlign: "center", color: C.ink, fontSize: 17, fontWeight: "700" },
	headerSpacer: { width: 36 },
	body: { gap: 12 },
	subtitle: { color: C.muted, fontSize: 13.5, lineHeight: 19, paddingHorizontal: 4 },
	warnCard: {
		backgroundColor: "rgba(251,191,36,0.1)",
		borderRadius: 18,
		borderWidth: 1,
		borderColor: "rgba(251,191,36,0.35)",
		padding: 14,
		gap: 10,
	},
	warnRow: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
	warnText: { flex: 1, color: C.ink, fontSize: 13.5, lineHeight: 19 },
	warnBtn: {
		alignSelf: "flex-start",
		backgroundColor: C.amber,
		borderRadius: 999,
		paddingHorizontal: 14,
		paddingVertical: 7,
	},
	warnBtnText: { color: INK_ON_WHITE, fontSize: 13, fontWeight: "700" },
	card: {
		backgroundColor: C.sunken,
		borderRadius: 22,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		overflow: "hidden",
	},
	divider: {
		height: StyleSheet.hairlineWidth,
		backgroundColor: C.line,
		marginHorizontal: 16,
	},
	row: {
		flexDirection: "row",
		alignItems: "center",
		gap: 12,
		paddingHorizontal: 16,
		paddingVertical: 14,
		minHeight: 56,
	},
	rowIcon: { width: 24, alignItems: "center" },
	rowText: { flex: 1, minWidth: 0, gap: 2 },
	rowTitle: { color: C.ink, fontSize: 16, fontWeight: "600" },
	rowSub: { color: C.muted, fontSize: 12.5 },
	rowErr: { color: C.red, fontSize: 12.5, lineHeight: 17, marginTop: 4 },
	rowStatus: { width: 24, alignItems: "center", justifyContent: "center" },
	primaryBtn: {
		height: 48,
		borderRadius: 999,
		backgroundColor: C.ink,
		alignItems: "center",
		justifyContent: "center",
	},
	primaryBtnBusy: { opacity: 0.65 },
	primaryBtnText: { color: INK_ON_WHITE, fontSize: 16, fontWeight: "700" },
});
