import {
	type AccountsSnapshotDTO,
	accountsForAgent,
	agentDisplayName,
	clampQuotaPercent,
	defaultAccountForAgent,
	formatQuotaPercent,
	formatResetCountdown,
	formatUpdatedAge,
	headlineQuotaWindow,
	isManagedAccountAgent,
	type ManagedAccountAgentId,
	QUOTA_AGENTS,
	type QuotaPercentMode,
	type QuotaWindowDTO,
	quotaForAccount,
	quotaSeverity,
	SYSTEM_DEFAULT_ACCOUNT_ID,
	windowElapsedFraction,
} from "@ateam/protocol";
import Feather from "@expo/vector-icons/Feather";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
	ActivityIndicator,
	Modal,
	Pressable,
	ScrollView,
	StyleSheet,
	Text,
	View,
} from "react-native";
import Svg, { Circle } from "react-native-svg";
import { AgentIcon } from "./AgentIcon";
import { C, CONTENT_MAX } from "./theme";

export function severityColor(usedPercent: number): string {
	switch (quotaSeverity(usedPercent)) {
		case "danger":
			return C.red;
		case "warn":
			return C.amber;
		default:
			return C.green;
	}
}

/** Circular quota ring filling clockwise from 12 o'clock, optionally wrapping an agent glyph. */
export function MobileQuotaRing({
	usedPercent,
	size = 22,
	strokeWidth = 2.2,
	children,
}: {
	usedPercent: number | null;
	size?: number;
	strokeWidth?: number;
	children?: ReactNode;
}) {
	const r = (size - strokeWidth) / 2;
	const c = 2 * Math.PI * r;
	const pct = usedPercent == null ? 0 : clampQuotaPercent(usedPercent);
	const dashOffset = c * (1 - pct / 100);
	const center = size / 2;

	return (
		<View style={[styles.ringWrap, { width: size, height: size }]}>
			<Svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
				<Circle
					cx={center}
					cy={center}
					r={r}
					fill="none"
					stroke={C.line}
					strokeWidth={strokeWidth}
				/>
				{usedPercent != null && pct > 0 && (
					<Circle
						cx={center}
						cy={center}
						r={r}
						fill="none"
						stroke={severityColor(usedPercent)}
						strokeWidth={strokeWidth}
						strokeLinecap="round"
						strokeDasharray={`${c} ${c}`}
						strokeDashoffset={dashOffset}
						rotation={-90}
						originX={center}
						originY={center}
					/>
				)}
			</Svg>
			{children ? <View style={styles.ringInner}>{children}</View> : null}
		</View>
	);
}

/** Horizontal quota bar with vertical elapsed-time pace tick and reset countdown. */
export function MobileQuotaWindowBar({
	window: w,
	percentMode = "used",
	showGroup = false,
	now,
}: {
	window: QuotaWindowDTO;
	percentMode?: QuotaPercentMode;
	showGroup?: boolean;
	now: number;
}) {
	const expired = !w.disabled && w.resetsAt != null && w.resetsAt <= now;
	const muted = Boolean(w.disabled || expired);
	const pct = muted ? 0 : clampQuotaPercent(w.usedPercent);
	const color = severityColor(w.usedPercent);
	const elapsed = muted ? null : windowElapsedFraction(w, now);
	const countdown = formatResetCountdown(w.resetsAt, now);
	const valueText = w.disabled
		? "Disabled"
		: expired
			? "Reset"
			: `${formatQuotaPercent(w.usedPercent, percentMode)} ${percentMode === "used" ? "used" : "left"}`;

	return (
		<View style={[styles.win, muted && styles.winDisabled]}>
			<View style={styles.winHead}>
				<View style={styles.winLabelWrap}>
					<Text style={styles.winLabel} numberOfLines={1}>
						{w.label}
					</Text>
					{showGroup && w.group ? (
						<Text style={styles.winGroup} numberOfLines={1}>
							{w.group}
						</Text>
					) : null}
				</View>
				<Text style={[styles.winVal, !muted && quotaSeverity(w.usedPercent) !== "ok" && { color }]}>
					{valueText}
				</Text>
			</View>
			<View style={styles.track}>
				<View style={[styles.fill, { width: `${pct}%`, backgroundColor: color }]} />
				{elapsed !== null && (
					<View style={[styles.paceTick, { left: `${Math.round(elapsed * 1000) / 10}%` }]} />
				)}
			</View>
			<View style={styles.winMeta}>
				<Text style={styles.winMetaText}>
					{expired
						? "Window reset (refresh for latest)"
						: countdown
							? `Resets in ${countdown}`
							: w.disabled
								? "Temporarily unavailable"
								: ""}
				</Text>
				{w.spendUsedUsd != null ? (
					<Text style={styles.winMetaText}>
						${w.spendUsedUsd.toFixed(2)}
						{w.spendLimitUsd != null ? ` / $${w.spendLimitUsd.toFixed(2)}` : ""}
					</Text>
				) : null}
			</View>
		</View>
	);
}

/**
 * Compact header ring strip for Ateam Go's top bar. Shows one circular ring per
 * active coding agent on the active box; tapping opens the AgentQuotaSheet.
 */
export function HeaderQuotaRings({
	snapshot,
	availableAgents,
	onPress,
}: {
	snapshot?: AccountsSnapshotDTO | null;
	availableAgents?: string[];
	onPress: () => void;
}) {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		const id = setInterval(() => setNow(Date.now()), 60_000);
		return () => clearInterval(id);
	}, []);
	const items = useMemo(() => {
		const avail = availableAgents ?? [];
		return QUOTA_AGENTS.filter((agentId) => {
			if (avail.includes(agentId)) return true;
			if (accountsForAgent(snapshot, agentId).length > 0) return true;
			if (snapshot?.quotas.some((q) => q.agentId === agentId)) return true;
			return false;
		}).map((agentId) => {
			const acct = isManagedAccountAgent(agentId)
				? defaultAccountForAgent(snapshot, agentId)
				: undefined;
			const quota = quotaForAccount(snapshot, agentId, acct?.id ?? SYSTEM_DEFAULT_ACCOUNT_ID);
			const headline = headlineQuotaWindow(quota, now);
			return { agentId, headline };
		});
	}, [availableAgents, snapshot, now]);

	if (items.length === 0) return null;

	return (
		<Pressable
			style={({ pressed }) => [styles.headerStrip, pressed && styles.headerStripPressed]}
			onPress={onPress}
			hitSlop={8}
			accessibilityRole="button"
			accessibilityLabel="Coding agent quotas"
		>
			{items.map(({ agentId, headline }) => (
				<MobileQuotaRing
					key={agentId}
					usedPercent={headline?.usedPercent ?? null}
					size={22}
					strokeWidth={2.2}
				>
					<AgentIcon agentId={agentId} size={10} />
				</MobileQuotaRing>
			))}
		</Pressable>
	);
}

export interface MobileQuotaBoxOption {
	key: string;
	label: string;
	snapshot?: AccountsSnapshotDTO;
	availableAgents?: string[];
}

/** Bottom sheet displaying live quotas across agents on connected v51+ boxes. */
export function AgentQuotaSheet({
	visible,
	boxes,
	initialBoxKey,
	refreshing,
	onRefresh,
	onSetDefault,
	onManageAccounts,
	onClose,
}: {
	visible: boolean;
	boxes: MobileQuotaBoxOption[];
	initialBoxKey: string | null;
	refreshing: boolean;
	onRefresh: (boxKey: string) => Promise<void>;
	onSetDefault: (
		boxKey: string,
		agentId: ManagedAccountAgentId,
		accountId: string,
	) => Promise<void>;
	onManageAccounts: (boxKey: string) => void;
	onClose: () => void;
}) {
	const [selectedKey, setSelectedKey] = useState<string | null>(initialBoxKey);
	const [percentMode, setPercentMode] = useState<QuotaPercentMode>("used");
	const [pickedAccountByAgent, setPickedAccountByAgent] = useState<Record<string, string>>({});
	const [now, setNow] = useState(Date.now);
	const wasVisibleRef = useRef(false);

	// Keep countdowns, "Updated Xm ago", and expired states fresh while the sheet is open.
	useEffect(() => {
		if (!visible) return;
		setNow(Date.now());
		const id = setInterval(() => setNow(Date.now()), 30_000);
		return () => clearInterval(id);
	}, [visible]);

	// Initialize selectedKey only when opening so parent re-renders (e.g. refresh
	// spinner or live quota updates) do not snap the user back to initialBoxKey.
	useEffect(() => {
		const justOpened = visible && !wasVisibleRef.current;
		wasVisibleRef.current = visible;
		if (!visible) return;
		if (justOpened) {
			const fallback =
				initialBoxKey && boxes.some((b) => b.key === initialBoxKey)
					? initialBoxKey
					: (boxes[0]?.key ?? null);
			setSelectedKey(fallback);
			return;
		}
		if (!selectedKey || !boxes.some((b) => b.key === selectedKey)) {
			setSelectedKey(boxes[0]?.key ?? null);
		}
	}, [visible, initialBoxKey, boxes, selectedKey]);

	const activeBox = boxes.find((b) => b.key === selectedKey) ?? boxes[0] ?? null;
	const snapshot = activeBox?.snapshot;
	const avail = activeBox?.availableAgents ?? [];

	const visibleAgents = useMemo(() => {
		const listed = QUOTA_AGENTS.filter((agentId) => {
			if (avail.includes(agentId)) return true;
			if (accountsForAgent(snapshot, agentId).length > 0) return true;
			if (snapshot?.quotas.some((q) => q.agentId === agentId)) return true;
			return false;
		});
		return listed.length > 0 ? listed : [...QUOTA_AGENTS];
	}, [avail, snapshot]);

	const latestUpdatedAt = useMemo(() => {
		if (!snapshot?.quotas.length) return null;
		let latest = 0;
		for (const q of snapshot.quotas) {
			if (q.updatedAt > latest) latest = q.updatedAt;
		}
		return latest > 0 ? latest : null;
	}, [snapshot]);

	if (!visible) return null;

	return (
		<Modal visible transparent animationType="slide" onRequestClose={onClose}>
			<View style={styles.sheetBackdrop}>
				<Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
				<View style={styles.sheet}>
					<View style={styles.sheetHead}>
						<View style={styles.sheetTitleCol}>
							<Text style={styles.sheetTitle}>Agent Quota</Text>
							<Text style={styles.sheetSub}>
								{activeBox ? activeBox.label : "No connected box"}
								{latestUpdatedAt ? ` · Updated ${formatUpdatedAge(latestUpdatedAt, now)}` : ""}
							</Text>
						</View>
						<View style={styles.sheetHeadBtns}>
							{activeBox && (
								<Pressable
									style={styles.iconBtn}
									disabled={refreshing}
									onPress={() => void onRefresh(activeBox.key)}
									accessibilityRole="button"
									accessibilityLabel="Refresh quotas"
								>
									{refreshing ? (
										<ActivityIndicator size="small" color={C.ink} />
									) : (
										<Feather name="refresh-cw" size={16} color={C.ink} />
									)}
								</Pressable>
							)}
							<Pressable
								style={styles.iconBtn}
								onPress={onClose}
								accessibilityRole="button"
								accessibilityLabel="Close quota sheet"
							>
								<Feather name="x" size={18} color={C.muted} />
							</Pressable>
						</View>
					</View>

					{boxes.length > 1 && (
						<ScrollView
							horizontal
							showsHorizontalScrollIndicator={false}
							contentContainerStyle={styles.boxPills}
						>
							{boxes.map((b) => (
								<Pressable
									key={b.key}
									style={[styles.pill, b.key === activeBox?.key && styles.pillActive]}
									onPress={() => setSelectedKey(b.key)}
								>
									<Text
										style={[styles.pillText, b.key === activeBox?.key && styles.pillTextActive]}
									>
										{b.label}
									</Text>
								</Pressable>
							))}
						</ScrollView>
					)}

					<View style={styles.modeRow}>
						<Pressable
							style={[styles.segBtn, percentMode === "used" && styles.segBtnActive]}
							onPress={() => setPercentMode("used")}
						>
							<Text style={[styles.segText, percentMode === "used" && styles.segTextActive]}>
								% used
							</Text>
						</Pressable>
						<Pressable
							style={[styles.segBtn, percentMode === "remaining" && styles.segBtnActive]}
							onPress={() => setPercentMode("remaining")}
						>
							<Text style={[styles.segText, percentMode === "remaining" && styles.segTextActive]}>
								% left
							</Text>
						</Pressable>
					</View>

					<ScrollView contentContainerStyle={styles.sheetBody}>
						{visibleAgents.map((agentId) => {
							const managed = isManagedAccountAgent(agentId);
							const accounts = managed ? accountsForAgent(snapshot, agentId) : [];
							const defaultAcct = managed ? defaultAccountForAgent(snapshot, agentId) : undefined;
							const pickedId = pickedAccountByAgent[agentId];
							const activeAcct = managed
								? (accounts.find((a) => a.id === pickedId) ?? defaultAcct)
								: undefined;
							const acctId = activeAcct?.id ?? SYSTEM_DEFAULT_ACCOUNT_ID;
							const quota = quotaForAccount(snapshot, agentId, acctId);
							const windows = quota?.windows ?? [];
							const groups = new Set(windows.map((w) => w.group).filter(Boolean));

							return (
								<View key={agentId} style={styles.agentCard}>
									<View style={styles.agentHead}>
										<View style={styles.agentIdRow}>
											<AgentIcon agentId={agentId} size={15} />
											<Text style={styles.agentName}>{agentDisplayName(agentId)}</Text>
											{activeAcct?.plan ? (
												<View style={styles.badge}>
													<Text style={styles.badgeText}>{activeAcct.plan}</Text>
												</View>
											) : null}
										</View>
										{activeAcct?.email ? (
											<Text style={styles.agentEmail} numberOfLines={1}>
												{activeAcct.email}
											</Text>
										) : null}
									</View>

									{managed && accounts.length >= 2 && activeAcct && activeBox && (
										<View style={styles.acctBar}>
											<ScrollView
												horizontal
												showsHorizontalScrollIndicator={false}
												contentContainerStyle={styles.acctPills}
											>
												{accounts.map((a) => (
													<Pressable
														key={a.id}
														style={[
															styles.acctPill,
															a.id === activeAcct.id && styles.acctPillActive,
														]}
														onPress={() =>
															setPickedAccountByAgent((prev) => ({ ...prev, [agentId]: a.id }))
														}
													>
														<Text
															style={[
																styles.acctPillText,
																a.id === activeAcct.id && styles.acctPillTextActive,
															]}
														>
															{a.label}
															{a.isDefault ? " ★" : ""}
														</Text>
													</Pressable>
												))}
											</ScrollView>
											{!activeAcct.isDefault && (
												<Pressable
													style={styles.defaultBtn}
													onPress={() => void onSetDefault(activeBox.key, agentId, activeAcct.id)}
												>
													<Text style={styles.defaultBtnText}>Set default</Text>
												</Pressable>
											)}
										</View>
									)}

									{windows.length > 0 ? (
										<View style={styles.winList}>
											{windows.map((w) => (
												<MobileQuotaWindowBar
													key={w.id}
													window={w}
													percentMode={percentMode}
													showGroup={groups.size > 1}
													now={now}
												/>
											))}
										</View>
									) : quota?.error ? (
										<Text style={styles.warnNote}>{quota.error}</Text>
									) : activeAcct?.authChecked && !activeAcct.loggedIn ? (
										<Text style={styles.note}>Not signed in on this box.</Text>
									) : agentId === "claude" ? (
										<Text style={styles.note}>Waiting for a Claude turn to report live quota.</Text>
									) : (
										<Text style={styles.note}>No quota reading yet. Tap refresh to check.</Text>
									)}
								</View>
							);
						})}
					</ScrollView>

					{activeBox && (
						<View style={styles.sheetFoot}>
							<Pressable
								style={styles.manageBtn}
								onPress={() => {
									onClose();
									onManageAccounts(activeBox.key);
								}}
							>
								<Feather name="sliders" size={14} color={C.ink} />
								<Text style={styles.manageBtnText}>Manage accounts</Text>
							</Pressable>
						</View>
					)}
				</View>
			</View>
		</Modal>
	);
}

const styles = StyleSheet.create({
	ringWrap: { alignItems: "center", justifyContent: "center" },
	ringInner: {
		...StyleSheet.absoluteFillObject,
		alignItems: "center",
		justifyContent: "center",
	},
	headerStrip: {
		flexDirection: "row",
		alignItems: "center",
		gap: 5,
		paddingHorizontal: 6,
		paddingVertical: 4,
		borderRadius: 999,
	},
	headerStripPressed: { backgroundColor: C.sunken },
	sheetBackdrop: {
		flex: 1,
		backgroundColor: "rgba(0,0,0,0.55)",
		justifyContent: "flex-end",
		alignItems: "center",
	},
	sheet: {
		width: "100%",
		maxWidth: CONTENT_MAX,
		maxHeight: "82%",
		backgroundColor: C.surface,
		borderTopLeftRadius: 18,
		borderTopRightRadius: 18,
		borderWidth: 1,
		borderBottomWidth: 0,
		borderColor: C.line,
		paddingBottom: 24,
	},
	sheetHead: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
		paddingHorizontal: 18,
		paddingTop: 16,
		paddingBottom: 10,
	},
	sheetTitleCol: { flex: 1, gap: 2 },
	sheetTitle: { color: C.ink, fontSize: 16, fontWeight: "700" },
	sheetSub: { color: C.muted, fontSize: 12 },
	sheetHeadBtns: { flexDirection: "row", alignItems: "center", gap: 6 },
	iconBtn: {
		width: 34,
		height: 34,
		borderRadius: 8,
		alignItems: "center",
		justifyContent: "center",
	},
	boxPills: { paddingHorizontal: 18, paddingBottom: 10, gap: 8 },
	pill: {
		paddingHorizontal: 10,
		paddingVertical: 5,
		borderRadius: 999,
		backgroundColor: C.sunken,
		borderWidth: 1,
		borderColor: C.line,
	},
	pillActive: { borderColor: C.ink, backgroundColor: C.bg },
	pillText: { color: C.muted, fontSize: 12, fontWeight: "500" },
	pillTextActive: { color: C.ink },
	modeRow: {
		flexDirection: "row",
		marginHorizontal: 18,
		marginBottom: 12,
		padding: 3,
		borderRadius: 8,
		backgroundColor: C.sunken,
	},
	segBtn: {
		flex: 1,
		height: 28,
		borderRadius: 6,
		alignItems: "center",
		justifyContent: "center",
	},
	segBtnActive: { backgroundColor: C.surface },
	segText: { color: C.muted, fontSize: 12, fontWeight: "600" },
	segTextActive: { color: C.ink },
	sheetBody: { paddingHorizontal: 18, paddingBottom: 14, gap: 12 },
	agentCard: {
		backgroundColor: C.bg,
		borderWidth: 1,
		borderColor: C.line,
		borderRadius: 12,
		padding: 12,
		gap: 10,
	},
	agentHead: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
		gap: 8,
	},
	agentIdRow: { flexDirection: "row", alignItems: "center", gap: 7 },
	agentName: { color: C.ink, fontSize: 14, fontWeight: "600" },
	badge: {
		backgroundColor: C.sunken,
		borderRadius: 4,
		paddingHorizontal: 6,
		paddingVertical: 2,
	},
	badgeText: { color: C.muted, fontSize: 10, fontWeight: "600", textTransform: "capitalize" },
	agentEmail: { color: C.muted, fontSize: 11, flexShrink: 1 },
	acctBar: { flexDirection: "row", alignItems: "center", gap: 8 },
	acctPills: { gap: 6 },
	acctPill: {
		paddingHorizontal: 9,
		paddingVertical: 4,
		borderRadius: 6,
		backgroundColor: C.sunken,
		borderWidth: 1,
		borderColor: C.line,
	},
	acctPillActive: { borderColor: C.ink },
	acctPillText: { color: C.muted, fontSize: 11, fontWeight: "500" },
	acctPillTextActive: { color: C.ink },
	defaultBtn: {
		paddingHorizontal: 8,
		paddingVertical: 4,
		borderRadius: 6,
		borderWidth: 1,
		borderColor: C.line,
	},
	defaultBtnText: { color: C.ink, fontSize: 11, fontWeight: "600" },
	winList: { gap: 10 },
	win: { gap: 4 },
	winDisabled: { opacity: 0.55 },
	winHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
	winLabelWrap: { flexDirection: "row", alignItems: "center", gap: 6, flex: 1 },
	winLabel: { color: C.ink, fontSize: 12, fontWeight: "500" },
	winGroup: { color: C.faint, fontSize: 10 },
	winVal: { color: C.ink, fontSize: 12, fontWeight: "600", fontVariant: ["tabular-nums"] },
	track: {
		height: 6,
		borderRadius: 999,
		backgroundColor: C.sunken,
		position: "relative",
	},
	fill: { height: "100%", borderRadius: 999 },
	paceTick: {
		position: "absolute",
		top: -2,
		bottom: -2,
		width: 2,
		marginLeft: -1,
		borderRadius: 1,
		backgroundColor: C.ink,
		opacity: 0.55,
	},
	winMeta: { flexDirection: "row", justifyContent: "space-between" },
	winMetaText: { color: C.muted, fontSize: 11 },
	note: { color: C.muted, fontSize: 12, lineHeight: 17 },
	warnNote: { color: C.amber, fontSize: 12, lineHeight: 17 },
	sheetFoot: {
		borderTopWidth: 1,
		borderColor: C.line,
		paddingHorizontal: 18,
		paddingTop: 12,
		alignItems: "flex-end",
	},
	manageBtn: {
		flexDirection: "row",
		alignItems: "center",
		gap: 7,
		paddingHorizontal: 12,
		paddingVertical: 8,
		borderRadius: 8,
		backgroundColor: C.sunken,
		borderWidth: 1,
		borderColor: C.line,
	},
	manageBtnText: { color: C.ink, fontSize: 13, fontWeight: "600" },
});
