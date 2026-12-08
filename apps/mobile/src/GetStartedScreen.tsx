// The chooser for adding a box, shown as Get started when a phone has no box yet and
// as Add a box when tapping + from Boxes: three clear doors (already in Ateam for Mac,
// create a new box, or connect an existing box outside Ateam for Mac), plus Demo on
// first run. Only pairing from Mac needs Tailscale on this phone, so that's the door
// that says whether it's on.
import Feather from "@expo/vector-icons/Feather";
import type { ReactNode } from "react";
import { Pressable, ScrollView, StatusBar, StyleSheet, Text, View } from "react-native";

import { shareMacApp } from "./mac-app";
import { PastePairButton } from "./PairSheet";
import { ScanQrIcon } from "./ScanQrIcon";
import { openTailscale, useTailnet } from "./tailnet";
import { C, CONTENT_MAX } from "./theme";

function Door({
	icon,
	title,
	body,
	action,
	onPress,
	link,
	note,
}: {
	icon: ReactNode;
	title: string;
	body: string;
	action: string;
	onPress: () => void;
	/** A page to read about it, beside the action. */
	link?: { label: string; onPress: () => void };
	/** What this way in needs on the phone, under its body. */
	note?: ReactNode;
}) {
	return (
		<Pressable
			style={({ pressed }) => [styles.door, pressed && styles.pressed]}
			onPress={onPress}
			accessibilityRole="button"
			accessibilityLabel={`${title}. ${body}`}
		>
			<View style={styles.doorHead}>
				{icon}
				<Text style={styles.doorTitle}>{title}</Text>
			</View>
			<Text style={styles.doorBody}>{body}</Text>
			{note}
			<View style={styles.doorFoot}>
				{link ? (
					<Pressable onPress={link.onPress} hitSlop={8} accessibilityRole="link">
						<Text style={styles.link}>{link.label}</Text>
					</Pressable>
				) : null}
				<View style={styles.doorAction}>
					<Text style={styles.doorActionText}>{action}</Text>
					<Feather name="chevron-right" size={15} color={C.ink} />
				</View>
			</View>
		</Pressable>
	);
}

/** The two other ways in, a row each: the same card, at half the height. */
function SmallDoor({
	icon,
	title,
	body,
	onPress,
}: {
	icon: ReactNode;
	title: string;
	body: string;
	onPress: () => void;
}) {
	return (
		<Pressable
			style={({ pressed }) => [styles.small, pressed && styles.pressed]}
			onPress={onPress}
			accessibilityRole="button"
			accessibilityLabel={`${title}. ${body}`}
		>
			{icon}
			<View style={styles.smallText}>
				<Text style={styles.smallTitle}>{title}</Text>
				<Text style={styles.smallBody} numberOfLines={1}>
					{body}
				</Text>
			</View>
			<Feather name="chevron-right" size={16} color={C.muted} />
		</Pressable>
	);
}

/** Whether this phone is on Tailscale, which the Mac's boxes are reached over, and
 *  the way to turn it on where it isn't. A build that can't tell says it's needed. */
function TailscaleNote() {
	const up = useTailnet();
	if (up) {
		return (
			<View style={styles.tsRow}>
				<Feather name="check" size={14} color={C.green} />
				<Text style={styles.note}>This phone is on Tailscale.</Text>
			</View>
		);
	}
	return (
		<View style={styles.tsRow}>
			<View style={[styles.tsDot, up === false && { backgroundColor: C.amber }]} />
			<Text style={styles.note}>
				{up === false ? "Tailscale is off on this phone." : "Needs Tailscale on this phone."}
			</Text>
			<Pressable onPress={openTailscale} hitSlop={8} accessibilityRole="link">
				<Text style={styles.link}>{up === false ? "Turn on" : "Get Tailscale"}</Text>
			</Pressable>
		</View>
	);
}

export function GetStartedScreen({
	leading,
	title = "Get started",
	intro = "Ateam Go runs your agents on a box: a Linux machine of your own, which this phone reaches over Tailscale or SSH.",
	onScan,
	onPasteLink,
	onPasteError,
	onCreate,
	creating,
	onHaveBox,
	onDemo,
	error,
	scanner,
}: {
	leading: ReactNode;
	title?: string;
	intro?: string;
	onScan: () => void;
	onPasteLink: (url: string) => void;
	onPasteError: (msg: string) => void;
	onCreate: () => void;
	/** A box being created here, by name: the second door goes back to it. */
	creating: string | null;
	onHaveBox: () => void;
	/** Offered on first run (no boxes yet); omit when adding another box from Boxes. */
	onDemo?: (() => void) | null;
	error: string | null;
	scanner: ReactNode;
}) {
	return (
		<View style={styles.root}>
			<StatusBar barStyle="light-content" backgroundColor={C.bg} />
			<View style={styles.navBar}>
				{leading}
				<Text style={styles.navTitle}>{title}</Text>
			</View>
			<ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
				<View style={styles.column}>
					<Text style={styles.intro}>{intro}</Text>
					<View style={styles.door}>
						<View style={styles.doorHead}>
							<ScanQrIcon size={18} color={C.ink} />
							<Text style={styles.doorTitle}>Already in Ateam for Mac</Text>
						</View>
						<Text style={styles.doorBody}>
							Open Settings &gt; Boxes &gt; Pair a phone on your Mac, then scan the QR or paste the
							link.
						</Text>
						<TailscaleNote />
						<View style={styles.pairRow}>
							<Pressable
								style={({ pressed }) => [styles.scanBtn, pressed && styles.pressed]}
								onPress={onScan}
								accessibilityRole="button"
							>
								<ScanQrIcon size={16} color={C.ink} />
								<Text style={styles.scanBtnText}>Scan QR</Text>
							</Pressable>
							<PastePairButton onLink={onPasteLink} onInvalid={onPasteError} />
						</View>
						{onDemo ? (
							<Pressable onPress={shareMacApp} hitSlop={8} accessibilityRole="link">
								<Text style={styles.link}>Get Ateam for Mac</Text>
							</Pressable>
						) : null}
					</View>
					<Door
						icon={<Feather name="server" size={17} color={C.ink} />}
						title="Create a new box"
						body={
							creating
								? `${creating} is being set up on Hetzner.`
								: "Create one on Hetzner from this phone, or follow setup for boxd, Sprites, exe.dev, or another server."
						}
						action={creating ? "See how it's going" : "Choose a provider"}
						onPress={onCreate}
					/>
					{error ? (
						<View style={styles.errorBox}>
							<Text style={styles.errorText}>{error}</Text>
						</View>
					) : null}

					<SmallDoor
						icon={<Feather name="link-2" size={17} color={C.ink} />}
						title="Connect an existing box"
						body="Already running outside Ateam for Mac (Tailscale or SSH)"
						onPress={onHaveBox}
					/>
					{onDemo ? (
						<SmallDoor
							icon={<Feather name="play-circle" size={17} color={C.ink} />}
							title="Try the demo"
							body="Look around first, no box needed"
							onPress={onDemo}
						/>
					) : null}
				</View>
			</ScrollView>
			{scanner}
		</View>
	);
}

const styles = StyleSheet.create({
	root: { flex: 1, backgroundColor: C.bg, paddingTop: 60 },
	navBar: {
		flexDirection: "row",
		alignItems: "center",
		gap: 10,
		paddingHorizontal: 18,
		paddingBottom: 14,
		borderBottomWidth: 1,
		borderBottomColor: C.line,
	},
	navTitle: { color: C.ink, fontSize: 17, fontWeight: "700", letterSpacing: -0.2 },
	content: { padding: 16, paddingTop: 20, paddingBottom: 40 },
	column: { width: "100%", maxWidth: CONTENT_MAX, alignSelf: "center", gap: 12 },
	intro: { color: C.muted, fontSize: 14, lineHeight: 20 },
	door: {
		gap: 8,
		padding: 16,
		borderRadius: 12,
		borderWidth: 1,
		borderColor: C.line,
		backgroundColor: C.surface,
	},
	pressed: { opacity: 0.7 },
	doorHead: { flexDirection: "row", alignItems: "center", gap: 10 },
	doorTitle: { color: C.ink, fontSize: 16, fontWeight: "700" },
	doorBody: { color: C.muted, fontSize: 13, lineHeight: 19 },
	doorFoot: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
	doorAction: { flexDirection: "row", alignItems: "center", gap: 2, marginLeft: "auto" },
	doorActionText: { color: C.ink, fontSize: 14, fontWeight: "600" },
	tsRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 },
	pairRow: { flexDirection: "row", alignItems: "center", gap: 10, marginTop: 4 },
	scanBtn: {
		flexDirection: "row",
		alignItems: "center",
		gap: 8,
		height: 44,
		paddingHorizontal: 16,
		borderRadius: 22,
		backgroundColor: C.sunken,
		borderWidth: 1,
		borderColor: C.line,
	},
	scanBtnText: { color: C.ink, fontSize: 14, fontWeight: "600" },
	tsDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: C.faint },
	note: { color: C.faint, fontSize: 12, lineHeight: 17 },
	link: { color: C.ink, fontSize: 13, fontWeight: "600", textDecorationLine: "underline" },
	errorBox: {
		padding: 12,
		borderRadius: 10,
		borderWidth: 1,
		borderColor: C.red,
		backgroundColor: "rgba(248,113,113,0.08)",
	},
	errorText: { color: C.red, fontSize: 13, lineHeight: 18 },
	small: {
		flexDirection: "row",
		alignItems: "center",
		gap: 12,
		paddingHorizontal: 16,
		paddingVertical: 12,
		borderRadius: 12,
		borderWidth: 1,
		borderColor: C.line,
		backgroundColor: C.surface,
	},
	smallText: { flex: 1, gap: 2 },
	smallTitle: { color: C.ink, fontSize: 15, fontWeight: "600" },
	smallBody: { color: C.muted, fontSize: 12 },
});
