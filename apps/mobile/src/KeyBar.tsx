// The shortcut bar under a terminal: TUI control bytes the soft keyboard can't
// send. Shared by the full terminal screen and Mission Control's tiles.
// The buttons at either end (home, keyboard) stay put; the keys between them
// scroll, tick like a picker as each one passes, and come to rest with a key
// flush beside home. One gap runs between all the keys, chosen for the strip's
// width so the opening view shows whole keys from end to end. The last stop puts
// the last key flush against the keyboard button.
// A key cut at an end fades out instead: at the keyboard end of a stop that
// doesn't line up there, and at both ends while the strip moves. The fade is an
// alpha mask, not a gradient drawn on top: the bar is Liquid Glass, whose color
// no overlay can match.
// A bar with room for every key in two halves (an iPad) splits into them, laid out
// like a keyboard: esc and friends under the left thumb, arrows and paging under the right.
// PgUp/PgDn drive the TUI's OWN scroll (Claude Code scrolls its conversation on
// PageUp/PageDown in every mode) — the reliable way to scroll a full-screen agent,
// vs the emulator scrollback (empty on an alt-screen).
import MaskedView from "@react-native-masked-view/masked-view";
import * as Haptics from "expo-haptics";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import {
	Animated,
	type LayoutChangeEvent,
	type NativeScrollEvent,
	type NativeSyntheticEvent,
	Pressable,
	StyleSheet,
	Text,
	UIManager,
	View,
} from "react-native";
import Svg, { Defs, LinearGradient, Path, Rect, Stop } from "react-native-svg";
import { GLASS, GLASS_FIXED_RADIUS, GlassPill } from "./GlassPill";
import { BottomFade } from "./TopFade";
import { C } from "./theme";

/** Rectangular rounded-corner radius for the floating glass toolbar (concentric with 8pt keys + 6pt padding). */
const BAR_RADIUS = 14;
const TRAY_REST_GUESS = 82;
const TRAY_COMPACT_GUESS = 60;
/** The gap the keys aim for; also the space beside pinned buttons that sit outside the scroll view (no mask). */
const GAP = 7;

/** The narrowest the gap between keys gets to make the opening view line up. */
const GAP_MIN = 4;

/** A key that would rest flush left closer than this to the end rests at the end instead: no near-double tick. */
const END_MERGE = 22;

/** The least time between two ticks: the Taptic Engine plays closer ones as one. */
const TICK_SPACING = 30;

/** How wide a key fades out at an end of the strip. */
const FADE = 20;

/** The tray's padding at either side, and the bar's inside its glass. */
const TRAY_PAD = 10;
const ROW_PAD = 6;

/** The least space between the two halves of a split bar. */
const SPLIT_MIDDLE = 24;

/** Dev clients built before the mask module have no RNCMaskedView: they keep the hard cut. */
const CAN_FADE = UIManager.hasViewManagerConfig("RNCMaskedView");

/** Width assumed for a pinned button until it is measured (keyStyles.key's minWidth). */
const PIN_GUESS = 44;

/** The gap between keys, the stops the strip rests on (scroll offsets), and whether each stop
 *  also lines up at the keyboard end. */
type Stops = { gap: number; stops: number[]; flushRight: boolean[] };

/** Stops, plus the frame they were planned in: the scroll view's width and the room at either end
 *  of it kept for a pinned button and the gap after it (0 where the buttons sit outside the scroll
 *  view). */
type Plan = Stops & { view: number; padL: number; padR: number; splitAt: number };

/** One gap for the whole opening view: between the keys, and between them and the `edges` pinned
 *  buttons inside `room` (the width left once those buttons are taken out). Whole keys fill it, as
 *  near GAP as the widths allow and never below GAP_MIN. GAP when every key fits anyway. */
function fittingGap(widths: number[], room: number, edges: number): number {
	const span = (k: number) => widths.slice(0, k).reduce((a, b) => a + b, 0);
	const gaps = (k: number) => k - 1 + edges;
	const n = widths.length;
	if (room <= 0 || span(n) + gaps(n) * GAP <= room) return GAP;
	let k = 1;
	while (k < n && span(k + 1) + gaps(k + 1) * GAP_MIN <= room) k++;
	// One key in view (very large text): stretching the gaps around it would look broken, so keep GAP.
	if (k < 2) return GAP;
	const gapFor = (m: number) => (room - span(m)) / gaps(m);
	return k > 2 && Math.abs(gapFor(k - 1) - GAP) < Math.abs(gapFor(k) - GAP)
		? gapFor(k - 1)
		: gapFor(k);
}

/** Where the strip rests: each key flush at the left edge, plus the end. None when it all fits.
 *  `room` and `edges` as for fittingGap; the strip itself is `room` less one gap per edge. */
function planFor(widths: number[], room: number, edges: number): Stops {
	const gap = fittingGap(widths, room, edges);
	const view = room - edges * gap;
	const xs: number[] = [];
	let x = 0;
	for (const w of widths) {
		xs.push(x);
		x += w + gap;
	}
	const max = Math.max(0, x - gap - view);
	if (max < 1) return { gap, stops: [], flushRight: [] };
	const stops = [0, ...xs.filter((s) => s > 0.5 && s < max - END_MERGE), max];
	const flushRight = stops.map((o) => {
		const edge = o + view;
		return !xs.some((s, i) => s < edge - 0.5 && s + widths[i] > edge + 0.5);
	});
	return { gap, stops, flushRight };
}

function samePlan(a: Plan, b: Plan): boolean {
	return (
		Math.abs(a.gap - b.gap) < 0.01 &&
		Math.abs(a.view - b.view) < 0.5 &&
		Math.abs(a.padL - b.padL) < 0.5 &&
		Math.abs(a.padR - b.padR) < 0.5 &&
		Math.abs(a.splitAt - b.splitAt) < 0.5 &&
		a.stops.length === b.stops.length &&
		a.stops.every((v, i) => Math.abs(v - b.stops[i]) < 0.5) &&
		a.flushRight.every((v, i) => v === b.flushRight[i])
	);
}

/** A curve over the stops: `atStop[s]` on each stop, `between` once FADE points (or half the way)
 *  from it. Constant `atStop[0]` (or 1) with fewer than two stops. */
function stopCurve(stops: number[], atStop: number[], between: number) {
	if (stops.length < 2) {
		const v = atStop[0] ?? 1;
		return { inputRange: [0, 1], outputRange: [v, v] };
	}
	const inputRange: number[] = [];
	const outputRange: number[] = [];
	stops.forEach((o, s) => {
		const before = s > 0 ? Math.min(FADE, (o - stops[s - 1]) / 2) : 0;
		const after = s < stops.length - 1 ? Math.min(FADE, (stops[s + 1] - o) / 2) : 0;
		if (before > 0) {
			inputRange.push(o - before);
			outputRange.push(between);
		}
		inputRange.push(o);
		outputRange.push(atStop[s]);
		if (after > 0) {
			inputRange.push(o + after);
			outputRange.push(between);
		}
	});
	return { inputRange, outputRange };
}

/** One end of the strip's mask: clear at the outer edge, opaque at the inner. `cover` lays solid
 *  mask over it, 1 where that end lines up, so the keys there show in full. */
function FadeEdge({
	side,
	cover,
}: {
	side: "left" | "right";
	cover: Animated.AnimatedInterpolation<number>;
}) {
	const gradId = `keyFade-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
	const outer = side === "left" ? "0" : "1";
	const inner = side === "left" ? "1" : "0";
	return (
		<View style={styles.fadeEdge}>
			<Svg width={FADE} height="100%">
				<Defs>
					<LinearGradient id={gradId} x1={outer} y1="0" x2={inner} y2="0">
						<Stop offset={0} stopColor="#000" stopOpacity={0} />
						<Stop offset={1} stopColor="#000" stopOpacity={1} />
					</LinearGradient>
				</Defs>
				<Rect width={FADE} height="100%" fill={`url(#${gradId})`} />
			</Svg>
			<Animated.View style={[StyleSheet.absoluteFill, styles.maskSolid, { opacity: cover }]} />
		</View>
	);
}

function nearestIndex(offsets: number[], x: number): number {
	let best = 0;
	for (let i = 1; i < offsets.length; i++) {
		if (Math.abs(offsets[i] - x) < Math.abs(offsets[best] - x)) best = i;
	}
	return best;
}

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

type TerminalKey = { label: string; bytes: string; focus?: boolean; side: "left" | "right" };

/** `side`: which half of a split (iPad) bar the key sits in. */
export const TERMINAL_KEYS: TerminalKey[] = [
	{ label: "esc", bytes: "\x1b", side: "left" },
	{ label: "⏎", bytes: "\r", side: "left" },
	{ label: "/", bytes: "/", focus: true, side: "left" },
	{ label: "←", bytes: "\x1b[D", side: "right" },
	{ label: "↑", bytes: "\x1b[A", side: "right" },
	{ label: "↓", bytes: "\x1b[B", side: "right" },
	{ label: "→", bytes: "\x1b[C", side: "right" },
	{ label: "^C", bytes: "\x03", side: "left" },
	{ label: "PgUp", bytes: "\x1b[5~", side: "right" },
	{ label: "PgDn", bytes: "\x1b[6~", side: "right" },
	{ label: "⇧tab", bytes: "\x1b[Z", side: "left" },
];

export function KeyBar({
	keyboardUp,
	disabled = false,
	onKey,
	pinnedStart,
	leading,
	pinnedEnd,
}: {
	/** Drops the home-indicator padding while the keyboard (or Mission dock) sits below. */
	keyboardUp: boolean;
	/** Dim and disable the terminal keys when no terminal is focused; the other buttons stay independent. */
	disabled?: boolean;
	/** Only keys marked `focus` (like `/`) open a closed keyboard; control/nav keys leave it as-is. */
	onKey: (bytes: string, focus?: boolean) => void;
	/** One button held at the left end (home), outside the scrolling keys. With the mask it is
	 *  mounted twice (a touchable copy in the strip, a visible one over it), so keep it stateless. */
	pinnedStart?: ReactNode;
	/** One button scrolling in front of the terminal keys (attach). */
	leading?: ReactNode;
	/** One button held at the right end (keyboard), outside the scrolling keys. Mounted twice like
	 *  `pinnedStart`. */
	pinnedEnd?: ReactNode;
}) {
	const [trayHeight, setTrayHeight] = useState(keyboardUp ? TRAY_COMPACT_GUESS : TRAY_REST_GUESS);
	const [trayWidth, setTrayWidth] = useState(0);
	// With the mask, the scroll view runs under the pinned buttons, so a drag that starts on one
	// scrolls the keys too; the keys keep clear of the buttons by padding at either end.
	const pinWidths = useRef({ start: PIN_GUESS, end: PIN_GUESS });
	// The pinned buttons inside the scroll view (only with the mask) and their widths.
	const held = () => ({
		start: CAN_FADE && pinnedStart ? pinWidths.current.start : null,
		end: CAN_FADE && pinnedEnd ? pinWidths.current.end : null,
	});
	const pads = (gap: number) => {
		const { start, end } = held();
		return { padL: start === null ? 0 : start + gap, padR: end === null ? 0 : end + gap };
	};
	const [plan, setPlan] = useState<Plan>(() => ({
		gap: GAP,
		stops: [],
		flushRight: [],
		view: 0,
		...pads(GAP),
		splitAt: Number.POSITIVE_INFINITY,
	}));
	const keyWidths = useRef(new Map<string, number>());
	const viewWidth = useRef(0);
	const scrollX = useRef(0);
	const restingAt = useRef(0);
	const planRef = useRef<Plan>(plan);
	const pendingTicks = useRef(0);
	const lastTickAt = useRef(0);
	const tickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const scrollAnim = useRef(new Animated.Value(0)).current;
	const split = trayWidth >= plan.splitAt;

	const ids = [...(leading ? ["leading"] : []), ...TERMINAL_KEYS.map((k) => k.label)];
	// Solid cover over each end's fade: whole where that end lines up at a stop, gone while the keys move.
	const leftCover = useMemo(
		() =>
			scrollAnim.interpolate({
				...stopCurve(
					plan.stops,
					plan.stops.map(() => 1),
					0,
				),
				extrapolate: "clamp",
			}),
		[plan, scrollAnim],
	);
	const rightCover = useMemo(
		() =>
			scrollAnim.interpolate({
				...stopCurve(
					plan.stops,
					plan.flushRight.map((f) => (f ? 1 : 0)),
					0,
				),
				extrapolate: "clamp",
			}),
		[plan, scrollAnim],
	);

	const replan = () => {
		if (ids.some((id) => !keyWidths.current.has(id))) return;
		const view = viewWidth.current;
		const { start, end } = held();
		const room = view - (start ?? 0) - (end ?? 0);
		if (room <= 0) return;
		const widths = ids.map((id) => keyWidths.current.get(id) as number);
		// Split when every key fits in two halves with SPLIT_MIDDLE between them, measured from this
		// bar's own keys (text size included).
		const pins = [
			...(pinnedStart ? [pinWidths.current.start] : []),
			...(pinnedEnd ? [pinWidths.current.end] : []),
		];
		const items = widths.length + pins.length;
		const splitAt =
			2 * TRAY_PAD +
			4 * ROW_PAD +
			[...widths, ...pins].reduce((a, w) => a + w, 0) +
			(items - 2) * GAP +
			SPLIT_MIDDLE;
		const stops = planFor(widths, room, (start === null ? 0 : 1) + (end === null ? 0 : 1));
		const next: Plan = { ...stops, view, ...pads(stops.gap), splitAt };
		if (samePlan(planRef.current, next)) return;
		planRef.current = next;
		// Re-anchor without a tick: only scrolling moves a key past the edge.
		restingAt.current = nearestIndex(next.stops, scrollX.current);
		setPlan(next);
	};
	const measure = (id: string) => (e: LayoutChangeEvent) => {
		keyWidths.current.set(id, e.nativeEvent.layout.width);
		replan();
	};
	const measurePin = (end: "start" | "end") => (e: LayoutChangeEvent) => {
		pinWidths.current[end] = e.nativeEvent.layout.width;
		replan();
	};
	const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
		const x = e.nativeEvent.contentOffset.x;
		scrollX.current = x;
		const stops = planRef.current.stops;
		if (stops.length < 2) return;
		const at = nearestIndex(stops, x);
		if (at === restingAt.current) return;
		// A fast swipe can pass several stops between two scroll events: one tick for each.
		pendingTicks.current += Math.abs(at - restingAt.current);
		restingAt.current = at;
		if (!tickTimer.current) playTicks();
	};
	/** Plays the queued ticks one at a time, TICK_SPACING apart: closer ticks blur into one. */
	const playTicks = () => {
		tickTimer.current = null;
		if (pendingTicks.current === 0) return;
		const wait = lastTickAt.current + TICK_SPACING - Date.now();
		if (wait > 0) {
			tickTimer.current = setTimeout(playTicks, wait);
			return;
		}
		pendingTicks.current--;
		lastTickAt.current = Date.now();
		// A dev client built before expo-haptics has no native module: no tick, and no rejection warning per key.
		Haptics.selectionAsync().catch(() => {});
		if (pendingTicks.current > 0) tickTimer.current = setTimeout(playTicks, TICK_SPACING);
	};
	useEffect(
		() => () => {
			if (tickTimer.current) clearTimeout(tickTimer.current);
		},
		[],
	);
	// A pinned button or the leading one can come or go without any measured view changing size.
	// replan is a no-op when nothing changed.
	useEffect(() => replan());

	const keyButton = (k: TerminalKey, onLayout?: (e: LayoutChangeEvent) => void) => (
		<Pressable
			key={k.label}
			onLayout={onLayout}
			style={[styles.key, disabled && keyStyles.keyDisabled]}
			disabled={disabled}
			onPress={() => onKey(k.bytes, k.focus)}
			hitSlop={4}
		>
			<Text style={styles.keyText}>{k.label}</Text>
		</Pressable>
	);

	const strip = (
		<Animated.ScrollView
			horizontal
			showsHorizontalScrollIndicator={false}
			style={CAN_FADE ? undefined : styles.keyBar}
			contentContainerStyle={[
				styles.keyBarContent,
				{ gap: plan.gap, paddingLeft: plan.padL, paddingRight: plan.padR },
			]}
			keyboardShouldPersistTaps="always"
			snapToOffsets={plan.stops.length > 0 ? plan.stops : undefined}
			onScroll={Animated.event([{ nativeEvent: { contentOffset: { x: scrollAnim } } }], {
				useNativeDriver: true,
				listener: onScroll,
			})}
			scrollEventThrottle={16}
			onLayout={(e) => {
				viewWidth.current = e.nativeEvent.layout.width;
				replan();
			}}
		>
			{leading ? <View onLayout={measure("leading")}>{leading}</View> : null}
			{TERMINAL_KEYS.map((k) => keyButton(k, measure(k.label)))}
			{/* The pinned buttons' touchable copies, held in place against the scroll and last so they
			    take touches before a key passing under them. The mask hides them. */}
			{CAN_FADE && pinnedStart ? (
				<Animated.View style={[styles.held, { left: 0, transform: [{ translateX: scrollAnim }] }]}>
					{pinnedStart}
				</Animated.View>
			) : null}
			{CAN_FADE && pinnedEnd ? (
				<Animated.View
					style={[
						styles.held,
						{ left: plan.view - plan.padR + plan.gap, transform: [{ translateX: scrollAnim }] },
					]}
				>
					{pinnedEnd}
				</Animated.View>
			) : null}
		</Animated.ScrollView>
	);

	const row = CAN_FADE ? (
		<View style={styles.rowFull}>
			<MaskedView
				style={styles.keyBar}
				maskElement={
					<View style={styles.mask}>
						<View style={{ width: plan.padL }} />
						<FadeEdge side="left" cover={leftCover} />
						<View style={[styles.maskBody, styles.maskSolid]} />
						<FadeEdge side="right" cover={rightCover} />
						<View style={{ width: plan.padR }} />
					</View>
				}
			>
				{strip}
			</MaskedView>
			{/* The pinned buttons as seen: drawn over the strip, out of touch's way (their copies in the
			    strip take the taps) and out of VoiceOver's (the copies are the ones it reads). */}
			<View
				pointerEvents="none"
				accessibilityElementsHidden
				importantForAccessibility="no-hide-descendants"
				style={styles.pinnedOver}
			>
				{pinnedStart ? <View onLayout={measurePin("start")}>{pinnedStart}</View> : null}
				<View style={styles.maskBody} />
				{pinnedEnd ? <View onLayout={measurePin("end")}>{pinnedEnd}</View> : null}
			</View>
		</View>
	) : (
		<View style={styles.row}>
			{pinnedStart ? <View onLayout={measurePin("start")}>{pinnedStart}</View> : null}
			{strip}
			{pinnedEnd ? <View onLayout={measurePin("end")}>{pinnedEnd}</View> : null}
		</View>
	);

	const glass = (content: ReactNode, key?: string) =>
		GLASS_FIXED_RADIUS ? (
			<GlassPill key={key} cornerRadius={BAR_RADIUS} style={styles.bar}>
				{content}
			</GlassPill>
		) : (
			<View key={key} style={styles.barShadow}>
				<View style={styles.barClip}>
					{/* Oversized capsule clipped to a rounded rectangle on dev builds that predate
					    NativeGlassPill's cornerRadius prop. */}
					{GLASS && <GlassPill pointerEvents="none" style={styles.glassBg} />}
					{content}
				</View>
			</View>
		);

	return (
		<View
			style={[styles.tray, keyboardUp && styles.trayCompact]}
			onLayout={(e) => {
				const h = Math.round(e.nativeEvent.layout.height);
				if (h > 0) setTrayHeight((prev) => (prev === h ? prev : h));
				const w = Math.round(e.nativeEvent.layout.width);
				setTrayWidth((prev) => (prev === w ? prev : w));
			}}
		>
			{/* Home-style bottom gradient overlay softening the terminal's bottom edge into the
			    floating glass toolbar without covering PTY rows behind the bar. */}
			<BottomFade height={trayHeight} color="#000" fadeHeight={20} edgeOpacity={0.45} />
			{split ? (
				<View style={styles.split}>
					{glass(
						<View style={[styles.row, styles.half]}>
							{/* Measured here too, so a text-size change or a new button re-decides the split. */}
							{pinnedStart ? <View onLayout={measurePin("start")}>{pinnedStart}</View> : null}
							{leading ? <View onLayout={measure("leading")}>{leading}</View> : null}
							{TERMINAL_KEYS.filter((k) => k.side === "left").map((k) =>
								keyButton(k, measure(k.label)),
							)}
						</View>,
						"left",
					)}
					{glass(
						<View style={[styles.row, styles.half]}>
							{TERMINAL_KEYS.filter((k) => k.side === "right").map((k) =>
								keyButton(k, measure(k.label)),
							)}
							{pinnedEnd ? <View onLayout={measurePin("end")}>{pinnedEnd}</View> : null}
						</View>,
						"right",
					)}
				</View>
			) : (
				glass(row)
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
		paddingHorizontal: TRAY_PAD,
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
	row: {
		flexDirection: "row",
		alignItems: "center",
		gap: GAP,
		paddingHorizontal: ROW_PAD,
	},
	// The single bar with the mask: the strip spans it, the pinned buttons drawn over its ends.
	rowFull: { flexDirection: "row", paddingHorizontal: ROW_PAD },
	pinnedOver: {
		...StyleSheet.absoluteFillObject,
		left: ROW_PAD,
		right: ROW_PAD,
		flexDirection: "row",
		alignItems: "center",
	},
	// A pinned button's touchable copy inside the strip's content, vertically centred like the keys.
	held: { position: "absolute", top: 0, bottom: 0, justifyContent: "center" },
	// The two halves of a split bar, each as tall as the single bar.
	split: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
	half: { paddingVertical: 6 },
	// Keys fade out (or, without the mask module, clip) at the strip's edges, a gap short of the pinned buttons.
	keyBar: { flex: 1 },
	mask: { flex: 1, flexDirection: "row" },
	maskBody: { flex: 1 },
	maskSolid: { backgroundColor: "#000" },
	fadeEdge: { width: FADE },
	keyBarContent: {
		alignItems: "center",
		gap: GAP,
		paddingVertical: 6,
	},
	key: keyStyles.key,
	keyText: keyStyles.keyText,
});
