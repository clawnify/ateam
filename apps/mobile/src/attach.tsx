// Files attached from the phone (photos, or any file from Files) to a new
// task's agent or to a message for the box's Lead. They are picked first and
// held on the phone, then uploaded when the message goes, to where it goes: the
// task's box (util.writeImageBytes, any bytes, the path its agent reads) or the
// Lead's own folder (lead:attachBytes). So the board composer's Task/Lead switch
// can change after a file is picked.
import type { AteamApi, LeadClient, LeadEvent } from "@ateam/protocol";
import Feather from "@expo/vector-icons/Feather";
import * as DocumentPicker from "expo-document-picker";
import { File } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import { useEffect, useRef, useState } from "react";
import {
	ActionSheetIOS,
	Alert,
	Animated,
	Easing,
	Image,
	Keyboard,
	Modal,
	Platform,
	Pressable,
	ScrollView,
	type StyleProp,
	StyleSheet,
	Text,
	View,
	type ViewStyle,
} from "react-native";
import { attachmentName } from "./lead-attach";
import { C, CONTENT_MAX } from "./theme";

export interface PickedFile {
	name: string;
	base64: string;
	/** On this phone, for the preview. */
	uri: string;
	/** Shown as a thumbnail rather than a chip. */
	image: boolean;
}

/** A file over this is refused: the desktop's cap for a box (deliver-files.ts),
 *  since a big upload holds up everything else on the box's connection. */
export const MAX_ATTACH_BYTES = 10 * 1024 * 1024;
const MAX_LABEL = "10 MB";

/** Previews by the path a photo got on the box, for the Lead chat's bubbles of
 *  messages sent from this phone since it started. */
export const previews = new Map<string, string>();

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|heic|bmp|tiff?|avif)$/i;
const bytesOf = (base64: string) => Math.floor((base64.length * 3) / 4);

export interface Picked {
	files: PickedFile[];
	/** What was left out, and why, for the composer to say. */
	note: string | null;
}

const NOTHING: Picked = { files: [], note: null };

const tooBig = (names: string[]) =>
	names.length ? `Over ${MAX_LABEL}, left out: ${names.join(", ")}.` : null;

/** Take a photo with the camera. */
export async function pickCamera(): Promise<Picked> {
	const perm = await ImagePicker.requestCameraPermissionsAsync();
	if (!perm.granted) return { files: [], note: "Camera access is needed to take a photo." };
	const res = await ImagePicker.launchCameraAsync({
		mediaTypes: ["images"],
		base64: true,
		quality: 0.7,
		preferredAssetRepresentationMode:
			ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
	});
	if (res.canceled) return NOTHING;
	const files: PickedFile[] = [];
	const big: string[] = [];
	for (const a of res.assets) {
		if (!a.base64) continue;
		const name = attachmentName(a);
		if (bytesOf(a.base64) > MAX_ATTACH_BYTES) big.push(name);
		else files.push({ name, base64: a.base64, uri: a.uri, image: true });
	}
	return { files, note: tooBig(big) };
}

/** Up to five photos from the library. */
export async function pickPhotos(): Promise<Picked> {
	const res = await ImagePicker.launchImageLibraryAsync({
		mediaTypes: ["images"],
		base64: true,
		quality: 0.7,
		allowsMultipleSelection: true,
		selectionLimit: 5,
		// JPEG rather than HEIC: an agent can read a JPEG (lead-attach.ts).
		preferredAssetRepresentationMode:
			ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
	});
	if (res.canceled) return NOTHING;
	const files: PickedFile[] = [];
	const big: string[] = [];
	for (const a of res.assets) {
		if (!a.base64) continue;
		const name = attachmentName(a);
		if (bytesOf(a.base64) > MAX_ATTACH_BYTES) big.push(name);
		else files.push({ name, base64: a.base64, uri: a.uri, image: true });
	}
	return { files, note: tooBig(big) };
}

/** Any files, from Files (iCloud Drive, On My iPhone, other apps' providers). */
export async function pickFiles(): Promise<Picked> {
	const res = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
	if (res.canceled) return NOTHING;
	const files: PickedFile[] = [];
	const big: string[] = [];
	for (const a of res.assets) {
		// Checked before reading it in, when the picker knows the size.
		if ((a.size ?? 0) > MAX_ATTACH_BYTES) {
			big.push(a.name);
			continue;
		}
		const base64 = await new File(a.uri).base64();
		if (bytesOf(base64) > MAX_ATTACH_BYTES) big.push(a.name);
		else
			files.push({
				name: a.name,
				base64,
				uri: a.uri,
				image: Boolean(a.mimeType?.startsWith("image/")) || IMAGE_EXT.test(a.name),
			});
	}
	return { files, note: tooBig(big) };
}

type AttachSource = "camera" | "photos" | "files";
type SheetOpener = (resolve: (picked: Picked) => void) => void;
let sheetOpener: SheetOpener | null = null;

function runPicker(source: AttachSource): Promise<Picked> {
	const pick = source === "camera" ? pickCamera : source === "photos" ? pickPhotos : pickFiles;
	return pick().catch((e) => ({
		files: [],
		note: e instanceof Error ? e.message : String(e),
	}));
}

/** The paperclip / + button: opens the floating bottom sheet (Camera, Photos, Add files)
 *  when AttachmentSheetHost is mounted, falling back to ActionSheetIOS / Alert otherwise. */
export function chooseAttachments(): Promise<Picked> {
	if (sheetOpener) {
		const open = sheetOpener;
		return new Promise((resolve) => open(resolve));
	}
	return new Promise((resolve) => {
		const run = (source: AttachSource) => void runPicker(source).then(resolve);
		const options = ["Camera", "Photos", "Add files"];
		if (Platform.OS === "ios") {
			ActionSheetIOS.showActionSheetWithOptions(
				{ options: [...options, "Cancel"], cancelButtonIndex: 3 },
				(i) =>
					i === 0
						? run("camera")
						: i === 1
							? run("photos")
							: i === 2
								? run("files")
								: resolve(NOTHING),
			);
			return;
		}
		Alert.alert("Attach", undefined, [
			{ text: options[0], onPress: () => run("camera") },
			{ text: options[1], onPress: () => run("photos") },
			{ text: options[2], onPress: () => run("files") },
			{ text: "Cancel", style: "cancel", onPress: () => resolve(NOTHING) },
		]);
	});
}

const SHEET_SLIDE = 280;

/** Root host for the floating iOS 26 attachment bottom sheet (Camera, Photos, Add files).
 *  Waits for Modal onDismiss before invoking system pickers so iOS never hits a nested
 *  UIViewController presentation conflict. */
export function AttachmentSheetHost() {
	const [mounted, setMounted] = useState(false);
	const slide = useRef(new Animated.Value(SHEET_SLIDE)).current;
	const fade = useRef(new Animated.Value(0)).current;
	const closing = useRef(false);
	const pendingResolve = useRef<((picked: Picked) => void) | null>(null);
	const pendingSource = useRef<AttachSource | null>(null);
	const fallbackTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

	const flush = () => {
		if (fallbackTimer.current) {
			clearTimeout(fallbackTimer.current);
			fallbackTimer.current = null;
		}
		const resolve = pendingResolve.current;
		const source = pendingSource.current;
		pendingResolve.current = null;
		pendingSource.current = null;
		if (!resolve) return;
		if (!source) {
			resolve(NOTHING);
			return;
		}
		void runPicker(source).then(resolve);
	};

	useEffect(() => {
		sheetOpener = (resolve) => {
			if (pendingResolve.current) pendingResolve.current(NOTHING);
			pendingResolve.current = resolve;
			pendingSource.current = null;
			closing.current = false;
			Keyboard.dismiss();
			setMounted(true);
		};
		return () => {
			sheetOpener = null;
			if (fallbackTimer.current) clearTimeout(fallbackTimer.current);
		};
	}, []);

	useEffect(() => {
		if (!mounted) return;
		slide.setValue(SHEET_SLIDE);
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

	const dismiss = (source: AttachSource | null) => {
		if (closing.current) return;
		closing.current = true;
		pendingSource.current = source;
		Animated.parallel([
			Animated.timing(slide, {
				toValue: SHEET_SLIDE,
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
			// iOS fires Modal onDismiss once UIKit finishes tearing down the sheet;
			// fallback timer covers Android and any edge case where onDismiss doesn't fire.
			if (Platform.OS !== "ios") {
				flush();
			} else {
				fallbackTimer.current = setTimeout(flush, 400);
			}
		});
	};

	return (
		<Modal
			transparent
			visible={mounted}
			animationType="none"
			onRequestClose={() => dismiss(null)}
			onDismiss={flush}
		>
			<View style={styles.sheetRoot}>
				<Animated.View style={[styles.sheetBackdrop, { opacity: fade }]}>
					<Pressable
						style={StyleSheet.absoluteFill}
						onPress={() => dismiss(null)}
						accessibilityRole="button"
						accessibilityLabel="Close attachments"
					/>
				</Animated.View>
				<Animated.View
					accessibilityViewIsModal
					onAccessibilityEscape={() => dismiss(null)}
					style={[styles.sheet, { transform: [{ translateY: slide }] }]}
				>
					<View style={styles.grabber} />
					<View style={styles.tileRow}>
						<Pressable
							style={({ pressed }) => [styles.tile, pressed && styles.tilePressed]}
							onPress={() => dismiss("camera")}
							accessibilityRole="button"
							accessibilityLabel="Camera"
						>
							<Feather name="camera" size={22} color={C.ink} />
							<Text style={styles.tileLabel}>Camera</Text>
						</Pressable>
						<Pressable
							style={({ pressed }) => [styles.tile, pressed && styles.tilePressed]}
							onPress={() => dismiss("photos")}
							accessibilityRole="button"
							accessibilityLabel="Photos"
						>
							<Feather name="image" size={22} color={C.ink} />
							<Text style={styles.tileLabel}>Photos</Text>
						</Pressable>
					</View>
					<Pressable
						style={({ pressed }) => [styles.fileRow, pressed && styles.tilePressed]}
						onPress={() => dismiss("files")}
						accessibilityRole="button"
						accessibilityLabel="Add files"
					>
						<Feather name="file-plus" size={20} color={C.ink} />
						<View style={styles.fileText}>
							<Text style={styles.fileTitle}>Add files</Text>
							<Text style={styles.fileSub}>Browse Files, iCloud Drive, or downloads</Text>
						</View>
						<Feather name="chevron-right" size={16} color={C.muted} />
					</Pressable>
				</Animated.View>
			</View>
		</Modal>
	);
}

/** Into the Lead's folder on the box: the paths to send with the message. */
export async function filesToLead(lead: LeadClient, files: PickedFile[]): Promise<string[]> {
	const paths: string[] = [];
	for (const f of files) {
		const file = await lead.attachBytes(f.name, f.base64);
		if (f.image) previews.set(file.path, f.uri);
		paths.push(file.path);
	}
	return paths;
}

/** Backslash-escape shell-special chars so a typed attachment path survives the shell,
 *  matching desktop terminal file drop. */
export const escapeShellPath = (p: string): string =>
	p.replace(/([ '"\\!$&*()[\]{};<>?#~`|])/g, "\\$1");

/** Onto the box for a task's agent: the paths to start it with. The engine
 *  keeps the extension, which is how an agent tells what a file is. */
export async function filesToBox(api: AteamApi, files: PickedFile[]): Promise<string[]> {
	const paths: string[] = [];
	for (const f of files) {
		const ext = f.name.includes(".") ? (f.name.split(".").pop() ?? "") : "";
		paths.push(await api.utils.writeImageBytes(f.base64, ext || "bin"));
	}
	return paths;
}

/** The box Lead's Auto switch, for a composer outside the chat. Reads the
 *  state only while `active`, since that asks the box for the conversation. */
export function useLeadAuto(lead: LeadClient | undefined, active: boolean): [boolean, () => void] {
	const [auto, setAuto] = useState(false);
	useEffect(() => {
		if (!lead || !active) return;
		let live = true;
		const off = lead.onEvent((e: LeadEvent) => {
			if (e.type === "auto") setAuto(e.auto);
			else if (e.type === "reset") setAuto(e.snapshot.auto);
		});
		// The state only (Auto, busy): no items to send.
		lead.snapshot({ tail: 0 }).then(
			(s) => live && setAuto(s.auto),
			() => {},
		);
		return () => {
			live = false;
			off();
		};
	}, [lead, active]);
	const toggle = () => {
		if (!lead) return;
		const next = !auto;
		setAuto(next);
		void lead.setAuto(next).catch(() => setAuto(!next));
	};
	return [auto, toggle];
}

/** The files waiting to go, each with a remove button: photos as thumbnails,
 *  anything else as a named chip. */
export function AttachmentStrip({
	files,
	onRemove,
	style,
}: {
	files: PickedFile[];
	onRemove: (file: PickedFile) => void;
	/** Where it sits: the space to what is around it is the caller's. */
	style?: StyleProp<ViewStyle>;
}) {
	if (!files.length) return null;
	return (
		<ScrollView horizontal style={[styles.strip, style]} contentContainerStyle={styles.row}>
			{files.map((f) => (
				<View key={f.uri}>
					{f.image ? (
						<Image source={{ uri: f.uri }} style={styles.thumb} />
					) : (
						<View style={styles.chip}>
							<Feather name="file" size={13} color={C.muted} />
							<Text style={styles.chipText} numberOfLines={1}>
								{f.name}
							</Text>
						</View>
					)}
					<Pressable
						style={styles.remove}
						onPress={() => onRemove(f)}
						hitSlop={8}
						accessibilityLabel={`Remove ${f.name}`}
					>
						<Feather name="x" size={11} color="#15151a" />
					</Pressable>
				</View>
			))}
		</ScrollView>
	);
}

const styles = StyleSheet.create({
	strip: { flexGrow: 0 },
	row: { gap: 10, paddingTop: 6, paddingRight: 6, alignItems: "center" },
	thumb: { width: 56, height: 56, borderRadius: 8, backgroundColor: C.sunken },
	chip: {
		flexDirection: "row",
		alignItems: "center",
		gap: 6,
		maxWidth: 180,
		height: 40,
		paddingHorizontal: 10,
		borderRadius: 8,
		backgroundColor: C.sunken,
	},
	chipText: { color: C.ink, fontSize: 13, flexShrink: 1 },
	remove: {
		position: "absolute",
		top: -4,
		right: -4,
		width: 18,
		height: 18,
		borderRadius: 9,
		backgroundColor: C.ink,
		alignItems: "center",
		justifyContent: "center",
	},
	sheetRoot: {
		flex: 1,
		justifyContent: "flex-end",
		paddingHorizontal: 8,
		paddingBottom: 12,
	},
	sheetBackdrop: {
		...StyleSheet.absoluteFillObject,
		backgroundColor: "rgba(0,0,0,0.48)",
	},
	sheet: {
		width: "100%",
		maxWidth: CONTENT_MAX,
		alignSelf: "center",
		backgroundColor: C.surface,
		borderRadius: 34,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		paddingTop: 10,
		paddingHorizontal: 16,
		paddingBottom: 20,
		gap: 12,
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
		marginBottom: 4,
	},
	tileRow: { flexDirection: "row", gap: 10 },
	tile: {
		flex: 1,
		height: 84,
		borderRadius: 22,
		backgroundColor: C.sunken,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		alignItems: "center",
		justifyContent: "center",
		gap: 8,
	},
	tilePressed: { opacity: 0.72 },
	tileLabel: { color: C.ink, fontSize: 15, fontWeight: "600" },
	fileRow: {
		flexDirection: "row",
		alignItems: "center",
		gap: 12,
		paddingHorizontal: 16,
		paddingVertical: 14,
		borderRadius: 22,
		backgroundColor: C.sunken,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
	},
	fileText: { flex: 1, gap: 2 },
	fileTitle: { color: C.ink, fontSize: 16, fontWeight: "600" },
	fileSub: { color: C.muted, fontSize: 13 },
});
