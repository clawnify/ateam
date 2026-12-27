// SPIKE: a terminal backed by the native SwiftTerm view instead of xterm-in-webview.
// Same PTY contract (attach-if-live / spawn, snapshot+seq, onData→feed, input→write,
// size→resize) — only the renderer changes. SwiftTerm is a native UIScrollView, so
// scroll / selection / copy are native (the whole reason for the swap). Kept
// separate from TerminalScreen so the webview path stays intact while we evaluate.

import type { AteamApi, SessionDTO, TaskDTO } from "@ateam/protocol";
import Feather from "@expo/vector-icons/Feather";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import {
	ActivityIndicator,
	Alert,
	Keyboard,
	Linking,
	Pressable,
	StyleSheet,
	Text,
	View,
} from "react-native";
import {
	type SwiftTermHandle,
	SwiftTermView,
} from "../modules/expo-swiftterm/src/ExpoSwifttermView";
import { chooseAttachments, escapeShellPath, filesToBox } from "./attach";
import { BoxBrowser } from "./BoxBrowser";
import { BrowserTabs } from "./BrowserTabs";
import { GLASS, GlassPill } from "./GlassPill";
import { KeyBar, KeyboardIcon, keyStyles } from "./KeyBar";
import { StripBar, TerminalStrip } from "./TerminalStrip";
import { useKeyboardVisible } from "./useKeyboardVisible";
import { usePty, useTaskOpen } from "./useTaskPty";

const C = {
	bg: "#0c0c0e",
	surface: "#141418",
	sunken: "#1c1c22",
	line: "#2a2a33",
	ink: "#e6e6ea",
	muted: "#9a9aa6",
	red: "#f87171",
	green: "#4ade80",
};

// A URL tapped in the terminal output. Only web links leave the app (a TUI can
// print anything that looks like a link, including file: and custom schemes).
function openTappedLink(url: string) {
	if (!/^https?:\/\//i.test(url)) return;
	void Linking.openURL(url);
}

export function NativeTerminalScreen({
	api,
	task,
	place,
	onClose,
	autoFocus = false,
	initialSession,
	backIcon,
	reconnectStatus,
	wakeError,
	waiting,
}: {
	/** Null while the box is disconnected/waking: terminal stays painted behind blur. */
	api: AteamApi | null;
	task: TaskDTO;
	/** The box it runs on, when there is more than one to tell apart. */
	place?: string | null;
	onClose: () => void;
	/** Bring the keyboard up as soon as the terminal is ready (expanding from a
	 *  Mission Control tile to type). */
	autoFocus?: boolean;
	/** Keep the session chosen in the expanded Mission Control tile. */
	initialSession?: SessionDTO;
	/** Icon for the KeyBar button that returns to the section the task was opened from. */
	backIcon?: ReactNode;
	reconnectStatus?: string | null;
	wakeError?: string | null;
	/** The task's question waiting on the user, as a line under the tabs. */
	waiting?: ReactNode;
}) {
	// The desktop's tabs, as a switch: the agent's conversation, or a shell in the
	// worktree. A task with no agent already opens on a shell, so it has no switch.
	const hasAgent = !!task.agentId && task.agentId !== "shell";
	const [shellOn, setShellOn] = useState(initialSession?.agentId === "shell");
	const [picked, setPicked] = useState(initialSession?.terminalId ?? null);
	const shell = hasAgent && shellOn;
	const resolve = useTaskOpen(api, task, true, shell);
	const open = useCallback(
		async (cancelled: () => boolean) => {
			if (!api) return null;
			if (picked && (await api.pty.listForTask(task.id)).some((s) => s.terminalId === picked))
				return picked;
			return cancelled() ? null : resolve(cancelled);
		},
		[api, task.id, picked, resolve],
	);
	return (
		<NativeTerminal
			api={api}
			open={open}
			onClose={onClose}
			autoFocus={autoFocus}
			autoCorrect={hasAgent && !shellOn}
			backIcon={backIcon}
			reconnectStatus={reconnectStatus}
			wakeError={wakeError}
			browserTask={task}
			strip={
				<>
					<TerminalStrip
						task={task}
						place={place}
						expanded
						onToggle={onClose}
						shell={shell}
						onShell={
							hasAgent
								? (on) => {
										setPicked(null);
										setShellOn(on);
									}
								: undefined
						}
					/>
					{waiting}
				</>
			}
		/>
	);
}

function TerminalBrowser({
	api,
	task,
	terminalId,
}: {
	api: AteamApi;
	task: TaskDTO;
	terminalId: string;
}) {
	const [route, setRoute] = useState<SessionDTO["browserRoute"]>();
	const [fallback, setFallback] = useState(false);
	// Only an agent's session picks a browser; a shell has none to pick.
	const [agent, setAgent] = useState(false);
	const [expanded, setExpanded] = useState(false);
	const { id: taskId, browserHost } = task;
	useEffect(() => {
		if (!browserHost) {
			setRoute(undefined);
			setFallback(false);
			setAgent(false);
			return;
		}
		let generation = 0;
		const refresh = async () => {
			const current = ++generation;
			try {
				const sessions = await api.pty.listForTask(taskId);
				if (current !== generation) return;
				const session = sessions.find((s) => s.terminalId === terminalId);
				setRoute(session?.browserRoute);
				setFallback(!!session?.browserFallback);
				setAgent(!!session && session.agentId !== "shell");
			} catch {
				// Reconnecting the terminal subscribes again and reads its current route.
			}
		};
		const off = api.events.onTaskUpdated((updated) => {
			if (updated.id === taskId) void refresh();
		});
		void refresh();
		return () => {
			generation++;
			off();
		};
	}, [api, taskId, browserHost, terminalId]);
	const own = route === "own" || route === "own-unavailable";
	// Tabs to pick the session's browser when the task has a preferred one besides
	// the box's own, and the box's Chrome as a miniature under them once the agent
	// has used it. Chrome on the Mac has no view to show, so its tab stands alone.
	const choice = !!browserHost && (!!route || (agent && task.browserUsedAt != null));
	const mini = own || (task.browserUsedAt != null && !browserHost?.startsWith("mac:"));
	useEffect(() => {
		if (!mini) setExpanded(false);
	}, [mini]);
	if (!choice && !mini) return null;
	return (
		// Floating over the terminal's top right, or the browser above the terminal
		// once tapped open. The same two views either way, so the WebView in BoxBrowser
		// is only restyled and its VNC session never reconnects.
		<View style={expanded ? styles.browserOpen : styles.browserSlot} pointerEvents="box-none">
			<View
				style={expanded ? styles.browserOpenColumn : styles.browserFloat}
				pointerEvents="box-none"
			>
				{choice && browserHost ? (
					<BrowserTabs
						api={api}
						taskId={taskId}
						terminalId={terminalId}
						route={route}
						fallback={fallback}
						host={browserHost}
						style={expanded ? styles.browserOpenTabs : undefined}
					/>
				) : null}
				{mini ? (
					<BoxBrowser
						key={own ? route : browserHost}
						api={api}
						taskId={taskId}
						terminalId={terminalId}
						expanded={expanded}
						onExpanded={setExpanded}
					/>
				) : null}
			</View>
		</View>
	);
}

/** In a terminal's place while its box reconnects, under the same bar so you can see
 *  where you are. The terminal comes back once the box answers again. */
export function ReconnectingTerminal({
	lead,
	title,
	place,
	onBack,
	status,
	wakeError,
}: {
	lead: ReactNode;
	title: string;
	/** The box being reached, when there is more than one to tell apart. */
	place?: string | null;
	onBack: () => void;
	/** What the reattach is doing right now (connect-steps in @ateam/protocol), if anything. */
	status: string | null;
	/** Why the last wake failed, until a wake or a connect succeeds. */
	wakeError: string | null;
}) {
	return (
		<View style={styles.root}>
			<StripBar lead={lead} title={title} place={place} expanded onToggle={onBack} />
			<View style={styles.center}>
				<ActivityIndicator color={C.ink} />
				<Text style={styles.hint}>{status ? `${status}…` : "Reconnecting to the box…"}</Text>
				{wakeError && !status ? <Text style={styles.err}>{wakeError}</Text> : null}
			</View>
		</View>
	);
}

/** A terminal under its strip, for whichever PTY `open` finds or starts. This
 *  view also sizes the PTY. */
export function NativeTerminal({
	api,
	open,
	strip,
	onClose,
	autoFocus = false,
	autoCorrect = false,
	backIcon,
	reconnectStatus,
	wakeError,
	browserTask,
}: {
	api: AteamApi | null;
	/** Find or start the PTY to show (see usePty). */
	open: (cancelled: () => boolean) => Promise<string | null>;
	/** The bar above the terminal. */
	strip: ReactNode;
	onClose: () => void;
	/** Bring the keyboard up as soon as the terminal is ready. */
	autoFocus?: boolean;
	/** Enable Apple autocorrect and QuickType (for agent prompts, not shells). */
	autoCorrect?: boolean;
	/** Icon for the KeyBar button that closes back to the section we came from. */
	backIcon?: ReactNode;
	reconnectStatus?: string | null;
	wakeError?: string | null;
	/** Show this task's box browser over the terminal (BoxBrowser), when it has one. */
	browserTask?: TaskDTO;
}) {
	const termRef = useRef<SwiftTermHandle>(null);
	const [attaching, setAttaching] = useState(false);
	const keyboardUp = useKeyboardVisible();
	const disconnected = !api;

	const feed = useCallback((data: string) => termRef.current?.feed(data), []);
	const pty = usePty({ api, open, feed, resizePty: true });
	const { terminalId, mounted, status, lastSize, onSizeChange } = pty;
	const showTerminal = mounted && (disconnected || status !== "error");
	const ioDisabled = disconnected || !terminalId;
	const [detail, setDetail] = useState<string | null>(null);
	const shownDetail = detail ?? pty.detail;

	const onInput = pty.write;

	const didAutoFocus = useRef(false);
	useEffect(() => {
		if (autoFocus && !didAutoFocus.current && !disconnected && status === "live") {
			didAutoFocus.current = true;
			termRef.current?.focusKeyboard();
		}
	}, [autoFocus, disconnected, status]);

	// The terminal grows/shrinks with the keyboard (KeyboardAvoidingView). A
	// full-screen TUI (Claude agents) doesn't always repaint cleanly after the rapid
	// resize animation, so once it settles, nudge a repaint: jiggle the size (rows-1
	// → rows) to force a SIGWINCH-driven full redraw at the final dimensions.
	// Listens to frame changes (not show/hide): the native view hides the keyboard
	// by swapping in an empty input view, which iOS reports as a frame change.
	// biome-ignore lint/correctness/useExhaustiveDependencies: lastSize is a ref from the hook
	useEffect(() => {
		if (!api) return;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const settle = () => {
			if (timer) clearTimeout(timer);
			timer = setTimeout(() => {
				timer = null;
				const id = terminalId;
				const { cols, rows } = lastSize.current;
				if (!id || !cols || !rows) return;
				api.pty.resize(id, cols, Math.max(1, rows - 1));
				setTimeout(() => api.pty.resize(id, cols, rows), 120);
			}, 350);
		};
		const sub = Keyboard.addListener("keyboardDidChangeFrame", settle);
		return () => {
			sub.remove();
			if (timer) clearTimeout(timer);
		};
	}, [api, terminalId]);

	useEffect(() => {
		if (terminalId) termRef.current?.resetInputBuffer();
	}, [terminalId]);

	// Shortcut-bar key → write bytes. Only keys that start typing (like `/`) open a closed
	// keyboard; control and navigation keys (`esc`, `⏎`, arrows, `^C`, `⇧tab`, `PgUp`/`PgDn`)
	// leave the keyboard as-is (if already up, keyboardShouldPersistTaps keeps it up).
	const send = useCallback(
		(bytes: string, focus?: boolean) => {
			if (!api || !terminalId) return;
			termRef.current?.resetInputBuffer();
			onInput(bytes);
			if (focus) termRef.current?.focusKeyboard();
		},
		[api, terminalId, onInput],
	);

	// Attach photos or files (from Files) to the agent: pick → stage bytes on the box
	// (filesToBox) → type the returned path(s) into the PTY, matching desktop file drop.
	const attachFiles = useCallback(async () => {
		const id = terminalId;
		if (!api || !id || attaching) return;
		try {
			termRef.current?.blurKeyboard();
			const picked = await chooseAttachments();
			if (picked.note) Alert.alert("Attachment", picked.note);
			if (!picked.files.length) return;
			setAttaching(true);
			const paths = await filesToBox(api, picked.files);
			if (paths.length) {
				termRef.current?.resetInputBuffer();
				onInput(`${paths.map(escapeShellPath).join(" ")} `);
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : "couldn't attach file";
			setDetail(msg);
			Alert.alert("Couldn't attach", msg);
		} finally {
			setAttaching(false);
		}
	}, [api, terminalId, attaching, onInput]);

	return (
		// Full-height terminal container (under the status bar safe area).
		<View style={[styles.root, showTerminal && styles.rootTerminal]}>
			{strip}
			{api && browserTask && terminalId && (
				<TerminalBrowser key={terminalId} api={api} task={browserTask} terminalId={terminalId} />
			)}
			{showTerminal ? (
				<>
					<View style={styles.termWrap}>
						<SwiftTermView
							style={styles.term}
							autoCorrect={autoCorrect}
							onInput={onInput}
							onSizeChange={onSizeChange}
							onOpenLink={openTappedLink}
							ref={termRef}
						/>
						{disconnected && (
							<View style={styles.blurOverlay} pointerEvents="auto">
								{/* Background blur over the still-painted terminal: oversized glass clips
								    capsule edges off-screen so the entire overlay is a frosted backdrop. */}
								{GLASS && <GlassPill pointerEvents="none" style={styles.blurGlass} />}
								<View style={styles.blurScrim} />
								<ActivityIndicator color={C.ink} />
								<Text style={styles.blurLabel}>
									{reconnectStatus ? `${reconnectStatus}…` : "Reconnecting…"}
								</Text>
								{wakeError && !reconnectStatus ? (
									<Text style={styles.blurErr}>{wakeError}</Text>
								) : null}
							</View>
						)}
					</View>
					<KeyBar
						keyboardUp={keyboardUp}
						disabled={ioDisabled}
						onKey={send}
						pinnedStart={
							<Pressable
								style={keyStyles.key}
								onPress={onClose}
								hitSlop={4}
								accessibilityRole="button"
								accessibilityLabel="Back to previous section"
							>
								{backIcon ?? <Feather name="home" size={16} color={C.ink} />}
							</Pressable>
						}
						leading={
							<Pressable
								style={[keyStyles.key, ioDisabled && keyStyles.keyDisabled]}
								onPress={attachFiles}
								disabled={attaching || ioDisabled}
								hitSlop={4}
								accessibilityRole="button"
								accessibilityLabel="Attach photos or files"
							>
								{attaching ? (
									<ActivityIndicator color={C.ink} size="small" />
								) : (
									<Feather name="paperclip" size={16} color={C.ink} />
								)}
							</Pressable>
						}
						pinnedEnd={
							<Pressable
								style={[keyStyles.key, keyboardUp && keyStyles.keyActive]}
								onPress={() =>
									keyboardUp ? termRef.current?.blurKeyboard() : termRef.current?.focusKeyboard()
								}
								hitSlop={4}
								accessibilityRole="button"
								accessibilityLabel={keyboardUp ? "Hide keyboard" : "Show keyboard"}
								accessibilityState={{ selected: keyboardUp }}
							>
								<KeyboardIcon size={18} color={keyboardUp ? "#15151a" : C.ink} />
							</Pressable>
						}
					/>
				</>
			) : (
				<View style={styles.center}>
					{disconnected ? (
						<>
							<ActivityIndicator color={C.ink} />
							<Text style={styles.hint}>
								{reconnectStatus ? `${reconnectStatus}…` : "Reconnecting to box…"}
							</Text>
							{wakeError && !reconnectStatus ? <Text style={styles.err}>{wakeError}</Text> : null}
						</>
					) : status === "error" ? (
						<>
							<Text style={styles.err}>{shownDetail}</Text>
							<Pressable style={styles.retryBtn} onPress={onClose} hitSlop={8}>
								<Text style={styles.retryText}>Back to board</Text>
							</Pressable>
						</>
					) : (
						<>
							<ActivityIndicator color={C.ink} />
							<Text style={styles.hint}>{shownDetail}</Text>
						</>
					)}
				</View>
			)}
		</View>
	);
}

const styles = StyleSheet.create({
	root: { flex: 1, backgroundColor: C.bg },
	// The browser tabs and miniature: zero height in the column, drawn over the
	// terminal below it, in its top right.
	browserSlot: { height: 0, zIndex: 2 },
	browserFloat: { position: "absolute", top: 8, right: 8, alignItems: "flex-end", gap: 6 },
	// Tapped open: the tabs, then the browser full width above the terminal.
	browserOpen: { width: "100%" },
	browserOpenColumn: { width: "100%", alignItems: "flex-end", gap: 6, paddingTop: 6 },
	browserOpenTabs: { marginRight: 8 },
	rootTerminal: { backgroundColor: "#000" },
	termWrap: { flex: 1, position: "relative", overflow: "hidden", backgroundColor: "#000" },
	term: { flex: 1, backgroundColor: "#000" },
	blurOverlay: {
		...StyleSheet.absoluteFillObject,
		overflow: "hidden",
		alignItems: "center",
		justifyContent: "center",
		gap: 10,
	},
	blurGlass: {
		position: "absolute",
		top: -120,
		bottom: -120,
		left: -240,
		right: -240,
	},
	blurScrim: {
		...StyleSheet.absoluteFillObject,
		backgroundColor: GLASS ? "rgba(12,12,14,0.22)" : "rgba(12,12,14,0.68)",
	},
	blurLabel: { color: C.ink, fontSize: 13.5, fontWeight: "600" },
	blurErr: { color: C.red, fontSize: 12.5, textAlign: "center", paddingHorizontal: 28 },
	retryBtn: {
		marginTop: 8,
		paddingHorizontal: 16,
		paddingVertical: 10,
		borderRadius: 8,
		backgroundColor: C.ink,
	},
	retryText: { color: "#15151a", fontSize: 13, fontWeight: "800" },
	center: { flex: 1, alignItems: "center", justifyContent: "center", gap: 12 },
	hint: { color: C.muted, fontSize: 13 },
	err: { color: C.red, fontSize: 13, textAlign: "center", paddingHorizontal: 24 },
});
