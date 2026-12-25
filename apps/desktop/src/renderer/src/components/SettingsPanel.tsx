import {
	type AgentDTO,
	type AteamSettings,
	type CredentialsPatch,
	type CredentialsResult,
	DEFAULT_OPENAI_TEXT_MODEL,
	DEFAULT_OPENROUTER_TEXT_MODEL,
	type DecisionModelChoice,
	type MergeStrategy,
	type SettingsPatch,
	type SettingsResult,
	type TextModelChoice,
	type UpdateStrategy,
} from "@ateam/protocol";
import { AlertTriangle, Search } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { THEMES } from "../../../shared/theme";
import { useTheme } from "../lib/theme";
import { AgentAccountsSettings } from "./AgentAccountsSettings";
import { BoxesSettings } from "./BoxesSettings";
import { ChatSettings } from "./ChatSettings";

/**
 * The settings page: a section list on the left, rows of title + description +
 * control on the right, and a search box that filters rows across every
 * section (the shape Cursor and VS Code settled on, because it scales to
 * hundreds of rows without a redesign).
 *
 * Every row is data, not JSX: a title, a description, where its value lives in
 * the file, and a control. That is what makes search possible, and it keeps a
 * new setting to one entry in `ROWS` rather than a hand-built block.
 *
 * Values are written as they change — a settings page has no Save button
 * worth explaining — straight to `~/.ateam/settings.json` on the machine that
 * answers (this Mac, or the box you have selected). Only keys with a reader are
 * offered: a setting nothing acts on is a lie, however tidy the row.
 */

export type SectionId = "general" | "boxes" | "agents" | "git" | "ai" | "chat";

/** Settings opened from elsewhere: at a section, and at one row of it when `row` names one.
 *  A new `n` opens it again. */
export interface SettingsJump {
	section: SectionId;
	row?: string;
	n: number;
}

const SECTIONS: { id: SectionId; label: string }[] = [
	{ id: "general", label: "General" },
	{ id: "boxes", label: "Boxes" },
	{ id: "agents", label: "Agents" },
	{ id: "chat", label: "Chat" },
	{ id: "git", label: "Git" },
	{ id: "ai", label: "AI" },
];

interface Row {
	id: string;
	section: SectionId;
	title: string;
	description: string;
	control: (settings: AteamSettings, ctx: RowContext) => ReactNode;
}

interface RowContext {
	agents: AgentDTO[];
	patch: (p: SettingsPatch) => void;
	/** Which keys are set; null until loaded (or on an engine too old to say). */
	credentials: CredentialsResult | null;
	saveKey: (patch: CredentialsPatch) => Promise<void>;
}

const MERGE_STRATEGIES: { value: MergeStrategy; label: string }[] = [
	{ value: "squash", label: "Squash" },
	{ value: "merge", label: "Merge commit" },
	{ value: "rebase", label: "Rebase" },
];
const UPDATE_STRATEGIES: { value: UpdateStrategy; label: string }[] = [
	{ value: "merge", label: "Merge" },
	{ value: "rebase", label: "Rebase" },
];

const TEXT_MODEL_OPTIONS: { value: TextModelChoice; label: string }[] = [
	{ value: "auto", label: "Automatic" },
	{ value: "openrouter", label: "OpenRouter" },
	{ value: "openai", label: "OpenAI" },
	{ value: "claude", label: "Claude Code (Haiku)" },
	{ value: "off", label: "Off" },
];

const DECISION_MODEL_OPTIONS: { value: DecisionModelChoice; label: string }[] = [
	{ value: "auto", label: "Automatic" },
	{ value: "openrouter", label: "Jev (OpenRouter)" },
	{ value: "openai", label: "Luna (OpenAI)" },
	{ value: "off", label: "Off" },
];

const IDLE_SLEEP_OPTIONS: { value: number; label: string }[] = [
	{ value: 15, label: "After 15 minutes" },
	{ value: 30, label: "After 30 minutes" },
	{ value: 60, label: "After 1 hour" },
	{ value: 120, label: "After 2 hours" },
	{ value: 240, label: "After 4 hours" },
	{ value: 0, label: "Never" },
];

const ARCHIVE_OPTIONS: { value: number; label: string }[] = [
	{ value: 7, label: "After 7 days" },
	{ value: 14, label: "After 14 days" },
	{ value: 30, label: "After 30 days" },
	{ value: 60, label: "After 60 days" },
	{ value: 90, label: "After 90 days" },
	{ value: 0, label: "Never" },
];

const ROWS: Row[] = [
	{
		id: "chat.settings",
		section: "chat",
		title: "Chat agent and Auto mode",
		description:
			"Claude Code, Codex or OpenCode, per machine. Chat permissions and automatic approval.",
		control: () => null,
	},
	{
		id: "client.theme",
		section: "general",
		title: "Theme",
		description:
			"The colours of this Mac's windows. Terminals follow it; the agents inside them keep their own theme setting.",
		control: () => <ThemeSelect />,
	},
	{
		id: "client.autoDownloadUpdates",
		section: "general",
		title: "Download updates automatically",
		description:
			"Fetch a new version in the background and ask only when it is ready to restart. Off: ask before downloading.",
		control: (s, { patch }) => (
			<Switch
				checked={s.client.autoDownloadUpdates}
				label="Download updates automatically"
				onChange={(v) => patch({ client: { autoDownloadUpdates: v } })}
			/>
		),
	},
	{
		id: "client.syncEngineSettingsToBoxes",
		section: "general",
		title: "Sync settings to boxes",
		description:
			"Treat this Mac's engine settings as the source of truth and push them to every box as it connects and whenever they change. Off: each box keeps its own, edited by selecting it.",
		control: (s, { patch }) => (
			<Switch
				checked={s.client.syncEngineSettingsToBoxes}
				label="Sync settings to boxes"
				onChange={(v) => patch({ client: { syncEngineSettingsToBoxes: v } })}
			/>
		),
	},
	{
		id: "engine.idleSleepMinutes",
		section: "general",
		title: "Let idle boxes sleep",
		description:
			"Let a box sleep once nobody has used it for this long (no agent working, no typing in its terminals, no Lead chat), on providers where Ateam can. A sleeping box keeps its sessions, and connecting to it or starting a task wakes it in a few seconds. This Mac and always-on servers are not affected.",
		control: (s, { patch }) => {
			// A box whose engine predates this setting doesn't report it; it would
			// default to an hour like every other engine.
			const minutes = s.engine.idleSleepMinutes ?? 60;
			return (
				<select
					className="settings-select"
					value={String(minutes)}
					onChange={(e) => patch({ engine: { idleSleepMinutes: Number(e.target.value) } })}
				>
					{/* A hand-edited value outside the presets still shows as itself. */}
					{(IDLE_SLEEP_OPTIONS.some((o) => o.value === minutes)
						? IDLE_SLEEP_OPTIONS
						: [{ value: minutes, label: `After ${minutes} minutes` }, ...IDLE_SLEEP_OPTIONS]
					).map((o) => (
						<option key={o.value} value={String(o.value)}>
							{o.label}
						</option>
					))}
				</select>
			);
		},
	},
	{
		id: "engine.archiveAfterDays",
		section: "general",
		title: "Archive idle tasks",
		description:
			"Take a task that is still open off the board, the phone and the agents' board tools once nothing has happened in it for this long. Its worktree and conversation stay; activity in it, or Unarchive, brings it back.",
		control: (s, { patch }) => {
			// A box whose engine predates this setting doesn't report it, and archives nothing.
			const days = s.engine.archiveAfterDays ?? 0;
			return (
				<select
					className="settings-select"
					value={String(days)}
					onChange={(e) => patch({ engine: { archiveAfterDays: Number(e.target.value) } })}
				>
					{/* A hand-edited value outside the presets still shows as itself. */}
					{(ARCHIVE_OPTIONS.some((o) => o.value === days)
						? ARCHIVE_OPTIONS
						: [{ value: days, label: `After ${days} days` }, ...ARCHIVE_OPTIONS]
					).map((o) => (
						<option key={o.value} value={String(o.value)}>
							{o.label}
						</option>
					))}
				</select>
			);
		},
	},
	{
		id: "engine.defaultAgentId",
		section: "agents",
		title: "Default agent",
		description: "The agent a new task or loop launches with when you don't pick one.",
		control: (s, { agents, patch }) => (
			<select
				className="settings-select"
				value={s.engine.defaultAgentId}
				onChange={(e) => patch({ engine: { defaultAgentId: e.target.value } })}
			>
				{agents.map((a) => (
					<option key={a.id} value={a.id}>
						{a.label}
						{a.available ? "" : " (not installed)"}
					</option>
				))}
			</select>
		),
	},
	{
		id: "engine.loopsPaused",
		section: "agents",
		title: "Pause all loops",
		description:
			"No loop starts on its own while this is on: scheduled runs are skipped, but Run now still works. Each loop keeps its schedule and picks up at its next slot once you turn this off.",
		control: (s, { patch }) => (
			<Switch
				checked={s.engine.loopsPaused}
				label="Pause all loops"
				onChange={(v) => patch({ engine: { loopsPaused: v } })}
			/>
		),
	},
	{
		id: "agents.accounts",
		section: "agents",
		title: "Accounts and live quotas",
		description:
			"Multi-account profiles, sign-in, and live quota windows for Claude Code, Codex, and Antigravity per machine.",
		control: () => null,
	},
	{
		id: "engine.defaultMergeStrategy",
		section: "git",
		title: "Merge strategy",
		description: "How “Merge via PR” lands a task's branch on its base.",
		control: (s, { patch }) => (
			<select
				className="settings-select"
				value={s.engine.defaultMergeStrategy}
				onChange={(e) =>
					patch({ engine: { defaultMergeStrategy: e.target.value as MergeStrategy } })
				}
			>
				{MERGE_STRATEGIES.map((o) => (
					<option key={o.value} value={o.value}>
						{o.label}
					</option>
				))}
			</select>
		),
	},
	{
		id: "engine.defaultUpdateStrategy",
		section: "git",
		title: "Update from base",
		description: "How “Update from base branch” brings the base into a task's branch.",
		control: (s, { patch }) => (
			<select
				className="settings-select"
				value={s.engine.defaultUpdateStrategy}
				onChange={(e) =>
					patch({ engine: { defaultUpdateStrategy: e.target.value as UpdateStrategy } })
				}
			>
				{UPDATE_STRATEGIES.map((o) => (
					<option key={o.value} value={o.value}>
						{o.label}
					</option>
				))}
			</select>
		),
	},
	{
		id: "engine.deleteRemoteBranchOnMerge",
		section: "git",
		title: "Delete the remote branch after merging",
		description: "Once a task's PR has merged, remove its branch from origin.",
		control: (s, { patch }) => (
			<Switch
				checked={s.engine.deleteRemoteBranchOnMerge}
				label="Delete the remote branch after merging"
				onChange={(v) => patch({ engine: { deleteRemoteBranchOnMerge: v } })}
			/>
		),
	},
	{
		// The Boxes section is its own page (BoxesSettings): this row is what search
		// finds it by, and its description is the page's introduction.
		id: "boxes.list",
		section: "boxes",
		title: "Boxes",
		description:
			"Every box you've used: whether it's connected, its engine version, and the GitHub account and token it uses. Add, connect, update or forget a box here, paste a new GitHub token instead of using the box's terminal, choose a box for the Lead chat to run on, and let your boxes reach each other.",
		control: () => null,
	},
	{
		id: "credentials.openRouter",
		section: "ai",
		title: "OpenRouter API key",
		description:
			"Lets Jev, a small decision model on OpenRouter, sort finished turns and filter grammar suggestions, and lets an OpenRouter model write titles and summaries. What each one sends is described below.",
		control: (_s, { credentials, saveKey }) => (
			<KeyField provider="openRouter" status={credentials} onSave={saveKey} />
		),
	},
	{
		id: "credentials.openAi",
		section: "ai",
		title: "OpenAI API key",
		description:
			"Lets you call the Lead by voice. It also lets Luna, OpenAI's decision model, do the same work as Jev, and lets an OpenAI model write titles and summaries, so you need no OpenRouter account. Only a key saved here is used, never OPENAI_API_KEY from your shell.",
		control: (_s, { credentials, saveKey }) => (
			<KeyField provider="openAi" status={credentials} onSave={saveKey} />
		),
	},
	{
		id: "engine.decisionModel",
		section: "ai",
		title: "Decision model",
		description:
			"When an agent finishes a turn, the decision model reads its last message and moves the card to Needs you if the agent is waiting on you. Automatic uses Jev when an OpenRouter key is set, otherwise Luna when an OpenAI key is. With neither, or Off, a finished turn always goes to Review. The agent's last message and your last reply are sent to that provider.",
		control: (s, { patch }) => (
			<select
				className="settings-select"
				value={s.engine.decisionModel ?? "auto"}
				onChange={(e) =>
					patch({ engine: { decisionModel: e.target.value as DecisionModelChoice } })
				}
			>
				{DECISION_MODEL_OPTIONS.map((o) => (
					<option key={o.value} value={o.value}>
						{o.label}
					</option>
				))}
			</select>
		),
	},
	{
		id: "client.filterGrammarWithJev",
		section: "ai",
		title: "Filter grammar suggestions",
		description:
			"With a decision model, keeps only the grammar suggestions that fix real mistakes and hides slang, names and jargon. Your draft prompt is sent to that provider as you type. Without one, every suggestion shows.",
		control: (s, { patch }) => (
			<Switch
				checked={s.client.filterGrammarWithJev}
				label="Filter grammar suggestions"
				onChange={(v) => patch({ client: { filterGrammarWithJev: v } })}
			/>
		),
	},
	{
		id: "engine.textModel",
		section: "ai",
		title: "Model for titles and summaries",
		description:
			"Writes a short title for a task you start without a name, and a sentence or two on where each task stands once its agent has been quiet for a few minutes. Automatic uses OpenRouter when that key is set, then OpenAI, otherwise Claude Code (Haiku, on your subscription). With OpenRouter or OpenAI, a task's prompts and its agent's last reply are sent to that provider, with anything that looks like a key or a token removed first.",
		control: (s, { patch }) => (
			<select
				className="settings-select"
				value={s.engine.textModel ?? "auto"}
				onChange={(e) => patch({ engine: { textModel: e.target.value as TextModelChoice } })}
			>
				{TEXT_MODEL_OPTIONS.map((o) => (
					<option key={o.value} value={o.value}>
						{o.label}
					</option>
				))}
			</select>
		),
	},
	{
		id: "engine.openRouterTextModel",
		section: "ai",
		title: "OpenRouter model for titles and summaries",
		description: "The model that writes them when OpenRouter does, by its id on openrouter.ai.",
		control: (s, { patch }) => (
			<TextSetting
				label="OpenRouter model for titles and summaries"
				value={s.engine.openRouterTextModel ?? ""}
				placeholder={DEFAULT_OPENROUTER_TEXT_MODEL}
				onCommit={(v) => patch({ engine: { openRouterTextModel: v } })}
			/>
		),
	},
	{
		id: "engine.openAiTextModel",
		section: "ai",
		title: "OpenAI model for titles and summaries",
		description: "The model that writes them when OpenAI does, by its OpenAI model id.",
		control: (s, { patch }) => (
			<TextSetting
				label="OpenAI model for titles and summaries"
				value={s.engine.openAiTextModel ?? ""}
				placeholder={DEFAULT_OPENAI_TEXT_MODEL}
				onCommit={(v) => patch({ engine: { openAiTextModel: v } })}
			/>
		),
	},
];

/**
 * A free-text value, written when you leave the field or press Enter rather
 * than on every keystroke, so the file never holds half a model id. Escape
 * puts back what is saved.
 */
function TextSetting({
	label,
	value,
	placeholder,
	onCommit,
}: {
	label: string;
	value: string;
	placeholder: string;
	onCommit: (v: string) => void;
}) {
	const [draft, setDraft] = useState(value);
	useEffect(() => setDraft(value), [value]);
	const commit = () => {
		const next = draft.trim();
		if (next !== value) onCommit(next);
	};
	return (
		<input
			className="settings-input"
			aria-label={label}
			placeholder={placeholder}
			autoComplete="off"
			spellCheck={false}
			value={draft}
			onChange={(e) => setDraft(e.target.value)}
			onBlur={commit}
			onKeyDown={(e) => {
				if (e.key === "Enter") e.currentTarget.blur();
				if (e.key === "Escape") setDraft(value);
			}}
		/>
	);
}

/**
 * This Mac's keys: whether each is set, never the key itself, and a save. Its
 * own call on purpose, and allowed to fail alone: an engine from before
 * credentials existed still shows every other setting.
 */
export function useCredentials(onError: (message: string) => void): {
	credentials: CredentialsResult | null;
	saveKey: (patch: CredentialsPatch) => Promise<void>;
} {
	const [credentials, setCredentials] = useState<CredentialsResult | null>(null);
	const report = useRef(onError);
	report.current = onError;
	useEffect(() => {
		let cancelled = false;
		window.ateam.credentials
			.get()
			.then((r) => {
				if (!cancelled) setCredentials(r);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, []);
	const saveKey = useCallback(async (patch: CredentialsPatch) => {
		try {
			setCredentials(await window.ateam.credentials.update(patch));
		} catch (e) {
			report.current(String(e));
		}
	}, []);
	return { credentials, saveKey };
}

/**
 * A secret's row: an empty field to paste into, or, once saved, only its last
 * four characters and a way to remove it. The key is never read back; the
 * engine answers whether one is set, not what it is.
 */
const KEY_FIELDS = {
	openRouter: {
		field: "openRouterApiKey",
		label: "OpenRouter API key",
		placeholder: "sk-or-…",
		envName: "OPENROUTER_API_KEY",
	},
	openAi: {
		field: "openAiApiKey",
		label: "OpenAI API key",
		placeholder: "sk-…",
		envName: "OPENAI_API_KEY",
	},
} as const;

export function KeyField({
	provider,
	status,
	onSave,
}: {
	provider: keyof typeof KEY_FIELDS;
	status: CredentialsResult | null;
	onSave: (patch: CredentialsPatch) => Promise<void>;
}) {
	const [draft, setDraft] = useState("");
	const [busy, setBusy] = useState(false);
	const { field, label, placeholder, envName } = KEY_FIELDS[provider];
	const run = async (key: string | null) => {
		setBusy(true);
		try {
			await onSave({ [field]: key });
			setDraft("");
		} finally {
			setBusy(false);
		}
	};
	if (!status) return <span className="settings-key-note">Unavailable</span>;
	const key = status[provider];
	// An engine older than OpenAI keys reports none; saving one there would do nothing.
	if (!key) return <span className="settings-key-note">Update Ateam here to use it</span>;
	if (key.set && key.source === "env") {
		return (
			<span className="settings-key-note" title="Set in the engine's environment">
				{envName} ····{key.hint}
			</span>
		);
	}
	if (key.set) {
		return (
			<div className="settings-key">
				<span className="settings-key-note">Saved ····{key.hint}</span>
				<button
					type="button"
					className="navbtn danger"
					disabled={busy}
					onClick={() => void run(null)}
				>
					Remove
				</button>
			</div>
		);
	}
	return (
		<form
			className="settings-key"
			onSubmit={(e) => {
				e.preventDefault();
				if (draft.trim()) void run(draft.trim());
			}}
		>
			<input
				className="settings-input"
				type="password"
				placeholder={placeholder}
				aria-label={label}
				autoComplete="off"
				spellCheck={false}
				value={draft}
				onChange={(e) => setDraft(e.target.value)}
			/>
			<button type="submit" className="navbtn" disabled={busy || !draft.trim()}>
				Save
			</button>
		</form>
	);
}

function Switch({
	checked,
	label,
	onChange,
}: {
	checked: boolean;
	label: string;
	onChange: (v: boolean) => void;
}) {
	return (
		<button
			type="button"
			role="switch"
			aria-checked={checked}
			aria-label={label}
			className={`settings-switch ${checked ? "on" : ""}`}
			onClick={() => onChange(!checked)}
		>
			<span className="settings-switch-knob" />
		</button>
	);
}

export function SettingsPanel({
	agents,
	boxesNeedYou = false,
	jumpTo,
}: {
	agents: AgentDTO[];
	/** A connected box needs the user (useBoxesNeedingYou): Boxes gets a dot. */
	boxesNeedYou?: boolean;
	/** Open at this page (and row); a new `n` opens it again. */
	jumpTo?: SettingsJump | null;
}) {
	const [result, setResult] = useState<SettingsResult | null>(null);
	const [error, setError] = useState<string | null>(null);
	const { credentials, saveKey } = useCredentials(setError);
	const [query, setQuery] = useState("");
	// One section at a time, like every settings page a Mac user has met: the
	// nav is the page's tabs, not an index into one long scroll.
	const [active, setActive] = useState<SectionId>(jumpTo?.section ?? "general");
	useEffect(() => {
		if (!jumpTo) return;
		setActive(jumpTo.section);
		setQuery("");
	}, [jumpTo]);
	// A jump to one row (the Lead's call button without an OpenAI key): once the
	// row is on screen, bring it into view with the cursor in its field. Once per
	// jump, so a later change on the page doesn't scroll back to it.
	const jumped = useRef(0);
	useEffect(() => {
		if (!jumpTo?.row || jumped.current === jumpTo.n || !result || !credentials) return;
		const row = document.querySelector<HTMLElement>(`[data-setting="${jumpTo.row}"]`);
		if (!row) return;
		jumped.current = jumpTo.n;
		row.scrollIntoView({ block: "center" });
		row.querySelector<HTMLInputElement>("input")?.focus();
	}, [jumpTo, result, credentials, active]);
	const searchRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		let cancelled = false;
		window.ateam.settings
			.get()
			.then((r) => {
				if (!cancelled) setResult(r);
			})
			.catch((e) => setError(String(e)));
		return () => {
			cancelled = true;
		};
	}, []);

	// Optimistic: the row reflects the change at once, the file catches up, and
	// a failed write puts the true state back with the reason on screen.
	const patch = useCallback((p: SettingsPatch) => {
		setResult((cur) =>
			cur
				? {
						...cur,
						settings: {
							...cur.settings,
							client: { ...cur.settings.client, ...p.client },
							engine: { ...cur.settings.engine, ...p.engine },
						},
					}
				: cur,
		);
		window.ateam.settings
			.update(p)
			.then(setResult)
			.catch((e) => {
				setError(String(e));
				void window.ateam.settings.get().then(setResult);
			});
	}, []);

	// ⌘F is "search settings" here, the way it is in every settings page a Mac
	// user has met — the terminal is not on this screen to want it.
	const onKeys = (e: React.KeyboardEvent) => {
		if ((e.metaKey || e.ctrlKey) && e.key === "f") {
			e.preventDefault();
			searchRef.current?.focus();
			searchRef.current?.select();
		}
	};

	// A search looks across every section — a search confined to the section
	// you happen to be on would miss the row you are looking for — so its
	// results replace the section view while it is typed, grouped by where
	// each row lives. Clearing it, or picking a section, returns to one section.
	const q = query.trim().toLowerCase();
	const matches = q
		? ROWS.filter((r) => `${r.title} ${r.description}`.toLowerCase().includes(q))
		: null;
	const shown: { id: SectionId; label: string; rows: Row[] }[] = matches
		? SECTIONS.map((sec) => ({ ...sec, rows: matches.filter((r) => r.section === sec.id) })).filter(
				(sec) => sec.rows.length > 0,
			)
		: SECTIONS.filter((sec) => sec.id === active).map((sec) => ({
				...sec,
				rows: ROWS.filter((r) => r.section === sec.id),
			}));
	const pick = (id: SectionId) => {
		setActive(id);
		setQuery("");
	};

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: the shortcut applies to the page, not to one control
		<div className="settings" onKeyDown={onKeys}>
			<nav className="settings-nav" aria-label="Settings sections">
				<label className="settings-search">
					<Search size={14} strokeWidth={1.75} />
					<input
						ref={searchRef}
						type="search"
						placeholder="Search ⌘F"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
					/>
				</label>
				{SECTIONS.map((s) => (
					<button
						type="button"
						key={s.id}
						className={`navbtn settings-nav-item ${!matches && active === s.id ? "active" : ""}`}
						aria-current={!matches && active === s.id ? "page" : undefined}
						onClick={() => pick(s.id)}
					>
						{s.label}
						{s.id === "boxes" && boxesNeedYou ? (
							<span className="settings-nav-dot" role="img" aria-label="a box needs you" />
						) : null}
					</button>
				))}
			</nav>

			<div className="settings-body">
				{error && (
					<div className="settings-warning">
						<AlertTriangle size={14} strokeWidth={1.75} />
						<span>{error}</span>
					</div>
				)}
				{result?.warning && (
					<div className="settings-warning">
						<AlertTriangle size={14} strokeWidth={1.75} />
						<span>{result.warning}</span>
					</div>
				)}
				{!result ? (
					<div className="empty">Loading settings…</div>
				) : shown.length === 0 ? (
					<div className="empty">No settings match “{query}”.</div>
				) : (
					shown.map((section) => {
						const rows = section.rows;
						if (section.id === "chat")
							return (
								<section key={section.id} className="settings-section">
									<ChatSettings />
								</section>
							);
						if (section.id === "boxes") {
							return (
								<section key={section.id} className="settings-section wide">
									<BoxesSettings title={section.label} intro={rows[0]?.description} />
								</section>
							);
						}
						const regularRows = rows.filter((r) => r.id !== "agents.accounts");
						const showAccounts = rows.some((r) => r.id === "agents.accounts");
						return (
							<section key={section.id} className="settings-section">
								<h3>{section.label}</h3>
								{regularRows.length > 0 && (
									<div className="settings-group">
										{regularRows.map((row) => (
											<div key={row.id} className="settings-row" data-setting={row.id}>
												<div className="settings-row-text">
													<div className="settings-row-title">{row.title}</div>
													<div className="settings-row-desc">{row.description}</div>
												</div>
												<div className="settings-row-control">
													{row.control(result.settings, { agents, patch, credentials, saveKey })}
												</div>
											</div>
										))}
									</div>
								)}
								{showAccounts && <AgentAccountsSettings />}
							</section>
						);
					})
				)}
				{result &&
					shown.some((sec) => sec.id !== "ai" && sec.id !== "boxes" && sec.id !== "chat") && (
						<p className="settings-foot">
							Stored in <code>{result.path}</code>
							{result.machine === undefined
								? " on the machine you have selected"
								: result.machine === null
									? " on this Mac"
									: ` on "${result.machine}"`}
							{result.syncedTo && result.syncedTo.length > 0
								? `; engine settings synced to ${result.syncedTo.join(", ")}`
								: ""}
							{result.syncFailed && result.syncFailed.length > 0
								? `; not synced to ${result.syncFailed.map((f) => `${f.alias} (${f.reason})`).join(", ")}`
								: ""}
							{result.syncedTo && !result.syncedTo.length && !result.syncFailed?.length
								? "; engine settings sync to each box as it connects"
								: ""}
							. Edit it by hand if you like; changes apply on the next read.
						</p>
					)}
				{credentials && shown.some((sec) => sec.id === "ai") && (
					<p className="settings-foot">
						Keys are stored in <code>{credentials.path}</code>, readable only by you and never in
						settings.json
						{credentials.syncedTo && credentials.syncedTo.length > 0
							? `; synced to ${credentials.syncedTo.join(", ")}`
							: ""}
						{credentials.syncFailed && credentials.syncFailed.length > 0
							? `; not synced to ${credentials.syncFailed.map((f) => `${f.alias} (${f.reason})`).join(", ")}`
							: ""}
						.
					</p>
				)}
			</div>
		</div>
	);
}

/**
 * Its own component (a row's control is a plain function, so it can't hold a
 * hook). Reads the theme from this window, not from `settings`: with sync off
 * that object is the selected box's file, and the theme is this Mac's.
 */
function ThemeSelect() {
	const theme = useTheme();
	return (
		<select
			className="settings-select"
			value={theme}
			onChange={(e) => {
				const id = THEMES.find((t) => t.id === e.target.value)?.id;
				if (id) void window.ateamTheme.set(id);
			}}
		>
			{THEMES.map((t) => (
				<option key={t.id} value={t.id}>
					{t.label}
				</option>
			))}
		</select>
	);
}
