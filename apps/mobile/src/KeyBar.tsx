// The shortcut bar under a terminal: TUI control bytes the soft keyboard can't
// send. Shared by the full terminal screen and Mission Control's tiles.
// PgUp/PgDn drive the TUI's OWN scroll (Claude Code scrolls its conversation on
// PageUp/PageDown in every mode) — the reliable way to scroll a full-screen agent,
// vs the emulator scrollback (empty on an alt-screen).
import type { ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import Svg, { Path, Rect } from "react-native-svg";
import { GLASS, GlassPill } from "./GlassPill";
import { C } from "./theme";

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
	/** Drops the home-indicator padding while the keyboard covers that area. */
	keyboardUp: boolean;
	/** Dim and disable the terminal keys when no terminal is focused; leading/trailing stay independent. */
	disabled?: boolean;
	/** Only keys marked `focus` (like `/`) open a closed keyboard; control/nav keys leave it as-is. */
	onKey: (bytes: string, focus?: boolean) => void;
	leading?: ReactNode;
	trailing?: ReactNode;
}) {
	return (
		<View style={styles.wrap}>
			{/* Oversized past left/right/bottom inside overflow:hidden so NativeGlassPill's
			    capsule ends clip off-screen, giving a straight edge-to-edge glass toolbar
			    anchored flush to the bottom rather than floating. */}
			{GLASS && <GlassPill pointerEvents="none" style={styles.glassBg} />}
			<ScrollView
				horizontal
				showsHorizontalScrollIndicator={false}
				style={styles.keyBar}
				contentContainerStyle={[styles.keyBarContent, keyboardUp && styles.keyBarContentKeyboard]}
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
		</View>
	);
}

export const keyStyles = StyleSheet.create({
	key: {
		minWidth: 44,
		height: 34,
		paddingHorizontal: 12,
		borderRadius: 10,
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
	// Full-width docked glass bar (not floating). Extra bottom padding lifts the keys
	// off the iOS home indicator when the keyboard is down.
	wrap: {
		flexGrow: 0,
		overflow: "hidden",
		backgroundColor: GLASS ? "rgba(18,18,22,0.45)" : C.surface,
		borderTopWidth: StyleSheet.hairlineWidth,
		borderTopColor: GLASS ? "rgba(255,255,255,0.14)" : C.line,
	},
	glassBg: {
		position: "absolute",
		top: 0,
		bottom: -40,
		left: -120,
		right: -120,
	},
	keyBar: { flexGrow: 0, backgroundColor: "transparent" },
	keyBarContent: {
		alignItems: "center",
		gap: 8,
		paddingHorizontal: 10,
		paddingTop: 8,
		paddingBottom: 30,
	},
	keyBarContentKeyboard: { paddingBottom: 8 },
	key: keyStyles.key,
	keyText: keyStyles.keyText,
});
