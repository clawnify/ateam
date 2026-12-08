// The project switcher: triggers a floating iOS 26 sheet that slides down from
// the top (anchored to the header trigger), matching the composer's rounded card
// sheet style with each project's GitHub owner avatar (like desktop's ProjectMark).
import Feather from "@expo/vector-icons/Feather";
import { useEffect, useRef, useState } from "react";
import {
	Animated,
	Easing,
	Image,
	Modal,
	Pressable,
	ScrollView,
	type StyleProp,
	StyleSheet,
	Text,
	View,
	type ViewStyle,
} from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import type { ProjectRow } from "./HomeScreen";
import { STATUS_BAR } from "./TopFade";
import { C, CONTENT_MAX } from "./theme";

const SLIDE_DISTANCE = 360;

/** Ateam brand icon (matches assets/icon.svg), used when a project has no GitHub
 *  owner avatar or the avatar fails to load offline. */
function AteamMark({ size }: { size: number }) {
	const radius = Math.max(4, Math.round(size * 0.24));
	return (
		<View style={[styles.ateamMark, { width: size, height: size, borderRadius: radius }]}>
			<Svg width={size} height={size} viewBox="0 0 1024 1024">
				<Defs>
					<LinearGradient id="ateamMarkBg" x1="0" y1="0" x2="0" y2="1">
						<Stop offset="0" stopColor="#3b3b44" />
						<Stop offset="0.55" stopColor="#222227" />
						<Stop offset="1" stopColor="#141417" />
					</LinearGradient>
				</Defs>
				<Rect x="0" y="0" width="1024" height="1024" fill="url(#ateamMarkBg)" />
				<Rect x="200" y="135" width="624" height="432" rx="32" fill="#e6e6ea" />
				<Rect x="200" y="592" width="300" height="300" rx="32" fill="#ffffff" opacity={0.78} />
				<Rect x="524" y="592" width="300" height="300" rx="32" fill="#ffffff" opacity={0.6} />
			</Svg>
		</View>
	);
}

/** Repo owner's GitHub avatar (org logo or personal avatar), falling back to the
 *  Ateam icon when the repo has no GitHub remote or the image cannot load offline. */
export function ProjectMark({ owner, size = 18 }: { owner?: string | null; size?: number }) {
	const [failedFor, setFailedFor] = useState<string | null>(null);
	if (!owner || failedFor === owner) {
		return <AteamMark size={size} />;
	}
	return (
		<Image
			source={{ uri: `https://avatars.githubusercontent.com/${encodeURIComponent(owner)}?s=64` }}
			style={{ width: size, height: size, borderRadius: Math.max(4, Math.round(size * 0.24)) }}
			onError={() => setFailedFor(owner)}
		/>
	);
}

export function ProjectSwitcher({
	projects,
	selectedKey,
	all = false,
	onSelect,
	onSelectAll,
	onAdd,
	style,
	centered = false,
}: {
	projects: ProjectRow[];
	selectedKey: string | null;
	/** True when browsing every project together ("All projects"). */
	all?: boolean;
	onSelect: (key: string) => void;
	onSelectAll?: () => void;
	onAdd: () => void;
	style?: StyleProp<ViewStyle>;
	/** Centered header dropdown: centers the trigger in the top bar. */
	centered?: boolean;
}) {
	const [mounted, setMounted] = useState(false);
	const slide = useRef(new Animated.Value(-SLIDE_DISTANCE)).current;
	const fade = useRef(new Animated.Value(0)).current;
	const closing = useRef(false);
	const afterClose = useRef<(() => void) | null>(null);

	useEffect(() => {
		if (!mounted) return;
		closing.current = false;
		slide.setValue(-SLIDE_DISTANCE);
		fade.setValue(0);
		Animated.parallel([
			Animated.timing(slide, {
				toValue: 0,
				duration: 240,
				easing: Easing.out(Easing.cubic),
				useNativeDriver: true,
			}),
			Animated.timing(fade, {
				toValue: 1,
				duration: 180,
				useNativeDriver: true,
			}),
		]).start();
	}, [mounted, slide, fade]);

	const close = (then?: () => void) => {
		if (closing.current) return;
		closing.current = true;
		afterClose.current = then ?? null;
		Animated.parallel([
			Animated.timing(slide, {
				toValue: -SLIDE_DISTANCE,
				duration: 180,
				easing: Easing.in(Easing.cubic),
				useNativeDriver: true,
			}),
			Animated.timing(fade, {
				toValue: 0,
				duration: 150,
				useNativeDriver: true,
			}),
		]).start(() => {
			setMounted(false);
			const next = afterClose.current;
			afterClose.current = null;
			next?.();
		});
	};

	if (projects.length === 0)
		return (
			<Pressable
				style={({ pressed }) => [
					styles.row,
					centered && styles.centeredRow,
					pressed && styles.pressed,
					style,
				]}
				onPress={onAdd}
				accessibilityRole="button"
				accessibilityLabel="Add project"
			>
				<Feather name="folder-plus" size={16} color={C.ink} />
				<Text style={styles.name} numberOfLines={1}>
					Add project
				</Text>
			</Pressable>
		);

	const active = projects.find((p) => p.key === selectedKey) ?? null;
	const label = all ? "All projects" : (active?.name ?? "No project");

	return (
		<>
			<Pressable
				style={({ pressed }) => [
					styles.row,
					centered && styles.centeredRow,
					pressed && styles.pressed,
					style,
				]}
				onPress={() => setMounted(true)}
				accessibilityRole="button"
				accessibilityLabel={`Project: ${label}`}
				accessibilityHint="Switches project"
				accessibilityState={{ expanded: mounted }}
			>
				{all ? (
					<Feather name="layers" size={16} color={C.ink} />
				) : active ? (
					<ProjectMark owner={active.githubOwner} size={18} />
				) : null}
				<Text style={styles.name} numberOfLines={1}>
					{label}
				</Text>
				<Feather name="chevron-down" size={16} color={C.muted} />
			</Pressable>
			<Modal transparent visible={mounted} animationType="none" onRequestClose={() => close()}>
				<View style={styles.sheetRoot}>
					<Animated.View style={[styles.sheetBackdrop, { opacity: fade }]}>
						<Pressable
							style={StyleSheet.absoluteFill}
							onPress={() => close()}
							accessibilityRole="button"
							accessibilityLabel="Close projects"
						/>
					</Animated.View>
					<Animated.View
						accessibilityViewIsModal
						onAccessibilityEscape={() => close()}
						style={[styles.sheetContainer, { transform: [{ translateY: slide }] }]}
					>
						<View style={styles.sheetHeader}>
							<Pressable
								style={styles.sheetCircleBtn}
								onPress={() => close()}
								hitSlop={8}
								accessibilityRole="button"
								accessibilityLabel="Close"
							>
								<Feather name="x" size={18} color={C.ink} />
							</Pressable>
							<Text style={styles.sheetHeaderTitle}>Select project</Text>
							<View style={styles.sheetHeaderSpacer} />
						</View>
						<ScrollView
							bounces={false}
							showsVerticalScrollIndicator={false}
							contentContainerStyle={styles.sheetBody}
						>
							<View style={styles.sheetCard}>
								{projects.map((p, idx) => {
									const selected = !all && p.key === selectedKey;
									return (
										<View key={p.key}>
											{idx > 0 && <View style={styles.sheetDivider} />}
											<Pressable
												style={styles.sheetRow}
												onPress={() => close(() => onSelect(p.key))}
												accessibilityRole="radio"
												accessibilityLabel={[p.name, p.on].filter(Boolean).join(", ")}
												accessibilityState={{ selected }}
											>
												<ProjectMark owner={p.githubOwner} size={22} />
												<View style={styles.sheetRowText}>
													<Text style={styles.sheetRowTitle} numberOfLines={1}>
														{p.name}
													</Text>
													{p.on ? (
														<Text style={styles.sheetRowSub} numberOfLines={1}>
															{p.on}
														</Text>
													) : null}
												</View>
												{selected ? <Feather name="check" size={18} color={C.ink} /> : null}
											</Pressable>
										</View>
									);
								})}
								{onSelectAll && (
									<View>
										{projects.length > 0 && <View style={styles.sheetDivider} />}
										<Pressable
											style={styles.sheetRow}
											onPress={() => close(onSelectAll)}
											accessibilityRole="radio"
											accessibilityLabel="All projects"
											accessibilityState={{ selected: all }}
										>
											<View style={styles.allIcon}>
												<Feather name="layers" size={16} color={C.ink} />
											</View>
											<View style={styles.sheetRowText}>
												<Text style={styles.sheetRowTitle} numberOfLines={1}>
													All projects
												</Text>
												<Text style={styles.sheetRowSub} numberOfLines={1}>
													{projects.length === 1 ? "1 project" : `${projects.length} projects`}
												</Text>
											</View>
											{all ? <Feather name="check" size={18} color={C.ink} /> : null}
										</Pressable>
									</View>
								)}
							</View>
							<Pressable
								style={[styles.sheetCard, styles.sheetAddRow]}
								onPress={() => close(onAdd)}
								accessibilityRole="button"
							>
								<Feather name="folder-plus" size={18} color={C.ink} />
								<Text style={[styles.sheetRowTitle, styles.sheetAddText]}>Add project…</Text>
								<Feather name="chevron-right" size={17} color={C.faint} />
							</Pressable>
						</ScrollView>
						<View style={styles.sheetGrabber} />
					</Animated.View>
				</View>
			</Modal>
		</>
	);
}

const styles = StyleSheet.create({
	row: {
		minHeight: 44,
		flexDirection: "row",
		alignItems: "center",
		gap: 7,
		paddingHorizontal: 14,
		borderRadius: 8,
	},
	centeredRow: {
		alignSelf: "center",
		justifyContent: "center",
		maxWidth: 240,
	},
	pressed: { backgroundColor: C.sunken },
	name: { flexShrink: 1, color: C.ink, fontSize: 15, fontWeight: "700" },
	ateamMark: { overflow: "hidden", borderWidth: StyleSheet.hairlineWidth, borderColor: C.line },
	// Floating iOS 26 top sheet (drops down from the top header)
	sheetRoot: {
		flex: 1,
		justifyContent: "flex-start",
		paddingTop: STATUS_BAR - 4,
		paddingHorizontal: 8,
	},
	sheetBackdrop: {
		...StyleSheet.absoluteFillObject,
		backgroundColor: "rgba(0,0,0,0.48)",
	},
	sheetContainer: {
		width: "100%",
		maxWidth: CONTENT_MAX,
		alignSelf: "center",
		maxHeight: "78%",
		backgroundColor: C.surface,
		borderRadius: 34,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		paddingTop: 16,
		paddingHorizontal: 16,
		paddingBottom: 10,
		shadowColor: "#000",
		shadowOpacity: 0.55,
		shadowRadius: 24,
		shadowOffset: { width: 0, height: 10 },
	},
	sheetGrabber: {
		width: 36,
		height: 4,
		borderRadius: 2,
		backgroundColor: C.line,
		alignSelf: "center",
		marginTop: 12,
	},
	sheetHeader: {
		flexDirection: "row",
		alignItems: "center",
		marginBottom: 16,
	},
	sheetCircleBtn: {
		width: 36,
		height: 36,
		borderRadius: 18,
		backgroundColor: C.sunken,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		alignItems: "center",
		justifyContent: "center",
	},
	sheetHeaderTitle: {
		flex: 1,
		textAlign: "center",
		color: C.ink,
		fontSize: 17,
		fontWeight: "700",
	},
	sheetHeaderSpacer: { width: 36 },
	sheetBody: { gap: 12 },
	sheetCard: {
		backgroundColor: C.sunken,
		borderRadius: 22,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		overflow: "hidden",
	},
	sheetRow: {
		flexDirection: "row",
		alignItems: "center",
		gap: 12,
		paddingHorizontal: 16,
		paddingVertical: 14,
		minHeight: 54,
	},
	sheetRowText: { flex: 1, minWidth: 0, gap: 2 },
	sheetRowTitle: { color: C.ink, fontSize: 16, fontWeight: "500" },
	sheetRowSub: { color: C.muted, fontSize: 13 },
	sheetDivider: {
		height: StyleSheet.hairlineWidth,
		backgroundColor: C.line,
		marginHorizontal: 16,
	},
	sheetAddRow: {
		flexDirection: "row",
		alignItems: "center",
		gap: 12,
		paddingHorizontal: 16,
		minHeight: 54,
	},
	sheetAddText: { flex: 1 },
	allIcon: { width: 22, height: 22, alignItems: "center", justifyContent: "center" },
});
