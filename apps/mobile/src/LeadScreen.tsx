// The Lead chat on the phone: one conversation with a coordinator that reads
// this box's board and steers its agents. It runs ON the box (the engine's own
// Lead, packages/server/src/lead/engine-lead.ts), so it works with the Mac off,
// sees this box's tasks only, and is a different conversation from the Mac's.
//
// The phone's counterpart of the desktop's LeadChat, sharing its reducer, block
// folding and tool words (lead-view.ts in @ateam/protocol). Not here yet:
// opening a proposal's dialog (a proposal is a card to read or dismiss), and
// pages, which show on the Mac.
import {
	applyLeadEvent,
	findLeadTask,
	findLinkedTask,
	type LeadAgentItem,
	type LeadBlock,
	type LeadClient,
	type LeadItem,
	type LeadPermissionAnswer,
	type LeadSnapshot,
	type LeadTaskRef,
	type LeadToolItem,
	leadSubmission,
	leadToolResult,
	leadToolStep,
	leadToolTask,
	mergeLeadTail,
	summarizeLeadTools,
	type TaskDTO,
	toLeadBlocks,
} from "@ateam/protocol";
import Feather from "@expo/vector-icons/Feather";
import { randomUUID } from "expo-crypto";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	ActivityIndicator,
	Alert,
	FlatList,
	Image,
	Pressable,
	ScrollView,
	StyleSheet,
	Text,
	TextInput,
	View,
} from "react-native";
import { AgentIcon } from "./AgentIcon";
import {
	AttachmentStrip,
	chooseAttachments,
	filesToLead,
	type PickedFile,
	previews,
} from "./attach";
import { CallBar, CallButton, useCallsAvailable } from "./CallBar";
import { GLASS, GlassPill } from "./GlassPill";
import { LeadMarkdown } from "./LeadMarkdown";
import type { mainChatClient } from "./main-chat";
import { type QuestionAnswer, QuestionCard } from "./QuestionCard";
import { C, CONTENT_MAX } from "./theme";
import { useKeyboardVisible } from "./useKeyboardVisible";

const INK_ON_WHITE = "#15151a";

const SUGGESTIONS = [
	"What should I focus on in the next hour?",
	"Which tasks need me?",
	"What did the last finished task say?",
];

// Kept across tab switches (the screen unmounts) and reconnects, like the
// desktop's unsent message. Photos go up to the box when the message is sent.
const drafts = new Map<
	string,
	{ text: string; files: PickedFile[]; submission?: ReturnType<typeof leadSubmission> }
>();

/** Items per load: the last page first, then older pages as the thread scrolls back. */
const PAGE = 100;

const cleanError = (e: unknown) => (e instanceof Error ? e.message : String(e));

function ago(at: number): string {
	const mins = Math.round((Date.now() - at) / 60_000);
	if (mins < 1) return "just now";
	if (mins < 60) return `${mins}m`;
	const hours = Math.round(mins / 60);
	return hours < 24 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

interface Ctx {
	tasks: TaskDTO[];
	openTask: (ref: string) => void;
	knowsTask: (ref: string) => boolean;
	/** A link in the Lead's prose: its target and text (findLinkedTask). */
	openLink: (ref: string, label: string) => void;
	knowsLink: (ref: string, label: string) => boolean;
	/** Open a proposal's New task sheet or New loop form, filled in. */
	startProposal?: (item: Extract<LeadItem, { kind: "proposal" }>) => void;
}

function TaskChip({ task, ctx }: { task: LeadTaskRef; ctx: Ctx }) {
	const known = ctx.knowsTask(task.taskId);
	return (
		<Pressable
			style={styles.chip}
			onPress={known ? () => ctx.openTask(task.taskId) : undefined}
			disabled={!known}
			accessibilityRole={known ? "link" : undefined}
			accessibilityLabel={`Open ${task.name}`}
		>
			<AgentIcon agentId={task.agentId} size={11} />
			<Text style={styles.chipText} numberOfLines={1}>
				{task.name}
			</Text>
		</Pressable>
	);
}

function Md({ text, ctx }: { text: string; ctx: Ctx }) {
	return <LeadMarkdown text={text} onTaskLink={ctx.openLink} knowsTask={ctx.knowsLink} />;
}

function Tools({ tools, ctx }: { tools: LeadToolItem[]; ctx: Ctx }) {
	const [open, setOpen] = useState(false);
	const running = tools.some((t) => t.result === undefined);
	const failed = tools.some((t) => t.isError);
	const touched = [
		...new Map(
			tools
				.map((t) => leadToolTask(t, ctx.tasks))
				.filter((t): t is TaskDTO => t != null)
				.map((t) => [t.id, t]),
		).values(),
	];
	return (
		<View style={styles.tools}>
			<Pressable
				style={styles.toolsHead}
				onPress={() => setOpen((o) => !o)}
				accessibilityRole="button"
				accessibilityState={{ expanded: open }}
			>
				{running ? (
					<ActivityIndicator size="small" color={C.muted} />
				) : (
					<Feather name={failed ? "alert-circle" : "check"} size={13} color={C.muted} />
				)}
				<Text style={styles.toolsText} numberOfLines={open ? undefined : 1}>
					{summarizeLeadTools(tools, ctx.tasks)}
				</Text>
				<Feather name={open ? "chevron-up" : "chevron-down"} size={14} color={C.faint} />
			</Pressable>
			{touched.length > 0 && (
				<View style={styles.chips}>
					{touched.map((t) => (
						<TaskChip
							key={t.id}
							task={{ taskId: t.id, name: t.name, agentId: t.agentId }}
							ctx={ctx}
						/>
					))}
				</View>
			)}
			{open &&
				tools.map((t) => (
					<View key={t.id} style={styles.step}>
						<Text style={styles.stepLabel}>{leadToolStep(t, ctx.tasks)}</Text>
						{t.result !== undefined && (
							<Text style={[styles.stepResult, t.isError && styles.errorText]} numberOfLines={3}>
								{leadToolResult(t)}
							</Text>
						)}
					</View>
				))}
		</View>
	);
}

function AgentReply({
	item,
	ctx,
	onReply,
}: {
	item: LeadAgentItem;
	ctx: Ctx;
	onReply?: (taskId: string, text: string) => Promise<void>;
}) {
	const long = item.text.length > 500;
	const [expanded, setExpanded] = useState(false);
	const [replying, setReplying] = useState(false);
	const [text, setText] = useState("");
	const [sending, setSending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const send = async () => {
		if (!text.trim()) return;
		setSending(true);
		setError(null);
		try {
			await onReply?.(item.task.taskId, text);
			setText("");
			setReplying(false);
		} catch (e) {
			setError(cleanError(e));
		} finally {
			setSending(false);
		}
	};
	return (
		<View style={styles.card}>
			<View style={styles.cardHead}>
				<TaskChip task={item.task} ctx={ctx} />
				<Text style={styles.cardMeta}>replied · {ago(item.at)}</Text>
			</View>
			<View style={long && !expanded ? styles.clipped : undefined}>
				<Md text={item.text} ctx={ctx} />
			</View>
			<View style={styles.cardActions}>
				{long && (
					<Pressable onPress={() => setExpanded((x) => !x)} hitSlop={8}>
						<Text style={styles.action}>{expanded ? "Show less" : "Show more"}</Text>
					</Pressable>
				)}
				{onReply && !replying && (
					<Pressable onPress={() => setReplying(true)} hitSlop={8} accessibilityRole="button">
						<Text style={styles.action}>Reply</Text>
					</Pressable>
				)}
			</View>
			{replying && (
				<View style={styles.replyRow}>
					<TextInput
						style={styles.replyInput}
						value={text}
						onChangeText={setText}
						placeholder={`Reply to ${item.task.name}`}
						placeholderTextColor={C.faint}
						editable={!sending}
						multiline
						autoFocus
					/>
					<Pressable
						style={[styles.sendSmall, (!text.trim() || sending) && styles.off]}
						disabled={!text.trim() || sending}
						onPress={() => void send()}
						accessibilityRole="button"
						accessibilityLabel="Send reply"
					>
						<Feather name="arrow-up" size={15} color={INK_ON_WHITE} />
					</Pressable>
				</View>
			)}
			{error && <Text style={styles.errorText}>{error}</Text>}
		</View>
	);
}

const ANSWERED: Record<string, string> = {
	allow: "Allowed",
	always: "Always allowed",
	deny: "Denied",
	cancelled: "No longer waiting",
};

function Permission({
	item,
	onAnswer,
}: {
	item: Extract<LeadItem, { kind: "permission" }>;
	onAnswer?: (id: string, answer: LeadPermissionAnswer) => Promise<void>;
}) {
	const [sending, setSending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const answer = async (a: LeadPermissionAnswer) => {
		setSending(true);
		setError(null);
		try {
			await onAnswer?.(item.id, a);
		} catch (e) {
			setError(cleanError(e));
		} finally {
			setSending(false);
		}
	};
	return (
		<View style={[styles.card, !item.answer && styles.cardWaiting]}>
			<View style={styles.cardHead}>
				<Feather name="shield" size={13} color={C.amber} />
				<Text style={styles.cardTitle}>The Lead asks</Text>
			</View>
			<LeadMarkdown text={item.text} />
			{item.answer ? (
				<Text style={styles.cardMeta}>{ANSWERED[item.answer] ?? item.answer}</Text>
			) : !onAnswer ? (
				<Text style={styles.cardMeta}>Answer on the main machine.</Text>
			) : (
				<View style={styles.buttons}>
					<Pressable
						style={[styles.primary, sending && styles.off]}
						disabled={sending}
						onPress={() => void answer("allow")}
					>
						<Text style={styles.primaryText}>Allow</Text>
					</Pressable>
					{item.canAlways && (
						<Pressable
							style={[styles.secondary, sending && styles.off]}
							disabled={sending}
							onPress={() => void answer("always")}
						>
							<Text style={styles.secondaryText}>Always allow</Text>
						</Pressable>
					)}
					<Pressable
						style={[styles.secondary, sending && styles.off]}
						disabled={sending}
						onPress={() => void answer("deny")}
					>
						<Text style={styles.secondaryText}>Deny</Text>
					</Pressable>
				</View>
			)}
			{!item.answer && item.always ? (
				<Text style={styles.cardMeta}>Always allow adds the rule {item.always}</Text>
			) : null}
			{error && <Text style={styles.errorText}>{error}</Text>}
		</View>
	);
}

const OUTCOME: Record<string, string> = {
	created: "Created",
	dismissed: "Dismissed",
	replaced: "Replaced by a newer proposal",
};

function Proposal({
	item,
	ctx,
	onDismiss,
}: {
	item: Extract<LeadItem, { kind: "proposal" }>;
	ctx: Ctx;
	onDismiss?: (id: string) => Promise<void>;
}) {
	const p = item.proposal;
	const [open, setOpen] = useState(false);
	const schedule = p.everyMinutes
		? `every ${p.everyMinutes} min`
		: p.dailyAt
			? `every day at ${p.dailyAt}`
			: null;
	return (
		<View style={styles.card}>
			<View style={styles.cardHead}>
				<Feather name={p.kind === "loop" ? "repeat" : "plus-square"} size={13} color={C.muted} />
				<Text style={styles.cardTitle}>
					Proposes {p.kind === "loop" ? "a loop" : "a task"} in {item.projectName}
				</Text>
			</View>
			<Text style={styles.proposalName} selectable>
				{p.name}
			</Text>
			{p.reason ? <Text style={styles.cardBody}>{p.reason}</Text> : null}
			{schedule ? <Text style={styles.cardMeta}>{schedule}</Text> : null}
			<Pressable onPress={() => setOpen((o) => !o)} hitSlop={8}>
				<Text style={styles.action}>{open ? "Hide the prompt" : "Show the prompt"}</Text>
			</Pressable>
			{open && (
				<Text style={styles.prompt} selectable>
					{p.prompt}
				</Text>
			)}
			{item.outcome ? (
				<View style={styles.cardHead}>
					<Text style={styles.cardMeta}>{OUTCOME[item.outcome]}</Text>
					{item.task && <TaskChip task={item.task} ctx={ctx} />}
				</View>
			) : (
				<View style={styles.buttons}>
					{ctx.startProposal && (
						<Pressable
							style={styles.primary}
							onPress={() => ctx.startProposal?.(item)}
							accessibilityRole="button"
						>
							<Text style={styles.primaryText}>{p.kind === "loop" ? "Set it up" : "Start it"}</Text>
						</Pressable>
					)}
					{onDismiss && (
						<Pressable style={styles.secondary} onPress={() => void onDismiss(item.id)}>
							<Text style={styles.secondaryText}>Dismiss</Text>
						</Pressable>
					)}
				</View>
			)}
		</View>
	);
}

function UserMessage({ item, ctx }: { item: Extract<LeadItem, { kind: "user" }>; ctx: Ctx }) {
	return (
		<View style={styles.userWrap}>
			{item.to && (
				<View style={styles.userTo}>
					<Text style={styles.cardMeta}>to</Text>
					<TaskChip task={item.to} ctx={ctx} />
				</View>
			)}
			{item.files?.length ? (
				<View style={styles.files}>
					{item.files.map((f) => {
						const uri = previews.get(f.path);
						return uri && f.image ? (
							<Image key={f.path} source={{ uri }} style={styles.thumb} />
						) : (
							<View key={f.path} style={styles.fileChip}>
								<Feather name={f.image ? "image" : "file"} size={12} color={C.muted} />
								<Text style={styles.fileName} numberOfLines={1}>
									{f.name}
								</Text>
							</View>
						);
					})}
				</View>
			) : null}
			{item.text ? (
				<View style={styles.user}>
					<Text style={styles.userText} selectable>
						{item.text}
					</Text>
				</View>
			) : null}
		</View>
	);
}

function Block({ block, ctx, lead }: { block: LeadBlock; ctx: Ctx; lead: LeadClient | null }) {
	if (block.kind === "tools") return <Tools tools={block.tools} ctx={ctx} />;
	// Tasks talking back: each entry as it came, a card per reply. (The desktop
	// draws a thread per task; the phone doesn't yet.)
	if (block.kind === "threads")
		return (
			<View style={styles.gap}>
				{block.items.map((item) => (
					<Item key={item.id} item={item} ctx={ctx} lead={lead} />
				))}
			</View>
		);
	return <Item item={block.item} ctx={ctx} lead={lead} />;
}

function Item({ item, ctx, lead }: { item: LeadItem; ctx: Ctx; lead: LeadClient | null }) {
	switch (item.kind) {
		case "agent":
			return <AgentReply item={item} ctx={ctx} onReply={lead?.reply} />;
		case "user":
			return <UserMessage item={item} ctx={ctx} />;
		case "assistant":
			return <Md text={item.text} ctx={ctx} />;
		case "permission":
			return <Permission item={item} onAnswer={lead?.permission} />;
		case "proposal":
			return <Proposal item={item} ctx={ctx} onDismiss={lead?.dismissProposal} />;
		case "page":
			return (
				<View style={styles.inlineRow}>
					<TaskChip task={item.task} ctx={ctx} />
					<Text style={styles.cardMeta}>made a page, "{item.title}": open it on your Mac</Text>
				</View>
			);
		case "notice":
			return (
				<View style={styles.inlineRow}>
					<Text style={[styles.notice, item.tone === "error" && styles.errorText]}>
						{item.text}
					</Text>
					{item.task && <TaskChip task={item.task} ctx={ctx} />}
				</View>
			);
		default:
			return null;
	}
}

/** Every agent on this box waiting on the user: they live on the tasks, not in
 *  the conversation, so they sit above the composer. Folded to a line by default. */
function Waiting({
	tasks,
	ctx,
	onAnswer,
}: {
	tasks: TaskDTO[];
	ctx: Ctx;
	onAnswer: (input: QuestionAnswer) => Promise<unknown>;
}) {
	const [open, setOpen] = useState(false);
	const first = tasks[0];
	if (!first?.question) return null;
	const headline = first.question.text.split("\n").find((l) => l.trim()) ?? "";
	return (
		<View style={styles.waiting}>
			<Pressable
				style={styles.waitingHead}
				onPress={() => setOpen((o) => !o)}
				accessibilityRole="button"
				accessibilityState={{ expanded: open }}
			>
				<View style={styles.waitingDot} />
				<Text style={styles.waitingTitle}>Waiting on you · {tasks.length}</Text>
				{!open && (
					<Text style={styles.waitingLine} numberOfLines={1}>
						{first.name}: {headline.replace(/[*_`#]/g, "")}
					</Text>
				)}
				<Feather name={open ? "chevron-down" : "chevron-up"} size={15} color={C.muted} />
			</Pressable>
			{open && (
				<ScrollView style={styles.waitingList} contentContainerStyle={styles.gap}>
					{tasks.map((t) => (
						<QuestionCard
							key={t.question?.id}
							task={t}
							onOpenTask={(task) => ctx.openTask(task.id)}
							onAnswer={onAnswer}
						/>
					))}
				</ScrollView>
			)}
		</View>
	);
}

export function LeadScreen({
	notice,
	control,
	readOnly,
	historyToggle,
	historyVersion,
	relaySession,
	mainChat,
	chatKey,
	lead,
	boxLabel,
	supported,
	boxVersion,
	tasks,
	onOpenTask,
	onUpdateBox,
	updating,
	onStartProposal,
	onAnswerQuestion,
	callKeyMissing,
	onAddCallKey,
}: {
	notice?: string;
	readOnly?: boolean;
	historyToggle?: { label: string; run(): void };
	historyVersion?: string;
	relaySession?: string;
	control?: { label: string; run(): Promise<void> };
	mainChat?: ReturnType<typeof mainChatClient> | null;
	chatKey: string;
	lead: LeadClient | null;
	/** The box it runs on, named when the phone holds more than one; else null. */
	boxLabel?: string | null;
	/** The box serves its own Lead (protocol v24+). */
	supported: boolean;
	boxVersion: number;
	/** Every task on this box. */
	tasks: TaskDTO[];
	onOpenTask: (task: TaskDTO) => void;
	onUpdateBox: () => void;
	updating: boolean;
	/** "Start it" on a proposal card: the app opens its sheet or form. */
	onStartProposal?: (item: Extract<LeadItem, { kind: "proposal" }>) => void;
	onAnswerQuestion?: LeadClient["answer"];
	/** Whether the box has no OpenAI key for calls, and its AI keys page (CallButton). */
	callKeyMissing?: () => Promise<boolean>;
	onAddCallKey?: () => void;
}) {
	const [snap, setSnap] = useState<LeadSnapshot | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [reload, setReload] = useState(0);
	const [switching, setSwitching] = useState(false);
	const loadingOlder = useRef(false);
	const admitting = useRef(false);
	const [sending, setSending] = useState(false);
	const [draft] = useState(() => {
		const value = drafts.get(chatKey) ?? { text: "", files: [] };
		drafts.set(chatKey, value);
		return value;
	});
	const [text, setTextState] = useState(draft.text);
	const [files, setFilesState] = useState<PickedFile[]>(draft.files);
	const [attaching, setAttaching] = useState(false);
	const [note, setNote] = useState<string | null>(null);
	const setText = (t: string) => {
		draft.text = t;
		setTextState(t);
	};
	const setFiles = (f: PickedFile[]) => {
		draft.files = f;
		setFilesState(f);
	};

	// biome-ignore lint/correctness/useExhaustiveDependencies: reload re-reads after a failed load
	useEffect(() => {
		if (!lead || !supported) return;
		let live = true;
		setSnap(null);
		setLoadError(null);
		if (mainChat && readOnly) return;
		// Listening first: the box starts pushing on our first call, and anything
		// pushed before the snapshot's reply is already in it.
		const off = lead.onEvent((e) => setSnap((s) => (s ? applyLeadEvent(s, e) : s)));
		// The last page only: a long conversation is a lot to send to a phone, and
		// older pages come in as the thread scrolls back (loadOlder).
		lead.snapshot({ tail: PAGE }).then(
			(s) => live && setSnap(s),
			(e) => live && setLoadError(cleanError(e)),
		);
		return () => {
			live = false;
			off();
		};
	}, [lead, supported, reload, mainChat, readOnly]);

	const lastRelaySession = useRef<string | undefined>(relaySession);
	useEffect(() => {
		const prev = lastRelaySession.current;
		lastRelaySession.current = relaySession;
		if (!mainChat || readOnly || !supported || !relaySession || !prev || prev === relaySession)
			return;
		let live = true;
		// Upstream main reconnected to the fallback: re-read the tail so we
		// re-subscribe live events and reconcile anything emitted during the gap.
		void mainChat.snapshot({ tail: PAGE }).then(
			(next) => {
				if (live) {
					setSnap((cur) => mergeLeadTail(cur, next));
					setLoadError(null);
				}
			},
			(error) => {
				if (live) setLoadError(cleanError(error));
			},
		);
		return () => {
			live = false;
		};
	}, [mainChat, readOnly, supported, relaySession]);

	// Read-only main history has no live event stream: refresh when role
	// discovery reports a new main revision while retaining paged history.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reload and historyVersion intentionally trigger a refresh
	useEffect(() => {
		if (!mainChat || !readOnly || !supported) return;
		let live = true;
		void mainChat.snapshot({ tail: PAGE }).then(
			(next) => {
				if (live) {
					setSnap((prev) => mergeLeadTail(prev, next));
					setLoadError(null);
				}
			},
			(error) => {
				if (live) setLoadError(cleanError(error));
			},
		);
		return () => {
			live = false;
		};
	}, [mainChat, readOnly, supported, reload, historyVersion]);

	const openTask = useCallback(
		(ref: string) => {
			const t = findLeadTask(tasks, ref);
			if (t) onOpenTask(t);
		},
		[tasks, onOpenTask],
	);
	const ctx = useMemo<Ctx>(
		() => ({
			tasks,
			openTask,
			knowsTask: (ref) => findLeadTask(tasks, ref) != null,
			openLink: (ref, label) => {
				const t = findLinkedTask(tasks, ref, label);
				if (t) onOpenTask(t);
			},
			knowsLink: (ref, label) => findLinkedTask(tasks, ref, label) != null,
			startProposal: readOnly ? undefined : onStartProposal,
		}),
		[tasks, openTask, onOpenTask, onStartProposal, readOnly],
	);
	const blocks = useMemo(() => (snap ? toLeadBlocks(snap.items) : []), [snap]);
	// Scrolled back to the oldest item held: the page before it, if the box has one.
	const loadOlder = useCallback(async () => {
		const first = snap?.items[0];
		if (!lead || !snap?.more || !first || loadingOlder.current) return;
		loadingOlder.current = true;
		try {
			const page = await lead.older(first.id, PAGE);
			setSnap((s) => {
				if (!s) return s;
				const have = new Set(s.items.map((i) => i.id));
				return {
					...s,
					items: [...page.items.filter((i) => !have.has(i.id)), ...s.items],
					more: page.more,
				};
			});
		} catch {
			// Stop asking; what is loaded stays.
			setSnap((s) => (s ? { ...s, more: false } : s));
		} finally {
			loadingOlder.current = false;
		}
	}, [lead, snap]);
	// Newest first: the list is inverted so it opens at the bottom and stays there.
	const rows = useMemo(() => [...blocks].reverse(), [blocks]);
	const asking = useMemo(
		() =>
			tasks
				.filter((t) => t.question)
				.sort((a, b) => (b.question?.askedAt ?? 0) - (a.question?.askedAt ?? 0)),
		[tasks],
	);

	const kbVisible = useKeyboardVisible();
	const callsOk = useCallsAvailable();
	// Dissolve the capsule glass if a multiline draft grows tall so .capsule() never clips lines.
	const [pillTall, setPillTall] = useState(false);
	const controlButton = control && (
		<Pressable
			style={styles.secondary}
			accessibilityRole="button"
			disabled={switching}
			onPress={async () => {
				setSwitching(true);
				setNote(null);
				try {
					await control.run();
				} catch (e) {
					setNote(cleanError(e));
				} finally {
					setSwitching(false);
				}
			}}
		>
			<Text style={styles.secondaryText}>{control.label}</Text>
		</Pressable>
	);
	const historyButton = historyToggle && (
		<Pressable style={styles.secondary} accessibilityRole="button" onPress={historyToggle.run}>
			<Text style={styles.secondaryText}>{historyToggle.label}</Text>
		</Pressable>
	);
	if (notice)
		return (
			<View style={styles.center}>
				<Text style={styles.centerTitle}>{boxLabel}</Text>
				<Text style={styles.centerText}>{notice}</Text>
				{controlButton}
				{historyButton}
				{note && <Text style={styles.errorText}>{note}</Text>}
			</View>
		);
	if (!supported)
		return (
			<View style={styles.center}>
				<Feather name="message-circle" size={22} color={C.muted} />
				<Text style={styles.centerTitle}>The Lead needs a newer Ateam on this box</Text>
				<Text style={styles.centerText}>
					This box runs v{boxVersion}. The Lead chat runs on the box itself from v24, so it works
					with your Mac off.
				</Text>
				<Pressable
					style={[styles.primary, updating && styles.off]}
					onPress={onUpdateBox}
					disabled={updating}
				>
					<Text style={styles.primaryText}>{updating ? "Updating…" : "Update box"}</Text>
				</Pressable>
			</View>
		);
	if (!lead) return null;

	const busy = snap?.busy ?? false;
	const hasContent = text.trim().length > 0 || files.length > 0;
	const last = blocks[blocks.length - 1];
	const toolRunning = last?.kind === "tools" && last.tools.some((t) => t.result === undefined);
	const canSend = hasContent && !attaching && !sending && !readOnly && snap !== null;

	const send = async (body = text, attach = files) => {
		if (admitting.current || readOnly || (!body.trim() && !attach.length)) return;
		admitting.current = true;
		setSending(true);
		setNote(null);
		const submission = leadSubmission(
			draft.submission,
			body,
			attach.map((f) => f.uri),
			randomUUID,
		);
		draft.submission = submission;
		try {
			const paths = await filesToLead(lead, attach);
			await lead.send(body, paths, submission.id);
			if (draft.submission === submission) delete draft.submission;
			if (draft.text === text && draft.files === files) {
				setText("");
				setFiles([]);
			}
		} catch (e) {
			setNote(cleanError(e));
		} finally {
			admitting.current = false;
			setSending(false);
		}
	};

	const attach = async () => {
		if (attaching) return;
		setNote(null);
		setAttaching(true);
		try {
			const picked = await chooseAttachments();
			if (picked.files.length) setFiles([...draft.files, ...picked.files]);
			setNote(picked.note);
		} finally {
			setAttaching(false);
		}
	};

	const newConversation = () =>
		Alert.alert("Start a new conversation?", "This one is kept on the box.", [
			{ text: "Cancel", style: "cancel" },
			{ text: "New conversation", onPress: () => void lead.reset().catch(() => {}) },
		]);

	return (
		<View style={styles.root}>
			<View style={styles.head}>
				<Text style={styles.eyebrow} numberOfLines={1}>
					Lead · {boxLabel ?? "this box"}
				</Text>
				{!readOnly && (
					<View style={styles.headActions}>
						<Pressable
							onPress={newConversation}
							disabled={!snap?.items.length}
							hitSlop={10}
							accessibilityRole="button"
							accessibilityLabel="New conversation"
						>
							<Feather name="edit" size={16} color={snap?.items.length ? C.ink : C.faint} />
						</Pressable>
					</View>
				)}
			</View>
			{(controlButton || historyButton) && (
				<View style={styles.row}>
					{controlButton}
					{historyButton}
					{readOnly && note && <Text style={styles.errorText}>{note}</Text>}
				</View>
			)}

			{loadError ? (
				<View style={styles.center}>
					<Text style={styles.centerText}>Couldn't open the Lead: {loadError}</Text>
					<Pressable style={styles.secondary} onPress={() => setReload((n) => n + 1)}>
						<Text style={styles.secondaryText}>Try again</Text>
					</Pressable>
				</View>
			) : !snap ? (
				<View style={styles.center}>
					<ActivityIndicator color={C.ink} />
				</View>
			) : blocks.length === 0 && !busy ? (
				<ScrollView contentContainerStyle={styles.empty} keyboardShouldPersistTaps="handled">
					<Text style={styles.centerTitle}>{readOnly ? "No messages yet" : "Ask the Lead"}</Text>
					<Text style={styles.centerText}>
						{mainChat && readOnly
							? "Messages sent to the main Lead appear here."
							: "Ask about this box's tasks, or tell their agents what to do."}
					</Text>
					{!readOnly && (
						<View style={styles.suggestions}>
							{SUGGESTIONS.map((s) => (
								<Pressable key={s} style={styles.suggestion} onPress={() => void send(s, [])}>
									<Text style={styles.suggestionText}>{s}</Text>
								</Pressable>
							))}
						</View>
					)}
				</ScrollView>
			) : (
				<FlatList
					inverted
					data={rows}
					keyExtractor={(b) => (b.kind === "item" ? b.item.id : b.id)}
					renderItem={({ item }) => (
						<View style={styles.row}>
							<Block block={item} ctx={ctx} lead={readOnly ? null : lead} />
						</View>
					)}
					// The top of an inverted list is its end: what streams in now.
					ListHeaderComponent={
						snap.draft ? (
							<View style={styles.row}>
								<Md text={snap.draft} ctx={ctx} />
							</View>
						) : busy && !toolRunning ? (
							<View style={[styles.row, styles.thinking]}>
								<ActivityIndicator size="small" color={C.muted} />
								<Text style={styles.cardMeta}>Thinking…</Text>
							</View>
						) : null
					}
					contentContainerStyle={styles.thread}
					// The end of an inverted list is its top: the oldest item held.
					onEndReached={() => void loadOlder()}
					onEndReachedThreshold={0.5}
					ListFooterComponent={
						snap.more ? (
							<View style={[styles.row, styles.thinking]}>
								<ActivityIndicator size="small" color={C.muted} />
								<Text style={styles.cardMeta}>Loading earlier messages…</Text>
							</View>
						) : null
					}
					keyboardShouldPersistTaps="handled"
					keyboardDismissMode="interactive"
				/>
			)}

			{!readOnly && asking.length > 0 && (
				<Waiting tasks={asking} ctx={ctx} onAnswer={onAnswerQuestion ?? lead.answer} />
			)}

			{!readOnly && (
				<View style={[styles.composer, !kbVisible && styles.composerResting]}>
					<CallBar />
					{note && <Text style={[styles.errorText, styles.note]}>{note}</Text>}
					<AttachmentStrip
						files={files}
						onRemove={(f) => setFiles(draft.files.filter((x) => x !== f))}
					/>
					<View
						style={[styles.box, GLASS && !pillTall && styles.boxGlass]}
						onLayout={(e) => setPillTall(e.nativeEvent.layout.height > 66)}
					>
						{GLASS && (
							<GlassPill pointerEvents="none" style={StyleSheet.absoluteFill} hidden={pillTall} />
						)}
						<Pressable
							onPress={() => void attach()}
							disabled={attaching}
							hitSlop={6}
							style={styles.circleBtn}
							accessibilityRole="button"
							accessibilityLabel="Attach photos or files"
						>
							{attaching ? (
								<ActivityIndicator size="small" color={C.muted} />
							) : (
								<Feather name="plus" size={20} color={C.ink} />
							)}
						</Pressable>
						<TextInput
							style={styles.input}
							value={text}
							onChangeText={setText}
							placeholder="Message the Lead"
							placeholderTextColor={C.faint}
							multiline
							accessibilityLabel="Message the Lead"
						/>
						{!mainChat && (
							/* The ⚡ a new task gets, for this machine's Chat preferences (machine-wide,
							   not shown over a conversation-scoped main-chat relay). */
							<Pressable
								onPress={() =>
									snap && void lead.setAuto(!snap.auto).catch((e) => setNote(cleanError(e)))
								}
								disabled={!snap}
								hitSlop={6}
								style={[styles.circleBtn, snap?.auto && styles.circleBtnAuto]}
								accessibilityRole="switch"
								accessibilityLabel="Auto mode"
								accessibilityState={{ checked: snap?.auto === true }}
							>
								<Feather name="zap" size={16} color={snap?.auto ? C.amber : C.muted} />
							</Pressable>
						)}
						{busy ? (
							<Pressable
								style={styles.sendBtn}
								onPress={() => void lead.interrupt().catch(() => {})}
								accessibilityRole="button"
								accessibilityLabel="Stop"
							>
								<Feather name="square" size={13} color={INK_ON_WHITE} />
							</Pressable>
						) : !hasContent && callsOk ? (
							<CallButton
								variant="pill"
								boxLabel={boxLabel}
								boxVersion={boxVersion}
								onUpdateBox={onUpdateBox}
								keyMissing={callKeyMissing}
								onAddKey={onAddCallKey}
							/>
						) : (
							<Pressable
								style={[styles.sendBtn, !canSend && styles.off]}
								onPress={() => void send()}
								disabled={!canSend}
								accessibilityRole="button"
								accessibilityLabel="Send"
							>
								<Feather name="arrow-up" size={18} color={INK_ON_WHITE} />
							</Pressable>
						)}
					</View>
				</View>
			)}
		</View>
	);
}

const styles = StyleSheet.create({
	root: { flex: 1, backgroundColor: C.bg },
	head: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
		paddingHorizontal: 16,
		paddingVertical: 8,
		width: "100%",
		maxWidth: CONTENT_MAX,
		alignSelf: "center",
	},
	headActions: { flexDirection: "row", alignItems: "center", gap: 20 },
	eyebrow: {
		color: C.muted,
		fontSize: 11,
		fontWeight: "700",
		letterSpacing: 1.2,
		textTransform: "uppercase",
	},
	thread: { paddingVertical: 8 },
	row: {
		paddingHorizontal: 16,
		paddingVertical: 6,
		width: "100%",
		maxWidth: CONTENT_MAX,
		alignSelf: "center",
	},
	thinking: { flexDirection: "row", alignItems: "center", gap: 8 },
	center: { flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 24 },
	centerTitle: { color: C.ink, fontSize: 16, fontWeight: "700", textAlign: "center" },
	centerText: { color: C.muted, fontSize: 14, lineHeight: 20, textAlign: "center" },
	empty: { flexGrow: 1, justifyContent: "center", alignItems: "center", gap: 12, padding: 24 },
	suggestions: { gap: 8, alignSelf: "stretch", maxWidth: 420, width: "100%" },
	suggestion: {
		borderColor: C.line,
		borderWidth: StyleSheet.hairlineWidth,
		borderRadius: 10,
		paddingHorizontal: 12,
		paddingVertical: 10,
	},
	suggestionText: { color: C.ink, fontSize: 14 },
	gap: { gap: 8 },
	chip: {
		flexDirection: "row",
		alignItems: "center",
		gap: 5,
		maxWidth: 220,
		paddingHorizontal: 7,
		paddingVertical: 3,
		borderRadius: 6,
		backgroundColor: C.sunken,
	},
	chipText: { color: C.ink, fontSize: 12, fontWeight: "600", flexShrink: 1 },
	chips: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 6, marginLeft: 21 },
	tools: { paddingVertical: 2 },
	toolsHead: { flexDirection: "row", alignItems: "center", gap: 8 },
	toolsText: { flex: 1, color: C.muted, fontSize: 13 },
	step: { marginLeft: 21, marginTop: 6, gap: 2 },
	stepLabel: { color: C.ink, fontSize: 12.5 },
	stepResult: { color: C.faint, fontSize: 12 },
	card: {
		backgroundColor: C.surface,
		borderColor: C.line,
		borderWidth: StyleSheet.hairlineWidth,
		borderRadius: 12,
		padding: 12,
		gap: 8,
	},
	cardWaiting: { borderColor: C.amber },
	cardHead: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
	cardTitle: { color: C.ink, fontSize: 13, fontWeight: "700" },
	cardMeta: { color: C.muted, fontSize: 12 },
	cardBody: { color: C.ink, fontSize: 14, lineHeight: 19 },
	cardActions: { flexDirection: "row", gap: 16 },
	clipped: { maxHeight: 220, overflow: "hidden" },
	action: { color: C.ink, fontSize: 13, fontWeight: "600" },
	proposalName: { color: C.ink, fontSize: 15, fontWeight: "700" },
	prompt: {
		color: C.ink,
		fontSize: 13,
		lineHeight: 18,
		backgroundColor: C.sunken,
		borderRadius: 8,
		padding: 10,
	},
	buttons: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
	primary: {
		backgroundColor: C.ink,
		borderRadius: 8,
		paddingHorizontal: 14,
		paddingVertical: 9,
		alignItems: "center",
	},
	primaryText: { color: INK_ON_WHITE, fontSize: 14, fontWeight: "700" },
	secondary: {
		backgroundColor: C.sunken,
		borderRadius: 8,
		paddingHorizontal: 14,
		paddingVertical: 9,
		alignItems: "center",
	},
	secondaryText: { color: C.ink, fontSize: 14, fontWeight: "600" },
	off: { opacity: 0.45 },
	replyRow: { flexDirection: "row", alignItems: "flex-end", gap: 8 },
	replyInput: {
		flex: 1,
		color: C.ink,
		fontSize: 15,
		backgroundColor: C.sunken,
		borderRadius: 8,
		paddingHorizontal: 10,
		paddingVertical: 8,
		maxHeight: 120,
	},
	sendSmall: {
		width: 32,
		height: 32,
		borderRadius: 16,
		backgroundColor: C.ink,
		alignItems: "center",
		justifyContent: "center",
	},
	userWrap: { alignItems: "flex-end", gap: 6 },
	userTo: { flexDirection: "row", alignItems: "center", gap: 6 },
	user: {
		maxWidth: "85%",
		backgroundColor: C.sunken,
		borderRadius: 14,
		paddingHorizontal: 12,
		paddingVertical: 8,
	},
	userText: { color: C.ink, fontSize: 15, lineHeight: 21 },
	files: { flexDirection: "row", flexWrap: "wrap", gap: 6, justifyContent: "flex-end" },
	thumb: { width: 64, height: 64, borderRadius: 8, backgroundColor: C.sunken },
	fileChip: {
		flexDirection: "row",
		alignItems: "center",
		gap: 5,
		maxWidth: 200,
		paddingHorizontal: 8,
		paddingVertical: 5,
		borderRadius: 6,
		backgroundColor: C.sunken,
	},
	fileName: { color: C.ink, fontSize: 12, flexShrink: 1 },
	inlineRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 },
	notice: { color: C.muted, fontSize: 13 },
	errorText: { color: C.red, fontSize: 13 },
	waiting: {
		borderTopWidth: StyleSheet.hairlineWidth,
		borderColor: C.line,
		backgroundColor: C.surface,
		paddingHorizontal: 12,
		paddingVertical: 8,
	},
	waitingHead: { flexDirection: "row", alignItems: "center", gap: 8 },
	waitingDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: C.amber },
	waitingTitle: { color: C.ink, fontSize: 13, fontWeight: "700" },
	waitingLine: { flex: 1, color: C.muted, fontSize: 13 },
	waitingList: { maxHeight: 380, marginTop: 8 },
	composer: {
		paddingHorizontal: 14,
		paddingTop: 6,
		paddingBottom: 10,
		width: "100%",
		maxWidth: CONTENT_MAX,
		alignSelf: "center",
		gap: 8,
	},
	composerResting: { paddingBottom: 34 },
	note: { paddingHorizontal: 4 },
	box: {
		flexDirection: "row",
		alignItems: "flex-end",
		gap: 8,
		minHeight: 54,
		backgroundColor: C.surface,
		borderColor: C.line,
		borderWidth: StyleSheet.hairlineWidth,
		borderRadius: 27,
		paddingHorizontal: 8,
		paddingVertical: 7,
		shadowColor: "#000",
		shadowOpacity: 0.35,
		shadowRadius: 14,
		shadowOffset: { width: 0, height: 4 },
	},
	boxGlass: {
		backgroundColor: "transparent",
		borderWidth: 0,
		shadowOpacity: 0,
	},
	circleBtn: {
		width: 38,
		height: 38,
		borderRadius: 19,
		backgroundColor: GLASS ? "rgba(255,255,255,0.10)" : C.sunken,
		alignItems: "center",
		justifyContent: "center",
	},
	circleBtnAuto: { backgroundColor: "rgba(251,191,36,0.16)" },
	input: {
		flex: 1,
		color: C.ink,
		fontSize: 16,
		lineHeight: 20,
		minHeight: 38,
		maxHeight: 130,
		paddingHorizontal: 6,
		paddingTop: 9,
		paddingBottom: 9,
	},
	sendBtn: {
		width: 38,
		height: 38,
		borderRadius: 19,
		backgroundColor: C.ink,
		alignItems: "center",
		justifyContent: "center",
	},
});
