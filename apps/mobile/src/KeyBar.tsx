// The shortcut bar under a terminal: TUI control bytes the soft keyboard can't
// send. Shared by the full terminal screen and Mission Control's tiles.
// PgUp/PgDn drive the TUI's OWN scroll (Claude Code scrolls its conversation on
// PageUp/PageDown in every mode) — the reliable way to scroll a full-screen agent,
// vs the emulator scrollback (empty on an alt-screen).
import { type ReactNode, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import Svg, { Path, Rect } from "react-native-svg";
import { GLASS, GLASS_FIXED_RADIUS, GlassPill } from "./GlassPill";
import { BottomFade } from "./TopFade";
import { C } from "./theme";

/** Rectangular rounded-corner radius for the floating glass toolbar (concentric with 8pt keys + 6pt padding). */
const BAR_RADIUS = 14;
const TRAY_REST_GUESS = 82;
const TRAY_COMPACT_GUESS = 60;

/** Crisp keyboard outline glyph (Feather has no keyboard icon). */
export function KeyboardIcon({ size = 18, color }: { size?: number; color: string }) {
	return (
		<Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
			<Rect x={2} y={5} width={20} height={14} rx={2.5} stroke={color} strokeWidth={1.9} />
			<Path
				d="M6 9.5h.01M10 9.5h.01M14 9.5h.01M18 9.5h.01M6 13h.01M10 13h.01M14 13h.01M18 13h.01M8 16h8"
				stroke={color}
				strokeWidth={2}
				strokeLinecap="round"
			/>
		</Svg>
	);
}

export const TERMINAL_KEYS: { label: string; bytes: string; focus?: boolean }[] = [
	{ label: "esc", bytes: "\x1b" },
	{ label: "⏎", bytes: "\r" },
	{ label: "/", bytes: "/", focus: true },
	{ label: "←", bytes: "\x1b[D" },
	{ label: "↑", bytes: "\x1b[A" },
	{ label: "↓", bytes: "\x1b[B" },
	{ label: "→", bytes: "\x1b[C" },
	{ label: "^C", bytes: "\x03" },
	{ label: "PgUp", bytes: "\x1b[5~" },
	{ label: "PgDn", bytes: "\x1b[6~" },
	{ label: "⇧tab", bytes: "\x1b[Z" },
];

export function KeyBar({
	keyboardUp,
	disabled = false,
	onKey,
	leading,
	trailing,
}: {
	/** Drops the home-indicator padding while the keyboard (or Mission dock) sits below. */
	keyboardUp: boolean;
	/** Dim and disable the terminal keys when no terminal is focused; leading/trailing stay independent. */
	disabled?: boolean;
	/** Only keys marked `focus` (like `/`) open a closed keyboard; control/nav keys leave it as-is. */
	onKey: (bytes: string, focus?: boolean) => void;
	leading?: ReactNode;
	trailing?: ReactNode;
}) {
	const [trayHeight, setTrayHeight] = useState(keyboardUp ? TRAY_COMPACT_GUESS : TRAY_REST_GUESS);
	const strip = (
		<ScrollView
			horizontal
			showsHorizontalScrollIndicator={false}
			style={styles.keyBar}
			contentContainerStyle={styles.keyBarContent}
			keyboardShouldPersistTaps="always"
		>
			{leading}
			{TERMINAL_KEYS.map((k) => (
				<Pressable
					key={k.label}
					style={[styles.key, disabled && keyStyles.keyDisabled]}
					disabled={disabled}
					onPress={() => onKey(k.bytes, k.focus)}
					hitSlop={4}
				>
					<Text style={styles.keyText}>{k.label}</Text>
				</Pressable>
			))}
			{trailing}
		</ScrollView>
	);

	return (
		<View
			style={[styles.tray, keyboardUp && styles.trayCompact]}
			onLayout={(e) => {
				const h = Math.round(e.nativeEvent.layout.height);
				if (h > 0) setTrayHeight((prev) => (prev === h ? prev : h));
			}}
		>
			{/* Home-style bottom gradient overlay softening the terminal's bottom edge into the
			    floating glass toolbar without covering PTY rows behind the bar. */}
			<BottomFade height={trayHeight} color="#000" fadeHeight={20} edgeOpacity={0.45} />
			{GLASS_FIXED_RADIUS ? (
				<GlassPill cornerRadius={BAR_RADIUS} style={styles.bar}>
					{strip}
				</GlassPill>
			) : (
				<View style={styles.barShadow}>
					<View style={styles.barClip}>
						{/* Oversized capsule clipped to a rounded rectangle on dev builds that predate
						    NativeGlassPill's cornerRadius prop. */}
						{GLASS && <GlassPill pointerEvents="none" style={styles.glassBg} />}
						{strip}
					</View>
				</View>
			)}
		</View>
	);
}

export const keyStyles = StyleSheet.create({
	key: {
		minWidth: 44,
		height: 34,
		paddingHorizontal: 12,
		borderRadius: 8,
		backgroundColor: GLASS ? "rgba(255,255,255,0.10)" : C.sunken,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: GLASS ? "rgba(255,255,255,0.16)" : C.line,
		alignItems: "center",
		justifyContent: "center",
	},
	keyActive: { backgroundColor: C.ink, borderColor: C.ink },
	keyDisabled: { opacity: 0.4 },
	keyText: { color: C.ink, fontSize: 14, fontWeight: "600" },
});

const styles = StyleSheet.create({
	// Floating toolbar tray: lifts the glass bar off the screen edges and home indicator,
	// with overflow:visible so BottomFade feathers upward over the terminal's bottom edge.
	tray: {
		flexGrow: 0,
		position: "relative",
		overflow: "visible",
		zIndex: 5,
		backgroundColor: "#000",
		paddingHorizontal: 10,
		paddingTop: 8,
		paddingBottom: 28,
	},
	trayCompact: { paddingBottom: 6 },
	bar: {
		borderRadius: BAR_RADIUS,
		backgroundColor: C.surface,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		shadowColor: "#000",
		shadowOpacity: 0.5,
		shadowRadius: 14,
		shadowOffset: { width: 0, height: 6 },
	},
	barShadow: {
		borderRadius: BAR_RADIUS,
		shadowColor: "#000",
		shadowOpacity: 0.5,
		shadowRadius: 14,
		shadowOffset: { width: 0, height: 6 },
	},
	barClip: {
		borderRadius: BAR_RADIUS,
		overflow: "hidden",
		backgroundColor: GLASS ? "rgba(24,24,30,0.50)" : C.surface,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: GLASS ? "rgba(255,255,255,0.22)" : C.line,
	},
	glassBg: {
		position: "absolute",
		top: -24,
		bottom: -24,
		left: -120,
		right: -120,
	},
	keyBar: {
		flexGrow: 0,
		borderRadius: BAR_RADIUS,
		overflow: "hidden",
		backgroundColor: "transparent",
	},
	keyBarContent: {
		alignItems: "center",
		gap: 7,
		padding: 6,
	},
	key: keyStyles.key,
	keyText: keyStyles.keyText,
});
