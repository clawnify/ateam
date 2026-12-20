// Top-level tabs in the floating bottom dock: an icon-only pill nav in the iOS
// Liquid Glass style. A rounded track, Liquid Glass on iOS 26 and dark before it
// (GlassPill); each tab is an icon, turning solid inside a white pill when selected.
import { Pressable, StyleSheet } from "react-native";
import Svg, { Path, Rect } from "react-native-svg";
import { GlassPill } from "./GlassPill";
import { C } from "./theme";

export type Tab = "home" | "board" | "mission" | "loops";

/** Shared height for the tab pill and any companion circular glass bubbles beside it. */
export const TAB_PILL_HEIGHT = 44;

function HomeIcon({ size, color, filled }: { size: number; color: string; filled: boolean }) {
	if (filled) {
		return (
			<Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
				<Path
					d="M11.35 2.45a1 1 0 0 1 1.3 0l8.5 7.2a1 1 0 0 1 .35.76V19.5A2 2 0 0 1 19.5 21.5h-4.75a.75.75 0 0 1-.75-.75v-5a1 1 0 0 0-1-1h-2a1 1 0 0 0-1 1v5a.75.75 0 0 1-.75.75H4.5A2 2 0 0 1 2.5 19.5v-9.09a1 1 0 0 1 .35-.76l8.5-7.2Z"
					fill={color}
				/>
			</Svg>
		);
	}
	return (
		<Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
			<Path
				d="M3 10.5L12 3l9 7.5V20a1.5 1.5 0 0 1-1.5 1.5H15v-6a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v6H4.5A1.5 1.5 0 0 1 3 20v-9.5Z"
				stroke={color}
				strokeWidth={1.85}
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</Svg>
	);
}

// The desktop top bar draws the Board and Loops icons too, copied into
// apps/desktop/src/renderer/src/components/ViewIcons.tsx: change both.

/** Two vertical columns (left full height, right shorter) representing a Kanban board. */
function BoardIcon({ size, color, filled }: { size: number; color: string; filled: boolean }) {
	if (filled) {
		return (
			<Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
				<Rect x={2.75} y={2.75} width={8} height={18.5} rx={2.25} fill={color} />
				<Rect x={13.25} y={2.75} width={8} height={12.5} rx={2.25} fill={color} />
			</Svg>
		);
	}
	return (
		<Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
			<Rect x={3} y={3} width={7.5} height={18} rx={2} stroke={color} strokeWidth={1.85} />
			<Rect x={13.5} y={3} width={7.5} height={12} rx={2} stroke={color} strokeWidth={1.85} />
		</Svg>
	);
}

function MissionIcon({ size, color, filled }: { size: number; color: string; filled: boolean }) {
	if (filled) {
		return (
			<Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
				<Rect x={2.75} y={2.75} width={8} height={8} rx={2.25} fill={color} />
				<Rect x={13.25} y={2.75} width={8} height={8} rx={2.25} fill={color} />
				<Rect x={2.75} y={13.25} width={8} height={8} rx={2.25} fill={color} />
				<Rect x={13.25} y={13.25} width={8} height={8} rx={2.25} fill={color} />
			</Svg>
		);
	}
	return (
		<Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
			<Rect x={3} y={3} width={7.5} height={7.5} rx={2} stroke={color} strokeWidth={1.85} />
			<Rect x={13.5} y={3} width={7.5} height={7.5} rx={2} stroke={color} strokeWidth={1.85} />
			<Rect x={3} y={13.5} width={7.5} height={7.5} rx={2} stroke={color} strokeWidth={1.85} />
			<Rect x={13.5} y={13.5} width={7.5} height={7.5} rx={2} stroke={color} strokeWidth={1.85} />
		</Svg>
	);
}

function LoopsIcon({ size, color, filled }: { size: number; color: string; filled: boolean }) {
	if (filled) {
		return (
			<Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
				<Path
					d="M4 11.5V9.5A3.5 3.5 0 0 1 7.5 6H16"
					stroke={color}
					strokeWidth={2.35}
					strokeLinecap="round"
				/>
				<Path d="M15 2.4L21.2 6L15 9.6V2.4Z" fill={color} />
				<Path
					d="M20 12.5v2A3.5 3.5 0 0 1 16.5 18H8"
					stroke={color}
					strokeWidth={2.35}
					strokeLinecap="round"
				/>
				<Path d="M9 14.4L2.8 18L9 21.6V14.4Z" fill={color} />
			</Svg>
		);
	}
	return (
		<Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
			<Path
				d="M17 2.5l3.5 3.5L17 9.5"
				stroke={color}
				strokeWidth={1.85}
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
			<Path
				d="M3.5 11.5V9.5A3.5 3.5 0 0 1 7 6h13.5"
				stroke={color}
				strokeWidth={1.85}
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
			<Path
				d="M7 21.5L3.5 18L7 14.5"
				stroke={color}
				strokeWidth={1.85}
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
			<Path
				d="M20.5 12.5v2A3.5 3.5 0 0 1 17 18H3.5"
				stroke={color}
				strokeWidth={1.85}
				strokeLinecap="round"
				strokeLinejoin="round"
			/>
		</Svg>
	);
}

/** Icon matching a bottom-dock tab (reused by KeyBar and Mission Control's return button). */
export function TabIcon({
	tab,
	size = 18,
	color,
	filled = false,
}: {
	tab: Tab;
	size?: number;
	color: string;
	filled?: boolean;
}) {
	if (tab === "home") return <HomeIcon size={size} color={color} filled={filled} />;
	if (tab === "board") return <BoardIcon size={size} color={color} filled={filled} />;
	if (tab === "mission") return <MissionIcon size={size} color={color} filled={filled} />;
	return <LoopsIcon size={size} color={color} filled={filled} />;
}

const TABS: { key: Tab; label: string }[] = [
	{ key: "home", label: "Home" },
	{ key: "board", label: "Board" },
	{ key: "mission", label: "Mission" },
	{ key: "loops", label: "Loops" },
];

const INK_ON_WHITE = "#15151a";

/** `tab` null: none is active (the Lead covers them). */
export function TabStrip({
	tab,
	onChange,
	hideHome = false,
}: {
	tab: Tab | null;
	onChange: (t: Tab) => void;
	/** Home is already visible as the project/task sidebar. */
	hideHome?: boolean;
}) {
	return (
		<GlassPill style={styles.track}>
			{TABS.filter((t) => !hideHome || t.key !== "home").map((t) => {
				const active = t.key === tab;
				return (
					<Pressable
						key={t.key}
						style={[styles.segment, active && styles.segmentActive]}
						onPress={() => onChange(t.key)}
						accessibilityRole="tab"
						accessibilityLabel={t.label}
						accessibilityState={{ selected: active }}
						hitSlop={4}
					>
						<TabIcon tab={t.key} size={18} color={active ? INK_ON_WHITE : C.ink} filled={active} />
					</Pressable>
				);
			})}
		</GlassPill>
	);
}

const styles = StyleSheet.create({
	track: {
		flexDirection: "row",
		alignItems: "center",
		alignSelf: "center",
		height: TAB_PILL_HEIGHT,
		backgroundColor: C.sunken,
		borderRadius: 999,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		padding: 4,
		gap: 2,
		shadowColor: "#000",
		shadowOpacity: 0.45,
		shadowRadius: 12,
		shadowOffset: { width: 0, height: 4 },
	},
	segment: {
		alignItems: "center",
		justifyContent: "center",
		height: TAB_PILL_HEIGHT - 8,
		width: 44,
		borderRadius: 999,
	},
	segmentActive: {
		backgroundColor: C.ink,
	},
});
