// Ateam mobile: a thin remote for the boxes running the Ateam engine. The phone
// opens a tailnet WebSocket or native SSH channel to each saved box,
// handshakes, and drives the SAME engines the desktop does via the shared
// @ateam/protocol contract (see src/connection.ts). Every box is on one LIVE board
// at once, as on the desktop (src/fleet.ts); the composer creates + launches tasks
// on the project's Run on box; tapping a task opens its terminal.
//
// Theme = Ateam's real tokens (apps/desktop/src/renderer/src/index.css): near-black
// #0c0c0e canvas, ink/white for the primary action and every highlight (no accent
// hue), amber/blue/green status. Transport and authentication live in src/connection.ts.
import type {
	AccountsSnapshotDTO,
	AgentDTO,
	AteamApi,
	BoxSnapshot,
	LeadClient,
	LoopDTO,
	ManagedAccountAgentId,
	ProjectDTO,
	ProviderDefinition,
	SessionDTO,
	SettingsResult,
	TaskDTO,
} from "@ateam/protocol";
import {
	AGENT_INSTALLS,
	activeLabel,
	boxSupports,
	buildAteamApi,
	CH,
	clientBelowFloor,
	effortLabel,
	modelLabel,
	filled,
	type InputValues,
	type InstallableAgent,
	inputsAt,
	LEAD_ROLE,
	NEEDS_PAIRING,
	OFFLINE_ERROR,
	PROTOCOL_VERSION,
	providerById,
	sidebarTileOrder,
	unifyProjects,
	WAKE_PROVIDERS,
	type WakeAdapter,
	wakeAdapter,
	withTimeout,
} from "@ateam/protocol";
import Feather from "@expo/vector-icons/Feather";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	ActionSheetIOS,
	ActivityIndicator,
	Alert,
	Animated,
	AppState,
	Easing,
	Keyboard,
	KeyboardAvoidingView,
	Linking,
	Modal,
	PanResponder,
	Platform,
	Pressable,
	ScrollView,
	StatusBar,
	StyleSheet,
	Text,
	TextInput,
	useColorScheme,
	useWindowDimensions,
	View,
} from "react-native";
import { sshAvailable, sshNative } from "./modules/expo-ssh/src";
import { guardTouches } from "./modules/expo-touch-guard/src";
import { AgentAccountsScreen } from "./src/AgentAccountsScreen";
import { AgentIcon } from "./src/AgentIcon";
import { AiKeysScreen } from "./src/AiKeysScreen";
import { AttachmentSheetHost, filesToBox } from "./src/attach";
import { BoxesScreen } from "./src/BoxesScreen";
import { BoxSettingsScreen } from "./src/BoxSettingsScreen";
import { BoxTerminalScreen } from "./src/BoxTerminalScreen";
import {
	alwaysOnInForm,
	awayOf,
	type BoxLink,
	boxKey,
	boxTitle,
	cantWakeReason,
	droppedIdentities,
	fleetHealth,
	leadBoxOf,
	leadFirst,
	NEW_LINK,
	pickRunOn,
	removeBox,
	type SavedBox,
	touchBox,
	withReportedProvider,
} from "./src/boxes";
import { Composer, ComposerSnack, type ComposerSubmit, type RunOn } from "./src/Composer";
import { ConsentScreen } from "./src/ConsentScreen";
import {
	AgentQuotaSheet,
	HeaderQuotaRings,
	type MobileQuotaBoxOption,
} from "./src/QuotaWidgets";
import { CreateBoxScreen } from "./src/CreateBoxScreen";
import { connLog } from "./src/conn-log";
import {
	type Connection,
	connect,
	mobileNative,
	RPC_CLOSED,
	redeemPairing,
} from "./src/connection";
import { DotfilesScreen } from "./src/DotfilesScreen";
import { demoConnection } from "./src/demo";
import { FinishSetupScreen } from "./src/FinishSetupScreen";
import { type Board, createFleet, type Fleet, pickProject } from "./src/fleet";
import { GetStartedScreen } from "./src/GetStartedScreen";
import { GithubAccessScreen } from "./src/GithubAccessScreen";
import { GlassPill } from "./src/GlassPill";
import {
	HomeScreen,
	type ProjectRow,
	placeText,
	type TaskPlace,
	useSidebarTasks,
} from "./src/HomeScreen";
import { LeadScreen } from "./src/LeadScreen";
import { type LoopDraft, LoopForm, LoopsScreen } from "./src/LoopsScreen";
import {
	type LeadBadge,
	questionSnack,
	unannouncedQuestions,
	withQuestions,
} from "./src/lead-badge";
import { leadCall, setCallTarget, useLeadCall } from "./src/lead-call";
import { createLinks, type LinkDeps, type Waker } from "./src/links";
import { MissionScreen, type MissionViewState } from "./src/MissionScreen";
import { mainChatClient } from "./src/main-chat";
import { NativeTerminalScreen, ReconnectingTerminal } from "./src/NativeTerminalScreen";
import { PairSheet } from "./src/PairSheet";
import { ProjectBrowser } from "./src/ProjectBrowser";
import { ProjectSwitcher } from "./src/ProjectSwitcher";
import { type ProposalItem, ProposalSheet } from "./src/ProposalSheet";
import { ProviderIcon } from "./src/ProviderIcon";
import { type PairLink, pairTarget, parsePairLinks } from "./src/pair-link";
import type { SSHSetup } from "./src/provider-setup";
import type { QuestionAnswer } from "./src/QuestionCard";
import { ScanQrIcon } from "./src/ScanQrIcon";
import { SecretsScreen } from "./src/SecretsScreen";
import { emptySSHForm, SSHFields, type SSHForm, savedSSHForm, saveSSHForm } from "./src/SSHFields";
import { SSHPreview } from "./src/SSHPreview";
import { type SwipeAction, SwipeActions, swipeAccessibility } from "./src/SwipeActions";
import { SecretMissing } from "./src/secret-managers";
import { mayHold, onSecretsHeld, readSecret, SecretSendContext, secretsHeld } from "./src/secrets";
import { prepareSSH } from "./src/ssh";
import { parseSSHLink } from "./src/ssh-link";
import {
	loadAllProjects,
	loadBoards,
	loadBoxes,
	loadBoxToken,
	loadConnLog,
	loadConsent,
	loadDismissedSkew,
	loadLeadBox,
	loadPreviewPort,
	loadProviderAccount,
	loadRunOn,
	loadSelectedProject,
	loadSidebarCollapsed,
	loadTaskPreferences,
	removeBoard,
	type SavedConnection,
	saveAllProjects,
	saveBoard,
	saveBoxes,
	saveBoxToken,
	saveConnLog,
	saveConsent,
	saveDismissedSkew,
	saveLeadBox,
	savePreviewPort,
	saveProviderAccount,
	saveRunOn,
	saveSelectedProject,
	saveSidebarCollapsed,
	saveTaskAgent,
	saveTaskAuto,
} from "./src/storage";
import { TAB_PILL_HEIGHT, type Tab, TabIcon, TabStrip } from "./src/TabStrip";
import { TerminalScreen } from "./src/TerminalScreen";
import { BottomFade, STATUS_BAR, TopFade } from "./src/TopFade";
import { taskSwipeActions } from "./src/task-actions";
import { type TaskPreferences, taskAgentOnBox } from "./src/task-preferences";
import { useBoxCreation } from "./src/useBoxCreation";
import { KEYBOARD_EASING, useKeyboardHeight } from "./src/useKeyboardVisible";
import { useLeadBadge } from "./src/useLeadBadge";
import { useLeadRole } from "./src/useLeadRole";
import { WaitingBar, WaitingSheet } from "./src/WaitingSheet";
import { onReminderTap, syncReminders } from "./src/wait-notifications";
import type { ReminderData } from "./src/wait-reminders";

// SPIKE flag: evaluate the native SwiftTerm terminal (native scroll/select/copy)
// vs the xterm-in-webview one. Flip back to false to fall back to the webview.
const USE_NATIVE_TERMINAL = true;
const Term = USE_NATIVE_TERMINAL ? NativeTerminalScreen : TerminalScreen;

const C = {
	bg: "#0c0c0e",
	surface: "#141418",
	sunken: "#1c1c22",
	line: "#2a2a33",
	ink: "#e6e6ea",
	muted: "#9a9aa6",
	faint: "#6a6a75",
	green: "#4ade80",
	amber: "#fbbf24",
	red: "#f87171",
	blue: "#60a5fa",
};

const TINT: Record<string, string> = {
	[C.amber]: "rgba(251,191,36,0.13)",
	[C.ink]: "rgba(230,230,234,0.12)",
	[C.blue]: "rgba(96,165,250,0.14)",
	[C.green]: "rgba(74,222,128,0.13)",
	[C.muted]: "rgba(154,154,166,0.12)",
	[C.red]: "rgba(248,113,113,0.14)",
};

const COLUMNS: { key: TaskDTO["column"]; label: string; tint: string }[] = [
	{ key: "needs_attention", label: "Needs You", tint: C.amber },
	{ key: "running", label: "In Progress", tint: C.ink },
	{ key: "review", label: "Review", tint: C.blue },
	{ key: "todo", label: "Backlog", tint: C.muted },
	{ key: "merged", label: "Done", tint: C.green },
];

// Cap the phone-first content to a comfortable reading column and center it. A no-op
// on iPhone (wider than any screen), it stops the board/composer/form from stretching
// edge-to-edge on iPad. The terminal is intentionally exempt — more columns is better.
const CONTENT_MAX = 720;
// A 280-point navigator leaves at least 520 points for the board/terminal.
const SIDEBAR_WIDTH = 280;
const SIDEBAR_RAIL_WIDTH = 56;
const SIDEBAR_MIN_WINDOW = 800;

/** How this phone names itself to a box it pairs with. */
const PHONE_LABEL = Platform.OS === "ios" ? "iPhone" : "Phone";

function taskNote(t: TaskDTO): string {
	if (t.column === "needs_attention") return "awaiting your input";
	if (t.agentStatus === "running") return "running";
	if (t.mergeStatus) return t.mergeStatus;
	if (t.prNumber != null) return `PR #${t.prNumber}`;
	const dirty = t.gitStatus?.dirty ?? 0;
	if (dirty > 0) return `${dirty} changed`;
	return t.agentStatus ?? "idle";
}

/** Readable task name from the prompt's first words (mirrors the desktop). */
function titleFromPrompt(p: string): string {
	return p.trim().split(/\s+/).slice(0, 6).join(" ").slice(0, 60);
}

function LogoMark() {
	return (
		<View style={styles.logo}>
			<View style={styles.logoTop} />
			<View style={styles.logoBottom}>
				<View style={[styles.logoSq, { opacity: 0.85 }]} />
				<View style={[styles.logoSq, { opacity: 0.6 }]} />
			</View>
		</View>
	);
}

function Badge({ children, tint }: { children: string; tint: string }) {
	return (
		<View style={[styles.badge, { backgroundColor: TINT[tint] ?? C.sunken }]}>
			<Text style={[styles.badgeText, { color: tint }]} numberOfLines={1}>
				{children}
			</Text>
		</View>
	);
}

function AgentTag({ agent }: { agent: string }) {
	const known =
		agent === "claude" || agent === "codex" || agent === "opencode" || agent === "antigravity";
	return (
		<View style={styles.agentTag}>
			{known ? (
				<AgentIcon agentId={agent} size={14} />
			) : (
				<Text style={styles.agentInitial}>{agent[0]?.toUpperCase() ?? "·"}</Text>
			)}
		</View>
	);
}

function TaskCard({
	task,
	tint,
	place,
	projectName,
	onOpen,
	actions,
}: {
	task: TaskDTO;
	tint: string;
	/** Where it runs (src/HomeScreen.tsx TaskPlace). */
	place: TaskPlace;
	/** Owning project name, shown while browsing All projects. */
	projectName?: string | null;
	onOpen: () => void;
	/** Its swipe actions, offered to VoiceOver here (the swipe itself wraps the card). */
	actions: SwipeAction[];
}) {
	const where = placeText(place);
	const a11y = swipeAccessibility(actions);
	return (
		<Pressable
			style={[styles.card, place.away && styles.cardAway]}
			onPress={onOpen}
			hitSlop={2}
			accessibilityRole="button"
			accessibilityActions={actions.length ? a11y.accessibilityActions : undefined}
			onAccessibilityAction={
				actions.length ? (e) => a11y.onAccessibilityAction(e, onOpen) : undefined
			}
		>
			<View style={styles.cardTop}>
				<AgentTag agent={task.agentId ?? "·"} />
				<Text style={styles.cardName} numberOfLines={2}>
					{task.name}
				</Text>
			</View>
			{/* No branch chip: the branch is the name as a slug. */}
			<View style={styles.cardMeta}>
				<Badge tint={tint}>{taskNote(task)}</Badge>
				{projectName ? <Badge tint={C.muted}>{projectName}</Badge> : null}
				{where ? <Badge tint={C.muted}>{where}</Badge> : null}
			</View>
		</Pressable>
	);
}

// ── Connection screen — the box's WebSocket target; back/Disconnect when live ──

function Field({
	label,
	value,
	onChangeText,
	placeholder,
	keyboardType,
	secure,
	last,
}: {
	label: string;
	value: string;
	onChangeText: (t: string) => void;
	placeholder: string;
	keyboardType?: "default" | "numeric";
	secure?: boolean;
	last?: boolean;
}) {
	return (
		<View style={[styles.fieldRow, !last && styles.fieldDivider]}>
			<Text style={styles.fieldLabel}>{label}</Text>
			<TextInput
				style={styles.fieldInput}
				value={value}
				onChangeText={onChangeText}
				placeholder={placeholder}
				placeholderTextColor={C.faint}
				autoCapitalize="none"
				autoCorrect={false}
				keyboardType={keyboardType ?? "default"}
				secureTextEntry={secure}
			/>
		</View>
	);
}

/** The demo's place on the board: a box that isn't one (src/demo.ts). */
const DEMO = "demo";

/** What src/links.ts asks of the app, through a ref the links are made with once. */
type LinkHooks = Pick<
	LinkDeps,
	"askConsent" | "wakerFor" | "lastBoard" | "labelOf" | "save" | "onConnected"
> & { prepare: NonNullable<LinkDeps["prepare"]> };

const NO_HOOKS: LinkHooks = {
	askConsent: () => {},
	wakerFor: async () => null,
	lastBoard: () => null,
	labelOf: (key) => key,
	save: () => {},
	prepare: async () => {},
	onConnected: () => {},
};

// How long one box gets to list a project's tasks before the board goes on without it.
const BOARD_READ_MS = 10_000;

/** A provider's account inputs (its key), from the Keychain. */
function loadAccount(def: ProviderDefinition): Promise<InputValues> {
	return loadProviderAccount(
		def.id,
		inputsAt(def, "account").map((i) => i.key),
	);
}

/** Which of a provider's account inputs have a saved value. */
function savedFlags(def: ProviderDefinition, account: InputValues): Record<string, boolean> {
	return Object.fromEntries(inputsAt(def, "account").map((i) => [i.key, Boolean(account[i.key])]));
}

function ConnectionScreen({
	sshForm,
	onSSHChange,
	sshSetup,
	host,
	port,
	setHost,
	setPort,
	onConnect,
	onBackToList,
	backLabel,
	canDisconnect,
	editing,
	onDisconnect,
	onDemo,
	connecting,
	connected,
	error,
	providerId,
	onPickProvider,
	boxValues,
	setBoxValue,
	accountSaved,
	onSaveAccount,
	onRemoveAccount,
	waking,
	notice,
	alwaysOn,
	onAlwaysOn,
	onScan,
	pairingBox,
	onPairInline,
	scanner,
}: {
	sshForm: SSHForm;
	onSSHChange: (value: SSHForm) => void;
	/** A machine made at a provider (Create a box): its host and password, as it says. */
	sshSetup: SSHSetup | null;
	/** Scan a pairing QR from the inline NEEDS_PAIRING card (not while editing). */
	onScan: (() => void) | null;
	/** Set when tapping Connect hit NEEDS_PAIRING: asks for the 8-char code inline. */
	pairingBox: SavedConnection | null;
	onPairInline: ((code: string) => Promise<void>) | null;
	/** The scanner / pairing sheet overlays (App's). */
	scanner: ReactNode;
	host: string;
	port: string;
	setHost: (t: string) => void;
	setPort: (t: string) => void;
	/** The provider this box is woken through, or null for none. */
	providerId: string | null;
	onPickProvider: (id: string | null) => void;
	/** This box's own inputs for that provider (its machine name). */
	boxValues: InputValues;
	setBoxValue: (key: string, value: string) => void;
	/** Which of the provider's account inputs are in the Keychain (never read back). */
	accountSaved: Record<string, boolean>;
	/** Checks the values with the provider, then saves them; resolves whether that worked. */
	onSaveAccount: (def: ProviderDefinition, values: InputValues) => Promise<boolean>;
	onRemoveAccount: (def: ProviderDefinition) => void;
	/** The provider a box is being woken through right now, or null. */
	waking: string | null;
	/** Why the form opened from a tap on a box: what it needs to be woken. */
	notice: string | null;
	/** The box is to stay up, so it needs no key to be woken (box.alwaysOn on the box). */
	alwaysOn: boolean;
	onAlwaysOn: (on: boolean) => void;
	onConnect: () => void;
	/** Back to the screen that opened this form. */
	onBackToList: () => void;
	backLabel: string;
	/** No box is saved and the demo is connected: Disconnect leaves it. */
	canDisconnect: boolean;
	/** Editing a saved box rather than adding one. */
	editing: boolean;
	onDisconnect: () => void;
	onDemo: () => void;
	connecting: boolean;
	connected: boolean;
	error: string | null;
}) {
	const [picking, setPicking] = useState(false);
	const [showWake, setShowWake] = useState(() => Boolean(providerId || notice));
	const [pairCode, setPairCode] = useState("");
	const [pairingBusy, setPairingBusy] = useState(false);
	const [pairError, setPairError] = useState<string | null>(null);
	const [lastPairingBox, setLastPairingBox] = useState(pairingBox);
	if (lastPairingBox !== pairingBox) {
		setLastPairingBox(pairingBox);
		setPairCode("");
		setPairError(null);
	}
	const [drafts, setDrafts] = useState<InputValues>({});
	useEffect(() => {
		if (providerId || notice) setShowWake(true);
	}, [providerId, notice]);
	const submitInlinePair = async () => {
		if (!onPairInline || !pairCode.trim() || pairingBusy) return;
		setPairingBusy(true);
		setPairError(null);
		try {
			await onPairInline(pairCode);
			setPairCode("");
		} catch (e) {
			setPairError(e instanceof Error ? e.message : String(e));
		} finally {
			setPairingBusy(false);
		}
	};
	const def = WAKE_PROVIDERS.find((p) => p.id === providerId) ?? null;
	const boxInputs = def ? inputsAt(def, "box") : [];
	const accountInputs = def ? inputsAt(def, "account") : [];
	const unsaved = accountInputs.filter((i) => !accountSaved[i.key]);
	const keyLabel = accountInputs.length === 1 ? (accountInputs[0]?.label ?? "Key") : "Keys";
	const draftsFilled = unsaved.every((i) => (drafts[i.key] ?? "").trim() !== "");
	const inputRows = [
		...boxInputs.map((input) => ({ input, value: boxValues[input.key] ?? "", draft: false })),
		// An always-on box is never woken, so the phone asks for no key for it.
		...(alwaysOn ? [] : unsaved).map((input) => ({
			input,
			value: drafts[input.key] ?? "",
			draft: true,
		})),
	];
	const options: (ProviderDefinition | null)[] = [null, ...WAKE_PROVIDERS];
	return (
		<View style={styles.root}>
			<StatusBar barStyle="light-content" backgroundColor={C.bg} />
			<View style={styles.navBar}>
				<Pressable onPress={onBackToList} hitSlop={8}>
					<Text style={styles.backText}>{backLabel}</Text>
				</Pressable>
				{/* The desktop's words for the same thing (EnvironmentPicker.tsx). */}
				<Text style={styles.navTitle} numberOfLines={1}>
					{editing ? "Edit box" : "Connect a box"}
				</Text>
				<View style={styles.spacer} />
				<Pressable
					style={[styles.connectBtn, connecting && styles.connectBtnBusy]}
					onPress={onConnect}
					disabled={connecting}
					hitSlop={12}
				>
					{connecting ? (
						<ActivityIndicator color="#15151a" size="small" />
					) : (
						<Text style={styles.connectBtnText}>Connect</Text>
					)}
				</Pressable>
			</View>

			<ScrollView
				contentContainerStyle={styles.formContent}
				automaticallyAdjustKeyboardInsets
				showsVerticalScrollIndicator={false}
				keyboardShouldPersistTaps="handled"
			>
				<View style={styles.contentColumn}>
					<SSHFields
						value={sshForm}
						onChange={onSSHChange}
						disabled={connecting}
						password={sshSetup?.password}
					/>
					<View style={styles.eyebrowRow}>
						<View style={[styles.tick, { backgroundColor: C.ink }]} />
						<Text style={styles.eyebrow}>Box</Text>
					</View>
					<View style={styles.formCard}>
						<Field
							label={sshForm.enabled ? "SSH host" : "Tailscale IP or host"}
							value={host}
							onChangeText={setHost}
							placeholder={
								sshForm.enabled ? (sshSetup?.hostHint ?? "Server IP or hostname") : "100.x.y.z"
							}
						/>
						<Field
							label="Port"
							value={port}
							onChangeText={setPort}
							placeholder={sshForm.enabled ? (sshSetup?.portHint ?? "22") : "8787"}
							keyboardType="numeric"
							last
						/>
					</View>

					{connecting ? (
						<View style={styles.connectingBanner}>
							<ActivityIndicator size="small" color={C.ink} />
							<Text style={styles.connectingText}>
								{waking ? `Waking through ${waking}…` : `Connecting to ${host.trim() || "box"}…`}
							</Text>
						</View>
					) : null}

					{error ? (
						<View style={styles.errorBox}>
							<Text style={styles.errorText}>{error}</Text>
						</View>
					) : null}

					{pairingBox && onPairInline ? (
						<View style={[styles.formCard, styles.inlinePairCard]}>
							<Text style={styles.pairShortcutTitle}>Enter pairing code</Text>
							<Text style={styles.pairShortcutSub}>
								{pairingBox.host} is private. Enter a code from Settings &gt; Boxes &gt; Pair a
								phone on your Mac (or `ateam pair` on the box).
							</Text>
							<View style={styles.inlinePairRow}>
								<TextInput
									style={styles.inlinePairInput}
									value={pairCode}
									onChangeText={setPairCode}
									placeholder="XXXX-XXXX"
									placeholderTextColor={C.faint}
									autoCapitalize="characters"
									autoCorrect={false}
									autoFocus
									accessibilityLabel="Pairing code"
								/>
								<Pressable
									style={[
										styles.connectBtn,
										(!pairCode.trim() || pairingBusy) && styles.inlinePairOff,
									]}
									disabled={!pairCode.trim() || pairingBusy}
									onPress={() => void submitInlinePair()}
									accessibilityRole="button"
								>
									<Text style={styles.connectBtnText}>{pairingBusy ? "Pairing…" : "Pair"}</Text>
								</Pressable>
								{onScan ? (
									<Pressable
										style={styles.inlineScanBtn}
										onPress={onScan}
										accessibilityRole="button"
										accessibilityLabel="Scan pairing QR"
									>
										<ScanQrIcon size={17} color={C.ink} />
									</Pressable>
								) : null}
							</View>
							{pairError ? <Text style={styles.errorText}>{pairError}</Text> : null}
						</View>
					) : null}

					<Pressable
						style={styles.advancedToggle}
						onPress={() => setShowWake((v) => !v)}
						accessibilityRole="button"
						accessibilityState={{ expanded: showWake }}
					>
						<Feather name={showWake ? "chevron-down" : "chevron-right"} size={14} color={C.muted} />
						<Text style={styles.advancedToggleText}>
							Wake &amp; sleep options{def ? ` · ${def.label}` : ""}
						</Text>
					</Pressable>

					{showWake ? (
						<>
							<View style={styles.formCard}>
								<Pressable
									style={styles.fieldRow}
									onPress={() => setPicking((p) => !p)}
									hitSlop={4}
									accessibilityRole="button"
									accessibilityLabel={`Provider: ${def?.label ?? "None"}`}
								>
									<Text style={styles.fieldLabel}>Provider</Text>
									<Text style={styles.pickerValue}>{def?.label ?? "None"} ›</Text>
								</Pressable>
							</View>

							{!picking && def ? (
								<View style={[styles.formCard, styles.pickerCard]} accessibilityRole="radiogroup">
									{[
										{
											on: true,
											title: "Always on",
											hint: "It never sleeps, so nothing needs a key to wake it. Billed around the clock.",
										},
										{
											on: false,
											title: "Sleeps when idle",
											hint: `Sleeps when idle unless sharing its browser. Wake it with your ${def.label} ${keyLabel}.`,
										},
									].map((o, i) => (
										<Pressable
											key={o.title}
											style={[styles.pickerOption, i === 0 && styles.fieldDivider]}
											onPress={() => onAlwaysOn(o.on)}
											accessibilityRole="radio"
											accessibilityState={{ selected: alwaysOn === o.on }}
										>
											<View style={styles.pickerText}>
												<Text style={styles.pickerTitle}>{o.title}</Text>
												<Text style={styles.pickerHint}>{o.hint}</Text>
											</View>
											{alwaysOn === o.on ? <Feather name="check" size={15} color={C.ink} /> : null}
										</Pressable>
									))}
								</View>
							) : null}
							{picking ? (
								<View style={[styles.formCard, styles.pickerCard]}>
									{options.map((p, i) => (
										<Pressable
											key={p?.id ?? "none"}
											style={[styles.pickerOption, i < options.length - 1 && styles.fieldDivider]}
											onPress={() => {
												setPicking(false);
												setDrafts({});
												onPickProvider(p?.id ?? null);
											}}
											accessibilityRole="button"
										>
											<ProviderIcon providerId={p?.id} size={30} />
											<View style={styles.pickerText}>
												<Text style={styles.pickerTitle}>{p?.label ?? "None"}</Text>
												<Text style={styles.pickerHint}>
													{p?.wake?.hint ?? "Connect without waking the box"}
												</Text>
											</View>
											{(p?.id ?? null) === (def?.id ?? null) ? (
												<Feather name="check" size={15} color={C.ink} />
											) : null}
										</Pressable>
									))}
								</View>
							) : def && inputRows.length > 0 ? (
								<View style={[styles.formCard, styles.pickerCard]}>
									{inputRows.map(({ input, value, draft }, i) => (
										<Field
											key={input.key}
											label={input.label}
											value={value}
											onChangeText={(t) =>
												draft
													? setDrafts((d) => ({ ...d, [input.key]: t }))
													: setBoxValue(input.key, t)
											}
											placeholder={input.placeholder}
											secure={input.secret}
											last={i === inputRows.length - 1}
										/>
									))}
								</View>
							) : null}
							{!picking && notice ? <Text style={styles.formNotice}>{notice}</Text> : null}
							{!picking && def && !alwaysOn && accountInputs.length > 0 ? (
								unsaved.length === 0 ? (
									<Pressable
										style={styles.demoBtn}
										onPress={() => onRemoveAccount(def)}
										hitSlop={6}
										accessibilityLabel={`Remove the saved ${def.label} ${keyLabel}`}
									>
										<Text style={styles.demoText}>{keyLabel} saved · Remove</Text>
									</Pressable>
								) : draftsFilled ? (
									<Pressable
										style={styles.demoBtn}
										onPress={() =>
											void onSaveAccount(def, drafts).then((ok) => {
												if (ok) setDrafts({});
											})
										}
										hitSlop={6}
									>
										<Text style={styles.demoText}>Save {keyLabel}</Text>
									</Pressable>
								) : null
							) : null}
							{!picking && !alwaysOn && def?.wake ? (
								<Text style={styles.formNote}>{def.wake.note}</Text>
							) : null}
						</>
					) : null}

					{waking ? <Text style={styles.formNote}>Waking the box through {waking}…</Text> : null}

					{!connected ? (
						<View style={styles.demoRow}>
							<View style={styles.demoRule} />
							<Text style={styles.demoOr}>or</Text>
							<View style={styles.demoRule} />
						</View>
					) : null}
					{!connected ? (
						<Pressable style={styles.demoBtn} onPress={onDemo} hitSlop={6}>
							<Text style={styles.demoText}>Try the demo, no box needed</Text>
						</Pressable>
					) : null}

					{/* On a phone with no box saved, the demo is all that's connected: this leaves it. */}
					{canDisconnect ? (
						<Pressable style={styles.disconnectBtn} onPress={onDisconnect} hitSlop={6}>
							<Text style={styles.disconnectText}>Disconnect</Text>
						</Pressable>
					) : null}

					<Text style={styles.formNote}>
						{sshForm.enabled
							? "SSH reaches this box directly and can install Ateam for you. Keep the app open during setup; remote sessions survive a disconnect."
							: "For Tailscale, use the box’s tailnet address and run Ateam’s installer with --tailscale to enable phone access."}
					</Text>
				</View>
			</ScrollView>
			{scanner}
		</View>
	);
}

// ── Dev-server preview — open http://<box>:<port> in the phone browser ──
// No tunnel needed: the phone is already on the tailnet, so the box's dev server
// is directly reachable at the same host we connected to. Port is user-set (default
// 3000) and remembered. See issue #73.

function PreviewModal({
	ssh,
	visible,
	host,
	port,
	setPort,
	onOpen,
	onClose,
}: {
	ssh: boolean;
	visible: boolean;
	host: string | null;
	port: string;
	setPort: (t: string) => void;
	onOpen: () => void;
	onClose: () => void;
}) {
	return (
		<Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
			<Pressable style={styles.modalBackdrop} onPress={onClose}>
				{/* Inner Pressable swallows taps so touching the card doesn't dismiss it. */}
				<Pressable style={styles.previewCard} onPress={() => {}}>
					<Text style={styles.previewTitle}>Open preview</Text>
					<Text style={styles.previewSub}>
						{ssh
							? "Opens the box’s dev server here through SSH. Keep Ateam Go in the foreground while viewing it."
							: "Opens a dev server running on the box in your browser, over Tailscale."}
					</Text>
					<View style={styles.previewUrlRow}>
						<Text style={styles.previewUrlText} numberOfLines={1}>
							http://{host ?? "—"}:
						</Text>
						<TextInput
							style={styles.previewPortInput}
							value={port}
							onChangeText={setPort}
							placeholder="3000"
							placeholderTextColor={C.faint}
							keyboardType="numeric"
							autoFocus
							selectTextOnFocus
						/>
					</View>
					<Pressable
						style={[styles.previewOpenBtn, !host && styles.previewOpenBtnDisabled]}
						onPress={onOpen}
						disabled={!host}
						hitSlop={6}
					>
						<Text style={styles.previewOpenText}>{ssh ? "Open preview" : "Open in browser"}</Text>
					</Pressable>
				</Pressable>
			</Pressable>
		</Modal>
	);
}

// The floating top and bottom bars' heights before they measure themselves,
// so the first frame doesn't jump.
const TOP_INSET_GUESS = STATUS_BAR + 56;
const BOTTOM_INSET_GUESS = TAB_PILL_HEIGHT + 36;

// ── Shell — status dot (left) · project switcher (center) · Lead chat (right) on top,
// floating tab pill + new-task bubble at the bottom, and Home / Board / Mission / Loops in between ──

/** A box that runs another Ateam than this app: the banner over the board. */
interface SkewNotice {
	/** The box, named when the phone holds more than one; else null. */
	label: string | null;
	/** Its protocol version. */
	version: number;
	/** An update came back on the same version: the box already runs the newest
	 *  release, and it's this app that is ahead of it. */
	atLatest: boolean;
	updating: boolean;
	/** Why the last update attempt failed. Cleared at the start of the next one. */
	error: string | null;
	onUpdate: () => void;
	/** Hide the banner for this box version (it returns when the version changes). */
	onDismiss: () => void;
}

/** The banner's words for a box on another Ateam than this app. */
function skewText(n: SkewNotice): string {
	const box = n.label ?? "This box";
	if (n.version >= PROTOCOL_VERSION) {
		return `${box} runs a newer Ateam (v${n.version}) that needs a newer Ateam Go. Update it from the App Store.`;
	}
	return n.atLatest
		? `${box} is on the latest Ateam release (v${n.version}). This app is ahead of it; the next release clears this.`
		: `${box} runs an older Ateam (v${n.version}). It works, but newer features will misbehave.`;
}

/** Where a screen that needs one box stands: the box's own api once it answers,
 *  else what reaching it is doing (the screen waits in place, then remounts). */
interface BoxView {
	/** The box's own api; null while it is being reached. */
	api: AteamApi | null;
	/** Bumps on every connect: keys the screen so it remounts onto the fresh api. */
	gen: number;
	/** What reaching it is doing right now (connect-steps in @ateam/protocol), if anything. */
	status: string | null;
	/** Why the last wake failed, until a wake or a connect succeeds. */
	wakeError: string | null;
}

/** The open task's box. */
interface OpenTaskView extends BoxView {
	/** Its name, for the terminal's bar; null with a single box, as on the rows. */
	box: string | null;
}

/** The box terminal: one box's shell, outside every project. */
interface BoxTerminalView extends BoxView {
	title: string;
	onUpdateBox: () => void;
	updating: boolean;
	updateError: string | null;
	boxAtLatest: boolean;
	/** A command to type in once it's open (Finish setting up's sign-in). */
	run: string | null;
	onRan: () => void;
}

const EDGE_SWIPE_ZONE = 36;

/** iOS-style left-edge swipe right to dismiss a covering screen (Lead chat). */
function EdgeSwipeDismiss({
	leftOffset = 0,
	onDismiss,
	children,
}: {
	/** X offset of this container's left edge in window coordinates (sidebar width on iPad). */
	leftOffset?: number;
	onDismiss: () => void;
	children: ReactNode;
}) {
	const x = useRef(new Animated.Value(0)).current;
	const widthRef = useRef(360);
	const leftRef = useRef(leftOffset);
	leftRef.current = leftOffset;
	const dismissRef = useRef(onDismiss);
	dismissRef.current = onDismiss;
	const closing = useRef(false);

	const pan = useRef(
		PanResponder.create({
			onMoveShouldSetPanResponderCapture: (_, g) =>
				!closing.current &&
				g.x0 - leftRef.current <= EDGE_SWIPE_ZONE &&
				g.dx > 10 &&
				g.dx > Math.abs(g.dy) * 1.3,
			onPanResponderTerminationRequest: () => false,
			onPanResponderGrant: () => {
				Keyboard.dismiss();
			},
			onPanResponderMove: (_, g) => {
				x.setValue(Math.max(0, g.dx));
			},
			onPanResponderRelease: (_, g) => {
				const w = Math.max(200, widthRef.current);
				if (g.dx > w * 0.28 || g.vx > 0.5) {
					closing.current = true;
					Animated.timing(x, {
						toValue: w,
						duration: 180,
						easing: Easing.out(Easing.cubic),
						useNativeDriver: true,
					}).start(() => dismissRef.current());
				} else {
					Animated.spring(x, {
						toValue: 0,
						useNativeDriver: true,
						bounciness: 0,
						speed: 22,
					}).start();
				}
			},
			onPanResponderTerminate: () => {
				if (closing.current) return;
				Animated.spring(x, {
					toValue: 0,
					useNativeDriver: true,
					bounciness: 0,
					speed: 22,
				}).start();
			},
		}),
	).current;

	return (
		<Animated.View
			style={[styles.edgeSwipeWrap, { transform: [{ translateX: x }] }]}
			onLayout={(e) => {
				const w = e.nativeEvent.layout.width;
				if (w > 0) widthRef.current = w;
			}}
			{...pan.panHandlers}
		>
			{children}
		</Animated.View>
	);
}

function Shell({
	sidebarCollapsed,
	onToggleSidebar,
	connColor,
	connLabel,
	projects,
	selectedKey,
	allProjects,
	onSelectProject,
	onSelectAllProjects,
	onTargetProject,
	agents,
	accountsSnapshot,
	headerQuota,
	taskPreferences,
	tasks,
	shown,
	placeOf,
	loading,
	creating,
	onOpenConnection,
	onOpenTask,
	onCreate,
	effortProjectId,
	modelSupported,
	launchEffortNotice,
	onAddProject,
	notice,
	api,
	apiForTask,
	tab,
	onTab,
	loops,
	onNewLoop,
	onNewTask,
	newTaskSeq,
	onTaskGone,
	onEditLoop,
	onLoopsChanged,
	openTask,
	openTaskView,
	openTaskFocus,
	onCloseTask,
	onExpandTask,
	boxTerminal,
	onCloseBoxTerminal,
	snack,
	onOpenSnack,
	onDismissSnack,
	runOn,
	lead,
	leadLabel,
	leadNotice,
	leadControl,
	leadHistoryToggle,
	historyVersion,
	relaySession,
	leadReadOnly,
	mainChat,
	leadChatKey,
	leadView,
	boxVersion,
	leadOpen,
	onLead,
	leadBadge,
	onUpdateLeadBox,
	callKeyMissing,
	onAddCallKey,
	updatingLeadBox,
	onStartProposal,
	onAnswerQuestion,
	onAnswerTaskQuestion,
}: {
	sidebarCollapsed: boolean;
	onToggleSidebar: () => void;
	connColor: string;
	/** Short label beside the top-left dot when in Demo or Offline, so the way to Boxes is clear. */
	connLabel?: string | null;
	projects: ProjectRow[];
	selectedKey: string | null;
	allProjects: boolean;
	onSelectProject: (key: string) => void;
	onSelectAllProjects: () => void;
	/** Re-targets New task / New loop without leaving All projects. */
	onTargetProject: (key: string) => void;
	/** The agents on the box a new task would run on. */
	agents: AgentDTO[];
	/** Accounts and live quotas on the box a new task would run on. */
	accountsSnapshot?: AccountsSnapshotDTO | null;
	/** Compact quota rings shown in the board header's right slot. */
	headerQuota?: ReactNode;
	taskPreferences: TaskPreferences;
	/** Every task on every box. */
	tasks: TaskDTO[];
	/** The sidebar's + beside Tasks: the composer is asked to take the keyboard. */
	onNewTask: () => void;
	/** Counts those asks (Composer `newTaskSeq`). */
	newTaskSeq: number;
	/** A task was deleted or archived from its swipe: it leaves the board now. */
	onTaskGone: (id: string) => void;
	/** The selected project's tasks, from every box it's on. */
	shown: TaskDTO[];
	/** Where a task runs: its box when it isn't the Lead's, and whether that box is away. */
	placeOf: (task: TaskDTO) => TaskPlace;
	loading: boolean;
	creating: boolean;
	onOpenConnection: () => void;
	onOpenTask: (task: TaskDTO) => void;
	onCreate: (input: ComposerSubmit) => Promise<string | null>;
	effortProjectId?: string;
	modelSupported?: boolean;
	launchEffortNotice?: string;
	onAddProject: () => void;
	/** A box that runs another Ateam than this app; null when none does. */
	notice: SkewNotice | null;
	/** The merged board's api (src/fleet.ts): every box at once. */
	api: AteamApi;
	/** Box-scoped API for a task, used when a call (e.g. file upload) carries no routable id. */
	apiForTask: (taskId: string) => AteamApi | null;
	tab: Tab;
	onTab: (tab: Tab) => void;
	/** The selected project's loops. */
	loops: LoopDTO[];
	onNewLoop: () => void;
	onEditLoop: (loop: LoopDTO) => void;
	/** A loop changed from the Loops tab: read the board's loops again. */
	onLoopsChanged: () => void;
	/** The task whose terminal fills the view under the navbar, if any. */
	openTask: TaskDTO | null;
	/** Its box, for the terminal. */
	openTaskView: OpenTaskView;
	/** Whether that terminal should open with the keyboard up (expanded from a tile). */
	openTaskFocus: boolean;
	onCloseTask: () => void;
	/** Expand a Mission Control tile: open its terminal ready to type. */
	onExpandTask: (task: TaskDTO) => void;
	/** The box terminal filling the view under the navbar, if one is open. */
	boxTerminal: BoxTerminalView | null;
	onCloseBoxTerminal: () => void;
	/** Name of the task just started in the background, for the composer's snackbar. */
	snack: string | null;
	onOpenSnack: () => void;
	onDismissSnack: () => void;
	/** The Lead box's Lead for the composer's Task/Lead switch; absent when it has none. */
	composerLead?: LeadClient;
	/** The composer sent a message to the Lead (`open`: show the chat). */
	onLeadSent: (open: boolean) => void;
	/** The composer's Run on, when the project is on more than one box. */
	runOn?: RunOn;
	/** The Lead box's own Lead chat (src/LeadScreen.tsx). */
	lead: LeadClient | null;
	/** The Lead box, named when the phone holds more than one; else null. */
	leadLabel: string | null;
	leadNotice?: string;
	leadControl?: { label: string; run(): Promise<void> };
	leadHistoryToggle?: { label: string; run(): void };
	historyVersion?: string;
	relaySession?: string;
	leadReadOnly?: boolean;
	mainChat?: ReturnType<typeof mainChatClient> | null;
	leadChatKey: string | null;
	/** The Lead box while it is being reached; null once it answers. */
	leadView: (BoxView & { title: string }) | null;
	/** The Lead box's protocol version, skewed or not. */
	boxVersion: number;
	/** The Lead chat covers the tabs (the button in the header's right corner). */
	leadOpen: boolean;
	onLead: (open: boolean) => void;
	/** The dot on the Lead button (src/lead-badge.ts). */
	leadBadge: LeadBadge;
	onUpdateLeadBox: () => void;
	/** Whether the Lead's box has no OpenAI key for calls, and its AI keys page. */
	callKeyMissing?: () => Promise<boolean>;
	onAddCallKey?: () => void;
	updatingLeadBox: boolean;
	/** "Start it" on one of the Lead's proposals. */
	onStartProposal: (item: ProposalItem) => void;
	onAnswerQuestion?: LeadClient["answer"];
	/** Answers the open task's question, from the line above its terminal. */
	onAnswerTaskQuestion: (input: QuestionAnswer) => Promise<unknown>;
}) {
	const { width } = useWindowDimensions();
	const wide = width >= SIDEBAR_MIN_WINDOW;
	const sidebar = wide && !sidebarCollapsed;
	// Home becomes the navigator on wide windows; its main view is the board.
	// Derive this instead of changing tab state during rotation/Split View.
	const contentTab = wide && tab === "home" ? "board" : tab;
	// Remember the last non-Mission tab so Mission Control's KeyBar returns to it.
	const [missionReturnTab, setMissionReturnTab] = useState<Tab>(wide ? "board" : "home");
	useEffect(() => {
		if (contentTab !== "mission") setMissionReturnTab(contentTab);
	}, [contentTab]);
	const missionBackTab: Tab = wide && missionReturnTab === "home" ? "board" : missionReturnTab;
	const leaveDetail = () => {
		onCloseTask();
		onCloseBoxTerminal();
		onLead(false);
	};
	const selectSidebarProject = (key: string) => {
		leaveDetail();
		onSelectProject(key);
	};
	const selectSidebarAllProjects = () => {
		leaveDetail();
		onSelectAllProjects();
	};
	const projectNameById = useMemo(
		() => new Map(projects.flatMap((p) => p.members.map((m) => [m.id, p.name] as const))),
		[projects],
	);
	const projectNameOf = useCallback(
		(projectId: string | null) =>
			allProjects && projectId ? (projectNameById.get(projectId) ?? null) : null,
		[allProjects, projectNameById],
	);
	// The Board card swiped open, if any: one at a time.
	const [swipedCard, setSwipedCard] = useState<string | null>(null);
	const [missionSession, setMissionSession] = useState<SessionDTO | undefined>();
	useEffect(() => {
		if (!openTask) setMissionSession(undefined);
	}, [openTask]);
	const [missionMode, setMissionMode] = useState<"tasks" | "loops">("tasks");
	const missionViews = useRef(new Map<string, MissionViewState>());
	const missionScope = `${allProjects ? "all" : selectedKey}:${missionMode}`;
	let missionMemory = missionViews.current.get(missionScope);
	if (!missionMemory) {
		missionMemory = { sessions: {} };
		missionViews.current.set(missionScope, missionMemory);
	}
	const [missionJump, setMissionJump] = useState<{ id: string; seq: number } | null>(null);
	// A full terminal (a task's, or a box's) covers the tab's content. The Lead
	// covers it too, under a task opened from one of its chips: closing the task
	// comes back to the chat.
	const covered = openTask !== null || boxTerminal !== null;
	const showLead = leadOpen && !covered;
	const showTab = !covered && !leadOpen;
	const sidebarList = useSidebarTasks(
		api,
		projects,
		selectedKey,
		shown,
		loops,
		wide || (showTab && contentTab === "home"),
		allProjects,
	);
	const missionTasks = useMemo(() => {
		const byId = new Map(shown.map((t) => [t.id, t]));
		const ids =
			missionMode === "loops"
				? [...sidebarList.loopTaskIds]
				: sidebarTileOrder(sidebarList.groups, sidebarList.ordered);
		return ids.flatMap((id) => {
			const task = byId.get(id);
			return task ? [task] : [];
		});
	}, [shown, sidebarList.loopTaskIds, missionMode, sidebarList.groups, sidebarList.ordered]);
	// On a call with the Lead, its button says so from every screen.
	const onCall = useLeadCall().state !== "off";
	// Track keyboard height at Shell level so the on-demand composer rides up
	// flush on top of the keyboard without missing mount-time keyboardWillShow.
	const kb = useKeyboardHeight();
	// The composer is hidden by default and opened on demand from the bottom + bubble
	// (or Mission Control's / the iPad sidebar's +).
	const [composerOpen, setComposerOpen] = useState(false);
	const composerClosing = useRef(false);
	const sheetSlide = useRef(new Animated.Value(180)).current;
	const backdropOpacity = useRef(new Animated.Value(0)).current;
	const sheetTranslateY = useMemo(
		() => Animated.add(Animated.multiply(kb.height, -1), sheetSlide),
		[kb.height, sheetSlide],
	);
	const openComposer = useCallback(() => {
		composerClosing.current = false;
		sheetSlide.stopAnimation();
		backdropOpacity.stopAnimation();
		sheetSlide.setValue(180);
		backdropOpacity.setValue(0);
		setComposerOpen(true);
		onNewTask();
	}, [backdropOpacity, onNewTask, sheetSlide]);
	const closeComposer = useCallback(() => {
		if (composerClosing.current) return;
		composerClosing.current = true;
		Keyboard.dismiss();
		sheetSlide.stopAnimation();
		backdropOpacity.stopAnimation();
		Animated.parallel([
			Animated.timing(sheetSlide, {
				toValue: 180,
				duration: 200,
				easing: KEYBOARD_EASING,
				useNativeDriver: true,
			}),
			Animated.timing(backdropOpacity, {
				toValue: 0,
				duration: 180,
				useNativeDriver: true,
			}),
		]).start(() => {
			if (!composerClosing.current) return;
			composerClosing.current = false;
			setComposerOpen(false);
		});
	}, [backdropOpacity, sheetSlide]);
	useEffect(() => {
		if (!showTab) {
			composerClosing.current = false;
			setComposerOpen(false);
		}
	}, [showTab]);
	// Reveal the composer in sync with the keyboard rising (with a brief fallback
	// when a hardware keyboard is attached and no soft keyboard opens).
	useEffect(() => {
		if (!composerOpen || composerClosing.current) return;
		const reveal = () => {
			Animated.parallel([
				Animated.timing(sheetSlide, {
					toValue: 0,
					duration: 250,
					easing: KEYBOARD_EASING,
					useNativeDriver: true,
				}),
				Animated.timing(backdropOpacity, {
					toValue: 1,
					duration: 200,
					useNativeDriver: true,
				}),
			]).start();
		};
		if (kb.visible) {
			reveal();
			return;
		}
		const fallback = setTimeout(reveal, 120);
		return () => clearTimeout(fallback);
	}, [backdropOpacity, composerOpen, kb.visible, sheetSlide]);
	// The top and bottom bars float over scrolling lists (with TopFade / BottomFade),
	// padded by their measured heights. Single terminals and Mission Control open in
	// full-height mode without the Home project/box nav bar or bottom dock.
	const [topInset, setTopInset] = useState(TOP_INSET_GUESS);
	const [bottomInset, setBottomInset] = useState(BOTTOM_INSET_GUESS);
	const inTerminal = Boolean(openTask || boxTerminal);
	const inMission = showTab && contentTab === "mission";
	const hideTopNav = inTerminal || inMission;
	const terminalDisconnected = Boolean(
		(openTask && !openTaskView.api) || (boxTerminal && !boxTerminal.api),
	);
	const [showBoxPop, setShowBoxPop] = useState(terminalDisconnected);
	const boxPopAnim = useRef(new Animated.Value(terminalDisconnected ? 1 : 0)).current;
	useEffect(() => {
		if (terminalDisconnected) {
			setShowBoxPop(true);
			Animated.spring(boxPopAnim, {
				toValue: 1,
				useNativeDriver: true,
				damping: 18,
				stiffness: 240,
			}).start();
			return;
		}
		Animated.timing(boxPopAnim, {
			toValue: 0,
			duration: 180,
			useNativeDriver: true,
		}).start(({ finished }) => {
			if (finished) setShowBoxPop(false);
		});
	}, [boxPopAnim, terminalDisconnected]);
	const listUnder =
		showTab && (contentTab === "board" || contentTab === "home" || contentTab === "loops");
	return (
		<KeyboardAvoidingView
			style={styles.shellRoot}
			behavior={Platform.OS === "ios" ? "padding" : undefined}
			enabled={(inTerminal || inMission || showLead) && !composerOpen}
		>
			<StatusBar barStyle="light-content" backgroundColor={C.bg} />
			<View style={styles.shellColumns}>
				{wide && (
					<View
						style={[styles.sidebar, sidebarCollapsed && styles.sidebarRail]}
						testID="project-task-sidebar"
					>
						<View style={[styles.sidebarHeader, sidebarCollapsed && styles.sidebarHeaderRail]}>
							{/* Collapsed, the rail lists the projects as tiles instead. */}
							{sidebar && (
								<ProjectSwitcher
									style={styles.sidebarSwitcher}
									projects={projects}
									selectedKey={selectedKey}
									all={allProjects}
									onSelect={selectSidebarProject}
									onSelectAll={selectSidebarAllProjects}
									onAdd={onAddProject}
								/>
							)}
							<Pressable
								style={styles.sidebarToggle}
								onPress={onToggleSidebar}
								accessibilityRole="button"
								accessibilityLabel={sidebar ? "Collapse sidebar" : "Expand sidebar"}
								accessibilityState={{ expanded: sidebar }}
							>
								<Feather name="sidebar" size={20} color={sidebar ? C.ink : C.muted} />
							</Pressable>
						</View>
						<HomeScreen
							key={allProjects ? "all" : (selectedKey ?? "none")}
							api={api}
							list={sidebarList}
							sidebar
							rail={sidebarCollapsed}
							projects={projects}
							selectedKey={selectedKey}
							allProjects={allProjects}
							onSelectProject={selectSidebarProject}
							onSelectAllProjects={selectSidebarAllProjects}
							placeOf={placeOf}
							onAddProject={onAddProject}
							tasks={shown}
							loops={loops}
							loading={loading}
							selectedTaskId={
								openTask?.id ?? (contentTab === "mission" ? missionJump?.id : undefined)
							}
							onOpenTask={(task) => {
								if (contentTab === "mission" && showTab) {
									setMissionMode(sidebarList.loopTaskIds.has(task.id) ? "loops" : "tasks");
									setMissionJump((j) => ({ id: task.id, seq: (j?.seq ?? 0) + 1 }));
								} else {
									leaveDetail();
									onOpenTask(task);
								}
							}}
							onOpenLoops={() => {
								leaveDetail();
								onTab("loops");
							}}
							onNewLoop={onNewLoop}
							onNewTask={() => {
								leaveDetail();
								openComposer();
							}}
							onTaskGone={onTaskGone}
						/>
					</View>
				)}
				{/* Keep the main pane mounted when the sidebar appears/disappears. */}
				<View key="main" style={styles.shellMain} testID="main-pane">
					{!hideTopNav && (
						<View style={styles.topBar} onLayout={(e) => setTopInset(e.nativeEvent.layout.height)}>
							{/* Only behind a list: elsewhere the bar has nothing under it to fade. */}
							{listUnder && <TopFade height={topInset} />}
							<View style={styles.boardHeader}>
								<Pressable
									style={[styles.statusHit, connLabel && styles.statusHitLabeled]}
									onPress={onOpenConnection}
									hitSlop={10}
									accessibilityRole="button"
									accessibilityLabel={connLabel ? `Boxes, ${connLabel}` : "Boxes"}
								>
									{connLabel ? (
										<View style={styles.statusPill}>
											<Feather name="server" size={14} color={connColor} />
											<Text style={styles.statusPillText}>{connLabel}</Text>
										</View>
									) : (
										<Feather name="server" size={19} color={connColor} />
									)}
								</Pressable>
								<View style={styles.headerCenter}>
									{!sidebar && (
										<ProjectSwitcher
											centered
											projects={projects}
											selectedKey={selectedKey}
											all={allProjects}
											onSelect={selectSidebarProject}
											onSelectAll={selectSidebarAllProjects}
											onAdd={onAddProject}
										/>
									)}
								</View>
								{/* Matches the left slot's width so the project dropdown stays centered;
								    while Lead chat covers the tabs, closes it back to the board. */}
								{showLead ? (
									<Pressable
										style={[styles.cornerHit, connLabel && styles.statusHitLabeled]}
										onPress={() => onLead(false)}
										hitSlop={10}
										accessibilityRole="button"
										accessibilityLabel="Close Lead chat"
									>
										<Feather name="x" size={20} color={C.ink} />
									</Pressable>
								) : headerQuota ? (
									<View style={styles.headerQuotaWrap}>{headerQuota}</View>
								) : (
									<View style={[styles.cornerHit, connLabel && styles.statusHitLabeled]} />
								)}
							</View>

							{/* The board still works on a skewed box, so this states the risk and offers
				    the one fix, rather than blocking the way the handshake used to. A box
				    AHEAD of the app can't be fixed from here: updating it would only take it
				    further away, so that case just explains itself. */}
							{notice && (
								<View style={styles.skewBar}>
									<Text style={styles.skewText}>{skewText(notice)}</Text>
									{notice.version < PROTOCOL_VERSION && !notice.atLatest && (
										<Pressable
											style={[styles.skewBtn, notice.updating && styles.skewBtnBusy]}
											onPress={notice.onUpdate}
											disabled={notice.updating}
										>
											<Text style={styles.skewBtnText}>
												{notice.updating ? "Updating…" : "Update box"}
											</Text>
										</Pressable>
									)}
									<Pressable onPress={notice.onDismiss} hitSlop={10} accessibilityLabel="Dismiss">
										<Feather name="x" size={16} color={C.amber} />
									</Pressable>
								</View>
							)}
							{notice?.error && (
								<View style={styles.skewErrorBar}>
									<Text style={styles.skewErrorText}>{notice.error}</Text>
								</View>
							)}
						</View>
					)}
					{!listUnder && (
						<View
							style={{
								height: hideTopNav ? STATUS_BAR : topInset,
								backgroundColor: inMission ? "#000" : undefined,
							}}
						/>
					)}
					{inTerminal && showBoxPop && (
						<Animated.View
							pointerEvents="box-none"
							style={[
								styles.boxPopWrap,
								{
									opacity: boxPopAnim,
									transform: [
										{
											translateX: boxPopAnim.interpolate({
												inputRange: [0, 1],
												outputRange: [-72, 0],
											}),
										},
									],
								},
							]}
						>
							<GlassPill style={styles.boxPopPill}>
								<Pressable
									style={styles.boxPopHit}
									onPress={onOpenConnection}
									hitSlop={8}
									accessibilityRole="button"
									accessibilityLabel="Box disconnected. Open Boxes"
								>
									<Feather name="server" size={16} color={C.amber} />
									<Text style={styles.boxPopText}>Boxes</Text>
									<Feather name="chevron-right" size={13} color={C.muted} />
								</Pressable>
							</GlassPill>
						</Animated.View>
					)}
					{openTask && launchEffortNotice && (
						<Text accessibilityLiveRegion="polite" style={styles.launchEffortNotice}>
							{launchEffortNotice}
						</Text>
					)}

					{/* Keep the native terminal mounted across box disconnects/sleeps so the last
					    painted frame stays visible behind a frosted glass blur overlay instead of
					    flashing a black reconnecting screen; reattaches cleanly once api returns. */}
					{openTask && USE_NATIVE_TERMINAL ? (
						<NativeTerminalScreen
							key={openTask.id}
							api={openTaskView.api}
							task={tasks.find((t) => t.id === openTask.id) ?? openTask}
							place={openTaskView.box}
							onClose={onCloseTask}
							autoFocus={openTaskFocus}
							initialSession={missionSession?.taskId === openTask.id ? missionSession : undefined}
							backIcon={<TabIcon tab={contentTab} size={16} color={C.ink} />}
							reconnectStatus={openTaskView.status}
							wakeError={openTaskView.wakeError}
							waiting={(() => {
								const live = tasks.find((t) => t.id === openTask.id) ?? openTask;
								return live.question ? (
									<WaitingBar tasks={[live]} onAnswer={onAnswerTaskQuestion} />
								) : null;
							})()}
						/>
					) : openTask && !openTaskView.api ? (
						<ReconnectingTerminal
							lead={<AgentIcon agentId={openTask.agentId} size={12} />}
							title={(tasks.find((t) => t.id === openTask.id) ?? openTask).name}
							place={openTaskView.box}
							onBack={onCloseTask}
							status={openTaskView.status}
							wakeError={openTaskView.wakeError}
						/>
					) : openTask && openTaskView.api ? (
						<Term
							key={`${openTaskView.gen}:${openTask.id}`}
							api={openTaskView.api}
							task={tasks.find((t) => t.id === openTask.id) ?? openTask}
							place={openTaskView.box}
							onClose={onCloseTask}
							autoFocus={openTaskFocus}
							initialSession={missionSession?.taskId === openTask.id ? missionSession : undefined}
						/>
					) : boxTerminal ? (
						<BoxTerminalScreen
							key="box-terminal"
							api={boxTerminal.api}
							onClose={onCloseBoxTerminal}
							onUpdateBox={boxTerminal.onUpdateBox}
							updating={boxTerminal.updating}
							updateError={boxTerminal.updateError}
							boxAtLatest={boxTerminal.boxAtLatest}
							run={boxTerminal.run}
							onRan={boxTerminal.onRan}
							backIcon={<TabIcon tab={contentTab} size={16} color={C.ink} />}
							reconnectStatus={boxTerminal.status}
							wakeError={boxTerminal.wakeError}
						/>
					) : null}
					{showTab && contentTab === "board" && (
						<ScrollView
							style={styles.board}
							contentContainerStyle={[
								styles.boardContent,
								{ paddingTop: topInset + 16, paddingBottom: bottomInset + 16 },
							]}
							scrollIndicatorInsets={{ top: topInset, bottom: bottomInset }}
							showsVerticalScrollIndicator={false}
							keyboardShouldPersistTaps="handled"
							onScrollBeginDrag={() => setSwipedCard(null)}
						>
							<View style={styles.contentColumn}>
								{loading && shown.length === 0 ? (
									<View style={styles.centerPad}>
										<ActivityIndicator color={C.ink} />
										<Text style={styles.footnote}>loading board…</Text>
									</View>
								) : shown.length === 0 ? (
									<View style={styles.centerPad}>
										<Text style={styles.footnote}>no tasks yet — start one below</Text>
									</View>
								) : (
									COLUMNS.map((col) => {
										const inCol = shown.filter((t) => t.column === col.key);
										if (inCol.length === 0) return null;
										return (
											<View key={col.key} style={styles.zone}>
												<View style={styles.eyebrowRow}>
													<View style={[styles.tick, { backgroundColor: col.tint }]} />
													<Text style={styles.eyebrow}>{col.label}</Text>
													<Text style={styles.eyebrowCount}>{inCol.length}</Text>
												</View>
												{inCol.map((t) => {
													const place = placeOf(t);
													// A task whose box is asleep or not answering can't be
													// changed from here.
													const actions = place.away
														? []
														: taskSwipeActions(api, t, { gone: onTaskGone });
													return (
														<SwipeActions
															key={t.id}
															style={styles.cardSwipe}
															actions={actions}
															open={swipedCard === t.id}
															onOpenChange={(open) => setSwipedCard(open ? t.id : null)}
														>
															<TaskCard
																task={t}
																tint={col.tint}
																place={place}
																projectName={projectNameOf(t.projectId)}
																onOpen={() => onOpenTask(t)}
																actions={actions}
															/>
														</SwipeActions>
													);
												})}
											</View>
										);
									})
								)}
							</View>
						</ScrollView>
					)}
					{showTab && contentTab === "home" && (
						<HomeScreen
							key={allProjects ? "all" : (selectedKey ?? "none")}
							api={api}
							list={sidebarList}
							projects={projects}
							selectedKey={selectedKey}
							allProjects={allProjects}
							onSelectProject={onSelectProject}
							onSelectAllProjects={onSelectAllProjects}
							placeOf={placeOf}
							onAddProject={onAddProject}
							onTaskGone={onTaskGone}
							tasks={shown}
							loops={loops}
							loading={loading}
							onOpenTask={onOpenTask}
							onOpenLoops={() => onTab("loops")}
							onNewLoop={onNewLoop}
							topInset={topInset}
							bottomInset={bottomInset}
						/>
					)}
					{showTab && contentTab === "mission" && (
						<MissionScreen
							key={missionScope}
							memory={missionMemory}
							api={api}
							apiForTask={apiForTask}
							projectName={allProjects ? projectNameOf : undefined}
							tasks={missionTasks}
							agents={agents}
							scope={allProjects ? "all" : (selectedKey ?? "all")}
							mode={missionMode}
							onMode={(mode) => {
								setMissionJump(null);
								setMissionMode(mode);
							}}
							onExpand={(task, session) => {
								setMissionJump(null);
								setMissionSession(session);
								onExpandTask(task);
							}}
							onClose={() => onTab(missionBackTab)}
							backIcon={<TabIcon tab={missionBackTab} size={18} color={C.ink} />}
							onNewTask={openComposer}
							onNewLoop={onNewLoop}
							onOpenLead={() => {
								onCloseTask();
								onCloseBoxTerminal();
								onLead(true);
							}}
							onCall={onCall}
							leadBadge={leadBadge}
							jump={missionJump}
							onJumpMissing={(id) => {
								const task = shown.find((t) => t.id === id);
								if (task) onOpenTask(task);
							}}
						/>
					)}
					{showLead && (
						<EdgeSwipeDismiss
							leftOffset={wide ? (sidebarCollapsed ? SIDEBAR_RAIL_WIDTH : SIDEBAR_WIDTH) : 0}
							onDismiss={() => onLead(false)}
						>
							{leadView ? (
								<ReconnectingTerminal
									lead={<Feather name="message-circle" size={12} color={C.ink} />}
									title={leadView.title}
									onBack={() => onLead(false)}
									status={leadView.status}
									wakeError={leadView.wakeError}
								/>
							) : (
								<LeadScreen
									key={leadChatKey ?? "unavailable"}
									chatKey={leadChatKey ?? ""}
									notice={leadNotice}
									control={leadControl}
									historyToggle={leadHistoryToggle}
									historyVersion={historyVersion}
									relaySession={relaySession}
									readOnly={leadReadOnly}
									mainChat={mainChat}
									lead={lead}
									boxLabel={leadLabel}
									supported={boxSupports("lead", boxVersion)}
									boxVersion={boxVersion}
									tasks={tasks}
									onOpenTask={onOpenTask}
									onUpdateBox={onUpdateLeadBox}
									updating={updatingLeadBox}
									onStartProposal={onStartProposal}
									onAnswerQuestion={onAnswerQuestion}
									callKeyMissing={callKeyMissing}
									onAddCallKey={onAddCallKey}
								/>
							)}
						</EdgeSwipeDismiss>
					)}
					{showTab && contentTab === "loops" && (
						<LoopsScreen
							api={api}
							loops={loops}
							tasks={shown}
							projectName={allProjects ? projectNameOf : undefined}
							onOpenTask={onOpenTask}
							onCreate={onNewLoop}
							onEdit={onEditLoop}
							onChanged={onLoopsChanged}
							topInset={topInset}
							bottomInset={bottomInset}
						/>
					)}
					{!listUnder && showTab && !inMission && <View style={{ height: bottomInset }} />}

					{inMission && snack && !composerOpen && (
						<View pointerEvents="box-none" style={styles.missionSnackWrap}>
							<ComposerSnack snack={snack} onOpen={onOpenSnack} onDismiss={onDismissSnack} />
						</View>
					)}

					{showTab && !inMission && !composerOpen && (
						<View
							pointerEvents="box-none"
							style={styles.bottomBar}
							onLayout={(e) => setBottomInset(e.nativeEvent.layout.height)}
						>
							{listUnder && <BottomFade height={bottomInset} />}
							{snack ? (
								<ComposerSnack snack={snack} onOpen={onOpenSnack} onDismiss={onDismissSnack} />
							) : null}
							<View pointerEvents="box-none" style={styles.bottomDock}>
								<TabStrip
									tab={contentTab}
									hideHome={wide}
									onChange={(t) => {
										onCloseTask();
										onCloseBoxTerminal();
										onLead(false);
										onTab(t);
									}}
								/>
								<GlassPill style={styles.plusBubble}>
									<Pressable
										style={styles.plusHit}
										onPress={() => {
											onCloseTask();
											onCloseBoxTerminal();
											onLead(true);
										}}
										hitSlop={6}
										accessibilityRole="button"
										accessibilityLabel={
											onCall
												? "Lead chat, on a call"
												: leadBadge === "waiting"
													? "Lead chat, waiting on you"
													: leadBadge === "new"
														? "Lead chat, new messages"
														: "Lead chat"
										}
									>
										<View>
											{onCall ? (
												<Feather name="phone" size={18} color={C.green} />
											) : (
												<Feather name="message-circle" size={19} color={C.ink} />
											)}
											{leadBadge && (
												<View
													style={[
														styles.leadDot,
														leadBadge === "waiting" && { backgroundColor: C.amber },
													]}
												/>
											)}
										</View>
									</Pressable>
								</GlassPill>
								<GlassPill style={styles.plusBubble}>
									<Pressable
										style={styles.plusHit}
										onPress={openComposer}
										hitSlop={6}
										accessibilityRole="button"
										accessibilityLabel="New task"
									>
										<Feather name="plus" size={20} color={C.ink} />
									</Pressable>
								</GlassPill>
							</View>
						</View>
					)}

					{showTab && composerOpen && (
						<View style={styles.composerOverlay} pointerEvents="box-none">
							<Animated.View style={[styles.composerBackdrop, { opacity: backdropOpacity }]}>
								<Pressable
									style={StyleSheet.absoluteFill}
									onPress={closeComposer}
									accessibilityRole="button"
									accessibilityLabel="Dismiss new task"
								/>
							</Animated.View>
							<Animated.View
								style={[styles.composerSheet, { transform: [{ translateY: sheetTranslateY }] }]}
							>
								<Composer
									preferences={taskPreferences}
									agents={agents}
									accountsSnapshot={accountsSnapshot}
									api={api}
									effortProjectId={effortProjectId}
									modelSupported={modelSupported}
									busy={creating}
									onSubmit={onCreate}
									snack={snack}
									onOpenSnack={onOpenSnack}
									onDismissSnack={onDismissSnack}
									runOn={runOn}
									projectPicker={
										allProjects && projects.length > 1
											? { options: projects, value: selectedKey, onChange: onTargetProject }
											: undefined
									}
									newTaskSeq={newTaskSeq}
									autoFocus
									keyboardUp={kb.visible}
									onClose={closeComposer}
								/>
							</Animated.View>
						</View>
					)}
				</View>
			</View>
		</KeyboardAvoidingView>
	);
}

export default function App() {
	// null until storage answers; a tap made meanwhile wins over the saved value.
	const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean | null>(null);
	useColorScheme(); // reserved: theme-aware later
	const [view, setView] = useState<"connect" | "board">("connect");
	// The connection screen shows the Boxes list (src/BoxesScreen.tsx), Get started when
	// there's no box yet (src/GetStartedScreen.tsx), the Add a box chooser ("choose"),
	// the form for connecting or editing one, or Create a box (src/CreateBoxScreen.tsx).
	const [connectScreen, setConnectScreen] = useState<"list" | "choose" | "form" | "create">("list");
	// Where tapping Back on the manual form returns: Boxes when editing, chooser or Create
	// when coming from those paths.
	const [formReturnTo, setFormReturnTo] = useState<"list" | "choose" | "create">("list");
	const [boxes, setBoxes] = useState<SavedBox[]>([]);
	const boxesRef = useRef<SavedBox[]>([]);
	// The saved box the form is editing, by its key.
	const [editingKey, setEditingKey] = useState<string | null>(null);
	const [inlinePairBox, setInlinePairBox] = useState<SavedConnection | null>(null);
	const [pendingPair, setPendingPair] = useState<PairLink[] | null>(null);
	const [swipeOpenKey, setSwipeOpenKey] = useState<string | null>(null);
	// Which of Home / Board / Mission Control / Loops is showing.
	const [tab, setTab] = useState<Tab>("home");
	const [loops, setLoops] = useState<LoopDTO[]>([]);
	// The loop form modal: null closed, `editing` null for a new loop.
	const [loopForm, setLoopForm] = useState<{
		editing: LoopDTO | null;
		/** Opened from one of the Lead's proposals: filled in, and marked created on save. */
		proposal?: {
			id: string;
			source: string;
			relaySource?: string;
			relayId?: string;
			projectId: string;
			draft: LoopDraft;
		};
	} | null>(null);
	// A task the Lead proposed, open in its New task sheet.
	const [proposalSheet, setProposalSheet] = useState<
		(ProposalItem & { source: string; relaySource?: string; relayId?: string }) | null
	>(null);
	// The form: the box being added or edited.
	const [host, setHost] = useState("");
	const [port, setPort] = useState("8787");
	const [sshForm, setSSHForm] = useState<SSHForm>(emptySSHForm);
	// The provider a new box was made at (Create a box), for the form's hints.
	const [formSetup, setFormSetup] = useState<SSHSetup | null>(null);
	// Waking a sleeping box through its provider before connecting (packages/protocol/src/wake.ts).
	// The provider and the box's inputs ride on the saved box; the provider's account
	// inputs (its key) live in the Keychain and are only ever held here, in a ref,
	// never in render state.
	const [providerId, setProviderId] = useState<string | null>(null);
	const [boxValues, setBoxValues] = useState<InputValues>({});
	const [accountSaved, setAccountSaved] = useState<Record<string, boolean>>({});
	const [waking, setWaking] = useState<string | null>(null);
	const [formBusy, setFormBusy] = useState(false);
	// The connection screen's own error: the form's connect, a key that didn't save.
	const [error, setError] = useState<string | null>(null);
	// Why the form opened from a tap on a box (a key or name it needs to be woken).
	const [formNotice, setFormNotice] = useState<string | null>(null);
	// The form's Always on / Sleeps when idle, for a box with a provider, and whether
	// the user picked it: only a pick is sent to the box, so adding a box that exists
	// already (a second phone, a reinstall) never changes how it sleeps.
	const [formAlwaysOn, setFormAlwaysOn] = useState(true);
	const [formAlwaysOnPicked, setFormAlwaysOnPicked] = useState(false);
	const accounts = useRef<Record<string, InputValues>>({});
	// One adapter per provider and key, so its session (boxd's lasts an hour) is reused across connects.
	const wakers = useRef(new Map<string, WakeAdapter>());

	// Every saved box is on the board at once (src/fleet.ts): live, or its last-seen
	// board standing in. Each box's link (reached, kept, retried, woken) is
	// src/links.ts; `links` is where each one stands, for its card and whatever waits
	// on it. The links are made once, so what they ask of the app goes through
	// `hooks`, set again every render below.
	const [fleet] = useState(() => createFleet());
	const board = useMemo(() => buildAteamApi(fleet.rpc, mobileNative), [fleet]);
	const [links, setLinks] = useState<Record<string, BoxLink>>({});
	const hooks = useRef<LinkHooks>(NO_HOOKS);
	const [link] = useState(() =>
		createLinks({
			fleet,
			// With this phone's token for the box, when it is paired with a locked one.
			dial: async (_url, onClose, box) =>
				connect(box, {
					onClose,
					token: box.ssh ? undefined : await loadBoxToken(boxKey(box)),
					browserHost: async (url): Promise<Connection | undefined> => {
						const owner = boxesRef.current.find((b) => {
							const live = link.conn(boxKey(b));
							return (
								(!b.ssh && `ws://${boxKey(b)}` === url) ||
								(live?.info.wsAddr && `ws://${live.info.wsAddr}` === url)
							);
						});
						if (!owner) return undefined;
						if (!link.conn(boxKey(owner))) await link.connect(owner, { wake: true });
						return link.conn(boxKey(owner)) ?? undefined;
					},
					log: (event) => connLog.add(boxTitle(box), event),
					secretsHeld: onSecretsHeld,
				}),
			boxes: () => boxesRef.current,
			consented: () => consented.current,
			askConsent: (then) => hooks.current.askConsent(then),
			wakerFor: (box) => hooks.current.wakerFor(box),
			waitedOn: (key) => waitingOn.current.has(key),
			lastBoard: (key) => hooks.current.lastBoard(key),
			labelOf: (key) => hooks.current.labelOf(key),
			save: (box, replaces) => hooks.current.save(box, replaces),
			prepare: (key, c) => hooks.current.prepare(key, c),
			onConnected: (key, c) => hooks.current.onConnected(key, c),
			onLinks: setLinks,
			log: (key, event) => connLog.add(hooks.current.labelOf(key), event),
		}),
	);
	// Each box's board as last seen (src/storage.ts), what stands in while it's away.
	const kept = useRef(new Map<string, BoxSnapshot>());
	// The offline demo stands in for every box while it runs.
	const demo = useRef(false);
	// No board was kept from before (a first launch): the first box that answers
	// takes the app from Boxes to its board, as the one launch connect used to.
	const landOnBoard = useRef(false);

	// A box on another Ateam than this app: the version whose banner was dismissed,
	// per box (it comes back when the box reports a different one), and its update.
	const [skewDismissed, setSkewDismissed] = useState<Record<string, number>>({});
	const [updatingKey, setUpdatingKey] = useState<string | null>(null);
	// Why the last update failed. It renders on the BOARD, where the button lives:
	// a failed update with nowhere to show up just flashed and reverted, which is
	// exactly what an Unknown-method rejection looked like the one time it happened.
	const [updateError, setUpdateError] = useState<{ key: string; message: string } | null>(null);
	// The skew an update started from, per box. If the reconnect lands on the same
	// version, the box already had the newest release: say so instead of offering it again.
	const updateFrom = useRef(new Map<string, number | null>());
	const [atLatest, setAtLatest] = useState<Record<string, boolean>>({});

	const [tasks, setTasks] = useState<TaskDTO[]>([]);
	const [projects, setProjects] = useState<ProjectDTO[]>([]);
	// The selected project as its card key (@ateam/protocol unifyProjects): one repo,
	// on however many boxes. Kept even under All projects as the default target for New task/loop.
	const [selectedKey, setSelectedKey] = useState<string | null>(null);
	const [allProjects, setAllProjectsState] = useState(false);
	const [agentsByBox, setAgentsByBox] = useState<Record<string, AgentDTO[]>>({});
	const [accountsByBox, setAccountsByBox] = useState<Record<string, AccountsSnapshotDTO>>({});
	const accountsUnsubs = useRef<Map<string, () => void>>(new Map());
	const [quotaSheetOpen, setQuotaSheetOpen] = useState(false);
	const [quotaRefreshing, setQuotaRefreshing] = useState(false);
	useEffect(
		() => () => {
			for (const off of accountsUnsubs.current.values()) off();
			accountsUnsubs.current.clear();
		},
		[],
	);
	const [loading, setLoading] = useState(false);
	const [creating, setCreating] = useState(false);
	const [openTask, setOpenTask] = useState<TaskDTO | null>(null);
	// A task started from the composer with "stay on board": the snackbar offers
	// the way into it for a few seconds.
	const [startedTask, setStartedTask] = useState<{ task: TaskDTO; fallback?: string } | null>(null);
	useEffect(() => {
		if (!startedTask) return;
		const timer = setTimeout(() => setStartedTask(null), 6000);
		return () => clearTimeout(timer);
	}, [startedTask]);
	// The composer sent its text to the Lead and stayed on the board: the
	// snackbar offers the way into the chat for a few seconds.
	const [leadSent, setLeadSent] = useState(false);
	useEffect(() => {
		if (!leadSent) return;
		const timer = setTimeout(() => setLeadSent(false), 6000);
		return () => clearTimeout(timer);
	}, [leadSent]);
	// Tasks that just asked the user something, said in the snackbar for a few
	// seconds; the Lead button's amber dot stays until they're answered.
	const [asked, setAsked] = useState<string | null>(null);
	useEffect(() => {
		if (!asked) return;
		const timer = setTimeout(() => setAsked(null), 8000);
		return () => clearTimeout(timer);
	}, [asked]);
	const [openTaskFocus, setOpenTaskFocus] = useState(false);
	// What's open over the board that belongs to one box: its terminal, its GitHub
	// access, or adding a project to it. Each holds that box's key.
	const [boxTerminalKey, setBoxTerminalKey] = useState<string | null>(null);
	// What to type into the box terminal when it next opens (Finish setting up).
	const [boxTerminalRun, setBoxTerminalRun] = useState<string | null>(null);
	// A box this phone created, until its Finish setting up page is done with.
	const [finishKey, setFinishKey] = useState<string | null>(null);
	const [boxSettingsKey, setBoxSettingsKey] = useState<string | null>(null);
	const [dotfilesKey, setDotfilesKey] = useState<string | null>(null);
	const [githubKey, setGithubKey] = useState<string | null>(null);
	const [accountsKey, setAccountsKey] = useState<string | null>(null);
	// The box whose AI keys page is open (AiKeysScreen): from Box settings,
	// Finish setting up, and a call with a Lead whose box has no OpenAI key.
	const [aiKeysKey, setAiKeysKey] = useState<string | null>(null);
	// The secrets this phone keeps for its boxes (SecretsScreen), from the Boxes page.
	const [secretsOpen, setSecretsOpen] = useState(false);
	const openAiKeys = useCallback((key: string) => setAiKeysKey(key), []);
	const [browserKey, setBrowserKey] = useState<string | null>(null);
	const [leadOpen, setLeadOpen] = useState(false);
	// The box whose Lead the phone talks to, as picked in Boxes; and the box a new
	// task runs on when its project is on several (the composer's Run on).
	const [leadPicked, setLeadPicked] = useState<string | null>(null);
	const [runOnPicked, setRunOnPicked] = useState<string | null>(null);
	const [taskAgent, setTaskAgent] = useState<string | null>(null);
	const [taskAuto, setTaskAuto] = useState<boolean | null>(null);
	const taskPreferences: TaskPreferences = {
		agentId: taskAgent,
		auto: taskAuto ?? false,
		pickAgent: (id) => {
			setTaskAgent(id);
			void saveTaskAgent(id);
		},
		setAuto: (on) => {
			setTaskAuto(on);
			void saveTaskAuto(on);
		},
	};
	const [previewOpen, setPreviewOpen] = useState(false);
	const [previewKey, setPreviewKey] = useState<string | null>(null);
	const [sshPreview, setSSHPreview] = useState<{ key: string; port: number } | null>(null);
	const [previewPort, setPreviewPort] = useState("3000");
	// The project to restore on launch (loaded from storage before the first read,
	// so the board opens on it rather than the first one). Updated on every pick.
	const preferredKey = useRef<string | null>(null);
	// The board as it is now, so a box that goes can keep its share of it, and the
	// last full read, for what a connect the user asked for found on its box.
	const boardRef = useRef<Board>({ projects: [], tasks: [], loops: [] });
	boardRef.current = { projects, tasks, loops };
	const lastRead = useRef<Board>({ projects: [], tasks: [], loops: [] });

	const boxByKey = useCallback(
		(key: string): SavedBox | null => boxesRef.current.find((b) => boxKey(b) === key) ?? null,
		[],
	);
	const labelOf = useCallback(
		(key: string): string => {
			if (key === DEMO) return "Demo";
			const box = boxByKey(key);
			return box ? boxTitle(box) : key;
		},
		[boxByKey],
	);

	// A box's share of the board, kept as its last-seen board (src/storage.ts). Not
	// over an earlier one with an empty share: a read that timed out on the box comes
	// back with nothing from it, which is no reason to forget its projects.
	const keepBoard = useCallback(
		(key: string, from: Board): BoxSnapshot | null => {
			if (key === DEMO) return null;
			const snap = fleet.snapshotOf(key, from);
			const before = kept.current.get(key);
			if (snap.projects.length === 0 && before && before.projects.length > 0) return before;
			kept.current.set(key, snap);
			void saveBoard(key, snap);
			return snap;
		},
		[fleet],
	);

	// One read of the whole board, every box at once. A box that stops answering
	// mid-read doesn't hold it up: its projects keep the tasks they showed.
	const readBoard = useCallback(async (): Promise<Board> => {
		const projs = await board.projects.list();
		const before = boardRef.current;
		const perProject = await Promise.all(
			projs.map((p) =>
				withTimeout(board.tasks.list(p.id), BOARD_READ_MS, "tasks").catch(() =>
					before.tasks.filter((t) => t.projectId === p.id),
				),
			),
		);
		const all = perProject.flat().sort((a, b) => (b.lastEventAt ?? 0) - (a.lastEventAt ?? 0));
		// A box that predates loops rejects the call; the sections just stay empty.
		const boardLoops = await board.loops.list().catch(() => before.loops);
		const read: Board = { projects: projs, tasks: all, loops: boardLoops };
		lastRead.current = read;
		setProjects(projs);
		setTasks(all);
		setLoops(boardLoops);
		const cards = unifyProjects(projs, originsOf(fleet, projs));
		setSelectedKey((cur) => pickProject(cards, cur, preferredKey.current));
		for (const key of fleet.keys()) {
			if (!fleet.isLive(key) || key === DEMO) continue;
			keepBoard(key, read);
			// Each box's whole list, so reminders for waits cleared while away go too.
			const box = boxByKey(key);
			if (box) {
				syncReminders(
					box,
					all.filter((t) => fleet.ownerOf(t.id) === key),
					true,
				);
			}
		}
		return read;
	}, [board, fleet, keepBoard, boxByKey]);

	// Reads are coalesced: one asked for while another runs makes it read once more,
	// and both callers get that newer board. Connects land one per box, close together.
	const refreshing = useRef<Promise<Board> | null>(null);
	const refreshAgain = useRef(false);
	const refresh = useCallback((): Promise<Board> => {
		if (refreshing.current) {
			refreshAgain.current = true;
			return refreshing.current;
		}
		const run = async (): Promise<Board> => {
			setLoading(true);
			try {
				let read: Board;
				do {
					refreshAgain.current = false;
					read = await readBoard();
				} while (refreshAgain.current);
				return read;
			} finally {
				refreshing.current = null;
				setLoading(false);
			}
		};
		refreshing.current = run();
		return refreshing.current;
	}, [readBoard]);

	// A box sends its own loops when they change, not the board's: read them all again.
	const refreshLoops = useCallback(async () => {
		const next = await board.loops.list().catch(() => null);
		if (next) setLoops(next);
	}, [board]);

	// A task left the board: its row and card go, and its terminal if it was open.
	const dropTask = useCallback((id: string) => {
		setTasks((prev) => (prev.some((t) => t.id === id) ? prev.filter((t) => t.id !== id) : prev));
		setOpenTask((t) => (t?.id === id ? null : t));
	}, []);
	// The sidebar's + beside Tasks asks the composer to take the keyboard (Composer `newTaskSeq`).
	const [newTaskSeq, setNewTaskSeq] = useState(0);

	// Live updates: merge each pushed task in place (replace by id, or prepend if new).
	// The board's RPC fans in every live box and survives their reconnects (src/fleet.ts).
	useEffect(() => {
		if (view !== "board") return;
		const off = board.events.onTaskUpdated((t) => {
			const owner = fleet.ownerOf(t.id);
			const box = owner ? boxByKey(owner) : null;
			if (box) syncReminders(box, [t], false);
			setTasks((prev) => {
				const i = prev.findIndex((x) => x.id === t.id);
				if (i === -1) return [t, ...prev];
				const next = prev.slice();
				next[i] = t;
				return next;
			});
		});
		// Deleted, or archived (a box says both this way), from here or anywhere else.
		const offRemoved = board.events.onTaskRemoved(dropTask);
		const offLoops = board.loops.onUpdated(() => void refreshLoops());
		return () => {
			off();
			offRemoved();
			offLoops();
		};
	}, [view, board, fleet, boxByKey, refreshLoops, dropTask]);

	// Consent state. A ref (not state) because connects read it synchronously and must
	// not be re-created when it flips, which would retrigger the effects that depend on it.
	const consented = useRef(false);
	const pendingConnect = useRef<(() => void) | null>(null);
	const [consentOpen, setConsentOpen] = useState(false);

	// The Boxes list as it is now, persisted. Through a ref as well as state, so a
	// connect that lands mid-render still edits the latest list.
	const commitBoxes = useCallback(async (next: SavedBox[], required = false) => {
		const dropped = droppedIdentities(boxesRef.current, next);
		boxesRef.current = next;
		setBoxes(next);
		// The Keychain follows the saved list: a box's SSH key and password leave with it,
		// once the list without it is stored (a failed save would bring the box back).
		if (!(await saveBoxes(next, required)) || !dropped.length || !sshAvailable) return;
		for (const id of dropped)
			await sshNative()
				.removeIdentity(id)
				.catch(() => {});
	}, []);

	// How to wake a box through its provider: its key from the Keychain, one adapter
	// per provider and key. src/links.ts asks only when someone wants the box.
	const wakerFor = useCallback(async (box: SavedConnection): Promise<Waker | null> => {
		const def = providerById(box.provider?.id);
		const target = box.provider;
		if (!def || !target) return null;
		let account = accounts.current[def.id];
		if (!account) {
			account = await loadAccount(def);
			accounts.current[def.id] = account;
		}
		if (!filled(def, "box", target.box) || !filled(def, "account", account)) return null;
		const sig = `${def.id}\n${JSON.stringify(account)}`;
		let adapter = wakers.current.get(sig);
		if (!adapter) {
			const fresh = wakeAdapter(def, account);
			if (!fresh) return null;
			adapter = fresh;
			wakers.current.set(sig, fresh);
		}
		const wake = adapter;
		return { label: def.label, ensureAwake: () => wake.ensureAwake(target.box) };
	}, []);

	// Whatever waits on a box right now (its task open, its terminal, the Lead, an
	// update): a box nobody waits on is never woken, so one that sleeps stays asleep.
	const waitingOn = useRef(new Set<string>());

	// What the links ask of the app (src/links.ts), current every render.
	hooks.current = {
		askConsent: (then) => {
			pendingConnect.current = then;
			setConsentOpen(true);
		},
		wakerFor,
		lastBoard: (key) => keepBoard(key, boardRef.current),
		labelOf,
		save: (box, replaces) => commitBoxes(touchBox(boxesRef.current, box, Date.now(), replaces)),
		// Read before the banner can show for a version already dismissed.
		prepare: async (key) => {
			const box = boxByKey(key);
			const dismissed = box ? await loadDismissedSkew(box.host) : null;
			if (dismissed !== null) setSkewDismissed((cur) => ({ ...cur, [key]: dismissed }));
		},
		onConnected: async (key, c) => {
			// A box saved by its address alone takes the provider it says it runs on, so
			// next time it sleeps the phone can wake it rather than time out.
			const withProvider = withReportedProvider(boxesRef.current, key, c.info.provider);
			if (withProvider) commitBoxes(withProvider);
			const nextSkew = c.skewed ? c.info.protocolVersion : null;
			// Only the reconnect that ends an update can say the box is already on the
			// latest release. Any other connect drops the claim: a release may be out since.
			const from = updateFrom.current.get(key);
			const ended = updateFrom.current.delete(key);
			setAtLatest((cur) => ({ ...cur, [key]: ended && nextSkew !== null && nextSkew === from }));
			// Whatever it came back as, it is no longer mid-update: a reconnect is
			// exactly how an update ends, so this is where the spinner stops.
			setUpdatingKey((cur) => (cur === key ? null : cur));
			void c.api.agents.list().then((a) => {
				if (link.conn(key) === c) setAgentsByBox((cur) => ({ ...cur, [key]: a }));
			});
			accountsUnsubs.current.get(key)?.();
			accountsUnsubs.current.delete(key);
			if (boxSupports("agentAccounts", c.info.protocolVersion) && c.api.accounts) {
				const off = c.api.accounts.onUpdated((snap) => {
					if (link.conn(key) === c) setAccountsByBox((cur) => ({ ...cur, [key]: snap }));
				});
				accountsUnsubs.current.set(key, off);
				void c.api.accounts
					.list()
					.then((snap) => {
						if (link.conn(key) === c) setAccountsByBox((cur) => ({ ...cur, [key]: snap }));
					})
					.catch(() => {});
			} else {
				setAccountsByBox(({ [key]: _gone, ...rest }) => rest);
			}
			if (landOnBoard.current) {
				landOnBoard.current = false;
				setView("board");
			}
			await refresh();
		},
	};

	useEffect(() => {
		link.ensure(sshPreview?.key ?? null);
	}, [sshPreview, link]);
	const openOwner = openTask ? fleet.ownerOf(openTask.id) : null;
	const defaultBox = demo.current ? DEMO : leadBoxOf(boxes, leadPicked);
	const activeTarget = useLeadRole(link, links, boxes.map(boxKey), demo.current);
	const [viewHistory, setViewHistory] = useState<string | null>(null);
	const history = activeTarget?.mainHistory;
	const viewingHistory =
		!!viewHistory &&
		leadOpen &&
		activeTarget?.chatKey === JSON.stringify([viewHistory, "fallback"]);
	const shared = viewingHistory
		? {
				...activeTarget,
				key: history?.key ?? null,
				label: history?.label ?? "Main conversation",
				chatKey: JSON.stringify([viewHistory, "main"]),
				relay: history?.relay,
				historyVersion: history?.historyVersion,
				readOnly: true,
				notice: history ? undefined : "Reconnect the main machine to view its history.",
				control: undefined,
			}
		: activeTarget;
	useEffect(() => {
		if (viewHistory && !viewingHistory) setViewHistory(null);
	}, [viewHistory, viewingHistory]);
	const leadKey = shared ? shared.key : defaultBox;
	waitingOn.current = new Set(
		[
			openOwner,
			boxTerminalKey,
			boxSettingsKey,
			dotfilesKey,
			githubKey,
			accountsKey,
			aiKeysKey,
			browserKey,
			updatingKey,
			sshPreview?.key ?? null,
			leadOpen ? leadKey : null,
		].filter((k): k is string => k !== null),
	);
	useEffect(() => {
		if (view === "board") link.ensure(openOwner);
	}, [view, openOwner, link]);
	useEffect(() => {
		link.ensure(boxTerminalKey);
	}, [boxTerminalKey, link]);
	useEffect(() => {
		if (leadOpen) link.ensure(leadKey);
	}, [leadOpen, leadKey, link]);

	// Ask a box to replace itself with the current release. The reply lands before
	// the engine goes down, then the socket drops and the reconnect picks it up on
	// the new dist, so success here looks like a disconnect, not a result.
	const updateBox = useCallback(
		async (key: string) => {
			const c = link.conn(key);
			if (!c) return;
			setUpdatingKey(key);
			setUpdateError(null);
			updateFrom.current.set(key, c.skewed ? c.info.protocolVersion : null);
			try {
				await c.update();
			} catch (err) {
				// The likely one: a box older than v7 has no system:update at all, and has
				// to be updated once from a Mac before it can ever do this itself.
				setUpdatingKey(null);
				updateFrom.current.delete(key);
				setUpdateError({ key, message: err instanceof Error ? err.message : String(err) });
			}
		},
		[link],
	);

	// Back to the iOS foreground, the #1 case (app-switching): each box's socket is
	// probed and every box that isn't up tried again (src/links.ts foreground).
	// Going to the background keeps each box's share of the board for next launch,
	// and holds what the boxes send meanwhile: back after a while, the app reads them
	// afresh rather than replaying it. Not during a call with the Lead, which goes on
	// in the background and needs its box's answers there: from when it ends.
	useEffect(() => {
		const sub = AppState.addEventListener("change", (s) => {
			if (demo.current) return;
			connLog.add(null, `app ${s}`);
			if (s === "background") {
				for (const key of link.liveKeys()) keepBoard(key, boardRef.current);
				if (leadCall.state === "off") link.background();
				return;
			}
			if (s === "active") link.foreground();
		});
		const offCall = leadCall.subscribe(() => {
			if (demo.current || leadCall.state !== "off") return;
			if (AppState.currentState === "background") link.background();
		});
		return () => {
			sub.remove();
			offCall();
		};
	}, [link, keepBoard]);

	// A popup React Native closed but left on screen takes every touch while the
	// board keeps updating under it; it now closes when the app becomes active,
	// or at the first touch on it. What the guard finds goes in the connection
	// log, so a freeze can be traced.
	useEffect(() => guardTouches((message) => connLog.add(null, message)), []);

	// The connection log outlives a restart: what the last run kept goes back under
	// this one's, and each change is written a second later (a drop logs in bursts).
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | null = null;
		let off = () => {};
		let gone = false;
		const save = () => {
			if (timer) return;
			timer = setTimeout(() => {
				timer = null;
				void saveConnLog(connLog.serialize());
			}, 1_000);
		};
		connLog.add(null, "app started");
		// Nothing is written until the kept log is back, or it would be overwritten.
		void loadConnLog().then((raw) => {
			if (gone) return;
			connLog.restore(raw);
			off = connLog.subscribe(save);
			save();
		});
		return () => {
			gone = true;
			off();
			if (timer) clearTimeout(timer);
		};
	}, []);

	// The app itself going (a reload in development): every socket closed, every try stopped.
	// Unpause on mount so Fast Refresh cleanup can't leave `link` stuck paused.
	useEffect(() => {
		if (!demo.current) link.unpause();
		return () => link.pause();
	}, [link]);

	// Back from the connection screen to the board.
	const leaveConnect = useCallback(() => {
		setView("board");
		setSwipeOpenKey(null);
	}, []);

	// Pick a project and remember it, so the next launch lands on it (not project #1).
	const selectProject = useCallback((key: string) => {
		preferredKey.current = key;
		setSelectedKey(key);
		setAllProjectsState(false);
		void saveSelectedProject(key);
		void saveAllProjects(false);
	}, []);
	// Browse every project at once while keeping selectedKey as the default target for new tasks/loops.
	const selectAllProjects = useCallback(() => {
		setAllProjectsState(true);
		void saveAllProjects(true);
	}, []);
	// Change the target project for New task / New loop without leaving All projects.
	const targetProject = useCallback((key: string) => {
		preferredKey.current = key;
		setSelectedKey(key);
		void saveSelectedProject(key);
	}, []);

	// After connecting, pairing, or tapping one or more boxes, land on those boxes
	// rather than leaving an unrelated box's project selected: open Finish setup if no
	// agent is installed, Add project if the box has no projects yet, or switch to a
	// project on the target box(es) when the current selection isn't there.
	const landOnBoxes = useCallback(
		(keys: string[], opts?: { installed?: boolean; offerFinish?: boolean }) => {
			leaveConnect();
			const primary = keys[0];
			if (!primary) return;
			if (
				keys.length === 1 &&
				opts?.offerFinish &&
				(opts.installed || !link.conn(primary)?.info.agents.length)
			) {
				setFinishKey(primary);
				return;
			}
			const projs = lastRead.current.projects;
			const cardsNow = unifyProjects(projs, originsOf(fleet, projs));
			const keySet = new Set(keys);
			const onTarget = cardsNow.filter((c) =>
				c.members.some((m) => m.alias !== null && keySet.has(m.alias)),
			);
			if (onTarget.length === 0) {
				if (link.conn(primary)) setBrowserKey(primary);
				return;
			}
			const current = preferredKey.current ?? selectedKey;
			if (!onTarget.some((c) => c.key === current) && onTarget[0]) {
				selectProject(onTarget[0].key);
			}
		},
		[fleet, leaveConnect, link, selectProject, selectedKey],
	);

	// Fill the form with a saved box, provider and all, or empty it for a new one.
	const fillForm = useCallback(async (box: SavedBox | null) => {
		setSSHForm(savedSSHForm(box));
		setFormSetup(null);
		setHost(box?.host ?? "");
		setPort(box?.port ?? "8787");
		setError(null);
		setFormNotice(null);
		setFormAlwaysOn(alwaysOnInForm(box));
		setFormAlwaysOnPicked(false);
		const def = providerById(box?.provider?.id);
		if (!def || !box?.provider) {
			setProviderId(null);
			setBoxValues({});
			setAccountSaved({});
			return;
		}
		const account = accounts.current[def.id] ?? (await loadAccount(def));
		accounts.current[def.id] = account;
		setProviderId(def.id);
		setBoxValues(box.provider.box);
		setAccountSaved(savedFlags(def, account));
	}, []);

	// Leave the demo: the saved boxes come back, their boards as last seen, then
	// their engines.
	const endDemo = useCallback(() => {
		if (!demo.current) return;
		demo.current = false;
		link.forget(DEMO);
		setAgentsByBox({});
		for (const off of accountsUnsubs.current.values()) off();
		accountsUnsubs.current.clear();
		setAccountsByBox({});
		setAccountsKey(null);
		setOpenTask(null);
		setLeadOpen(false);
		for (const b of boxesRef.current) {
			const key = boxKey(b);
			const snap = kept.current.get(key);
			if (snap) fleet.detach(key, { snapshot: snap, label: boxTitle(b) });
		}
		void refresh();
		link.resume();
	}, [fleet, link, refresh]);

	const editBox = useCallback(
		async (box: SavedBox, notice: string | null = null) => {
			landOnBoard.current = false;
			await fillForm(box);
			setFormNotice(notice);
			setInlinePairBox(null);
			setEditingKey(boxKey(box));
			setFormReturnTo("list");
			setConnectScreen("form");
		},
		[fillForm],
	);

	// A card's tap: back to the board when its box is up; else wake it, then go.
	const openBox = useCallback(
		async (box: SavedBox) => {
			const key = boxKey(box);
			landOnBoard.current = false;
			endDemo();
			if (link.conn(key)) {
				landOnBoxes([key]);
				return;
			}
			// A box its provider puts to sleep that this phone can't wake (no key, or no
			// name there): a tap would only dial it asleep and time out, so it opens the
			// box's form at what's missing. Its Connect still reaches a box that's up.
			const why = cantWakeReason(box);
			if (why && !(await wakerFor(box))) {
				await editBox(box, `${why} Add it below.`);
				return;
			}
			if (!(await link.connect(box, { wake: true }))) {
				link.retry(key);
				return;
			}
			landOnBoxes([key]);
		},
		[link, endDemo, landOnBoxes, wakerFor, editBox],
	);

	const addBox = useCallback(
		(returnTo: "list" | "choose" = "list") => {
			landOnBoard.current = false;
			void fillForm(null);
			setInlinePairBox(null);
			setEditingKey(null);
			setFormReturnTo(returnTo);
			setConnectScreen("form");
		},
		[fillForm],
	);

	// A machine made at a provider (Create a box, src/provider-setup.ts): the same form,
	// over SSH, with that provider's login and what its password is called there.
	// From an `ateamgo://ssh` link (src/ssh-link.ts), `at` is the machine it names.
	const addBoxOver = useCallback(
		async (setup: SSHSetup, at?: { host: string; port: string | null }) => {
			landOnBoard.current = false;
			setEditingKey(null);
			await fillForm(null);
			setSSHForm({ ...emptySSHForm(), enabled: true, user: setup.user });
			setHost(at?.host ?? "");
			// A provider whose machines each have their own port leaves it to be typed.
			setPort(at?.port ?? (setup.portHint ? "" : "22"));
			setFormSetup(setup);
			// Any page can open such a link: the host is for the user to recognise.
			if (at)
				setFormNotice("Filled in from a link. Check the host is yours, then paste the password.");
			setFormReturnTo(at ? "list" : "create");
			setConnectScreen("form");
		},
		[fillForm],
	);

	const onPickProvider = useCallback(async (id: string | null) => {
		const def = providerById(id);
		setProviderId(def?.id ?? null);
		setError(null); // an error about the provider just left behind is stale now
		if (!def) {
			setAccountSaved({});
			return;
		}
		const account = accounts.current[def.id] ?? (await loadAccount(def));
		accounts.current[def.id] = account;
		setAccountSaved(savedFlags(def, account));
	}, []);

	// A box set up from a computer and reached over Tailscale (Create a box: Sprites,
	// exe.dev): the form on Tailscale, with the provider picked when the phone wakes it.
	const addBoxTailnet = useCallback(
		async (wakeProvider?: string) => {
			landOnBoard.current = false;
			setEditingKey(null);
			await fillForm(null);
			if (wakeProvider) await onPickProvider(wakeProvider);
			setFormReturnTo("create");
			setConnectScreen("form");
		},
		[fillForm, onPickProvider],
	);

	const setBoxValue = useCallback(
		(key: string, value: string) => setBoxValues((v) => ({ ...v, [key]: value })),
		[],
	);

	// Saving checks the key with the provider first, one cheap signed-in call, so a
	// key that doesn't work is reported now rather than as a failed wake later.
	const onSaveAccount = useCallback(
		async (def: ProviderDefinition, values: InputValues): Promise<boolean> => {
			const entered = Object.entries(values).map(([key, value]) => [key, value.trim()] as const);
			const account = { ...(accounts.current[def.id] ?? {}), ...Object.fromEntries(entered) };
			try {
				await wakeAdapter(def, account)?.check();
				for (const [key, value] of entered) await saveProviderAccount(def.id, key, value);
				accounts.current[def.id] = account;
				wakers.current.clear();
				setAccountSaved(savedFlags(def, account));
				setError(null);
				setFormNotice(null);
				return true;
			} catch (err) {
				setError(
					`Couldn't save the ${def.label} key: ${err instanceof Error ? err.message : String(err)}`,
				);
				return false;
			}
		},
		[],
	);

	const onRemoveAccount = useCallback(async (def: ProviderDefinition) => {
		try {
			for (const input of inputsAt(def, "account")) {
				await saveProviderAccount(def.id, input.key, null);
			}
			accounts.current[def.id] = {};
			wakers.current.clear();
			setAccountSaved({});
		} catch (err) {
			setError(
				`Couldn't remove the ${def.label} key: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}, []);

	// Take a box off the board: no more tries, its socket closed, its kept board gone.
	const forgetBox = useCallback(
		(key: string) => {
			// Asked before it leaves the board, which stops knowing whose they were.
			const its = new Set(
				boardRef.current.tasks.filter((t) => fleet.ownerOf(t.id) === key).map((t) => t.id),
			);
			link.forget(key);
			setOpenTask((t) => (t && its.has(t.id) ? null : t));
			kept.current.delete(key);
			void removeBoard(key);
			setAgentsByBox(({ [key]: _gone, ...rest }) => rest);
			accountsUnsubs.current.get(key)?.();
			accountsUnsubs.current.delete(key);
			setAccountsByBox(({ [key]: _gone, ...rest }) => rest);
			setBoxTerminalKey((k) => (k === key ? null : k));
			setBoxSettingsKey((k) => (k === key ? null : k));
			setDotfilesKey((k) => (k === key ? null : k));
			setGithubKey((k) => (k === key ? null : k));
			setAccountsKey((k) => (k === key ? null : k));
			setAiKeysKey((k) => (k === key ? null : k));
			setBrowserKey((k) => (k === key ? null : k));
			setSSHPreview((v) => (v?.key === key ? null : v));
			setPreviewKey((v) => (v === key ? null : v));
			void refresh();
		},
		[fleet, link, refresh],
	);

	// A box being created on Hetzner from here (src/useBoxCreation.ts): on the list as
	// soon as it exists, and once it answers, the board, with Add a project open on it.
	const boxCreation = useBoxCreation({
		link,
		savedBox: (host) =>
			boxesRef.current.find(
				(b) =>
					b.ssh?.user === "ateam" && b.host.toLowerCase() === host.toLowerCase() && b.port === "22",
			),
		label: PHONE_LABEL,
		saveBox: (box, replaces) =>
			commitBoxes(touchBox(boxesRef.current, box, Date.now(), replaces), true),
		removeBox: (key) => {
			commitBoxes(removeBox(boxesRef.current, key));
			forgetBox(key);
		},
		onConnected: (key) => {
			boxCreation.dismiss();
			landOnBoard.current = false;
			setConnectScreen("list");
			setView("board");
			setFinishKey(key);
		},
	});
	// Nothing goes to Hetzner before the disclosure has been accepted, as for a box.
	const startCreation = useCallback(
		(spec: Parameters<typeof boxCreation.create>[0]) => {
			if (consented.current) void boxCreation.create(spec);
			else hooks.current.askConsent(() => void boxCreation.create(spec));
		},
		[boxCreation.create],
	);

	// The form's Always on / Sleeps when idle, sent to the box itself (box.alwaysOn
	// there), which says which it is in hello from then on. Only to an engine that
	// reports its provider: null means no provider sleeps it, and an older engine
	// (undefined) would ignore it. The box's answer is the truth the phone keeps, since
	// a Mac's idle window of 0 keeps it up whatever this says.
	const applyAlwaysOn = useCallback(
		async (key: string, on: boolean): Promise<string | null> => {
			const c = link.conn(key);
			if (!c?.info.provider) return null;
			try {
				const r = (await c.rpc.call(CH.settingsUpdate, [
					{ box: { alwaysOn: on } },
				])) as SettingsResult;
				const sleeps = r.settings.box?.alwaysOn !== true && r.settings.engine.idleSleepMinutes > 0;
				commitBoxes(boxesRef.current.map((b) => (boxKey(b) === key ? { ...b, sleeps } : b)));
				return null;
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				return `Connected, but couldn't ${on ? "keep it always on" : "let it sleep when idle"}: ${msg}`;
			}
		},
		[link, commitBoxes],
	);

	const onConnect = useCallback(async () => {
		Keyboard.dismiss();
		if (formBusy) return;
		if (!consented.current) {
			hooks.current.askConsent(() => void onConnect());
			return;
		}
		if (!host.trim()) {
			setError("Enter the box's IP or hostname.");
			return;
		}
		// Not 22 at a provider whose machines each have their own: never guess it.
		if (sshForm.enabled && formSetup?.portHint && !port.trim()) {
			setError(`Enter the box's SSH port. ${formSetup.portHint}.`);
			return;
		}
		const def = providerById(providerId);
		let box: SavedConnection = {
			...(editingKey ? boxesRef.current.find((b) => boxKey(b) === editingKey) : {}),
			host: host.trim(),
			port: port.trim() || (sshForm.enabled ? "22" : "8787"),
			provider: def ? { id: def.id, box: boxValues } : undefined,
			ssh: undefined,
		};
		const replaces = editingKey;
		// Ateam's installer just ran on it over SSH: a new box, so Finish setting up.
		let installed = false;
		landOnBoard.current = false;
		endDemo();
		setFormBusy(true);
		setError(null);
		try {
			if (!/^\d+$/.test(box.port) || Number(box.port) < 1 || Number(box.port) > 65535)
				throw new Error("Enter a port from 1 to 65535.");
			if (sshForm.enabled) {
				const known = boxesRef.current.find(
					(b) =>
						b.ssh &&
						b.host.trim().toLowerCase() === box.host.toLowerCase() &&
						(b.port || "22") === box.port,
				);
				const hostKey =
					known?.ssh?.hostKey ??
					(sshForm.pinnedHost === box.host.toLowerCase() && sshForm.pinnedPort === box.port
						? sshForm.hostKey
						: undefined);
				box.ssh = await saveSSHForm({ ...sshForm, hostKey });
				setSSHForm(savedSSHForm(box));
				let remembered = replaces;
				({ box, installed } = await prepareSSH(
					box,
					async (next) => {
						await commitBoxes(touchBox(boxesRef.current, next, Date.now(), remembered), true);
						if (remembered && remembered !== boxKey(next)) forgetBox(remembered);
						remembered = boxKey(next);
						setSSHForm(savedSSHForm(next));
					},
					setFormNotice,
				));
			}
			const key = boxKey(box);
			if (!(await link.connect(box, { wake: true, save: true, replaces, onWaking: setWaking }))) {
				const failed = link.get(key).error;
				// Locked to its paired devices: save it and prompt for the 8-char code inline.
				if (failed === NEEDS_PAIRING) {
					commitBoxes(touchBox(boxesRef.current, box, Date.now(), replaces));
					if (replaces && replaces !== key) forgetBox(replaces);
					setInlinePairBox(box);
					return;
				}
				setError(failed ?? "Couldn't connect to the box.");
				return;
			}
			setInlinePairBox(null);
			// An edit that moved the box to another address: the old one leaves the board.
			if (replaces && replaces !== key) forgetBox(replaces);
			const unset = def && formAlwaysOnPicked ? await applyAlwaysOn(key, formAlwaysOn) : null;
			if (unset) {
				setError(unset);
				return;
			}
			setEditingKey(null);
			setConnectScreen("list");
			landOnBoxes([key], { installed, offerFinish: true });
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setFormBusy(false);
			if (sshForm.enabled) setFormNotice(null);
		}
	}, [
		sshForm,
		formSetup,
		formBusy,
		host,
		port,
		providerId,
		boxValues,
		editingKey,
		link,
		endDemo,
		forgetBox,
		applyAlwaysOn,
		formAlwaysOn,
		formAlwaysOnPicked,
		landOnBoxes,
		commitBoxes,
	]);

	// Enter demo mode: a fully offline Connection (canned board + terminal) in place
	// of every box, none of them reached meanwhile. For App Review (guideline 2.1)
	// and first-look onboarding.
	const startDemo = useCallback(async () => {
		demo.current = true;
		landOnBoard.current = false;
		link.pause();
		for (const key of fleet.keys()) fleet.remove(key);
		setOpenTask(null);
		setBoxTerminalKey(null);
		setGithubKey(null);
		setAccountsKey(null);
		setAiKeysKey(null);
		setBrowserKey(null);
		setPreviewKey(null);
		setPreviewOpen(false);
		setSSHPreview(null);
		setLeadOpen(false);
		const d = demoConnection();
		link.adopt(DEMO, d);
		void d.api.agents.list().then((a) => {
			if (link.conn(DEMO) === d) setAgentsByBox({ [DEMO]: a });
		});
		if (d.api.accounts) {
			void d.api.accounts
				.list()
				.then((snap) => {
					if (link.conn(DEMO) === d) setAccountsByBox({ [DEMO]: snap });
				})
				.catch(() => {});
		}
		setError(null);
		setView("board");
		setTab("home");
		return refresh();
	}, [fleet, link, refresh]);

	// Accepting resumes whatever was interrupted, so Agree lands you on the board
	// rather than back on a form you already filled in.
	const onAgreeConsent = useCallback(() => {
		consented.current = true;
		setConsentOpen(false);
		void saveConsent();
		const pending = pendingConnect.current;
		pendingConnect.current = null;
		pending?.();
	}, []);

	// Declining is not a dead end: the demo is offline, so it needs no consent at all.
	const onDeclineConsent = useCallback(() => {
		pendingConnect.current = null;
		setConsentOpen(false);
		void startDemo();
	}, [startDemo]);

	const onLeadBox = useCallback((box: SavedBox) => {
		const key = boxKey(box);
		setLeadPicked(key);
		void saveLeadBox(key);
	}, []);

	// Pairing (protocol v29). A box locked to its paired devices refuses this phone
	// until it trades a one-time code for a token of its own, kept in the Keychain
	// and sent with every connect from then on. Track redeemed codes so retrying a
	// failed post-redemption connect uses the saved token instead of reusing a spent code.
	const redeemedCodes = useRef(new Set<string>());
	const pairBox = useCallback(
		async (box: SavedConnection, code: string, save = false) => {
			const key = boxKey(box);
			const redeemKey = `${key}:${code}`;
			if (!redeemedCodes.current.has(redeemKey)) {
				const token = await redeemPairing(
					`ws://${box.host}:${box.port || "8787"}`,
					code,
					PHONE_LABEL,
				);
				await saveBoxToken(key, token);
				redeemedCodes.current.add(redeemKey);
			}
			if (!(await link.connect(box, { wake: true, save }))) {
				throw new Error(link.get(key).error ?? "Couldn't connect to the box.");
			}
		},
		[link],
	);
	// Boxes locked from here this session: their open warning goes at once,
	// before the next connect reports them paired.
	const [lockedHere, setLockedHere] = useState<Set<string>>(() => new Set());
	const lockBox = useCallback(
		async (box: SavedBox) => {
			const key = boxKey(box);
			const c = link.conn(key);
			if (!c) throw new Error("Connect to the box first.");
			const grant = await c.lock(PHONE_LABEL);
			await saveBoxToken(key, grant.token);
			setLockedHere((s) => new Set(s).add(key));
		},
		[link],
	);
	// `ateamgo://pair?…` / `ateamgo-dev://pair?…`: the QR or copied link a Mac shows
	// (src/pair-link.ts). Gates on first-connection consent before opening PairSheet
	// so ConsentScreen is never obscured on a fresh install.
	const offerPairLink = useCallback((url: string | null): void => {
		const entries = url ? parsePairLinks(url) : null;
		if (!entries?.length) return;
		const openSheet = () => {
			redeemedCodes.current.clear();
			setError(null);
			setPendingPair(entries);
		};
		void booted.current.then(() => {
			if (!consented.current) hooks.current.askConsent(openSheet);
			else openSheet();
		});
	}, []);
	const connectPairEntry = useCallback(
		async (entry: PairLink) => {
			await booted.current;
			endDemo();
			// A box already on the list keeps what it was saved with (provider, wake settings).
			const box = pairTarget(boxesRef.current, entry);
			if (entry.code) {
				await pairBox(box, entry.code, true);
				return;
			}
			if (!(await link.connect(box, { wake: true, save: true }))) {
				throw new Error(link.get(boxKey(box)).error ?? "Couldn't connect to the box.");
			}
		},
		[pairBox, endDemo, link],
	);
	useEffect(() => {
		void Linking.getInitialURL().then(offerPairLink);
		const sub = Linking.addEventListener("url", (e) => offerPairLink(e.url));
		return () => sub.remove();
	}, [offerPairLink]);
	// `ateamgo://ssh?…`: a provider's link to one of its machines (src/ssh-link.ts). It
	// only fills in Add a box: the user pastes the password and taps Connect, and the
	// first connection asks them to trust the machine.
	const openSSHLink = useCallback(
		(url: string | null): void => {
			const found = url && sshAvailable ? parseSSHLink(url) : null;
			if (!found) return;
			void (async () => {
				await booted.current;
				endDemo();
				setView("connect");
				await addBoxOver(found.setup, { host: found.host, port: found.port });
			})();
		},
		[addBoxOver, endDemo],
	);
	useEffect(() => {
		void Linking.getInitialURL().then(openSSHLink);
		const sub = Linking.addEventListener("url", (e) => openSSHLink(e.url));
		return () => sub.remove();
	}, [openSSHLink]);
	// The same link, read by the camera inside the app (src/PairScanner.tsx). Loaded when
	// first opened: a build made before the camera's native code fails on importing it.
	const scannerRef = useRef<typeof import("./src/PairScanner").PairScanner | null>(null);
	const [scanning, setScanning] = useState(false);
	const openScanner = useCallback(() => {
		try {
			scannerRef.current ??= (
				require("./src/PairScanner") as typeof import("./src/PairScanner")
			).PairScanner;
			setScanning(true);
		} catch {
			Alert.alert(
				"No camera in this build",
				"This build of Ateam Go can't scan yet. Type the code instead, or scan it with the iPhone's Camera.",
			);
		}
	}, []);
	const pairSheet = (
		<PairSheet
			entries={pendingPair}
			onConnectEntry={connectPairEntry}
			onDone={() => {
				const paired = (pendingPair ?? []).map((e) => boxKey(e.box));
				redeemedCodes.current.clear();
				setPendingPair(null);
				setInlinePairBox(null);
				setEditingKey(null);
				setConnectScreen("list");
				landOnBoxes(paired, { offerFinish: true });
			}}
			onClose={() => {
				redeemedCodes.current.clear();
				setPendingPair(null);
			}}
		/>
	);
	const Scanner = scanning ? scannerRef.current : null;
	const scanner = Scanner ? (
		<Scanner
			onClose={() => setScanning(false)}
			onScanned={(url) => {
				setScanning(false);
				offerPairLink(url);
			}}
		/>
	) : null;

	// The projects, one card per repo across boxes (@ateam/protocol unifyProjects).
	const cards = useMemo(
		() => unifyProjects(projects, originsOf(fleet, projects)),
		[projects, fleet],
	);
	// Boxes are named on the board only when there's more than one to tell apart:
	// never in the demo, which stands in for all of them.
	const multi = !demo.current && boxes.length > 1;
	// A project names every box it's on, the Lead's box first: the phone's home, as
	// Local leads the desktop's lists.
	const projectRows: ProjectRow[] = useMemo(
		() =>
			cards.map((c) => ({
				key: c.key,
				name: c.name,
				githubOwner: c.githubOwner,
				color: c.color,
				members: c.members.map((m) => ({
					id: m.projectId,
					machine: m.alias,
					label: m.alias ? labelOf(m.alias) : "Local",
				})),
				on: multi
					? leadFirst(
							c.members.map((m) => m.alias ?? ""),
							defaultBox,
						)
							.map(labelOf)
							.join(" · ")
					: null,
			})),
		[cards, multi, labelOf, defaultBox],
	);
	const selectedCard = cards.find((c) => c.key === selectedKey) ?? cards[0] ?? null;
	const scopeAll = allProjects && cards.length > 0;
	const memberIds = useMemo(
		() =>
			new Set(
				scopeAll
					? cards.flatMap((c) => c.members.map((m) => m.projectId))
					: (selectedCard?.members.map((m) => m.projectId) ?? []),
			),
		[scopeAll, cards, selectedCard],
	);
	const shown = useMemo(() => tasks.filter((t) => memberIds.has(t.projectId)), [tasks, memberIds]);
	// Where a task runs, for its row. The Lead's box goes unnamed (the default, as
	// Local is on the desktop: naming it would be noise); a box that sleeps or isn't
	// answering says so, its rows from its board as last seen.
	const placeOf = useCallback(
		(t: TaskDTO): TaskPlace => {
			const key = fleet.ownerOf(t.id);
			if (!key) return { box: null, away: null };
			return {
				box: multi && key !== defaultBox ? labelOf(key) : null,
				away: awayOf(links[key]),
			};
		},
		[multi, fleet, labelOf, defaultBox, links],
	);
	const isLive = (key: string) => links[key]?.state === "live";
	const runOnKeys = leadFirst(
		(selectedCard?.members ?? []).map((m) => m.alias).filter((k): k is string => k !== null),
		defaultBox,
	);
	const runOnKey = pickRunOn(runOnKeys, runOnPicked, defaultBox, isLive);
	const runOnMember = selectedCard?.members.find((m) => m.alias === runOnKey) ?? null;
	const runOn: RunOn | undefined =
		runOnKeys.length > 1 && runOnKey
			? {
					options: runOnKeys.map((k) => ({ key: k, label: labelOf(k), away: awayOf(links[k]) })),
					value: runOnKey,
					onChange: (k) => {
						setRunOnPicked(k);
						void saveRunOn(k);
					},
				}
			: undefined;

	// SSH previews stay inside the app so iOS keeps the tunnel in the foreground.
	const openPreview = useCallback(() => {
		const key = previewKey ?? runOnKey ?? link.liveKeys()[0] ?? null;
		const h = key ? boxByKey(key)?.host : undefined;
		if (!h) return;
		const p = previewPort.trim() || "3000";
		if (!/^\d+$/.test(p) || Number(p) < 1 || Number(p) > 65535) {
			Alert.alert("Invalid port", "Enter a port from 1 to 65535.");
			return;
		}
		void savePreviewPort(p);
		setPreviewOpen(false);
		if (key && boxByKey(key)?.ssh) setSSHPreview({ key, port: Number(p) });
		else void Linking.openURL(`http://${h}:${p}`);
	}, [previewPort, previewKey, runOnKey, boxByKey, link]);

	// Settles once the launch read has: a reminder tap that launched the app waits
	// for it rather than racing it to a box.
	const booted = useRef<Promise<void>>(Promise.resolve());
	// On launch: every saved box's board as last seen goes up at once, then each box
	// is reached in the background (holdAll), none of them woken.
	// biome-ignore lint/correctness/useExhaustiveDependencies: one-shot on mount
	useEffect(() => {
		booted.current = (async () => {
			const [
				savedBoxes,
				savedProject,
				savedAllProjects,
				savedPreviewPort,
				agreed,
				leadBox,
				runOnBox,
				collapsed,
				taskPrefs,
			] = await Promise.all([
				loadBoxes(),
				loadSelectedProject(),
				loadAllProjects(),
				loadPreviewPort(),
				loadConsent(),
				loadLeadBox(),
				loadRunOn(),
				loadSidebarCollapsed(),
				loadTaskPreferences(),
			]);
			boxesRef.current = savedBoxes;
			setBoxes(savedBoxes);
			// Read in the same batch as the boxes, so the reach below can't race ahead
			// of it and show the disclosure to someone who already accepted.
			consented.current = agreed;
			preferredKey.current = savedProject;
			if (savedAllProjects) setAllProjectsState(true);
			if (savedPreviewPort) setPreviewPort(savedPreviewPort);
			setLeadPicked(leadBox);
			setRunOnPicked(runOnBox);
			setTaskAgent((picked) => picked ?? taskPrefs.agentId);
			setTaskAuto((picked) => picked ?? taskPrefs.auto);
			setSidebarCollapsed((current) => current ?? collapsed);
			if (savedBoxes.length === 0) return;
			const boards = await loadBoards(savedBoxes.map(boxKey));
			for (const [key, snap] of boards) kept.current.set(key, snap);
			// A deep link may have opened the demo meanwhile: it has the board until it
			// ends, and ending it puts these boards up and reaches their boxes (endDemo).
			if (demo.current) return;
			for (const b of savedBoxes) {
				const snap = boards.get(boxKey(b));
				if (snap) fleet.detach(boxKey(b), { snapshot: snap, label: boxTitle(b) });
			}
			if (boards.size > 0) {
				setView("board");
				await refresh();
			} else {
				landOnBoard.current = true;
			}
			link.holdAll();
		})();
	}, []);

	// A tapped wait reminder opens its task, waking its box if it sleeps.
	const openReminder = useCallback(
		async (r: ReminderData) => {
			await booted.current;
			const key = boxKey(r);
			const box = boxByKey(key);
			if (!box) return;
			landOnBoard.current = false;
			endDemo();
			if (!link.conn(key) && !(await link.connect(box, { wake: true }))) link.retry(key);
			const read = await refresh();
			const t = read.tasks.find((x) => x.id === r.taskId);
			if (!t) return; // removed since: the board it landed on is the best there is
			setView("board");
			setOpenTaskFocus(false);
			setOpenTask(t);
		},
		[boxByKey, link, endDemo, refresh],
	);
	useEffect(() => onReminderTap((r) => void openReminder(r)), [openReminder]);

	// Deep links, mainly for driving the app to a screen for App Store screenshots
	// (xcrun simctl openurl ateamgo://demo[/task/<id>|/preview]). `ateamgo://demo`
	// enters the offline demo; a trailing /task/<id> opens that task's terminal.
	useEffect(() => {
		const handle = (url: string | null): void => {
			if (!url?.startsWith("ateamgo://demo")) return;
			void (async () => {
				const read = await startDemo();
				const taskId = url.match(/\/task\/([^/?#]+)/)?.[1];
				if (taskId) {
					const t = read.tasks.find((x) => x.id === taskId || x.slug === taskId);
					if (t) setOpenTask(t);
				} else if (url.includes("/preview")) {
					setPreviewOpen(true);
				}
			})();
		};
		void Linking.getInitialURL().then(handle);
		const sub = Linking.addEventListener("url", (e) => handle(e.url));
		return () => sub.remove();
	}, [startDemo]);

	// Leaving the demo from the form, on a phone with no box saved.
	const onLeaveDemo = useCallback(() => {
		endDemo();
		setView("connect");
		setConnectScreen("list");
	}, [endDemo]);

	// Removing a box takes it off the board, as the desktop's does: left on, the next
	// reattach would quietly put it back on the list.
	const onRemoveBox = useCallback(
		(box: SavedBox) => {
			const key = boxKey(box);
			const remove = () => {
				void commitBoxes(removeBox(boxesRef.current, key));
				setSwipeOpenKey(null);
				forgetBox(key);
			};
			// Its SSH key leaves the Keychain with it (commitBoxes), and it may be the only
			// key the server takes: say so before it's gone.
			const ownKey = droppedIdentities(boxesRef.current, removeBox(boxesRef.current, key));
			if (box.ssh?.auth !== "key" || !ownKey.length) {
				remove();
				return;
			}
			Alert.alert(
				`Remove ${boxTitle(box)}?`,
				"This phone's SSH key for it is deleted too. The server itself keeps running at your provider, and if no other key opens it, getting back in takes the provider's console.",
				[
					{ text: "Cancel", style: "cancel", onPress: () => setSwipeOpenKey(null) },
					{ text: "Remove", style: "destructive", onPress: remove },
				],
			);
		},
		[commitBoxes, forgetBox],
	);

	// Add a project: to the box it's asked of. With several up, the user picks one;
	// with none up, Boxes is where one is woken.
	const onAddProject = useCallback(() => {
		const up = boxesRef.current.map(boxKey).filter((k) => link.conn(k));
		if (demo.current) return setBrowserKey(DEMO);
		if (up.length === 0) {
			Alert.alert("Add a project", "No box is connected right now. Wake one in Boxes first.", [
				{ text: "Boxes", onPress: () => setView("connect") },
				{ text: "Cancel", style: "cancel" },
			]);
			return;
		}
		if (up.length === 1) return setBrowserKey(up[0] ?? null);
		const labels = up.map(labelOf);
		const pick = (i: number) => {
			const key = up[i];
			if (key) setBrowserKey(key);
		};
		if (Platform.OS === "ios") {
			ActionSheetIOS.showActionSheetWithOptions(
				{
					title: "Add a project to",
					options: [...labels, "Cancel"],
					cancelButtonIndex: labels.length,
				},
				pick,
			);
			return;
		}
		Alert.alert("Add a project to", undefined, [
			...labels.map((text, i) => ({ text, onPress: () => pick(i) })),
			{ text: "Cancel", style: "cancel" as const },
		]);
	}, [labelOf, link]);

	// Composer submit: create a task in the selected project on its Run on box (woken
	// first if it sleeps), launch the agent, and open its terminal (which attaches to
	// the just-spawned session), or, asked to stay, leave the board where it is and
	// say so in the snackbar. Resolves with why it couldn't, which the composer says
	// with the prompt back in its field; null once the task has started.
	const onCreate = useCallback(
		async (input: ComposerSubmit): Promise<string | null> => {
			const member = runOnMember;
			if (!member) return "Pick a project to start the task in.";
			const key = member.alias;
			setCreating(true);
			let created: TaskDTO | null = null;
			try {
				// A socket the phone still holds can be dead already (its tunnel dropped
				// with no close event): the task would be sent into it and lost. So the
				// box is asked first, and reached again below if it doesn't answer.
				const before = key ? link.conn(key) : null;
				if (key && before) await link.verify(key);
				if (key && !link.conn(key)) {
					const box = boxByKey(key);
					if (!box || !(await link.connect(box, { wake: true }))) {
						if (box) link.retry(key);
						throw new Error(`Couldn't reach ${labelOf(key)}. Its card in Boxes says why.`);
					}
				}
				// The pick may predate the agent catalog, especially when this tap woke the box.
				const conn = key ? link.conn(key) : null;
				const agentId =
					key && conn && (conn !== before || !agentsByBox[key]?.length)
						? taskAgentOnBox(input.agentId, conn.info.agents)
						: input.agentId;
				// Agent mode supplies an explicit name; normal mode derives it from the prompt.
				const name = input.name?.trim() || titleFromPrompt(input.prompt) || "task";
				const task = await board.tasks.create({
					projectId: member.projectId,
					name,
					agentId,
					// The engine may replace a name nobody typed with a model title, once.
					nameAuto: !input.name?.trim(),
				});
				created = task;
				// Attached on the phone: put on the task's box, where its agent reads them.
				const boxApi = conn?.api;
				const files = input.files.length && boxApi ? await filesToBox(boxApi, input.files) : [];
				const started = await board.pty.spawnAgent({
					taskId: task.id,
					agentId,
					...(input.accountId && agentId === input.agentId ? { accountId: input.accountId } : {}),
					model: input.model,
					effort: input.effort,
					yolo: input.yolo,
					agentMode: input.agentMode,
					prompt: input.prompt || undefined,
					...(files.length ? { files } : {}),
				});
				// Task events from launch already carry newer status and agent data.
				setTasks((prev) => (prev.some((t) => t.id === task.id) ? prev : [task, ...prev]));
				const notes: string[] = [];
				if (input.model && input.model !== started.model) {
					notes.push(`Model: ${modelLabel(started.model ?? null)}`);
				}
				if (input.effort && input.effort !== started.effort) {
					notes.push(`Effort: ${effortLabel(started.effort ?? null)}`);
				}
				const fallback = notes.length > 0 ? notes.join(" · ") : undefined;
				if (input.open) setOpenTask(task);
				if (!input.open || fallback) setStartedTask({ task, fallback });
				return null;
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				const box = key ? labelOf(key) : "the box";
				const why = msg === RPC_CLOSED ? `the connection to ${box} dropped` : msg;
				if (!created) return msg === RPC_CLOSED ? `Not started: ${why}.` : msg;
				// The task exists on the box, with no agent in it: say so, since sending
				// again starts a second one.
				const task = created;
				setTasks((prev) => (prev.some((t) => t.id === task.id) ? prev : [task, ...prev]));
				return `"${task.name}" was created, but its agent didn't start: ${why}.`;
			} finally {
				setCreating(false);
			}
		},
		[runOnMember, board, boxByKey, link, labelOf, agentsByBox],
	);

	// The Lead: the picked box's own Lead (each box runs one, seeing its tasks only).
	const leadConn = leadKey ? (link.conn(leadKey) ?? null) : null;
	const leadVersion = (leadKey ? links[leadKey]?.version : null) ?? PROTOCOL_VERSION;
	const control = shared?.control;
	const relayId = shared?.relay;
	const mainChat = useMemo(
		() => (leadConn && relayId ? mainChatClient(leadConn.rpc, relayId) : null),
		[leadConn, relayId],
	);
	const chatKey = shared?.chatKey ?? leadKey;
	const leadClient =
		mainChat ?? (leadConn && boxSupports("lead", leadVersion) ? leadConn.lead : null);
	// The dot on the header's Lead button (src/lead-badge.ts): the Lead has something
	// for the user while its chat isn't on screen.
	const leadOnScreen =
		view === "board" &&
		leadOpen &&
		!openTask &&
		!boxTerminalKey &&
		!browserKey &&
		!boxSettingsKey &&
		!dotfilesKey &&
		!githubKey &&
		!accountsKey &&
		!aiKeysKey;
	const leadOwnBadge = useLeadBadge(
		leadClient,
		leadConn ? chatKey : null,
		leadOnScreen,
		shared?.readOnly ? shared.historyVersion : shared?.relaySession,
	);
	// A task's question waits in the chat's "Waiting on you" tray, which the phone
	// only shows inside the chat: outside it the dot goes amber and a new question
	// is said once in the snackbar, whose Open leads there.
	const leadBadge = leadClient && !leadOnScreen ? withQuestions(leadOwnBadge, tasks) : leadOwnBadge;
	const announced = useRef<ReadonlySet<string>>(new Set());
	useEffect(() => {
		const { fresh, open } = unannouncedQuestions(tasks, announced.current);
		announced.current = open;
		// On screen in the chat, its tray already shows them.
		if (leadClient && !leadOnScreen && fresh.length) setAsked(questionSnack(fresh));
		// A box asking for a secret this phone may hold opens the sheet at once, over
		// whatever is on screen: Face ID there sends it (src/secrets.ts).
		const secrets = fresh.filter((t) => t.question?.kind === "secret");
		if (secrets.length)
			void secretsHeld().then((held) => {
				if (secrets.some((t) => mayHold(held, t.question?.secret?.name ?? ""))) setAskingOpen(true);
			});
	}, [tasks, leadClient, leadOnScreen]);
	useEffect(() => {
		if (leadOnScreen) setAsked(null);
	}, [leadOnScreen]);
	const answerTaskQuestion = useCallback(
		async (input: { taskId: string; questionId: string; answer: string | string[] | null }) => {
			if (!leadClient) throw new Error("Reconnect to the Lead box to answer this question.");
			const owner = fleet.ownerOf(input.taskId);
			// A box-hosted main reached via relay cannot answer questions on another
			// live box connected to the phone (box links forbid tasks:answerQuestion),
			// whereas main's own last-seen tasks (where the phone lost its direct link)
			// must go through mainChat.answer. Mac-hosted mains reach all held boxes and
			// record/follow via Lead.answer, falling back only on Task not found.
			if (mainChat && !shared?.relayMac && owner && link.conn(owner)) {
				await board.tasks.answerQuestion({ ...input, via: "lead" });
				return;
			}
			try {
				await leadClient.answer(input);
			} catch (err) {
				if (
					mainChat &&
					err instanceof Error &&
					(err.message.includes(`Task not found: ${input.taskId}`) ||
						err.message.includes(OFFLINE_ERROR)) &&
					owner &&
					link.conn(owner)
				) {
					await board.tasks.answerQuestion({ ...input, via: "lead" });
					return;
				}
				throw err;
			}
		},
		[leadClient, mainChat, shared?.relayMac, fleet, link, board],
	);
	// From a task's own screen or the snackbar's sheet: straight to the box that
	// runs the task, as the desktop's task panel does, and through the Lead only
	// when the phone holds no connection of its own to that box. (A Lead on
	// another box may not know the task at all.)
	const answerQuestion = useCallback(
		async (input: QuestionAnswer) => {
			const owner = fleet.ownerOf(input.taskId);
			if (owner && link.conn(owner)) {
				await board.tasks.answerQuestion(input);
				return;
			}
			await answerTaskQuestion(input);
		},
		[fleet, link, board, answerTaskQuestion],
	);
	// Sends a secret this phone holds to the box that asked, straight on that box's
	// own connection: never through the Lead or another box, which would see it.
	const sendSecret = useCallback(
		async (task: TaskDTO, requestId: string, name: string) => {
			const owner = fleet.ownerOf(task.id);
			const conn = owner ? link.conn(owner) : undefined;
			if (!owner || !conn)
				throw new Error(
					`Connect this phone to ${owner ? labelOf(owner) : "the task's box"} to send it: a secret goes to that box only.`,
				);
			let value: string;
			try {
				value = await readSecret(name, `Send ${name} to ${labelOf(owner)} for “${task.name}”`);
			} catch (e) {
				// No such name in the secrets manager: say so to whoever asked, not only here.
				// That takes the card away, so this is said outside it.
				if (
					!(e instanceof SecretMissing) ||
					!boxSupports("phoneSecretsAny", conn.info.protocolVersion)
				)
					throw e;
				await conn.rpc.call(CH.secretsAnswer, [requestId, { missing: true }]);
				Alert.alert(`No ${name}`, `${e.message} ${labelOf(owner)} was told.`);
				return;
			}
			await conn.rpc.call(CH.secretsAnswer, [requestId, { value }]);
		},
		[fleet, link, labelOf],
	);
	const asking = useMemo(
		() =>
			tasks
				.filter((t) => t.question)
				.sort((a, b) => (b.question?.askedAt ?? 0) - (a.question?.askedAt ?? 0)),
		[tasks],
	);
	const [askingOpen, setAskingOpen] = useState(false);
	const closeAsking = useCallback(() => setAskingOpen(false), []);
	// A question answered somewhere else takes its snackbar with it.
	useEffect(() => {
		if (!asking.length) setAsked(null);
	}, [asking.length]);
	// A call with the Lead follows its box and connection (src/lead-call.ts), and
	// tells a task's new question once, as the desktop's does.
	const callName = shared?.label ?? (multi && leadKey ? `Lead on ${labelOf(leadKey)}` : "Lead");
	useEffect(
		() =>
			setCallTarget(
				chatKey,
				leadClient,
				callName,
				shared?.relaySession,
				shared?.readOnly === true,
				shared != null && !shared.key,
			),
		[chatKey, shared, leadClient, callName],
	);
	useEffect(() => leadCall.answerWith(answerTaskQuestion), [answerTaskQuestion]);
	useEffect(() => leadCall.setTasks(tasks), [tasks]);
	const relayCanControl = useCallback(
		(relay?: string, relaySource?: string) =>
			!!relay &&
			shared?.relay === relay &&
			shared?.readOnly !== true &&
			shared?.key === relaySource,
		[shared],
	);
	useEffect(() => {
		if (
			proposalSheet?.relayId &&
			!relayCanControl(proposalSheet.relayId, proposalSheet.relaySource)
		) {
			setProposalSheet(null);
			Alert.alert(
				"Lead connection changed",
				"The main Lead connection changed, so reopen this proposal if it is still active.",
			);
		}
		if (
			loopForm?.proposal?.relayId &&
			!relayCanControl(loopForm.proposal.relayId, loopForm.proposal.relaySource)
		) {
			setLoopForm(null);
			Alert.alert(
				"Lead connection changed",
				"The main Lead connection changed, so reopen this loop proposal if it is still active.",
			);
		}
	}, [proposalSheet, loopForm, relayCanControl]);
	const anyLive = Object.values(links).some((l) => l.state === "live");
	// Green only while every box that should be up is: one offline behind a green
	// dot read as connected while its tasks couldn't be opened or started.
	const health = fleetHealth(Object.values(links));
	const linkOf = (key: string | null): BoxLink => (key ? links[key] : undefined) ?? NEW_LINK;

	// Render the active screen into a single root so root-level modals (PairSheet,
	// Scanner, AttachmentSheetHost) never unmount mid-flow when boxes/views transition.
	const screen = (() => {
		if (secretsOpen) return <SecretsScreen onClose={() => setSecretsOpen(false)} />;
		const dotfilesConn = dotfilesKey ? link.conn(dotfilesKey) : undefined;
		if (dotfilesKey && dotfilesConn) {
			return (
				<DotfilesScreen
					key={dotfilesKey}
					rpc={dotfilesConn.rpc}
					api={dotfilesConn.api}
					boxLabel={labelOf(dotfilesKey)}
					supported={boxSupports("dotfiles", dotfilesConn.info.protocolVersion)}
					onClose={() => setDotfilesKey(null)}
					onUpdateBox={() => void updateBox(dotfilesKey)}
					updating={updatingKey === dotfilesKey}
				/>
			);
		}

		const accountsConn = accountsKey ? link.conn(accountsKey) : undefined;
		if (accountsKey && accountsConn) {
			return (
				<AgentAccountsScreen
					api={accountsConn.api}
					boxLabel={labelOf(accountsKey)}
					supported={boxSupports("agentAccounts", accountsConn.info.protocolVersion)}
					onClose={() => setAccountsKey(null)}
					onUpdateBox={() => void updateBox(accountsKey)}
					updating={updatingKey === accountsKey}
				/>
			);
		}

		const githubConn = githubKey ? link.conn(githubKey) : undefined;
		if (githubKey && githubConn) {
			return (
				<GithubAccessScreen
					api={githubConn.api}
					boxLabel={labelOf(githubKey)}
					supported={boxSupports("githubAccess", githubConn.info.protocolVersion)}
					onClose={() => setGithubKey(null)}
					onUpdateBox={() => void updateBox(githubKey)}
					updating={updatingKey === githubKey}
				/>
			);
		}

		const aiKeysConn = aiKeysKey ? link.conn(aiKeysKey) : undefined;
		if (aiKeysKey && aiKeysConn) {
			return (
				<AiKeysScreen
					api={aiKeysConn.api}
					boxLabel={labelOf(aiKeysKey)}
					onClose={() => setAiKeysKey(null)}
					onUpdateBox={() => void updateBox(aiKeysKey)}
					updating={updatingKey === aiKeysKey}
				/>
			);
		}

		const settingsBox = boxSettingsKey ? boxByKey(boxSettingsKey) : null;
		if (boxSettingsKey && settingsBox) {
			const conn = link.conn(boxSettingsKey);
			return (
				<BoxSettingsScreen
					key={boxSettingsKey}
					box={settingsBox}
					connected={!!conn}
					security={lockedHere.has(boxSettingsKey) ? "paired" : (conn?.pairing?.state ?? "unknown")}
					onClose={() => {
						setBoxSettingsKey(null);
						setDotfilesKey(null);
						setGithubKey(null);
						setAccountsKey(null);
						setAiKeysKey(null);
					}}
					onGithub={() => setGithubKey(boxSettingsKey)}
					onAccounts={() => setAccountsKey(boxSettingsKey)}
					onAiKeys={() => openAiKeys(boxSettingsKey)}
					onDotfiles={() => setDotfilesKey(boxSettingsKey)}
					onLock={() => lockBox(settingsBox)}
					onConnection={() => {
						setBoxSettingsKey(null);
						void editBox(settingsBox);
					}}
				/>
			);
		}

		// The project browser is a full-screen view-swap (NOT a nested modal: presenting
		// a modal while the dropdown modal dismisses deadlocks iOS and freezes the app).
		const browserConn = browserKey ? link.conn(browserKey) : undefined;
		if (browserKey && browserConn) {
			const extendable = cards
				.filter(
					(c): c is typeof c & { githubOwner: string; githubName: string } =>
						Boolean(c.githubOwner && c.githubName) &&
						!c.members.some((m) => m.alias === browserKey),
				)
				.map((c) => {
					const fullName = `${c.githubOwner}/${c.githubName}`;
					return {
						name: c.name,
						fullName,
						cloneUrl: `https://github.com/${fullName}.git`,
						onBoxes: c.members.map((m) => (m.alias ? labelOf(m.alias) : "Local")).join(" · "),
					};
				});
			return (
				<ProjectBrowser
					conn={browserConn}
					boxName={multi ? labelOf(browserKey) : undefined}
					extendable={extendable}
					onClose={() => setBrowserKey(null)}
					onRegistered={(project) => {
						setBrowserKey(null);
						const card = unifyProjects([project], { [project.id]: browserKey })[0];
						if (card) selectProject(card.key);
						void refresh();
					}}
					onOpenTerminal={() => {
						setBrowserKey(null);
						setOpenTask(null);
						setBoxTerminalKey(browserKey);
					}}
					onOpenGithub={() => setGithubKey(browserKey)}
				/>
			);
		}

		if (consentOpen) {
			return <ConsentScreen onAgree={onAgreeConsent} onDemo={onDeclineConsent} />;
		}

		// Comes back after each step it opens: their screens draw over it, and the box
		// terminal is the board's, so it steps aside while that is open.
		if (finishKey && !boxTerminalKey) {
			const reported = link.conn(finishKey)?.info.agents ?? [];
			return (
				<FinishSetupScreen
					name={labelOf(finishKey)}
					agents={reported.filter((a): a is InstallableAgent => Object.hasOwn(AGENT_INSTALLS, a))}
					onSignIn={(command) => {
						setBoxTerminalRun(command);
						setView("board");
						setBoxTerminalKey(finishKey);
					}}
					onTerminal={() => {
						setView("board");
						setBoxTerminalKey(finishKey);
					}}
					onDotfiles={() => setDotfilesKey(finishKey)}
					onGithub={() => setGithubKey(finishKey)}
					onAiKeys={() => openAiKeys(finishKey)}
					onAddProject={() => setBrowserKey(finishKey)}
					onDone={() => {
						setFinishKey(null);
						setView("board");
					}}
				/>
			);
		}

		// A board to go back to: the saved boxes' (live, or as last seen), or the demo's.
		const onBoard = demo.current || boxes.length > 0;
		if (view === "connect") {
			const leading =
				onBoard && !landOnBoard.current ? (
					<Pressable onPress={leaveConnect} hitSlop={8}>
						<Text style={styles.backText}>‹ Board</Text>
					</Pressable>
				) : (
					<LogoMark />
				);
			const making = boxCreation.creation;
			if (connectScreen === "create") {
				return (
					<CreateBoxScreen
						onVerify={() => void boxCreation.verify()}
						creation={making}
						onCreate={startCreation}
						onReachAt={(host) => void boxCreation.reachAt(host)}
						onDelete={() => void boxCreation.deleteServer()}
						onStartOver={boxCreation.dismiss}
						onBack={() => setConnectScreen(boxes.length > 0 && !making ? "choose" : "list")}
						onConnectOver={(setup) => void addBoxOver(setup)}
						onAddTailnet={(wake) => void addBoxTailnet(wake)}
						onScan={openScanner}
						scanner={null}
					/>
				);
			}
			if (connectScreen === "choose") {
				return (
					<GetStartedScreen
						leading={
							<Pressable
								onPress={() => {
									setError(null);
									setConnectScreen("list");
								}}
								hitSlop={8}
							>
								<Text style={styles.backText}>‹ Boxes</Text>
							</Pressable>
						}
						title="Add a box"
						intro="Is this box already working in Ateam for Mac, or are you setting up a new one?"
						onScan={openScanner}
						onPasteLink={offerPairLink}
						onPasteError={setError}
						onCreate={() => setConnectScreen("create")}
						creating={making && making.step !== "done" ? making.name : null}
						onHaveBox={() => addBox("choose")}
						onDemo={null}
						error={error}
						scanner={null}
					/>
				);
			}
			if (connectScreen === "list" && boxes.length === 0) {
				return (
					<GetStartedScreen
						leading={leading}
						onScan={openScanner}
						onPasteLink={offerPairLink}
						onPasteError={setError}
						onCreate={() => setConnectScreen("create")}
						creating={making && making.step !== "done" ? making.name : null}
						onHaveBox={() => addBox("list")}
						onDemo={() => void startDemo()}
						error={error}
						scanner={null}
					/>
				);
			}
			if (connectScreen === "list") {
				return (
					<BoxesScreen
						leading={leading}
						settingUp={
							making?.serverId && making.step !== "done"
								? { key: boxKey(making.box), onOpen: () => setConnectScreen("create") }
								: null
						}
						boxes={boxes}
						links={links}
						leadKey={leadKey}
						onCancel={(box) => link.cancel(boxKey(box))}
						error={error}
						connected={anyLive}
						openKey={swipeOpenKey}
						onSwipeOpen={setSwipeOpenKey}
						onConnect={(box) => void openBox(box)}
						onEdit={(box) => void editBox(box)}
						onSetProvider={(box) =>
							void editBox(box, "Pick the provider this box runs on and enter its name there.")
						}
						onRemove={onRemoveBox}
						onLeadBox={shared ? undefined : onLeadBox}
						onAdd={() => {
							setError(null);
							setConnectScreen("choose");
						}}
						onDemo={() => void startDemo()}
						onPreview={(box) => {
							setPreviewKey(boxKey(box));
							setPreviewOpen(true);
							setView("board");
						}}
						onBoxTerminal={(box) => {
							setView("board");
							setOpenTask(null);
							setBoxTerminalKey(boxKey(box));
						}}
						onSettings={(box) => {
							setSwipeOpenKey(null);
							setBoxSettingsKey(boxKey(box));
						}}
						onPair={(box, code) => pairBox(box, code)}
						onScan={openScanner}
						onSecrets={() => {
							setSwipeOpenKey(null);
							setSecretsOpen(true);
						}}
						scanner={null}
					/>
				);
			}
			return (
				<ConnectionScreen
					sshForm={sshForm}
					sshSetup={formSetup}
					onSSHChange={(value) => {
						if (value.enabled !== sshForm.enabled) setPort(value.enabled ? "22" : "8787");
						setSSHForm(value);
					}}
					host={host}
					port={port}
					setHost={(h) => {
						setInlinePairBox(null);
						setHost(h);
					}}
					setPort={setPort}
					onConnect={() => void onConnect()}
					onBackToList={() => {
						setInlinePairBox(null);
						setEditingKey(null);
						setError(null);
						setConnectScreen(formReturnTo);
					}}
					backLabel={formReturnTo === "list" && boxes.length > 0 ? "‹ Boxes" : "‹ Back"}
					canDisconnect={anyLive && boxes.length === 0}
					editing={editingKey !== null}
					onDisconnect={onLeaveDemo}
					onDemo={() => void startDemo()}
					connecting={formBusy}
					connected={anyLive}
					error={error}
					providerId={providerId}
					onPickProvider={(id) => void onPickProvider(id)}
					boxValues={boxValues}
					setBoxValue={setBoxValue}
					accountSaved={accountSaved}
					onSaveAccount={onSaveAccount}
					onRemoveAccount={(def) => void onRemoveAccount(def)}
					waking={waking}
					notice={formNotice}
					alwaysOn={formAlwaysOn}
					onAlwaysOn={(on) => {
						setFormAlwaysOn(on);
						setFormAlwaysOnPicked(true);
					}}
					onScan={editingKey === null ? openScanner : null}
					pairingBox={inlinePairBox}
					onPairInline={
						inlinePairBox
							? async (code) => {
									const key = boxKey(inlinePairBox);
									await pairBox(inlinePairBox, code, true);
									setInlinePairBox(null);
									setEditingKey(null);
									setConnectScreen("list");
									landOnBoxes([key], { offerFinish: true });
								}
							: null
					}
					scanner={null}
				/>
			);
		}

		// The first live box on another Ateam than this app, whose banner isn't dismissed.
		// An older box always says so (Update box fixes it). A newer one only when it can't
		// serve this app (below its MIN_CLIENT_PROTOCOL floor): above the floor the app
		// works on without the newer features, so an ordinary engine release never asks for
		// an Ateam Go that isn't on the App Store yet.
		const skewKey =
			[...boxes.map(boxKey), ...(demo.current ? [DEMO] : [])].find((k) => {
				const l = links[k];
				if (l?.state !== "live" || l.version === null || skewDismissed[k] === l.version) {
					return false;
				}
				if (l.version < PROTOCOL_VERSION) return true;
				return clientBelowFloor(PROTOCOL_VERSION, {
					protocolVersion: l.version,
					...(l.minClient !== null ? { minClient: l.minClient } : {}),
				});
			}) ?? null;
		const skewVersion = skewKey ? links[skewKey]?.version : null;
		const notice =
			skewKey && skewVersion != null
				? {
						label: multi ? labelOf(skewKey) : null,
						version: skewVersion,
						atLatest: atLatest[skewKey] ?? false,
						updating: updatingKey === skewKey,
						error: updateError?.key === skewKey ? updateError.message : null,
						onUpdate: () => void updateBox(skewKey),
						onDismiss: () => {
							setSkewDismissed((cur) => ({ ...cur, [skewKey]: skewVersion }));
							void saveDismissedSkew(boxByKey(skewKey)?.host ?? "", skewVersion);
						},
					}
				: null;

		const openLink = linkOf(openOwner);
		const termLink = linkOf(boxTerminalKey);
		const leadLink = linkOf(leadKey);
		return (
			<>
				<Shell
					taskPreferences={taskPreferences}
					sidebarCollapsed={sidebarCollapsed === true}
					onToggleSidebar={() => {
						const next = !sidebarCollapsed;
						setSidebarCollapsed(next);
						void saveSidebarCollapsed(next);
					}}
					connColor={
						demo.current
							? C.amber
							: health === "up"
								? C.green
								: health === "partial"
									? C.amber
									: C.faint
					}
					connLabel={demo.current ? "Demo" : health === "down" ? "Offline" : null}
					projects={projectRows}
					selectedKey={selectedKey}
					allProjects={scopeAll}
					onSelectProject={selectProject}
					onSelectAllProjects={selectAllProjects}
					onTargetProject={targetProject}
					agents={(runOnKey ? agentsByBox[runOnKey] : undefined) ?? []}
					accountsSnapshot={runOnKey ? (accountsByBox[runOnKey] ?? null) : null}
					headerQuota={(() => {
						const quotaKey =
							[runOnKey, leadKey, ...link.liveKeys()].find((k): k is string => {
								if (!k) return false;
								const c = link.conn(k);
								return Boolean(c && boxSupports("agentAccounts", c.info.protocolVersion));
							}) ?? null;
						if (!quotaKey) return null;
						const avail = (agentsByBox[quotaKey] ?? [])
							.filter((a) => a.available)
							.map((a) => a.id);
						return (
							<HeaderQuotaRings
								snapshot={accountsByBox[quotaKey] ?? null}
								availableAgents={avail}
								onPress={() => setQuotaSheetOpen(true)}
							/>
						);
					})()}
					effortProjectId={
						runOnMember && boxSupports("agentEffort", linkOf(runOnKey).version ?? 0)
							? runOnMember.projectId
							: undefined
					}
					modelSupported={Boolean(
						runOnMember && boxSupports("agentModel", linkOf(runOnKey).version ?? 0),
					)}
					tasks={tasks}
					shown={shown}
					placeOf={placeOf}
					loading={loading}
					creating={creating}
					onNewTask={() => setNewTaskSeq((n) => n + 1)}
					newTaskSeq={newTaskSeq}
					onTaskGone={dropTask}
					launchEffortNotice={
						startedTask?.fallback && startedTask.task.id === openTask?.id
							? startedTask.fallback
							: undefined
					}
					snack={
						startedTask
							? `Started ${startedTask.task.name}${startedTask.fallback ? ` · ${startedTask.fallback}` : ""}`
							: leadSent
								? "Sent to the Lead"
								: asked
					}
					onOpenSnack={() => {
						// The list copy has the launch's newer status, if it has arrived.
						if (startedTask)
							setOpenTask(tasks.find((t) => t.id === startedTask.task.id) ?? startedTask.task);
						else if (leadSent) setLeadOpen(true);
						// A new question opens in the sheet, over whatever is on screen,
						// unless it was answered somewhere else in the meantime.
						else if (asked && asking.length) setAskingOpen(true);
						setStartedTask(null);
						setLeadSent(false);
						setAsked(null);
					}}
					onDismissSnack={() => {
						setStartedTask(null);
						setLeadSent(false);
						setAsked(null);
					}}
					composerLead={shared?.readOnly ? undefined : (leadClient ?? undefined)}
					onLeadSent={(open) => {
						if (!open) return setLeadSent(true);
						// The chat streams the answer; it covers the tabs, so close what covers it.
						setOpenTask(null);
						setBoxTerminalKey(null);
						setLeadOpen(true);
					}}
					runOn={runOn}
					onOpenConnection={() => {
						setView("connect");
						setConnectScreen("list");
					}}
					onOpenTask={setOpenTask}
					onCreate={onCreate}
					onAddProject={onAddProject}
					notice={notice}
					api={board}
					apiForTask={(taskId) => {
						const owner = fleet.ownerOf(taskId);
						return owner ? (link.conn(owner)?.api ?? null) : null;
					}}
					tab={tab}
					onTab={setTab}
					loops={loops.filter((l) => l.projectId !== null && memberIds.has(l.projectId))}
					onNewLoop={() => setLoopForm({ editing: null })}
					onEditLoop={(l) => setLoopForm({ editing: l })}
					onLoopsChanged={() => void refreshLoops()}
					openTask={openTask}
					openTaskView={{
						// A task no read has placed yet goes through the board, which routes it.
						api: openOwner ? (link.conn(openOwner)?.api ?? null) : board,
						gen: openLink.gen,
						status: activeLabel(openLink.steps),
						wakeError: openLink.wakeError,
						// Every box is named here, the Lead's too: an open task has no
						// neighbours to tell it apart from.
						box: multi && openOwner ? labelOf(openOwner) : null,
					}}
					openTaskFocus={openTaskFocus}
					onCloseTask={() => {
						setOpenTask(null);
						setOpenTaskFocus(false);
					}}
					onExpandTask={(t) => {
						setOpenTaskFocus(true);
						setOpenTask(t);
					}}
					boxTerminal={
						boxTerminalKey
							? {
									title: multi ? `${labelOf(boxTerminalKey)} terminal` : "Box terminal",
									api: link.conn(boxTerminalKey)?.api ?? null,
									gen: termLink.gen,
									status: activeLabel(termLink.steps),
									wakeError: termLink.wakeError,
									onUpdateBox: () => void updateBox(boxTerminalKey),
									updating: updatingKey === boxTerminalKey,
									updateError: updateError?.key === boxTerminalKey ? updateError.message : null,
									boxAtLatest: atLatest[boxTerminalKey] ?? false,
									run: boxTerminalRun,
									onRan: () => setBoxTerminalRun(null),
								}
							: null
					}
					onCloseBoxTerminal={() => setBoxTerminalKey(null)}
					lead={leadClient}
					leadLabel={shared?.label ?? (multi && leadKey ? labelOf(leadKey) : null)}
					leadNotice={shared?.notice}
					mainChat={mainChat}
					leadReadOnly={shared?.readOnly}
					historyVersion={shared?.historyVersion}
					relaySession={shared?.relaySession}
					leadHistoryToggle={
						viewingHistory || history
							? {
									label: viewingHistory ? "Back to fallback chat" : "View main conversation",
									run: () => setViewHistory(viewingHistory ? null : history!.pairId),
								}
							: undefined
					}
					leadControl={
						control && {
							label: control.label,
							run: async () => {
								const conn = link.conn(control.key);
								if (!conn) throw new Error("Reconnect the fallback to switch the Lead.");
								await withTimeout(
									conn.rpc.call(LEAD_ROLE.control, [control.pairId, control.target]),
									5_000,
									"the fallback",
								);
							},
						}
					}
					leadChatKey={chatKey}
					leadView={
						leadOpen && leadKey && !leadConn
							? {
									title: multi ? `Lead on ${labelOf(leadKey)}` : "Lead",
									api: null,
									gen: leadLink.gen,
									status: activeLabel(leadLink.steps),
									wakeError: leadLink.wakeError,
								}
							: null
					}
					boxVersion={leadVersion}
					leadOpen={leadOpen}
					onLead={setLeadOpen}
					leadBadge={leadBadge}
					onUpdateLeadBox={() => {
						if (leadKey) void updateBox(leadKey);
					}}
					updatingLeadBox={leadKey !== null && updatingKey === leadKey}
					// The call's session is opened with the Lead box's own key (lead:callStart).
					// A box too old to say (no `openAi` status) is left to the call to explain.
					callKeyMissing={
						leadConn && !mainChat && !demo.current
							? async () => {
									const keys = await leadConn.api.credentials.get();
									return keys.openAi !== undefined && !keys.openAi.set;
								}
							: undefined
					}
					onAddCallKey={
						leadKey && !mainChat && !demo.current ? () => openAiKeys(leadKey) : undefined
					}
					onAnswerQuestion={mainChat ? answerTaskQuestion : undefined}
					onAnswerTaskQuestion={answerQuestion}
					onStartProposal={(item) => {
						if (!leadKey) return;
						const ownerKey = relayId ? fleet.ownerOf(item.projectId) : leadKey;
						if (!ownerKey) {
							Alert.alert(
								"Open on the main machine",
								"This project lives on the main machine and is not connected directly to your phone. Open Ateam there to start this proposal.",
							);
							return;
						}
						if (relayId && item.proposal.kind === "task" && (item.files?.length ?? 0) > 0) {
							Alert.alert(
								"Open on the main machine",
								"This proposal includes files stored on the main machine. Open Ateam there to start it.",
							);
							return;
						}
						if (item.proposal.kind === "task")
							return setProposalSheet({
								...item,
								source: ownerKey,
								...(relayId && { relaySource: leadKey, relayId }),
							});
						const p = item.proposal;
						setLoopForm({
							editing: null,
							proposal: {
								id: item.id,
								source: ownerKey,
								...(relayId && { relaySource: leadKey, relayId }),
								projectId: item.projectId,
								draft: {
									name: p.name,
									prompt: p.prompt,
									agentId: p.agentId,
									followUp: p.followUp,
									everyMinutes: p.everyMinutes,
									dailyAt: p.dailyAt,
									yolo: p.yolo,
								},
							},
						});
					}}
				/>
				{proposalSheet && (
					<ProposalSheet
						preferences={taskPreferences}
						item={proposalSheet}
						api={board}
						agents={agentsByBox[proposalSheet.source] ?? []}
						modelSupported={boxSupports("agentModel", linkOf(proposalSheet.source).version ?? 0)}
						onClose={() => setProposalSheet(null)}
						onStart={async (input) => {
							const c = link.conn(proposalSheet.source);
							if (!c) throw new Error("Reconnect the box that owns this project.");
							if (
								proposalSheet.relayId &&
								!relayCanControl(proposalSheet.relayId, proposalSheet.relaySource)
							)
								throw new Error(
									"The main Lead connection changed, so reopen this proposal if it is still active.",
								);
							const relayConn = proposalSheet.relayId
								? proposalSheet.relaySource
									? link.conn(proposalSheet.relaySource)
									: null
								: null;
							if (proposalSheet.relayId && !relayConn)
								throw new Error("Reconnect the fallback box before starting this proposal.");
							const agentId = agentsByBox[proposalSheet.source]?.length
								? input.agentId
								: taskAgentOnBox(input.agentId, c.info.agents);
							// The proposal's project lives on `proposalSheet.source`: the board routes there.
							const task = await board.tasks.create({
								projectId: input.projectId,
								name: input.name,
								agentId,
							});
							const started = await board.pty.spawnAgent({
								taskId: task.id,
								agentId,
								model: input.model,
								effort: input.effort,
								yolo: input.yolo,
								prompt: input.prompt,
								...(input.files.length ? { files: input.files } : {}),
							});
							const notes: string[] = [];
							if (input.model && input.model !== started.model) {
								notes.push(`Model: ${modelLabel(started.model ?? null)}`);
							}
							if (input.effort && input.effort !== started.effort) {
								notes.push(`Effort: ${effortLabel(started.effort ?? null)}`);
							}
							if (notes.length > 0) {
								setStartedTask({ task, fallback: notes.join(" · ") });
							}
							if (proposalSheet.relayId) {
								const liveRelay = proposalSheet.relaySource
									? link.conn(proposalSheet.relaySource)
									: null;
								if (!liveRelay) {
									Alert.alert(
										"Task started",
										"The task started, but the fallback disconnected before the main Lead could mark the proposal as accepted.",
									);
								} else {
									void mainChatClient(liveRelay.rpc, proposalSheet.relayId)
										.proposalCreated(proposalSheet.id, task.id)
										.catch(() => {
											Alert.alert(
												"Task started",
												"The task started, but the main Lead could not be notified that this proposal was accepted.",
											);
										});
								}
							} else {
								void c.lead.proposalCreated(proposalSheet.id, task.id).catch(() => {});
							}
							setTasks((prev) => (prev.some((t) => t.id === task.id) ? prev : [task, ...prev]));
							setProposalSheet(null);
							const card = cards.find((k) =>
								k.members.some((m) => m.projectId === input.projectId),
							);
							if (card) selectProject(card.key);
							// The task's terminal covers the chat; closing it comes back to the Lead.
							setOpenTask(task);
						}}
					/>
				)}
				{loopForm && (
					<LoopForm
						api={board}
						agents={(() => {
							const key = loopForm.proposal
								? loopForm.proposal.source
								: loopForm.editing
									? fleet.ownerOf(loopForm.editing.id)
									: runOnKey;
							return (key ? agentsByBox[key] : undefined) ?? [];
						})()}
						projectId={loopForm.proposal?.projectId ?? runOnMember?.projectId ?? null}
						projectPicker={
							scopeAll && projectRows.length > 1
								? { options: projectRows, value: selectedKey, onChange: targetProject }
								: undefined
						}
						boxProtocol={
							linkOf(
								loopForm.proposal
									? loopForm.proposal.source
									: loopForm.editing
										? fleet.ownerOf(loopForm.editing.id)
										: runOnKey,
							).version ?? PROTOCOL_VERSION
						}
						editing={loopForm.editing}
						draft={loopForm.proposal?.draft}
						onClose={() => setLoopForm(null)}
						onSaved={() => {
							const from = loopForm.proposal;
							if (from) {
								if (from.relayId) {
									const relayConn = from.relaySource ? link.conn(from.relaySource) : null;
									if (!relayConn) {
										Alert.alert(
											"Loop saved",
											"The loop was saved, but the fallback disconnected before the main Lead could mark the proposal as accepted.",
										);
									} else {
										void mainChatClient(relayConn.rpc, from.relayId)
											.proposalCreated(from.id)
											.catch(() => {
												Alert.alert(
													"Loop saved",
													"The loop was saved, but the main Lead could not be notified that this proposal was accepted.",
												);
											});
									}
								} else {
									void link
										.conn(from.source)
										?.lead.proposalCreated(from.id)
										.catch(() => {});
								}
							}
							setLoopForm(null);
							void refreshLoops();
						}}
					/>
				)}
				{sshPreview && (
					<SSHPreview
						connection={link.conn(sshPreview.key)}
						port={sshPreview.port}
						onClose={() => setSSHPreview(null)}
					/>
				)}
				<WaitingSheet
					visible={askingOpen}
					tasks={asking}
					onClose={closeAsking}
					onOpenTask={setOpenTask}
					onAnswer={answerQuestion}
				/>
				<PreviewModal
					ssh={Boolean(boxByKey(previewKey ?? runOnKey ?? link.liveKeys()[0] ?? "")?.ssh)}
					visible={previewOpen}
					host={(() => {
						const key = previewKey ?? runOnKey ?? link.liveKeys()[0] ?? null;
						return key ? (boxByKey(key)?.host ?? null) : null;
					})()}
					port={previewPort}
					setPort={setPreviewPort}
					onOpen={openPreview}
					onClose={() => setPreviewOpen(false)}
				/>
				<AgentQuotaSheet
					visible={quotaSheetOpen}
					boxes={link
						.liveKeys()
						.filter((k) => {
							const c = link.conn(k);
							return Boolean(c && boxSupports("agentAccounts", c.info.protocolVersion));
						})
						.map<MobileQuotaBoxOption>((k) => ({
							key: k,
							label: labelOf(k),
							snapshot: accountsByBox[k],
							availableAgents: (agentsByBox[k] ?? [])
								.filter((a) => a.available)
								.map((a) => a.id),
						}))}
					initialBoxKey={runOnKey ?? leadKey ?? link.liveKeys()[0] ?? null}
					refreshing={quotaRefreshing}
					onRefresh={async (boxKey) => {
						const c = link.conn(boxKey);
						if (!c?.api.accounts) return;
						setQuotaRefreshing(true);
						try {
							const snap = await c.api.accounts.refreshQuota();
							if (link.conn(boxKey) === c) {
								setAccountsByBox((cur) => ({ ...cur, [boxKey]: snap }));
							}
						} catch {
							// Keep existing cached snapshot on transient refresh failure.
						} finally {
							setQuotaRefreshing(false);
						}
					}}
					onSetDefault={async (boxKey, agentId: ManagedAccountAgentId, accountId: string) => {
						const c = link.conn(boxKey);
						if (!c?.api.accounts) return;
						try {
							const snap = await c.api.accounts.setDefault({ agentId, accountId });
							if (link.conn(boxKey) === c) {
								setAccountsByBox((cur) => ({ ...cur, [boxKey]: snap }));
							}
						} catch {
							// Error will be surfaced in AgentAccountsScreen if persistent.
						}
					}}
					onManageAccounts={(boxKey) => setAccountsKey(boxKey)}
					onClose={() => setQuotaSheetOpen(false)}
				/>
			</>
		);
	})();

	return (
		<SecretSendContext.Provider value={sendSecret}>
			{screen}
			{scanner}
			{!consentOpen && pairSheet}
			<AttachmentSheetHost />
		</SecretSendContext.Provider>
	);
}

/** Which box owns each project, as the board's reads taught it (src/fleet.ts). */
function originsOf(fleet: Fleet, projects: ProjectDTO[]): Record<string, string | null> {
	return Object.fromEntries(projects.map((p) => [p.id, fleet.ownerOf(p.id)]));
}

const styles = StyleSheet.create({
	root: { flex: 1, backgroundColor: C.bg, paddingTop: 60 },
	// The board's shell: no top padding, the floating top bar holds the status bar's.
	shellRoot: { flex: 1, backgroundColor: C.bg },
	shellColumns: { flex: 1, flexDirection: "row" },
	shellMain: { flex: 1, minWidth: 0 },
	edgeSwipeWrap: { flex: 1, backgroundColor: C.bg },
	sidebar: {
		width: SIDEBAR_WIDTH,
		paddingTop: STATUS_BAR,
		paddingBottom: 20,
		borderRightWidth: StyleSheet.hairlineWidth,
		borderRightColor: C.line,
	},
	topBar: { position: "absolute", top: 0, left: 0, right: 0, zIndex: 10, paddingTop: STATUS_BAR },
	boxPopWrap: {
		position: "absolute",
		top: STATUS_BAR + 38,
		left: 12,
		zIndex: 30,
	},
	boxPopPill: {
		borderRadius: 999,
		backgroundColor: C.sunken,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		shadowColor: "#000",
		shadowOpacity: 0.45,
		shadowRadius: 12,
		shadowOffset: { width: 0, height: 4 },
	},
	boxPopHit: {
		flexDirection: "row",
		alignItems: "center",
		gap: 7,
		paddingHorizontal: 12,
		height: 36,
	},
	boxPopText: { color: C.ink, fontSize: 13, fontWeight: "600" },
	bottomBar: {
		position: "absolute",
		bottom: 0,
		left: 0,
		right: 0,
		zIndex: 10,
		paddingTop: 8,
		paddingBottom: 28,
	},
	missionSnackWrap: {
		position: "absolute",
		bottom: 140,
		left: 0,
		right: 0,
		zIndex: 12,
	},
	bottomDock: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "center",
		gap: 8,
		paddingHorizontal: 12,
	},
	plusBubble: {
		width: TAB_PILL_HEIGHT,
		height: TAB_PILL_HEIGHT,
		borderRadius: 999,
		backgroundColor: C.sunken,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		shadowColor: "#000",
		shadowOpacity: 0.45,
		shadowRadius: 12,
		shadowOffset: { width: 0, height: 4 },
	},
	plusHit: { flex: 1, alignItems: "center", justifyContent: "center" },
	composerOverlay: {
		position: "absolute",
		top: 0,
		left: 0,
		right: 0,
		bottom: 0,
		zIndex: 20,
	},
	composerBackdrop: { ...StyleSheet.absoluteFillObject, backgroundColor: "rgba(0,0,0,0.35)" },
	composerSheet: { position: "absolute", left: 0, right: 0, bottom: 0 },

	// logo mark (icon.svg redrawn) — connection screen only
	logo: {
		width: 32,
		height: 32,
		borderRadius: 9,
		backgroundColor: "#26262e",
		borderWidth: 1,
		borderColor: C.line,
		paddingHorizontal: 6,
		paddingVertical: 6,
		justifyContent: "center",
		gap: 2.5,
	},
	logoTop: { height: 9, borderRadius: 1.5, backgroundColor: C.ink },
	logoBottom: { flexDirection: "row", gap: 2.5 },
	logoSq: { flex: 1, height: 8, borderRadius: 1.5, backgroundColor: "#ffffff" },

	// board header: [status dot] [project dropdown centered] [spacer]
	boardHeader: {
		flexDirection: "row",
		alignItems: "center",
		paddingHorizontal: 14,
		paddingBottom: 12,
	},
	sidebarToggle: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
	sidebarRail: { width: SIDEBAR_RAIL_WIDTH },
	sidebarHeader: {
		height: 44,
		paddingHorizontal: 6,
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "flex-end",
	},
	sidebarHeaderRail: { justifyContent: "center" },
	// Its name starts where the task rows' icons do.
	sidebarSwitcher: { flex: 1, minWidth: 0, paddingHorizontal: 8 },
	statusHit: { minWidth: 44, height: 44, alignItems: "flex-start", justifyContent: "center" },
	statusHitLabeled: { minWidth: 72 },
	statusPill: {
		flexDirection: "row",
		alignItems: "center",
		gap: 6,
		height: 30,
		paddingHorizontal: 10,
		borderRadius: 999,
		backgroundColor: C.sunken,
		borderWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
	},
	statusPillText: { color: C.ink, fontSize: 12.5, fontWeight: "600" },
	headerCenter: { flex: 1, alignItems: "center" },
	cornerHit: { minWidth: 44, height: 44, alignItems: "flex-end", justifyContent: "center" },
	headerQuotaWrap: { minWidth: 44, height: 44, alignItems: "flex-end", justifyContent: "center" },
	// On the bubble's top-right shoulder, ringed in the header's colour so it
	// reads apart from the outline.
	leadDot: {
		position: "absolute",
		top: -2,
		right: -3,
		width: 9,
		height: 9,
		borderRadius: 5,
		backgroundColor: C.ink,
		borderWidth: 2,
		borderColor: C.bg,
	},
	projPill: {
		flexDirection: "row",
		alignItems: "center",
		gap: 6,
		backgroundColor: C.sunken,
		borderWidth: 1,
		borderColor: C.line,
		paddingHorizontal: 14,
		paddingVertical: 7,
		borderRadius: 999,
		maxWidth: 240,
	},
	projName: { color: C.ink, fontSize: 14, fontWeight: "700", letterSpacing: -0.2 },

	// project dropdown modal
	modalBackdrop: {
		flex: 1,
		backgroundColor: "rgba(0,0,0,0.5)",
		paddingTop: 100,
		alignItems: "center",
	},

	// dev-server preview modal
	previewCard: {
		width: 300,
		backgroundColor: C.surface,
		borderWidth: 1,
		borderColor: C.line,
		borderRadius: 12,
		padding: 16,
	},
	previewTitle: { color: C.ink, fontSize: 16, fontWeight: "700", letterSpacing: -0.2 },
	previewSub: { color: C.muted, fontSize: 12, lineHeight: 17, marginTop: 6 },
	previewUrlRow: {
		flexDirection: "row",
		alignItems: "center",
		backgroundColor: C.sunken,
		borderWidth: 1,
		borderColor: C.line,
		borderRadius: 8,
		paddingHorizontal: 12,
		paddingVertical: 4,
		marginTop: 14,
	},
	previewUrlText: { color: C.muted, fontSize: 13, fontVariant: ["tabular-nums"], flexShrink: 1 },
	previewPortInput: {
		color: C.ink,
		fontSize: 13,
		fontVariant: ["tabular-nums"],
		fontWeight: "700",
		paddingVertical: 8,
		minWidth: 56,
	},
	previewOpenBtn: {
		backgroundColor: C.ink,
		borderRadius: 8,
		paddingVertical: 11,
		alignItems: "center",
		marginTop: 14,
	},
	previewOpenBtnDisabled: { opacity: 0.4 },
	previewOpenText: { color: "#15151a", fontSize: 14, fontWeight: "800" },

	// connection nav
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
	backText: { color: C.ink, fontSize: 15, fontWeight: "600" },
	spacer: { flex: 1 },
	connectBtn: {
		backgroundColor: C.ink,
		paddingHorizontal: 16,
		paddingVertical: 8,
		borderRadius: 8,
		minWidth: 84,
		alignItems: "center",
	},
	connectBtnBusy: { opacity: 0.7 },
	connectBtnText: { color: "#15151a", fontSize: 13, fontWeight: "800" },

	// eyebrow
	eyebrowRow: {
		flexDirection: "row",
		alignItems: "center",
		gap: 8,
		marginBottom: 10,
		paddingLeft: 2,
	},
	tick: { width: 3, height: 12, borderRadius: 2 },
	eyebrow: {
		color: C.muted,
		fontSize: 11,
		fontWeight: "600",
		textTransform: "uppercase",
		letterSpacing: 1.1,
	},
	eyebrowCount: { color: C.faint, fontSize: 11, fontWeight: "600", fontVariant: ["tabular-nums"] },

	// connection form
	formContent: { padding: 16, paddingTop: 20, paddingBottom: 40 },
	formCard: { backgroundColor: C.surface, borderWidth: 1, borderColor: C.line, borderRadius: 10 },
	pairShortcutTitle: { color: C.ink, fontSize: 15, fontWeight: "700" },
	pairShortcutSub: { color: C.muted, fontSize: 13, lineHeight: 18 },
	inlinePairCard: {
		padding: 14,
		gap: 10,
		marginTop: 14,
		borderColor: C.ink,
	},
	inlinePairRow: { flexDirection: "row", alignItems: "center", gap: 8 },
	inlinePairInput: {
		flex: 1,
		color: C.ink,
		fontSize: 15,
		fontWeight: "600",
		letterSpacing: 1,
		backgroundColor: C.sunken,
		borderWidth: 1,
		borderColor: C.line,
		borderRadius: 8,
		paddingHorizontal: 12,
		paddingVertical: 10,
	},
	inlinePairOff: { opacity: 0.45 },
	inlineScanBtn: {
		width: 40,
		height: 40,
		borderRadius: 8,
		backgroundColor: C.sunken,
		borderWidth: 1,
		borderColor: C.line,
		alignItems: "center",
		justifyContent: "center",
	},
	advancedToggle: {
		flexDirection: "row",
		alignItems: "center",
		gap: 6,
		paddingVertical: 14,
		paddingHorizontal: 2,
	},
	advancedToggleText: { color: C.muted, fontSize: 13, fontWeight: "600" },
	fieldRow: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
		paddingHorizontal: 14,
		paddingVertical: 6,
		gap: 12,
	},
	fieldDivider: { borderBottomWidth: 1, borderBottomColor: C.line },
	fieldLabel: { color: C.muted, fontSize: 14 },
	fieldInput: {
		color: C.ink,
		fontSize: 14,
		fontVariant: ["tabular-nums"],
		flex: 1,
		textAlign: "right",
		paddingVertical: 8,
	},
	errorBox: {
		backgroundColor: TINT[C.red],
		borderWidth: 1,
		borderColor: "rgba(248,113,113,0.4)",
		borderRadius: 8,
		padding: 12,
		marginTop: 16,
	},
	connectingBanner: {
		flexDirection: "row",
		alignItems: "center",
		gap: 10,
		backgroundColor: C.surface,
		borderWidth: 1,
		borderColor: C.line,
		borderRadius: 10,
		paddingHorizontal: 14,
		paddingVertical: 11,
		marginTop: 14,
	},
	connectingText: { flex: 1, color: C.ink, fontSize: 13.5, fontWeight: "500" },
	errorText: { color: C.red, fontSize: 13, lineHeight: 18 },
	disconnectBtn: {
		marginTop: 20,
		borderWidth: 1,
		borderColor: "rgba(248,113,113,0.4)",
		borderRadius: 10,
		paddingVertical: 12,
		alignItems: "center",
	},
	disconnectText: { color: C.red, fontSize: 14, fontWeight: "700" },
	demoRow: { flexDirection: "row", alignItems: "center", gap: 12, marginTop: 20 },
	demoRule: { flex: 1, height: 1, backgroundColor: C.line },
	demoOr: { color: C.faint, fontSize: 12 },
	demoBtn: {
		marginTop: 14,
		borderWidth: 1,
		borderColor: C.line,
		backgroundColor: C.surface,
		borderRadius: 10,
		paddingVertical: 13,
		alignItems: "center",
	},
	demoText: { color: C.ink, fontSize: 14, fontWeight: "700" },
	formNote: { color: C.faint, fontSize: 12, lineHeight: 18, marginTop: 18, paddingHorizontal: 2 },
	formNotice: { color: C.ink, fontSize: 13, lineHeight: 19, marginTop: 12, paddingHorizontal: 2 },
	pickerValue: { color: C.ink, fontSize: 14, paddingVertical: 8 },
	pickerCard: { marginTop: 8 },
	pickerOption: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
		paddingHorizontal: 14,
		paddingVertical: 10,
		gap: 12,
	},
	pickerText: { flex: 1, gap: 2 },
	pickerTitle: { color: C.ink, fontSize: 14 },
	pickerHint: { color: C.faint, fontSize: 12 },
	mono: { color: C.muted, fontVariant: ["tabular-nums"] },

	// board
	// Warns without alarming: the board underneath still works.
	skewBar: {
		flexDirection: "row",
		alignItems: "center",
		gap: 10,
		paddingHorizontal: 14,
		paddingVertical: 9,
		backgroundColor: "#3a2f12",
		borderBottomWidth: 1,
		borderBottomColor: "#5a4a1c",
	},
	skewText: { flex: 1, color: "#f0d68c", fontSize: 12, lineHeight: 16 },
	skewBtn: {
		paddingHorizontal: 11,
		paddingVertical: 6,
		borderRadius: 6,
		backgroundColor: "#5a4a1c",
	},
	skewBtnBusy: { opacity: 0.55 },
	skewBtnText: { color: "#ffe9ad", fontSize: 12, fontWeight: "600" },
	// A failed update, directly under the row whose button caused it. Red rather
	// than the banner's amber: this is the one case that's a genuine failure, not
	// a known, working-as-intended state.
	skewErrorBar: {
		paddingHorizontal: 14,
		paddingVertical: 8,
		backgroundColor: "#3a1414",
		borderBottomWidth: 1,
		borderBottomColor: "#5a2020",
	},
	skewErrorText: { color: "#f8a8a8", fontSize: 12, lineHeight: 16 },
	launchEffortNotice: {
		color: C.muted,
		backgroundColor: C.surface,
		paddingHorizontal: 14,
		paddingVertical: 6,
		fontSize: 12,
	},
	board: { flex: 1 },
	boardContent: { padding: 16, paddingBottom: 24 },
	// Centered, width-capped content column (see CONTENT_MAX) — keeps the phone layout
	// from stretching on iPad; a no-op on iPhone.
	contentColumn: { width: "100%", maxWidth: CONTENT_MAX, alignSelf: "center" },
	centerPad: { alignItems: "center", paddingVertical: 48, gap: 12 },
	zone: { marginBottom: 22 },
	card: {
		backgroundColor: C.surface,
		borderWidth: 1,
		borderColor: C.line,
		borderRadius: 8,
		padding: 12,
	},
	// Around a card: clips what its swipe uncovers to the card's corners.
	cardSwipe: { borderRadius: 8, marginBottom: 8 },
	// From a box that's asleep or not answering: its board as last seen.
	cardAway: { opacity: 0.55 },
	cardTop: { flexDirection: "row", alignItems: "flex-start", gap: 9 },
	agentTag: {
		width: 22,
		height: 22,
		borderRadius: 6,
		backgroundColor: C.sunken,
		borderWidth: 1,
		borderColor: C.line,
		alignItems: "center",
		justifyContent: "center",
	},
	agentInitial: { color: C.muted, fontSize: 11, fontWeight: "700" },
	cardName: { color: C.ink, fontSize: 15, fontWeight: "600", flex: 1, lineHeight: 20 },
	cardMeta: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 10, flexWrap: "wrap" },
	badge: { borderRadius: 999, paddingHorizontal: 8, paddingVertical: 3 },
	badgeText: { fontSize: 11, fontWeight: "600" },
	footnote: { color: C.faint, fontSize: 11, textAlign: "center", marginTop: 8 },
});
