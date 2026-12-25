// Demo mode: a fully-offline Connection backed by canned data — no box, no WS, no
// Tailscale. It exists for two reasons: (1) App Review — Ateam is local-first with
// no shared backend a reviewer could sign into, so per App Store guideline 2.1 we
// offer a built-in demo instead of demo credentials; (2) onboarding — let someone
// see the app before they stand up a box.
//
// The trick: we don't fork the UI. We fake the *transport* (the RPC wire), run it
// through the real createRpcClient + buildAteamApi, and hand back a normal
// Connection. Every screen — board, composer, terminal, image attach — then renders
// against canned responses exactly as it would against a live daemon.
import {
	type AccountsSnapshotDTO,
	type AgentDTO,
	buildAteamApi,
	CH,
	type ClientTransport,
	createRpcClient,
	type DirListingDTO,
	LEAD_CH,
	LEAD_EVENT,
	type LeadEvent,
	type LeadItem,
	leadClient,
	PROTOCOL_VERSION,
	type ProjectDTO,
	type PtySnapshot,
	type ServerFrame,
	type SessionDTO,
	type SystemInfo,
	type TaskDTO,
} from "@ateam/protocol";
import { type Connection, mobileNative } from "./connection";

const AGENTS: AgentDTO[] = [
	{ id: "claude", label: "Claude Code", description: "Anthropic's coding agent", available: true },
	{ id: "codex", label: "Codex", description: "OpenAI's coding agent", available: true },
	{ id: "antigravity", label: "Antigravity", description: "Google's coding agent", available: true },
];

const INFO: SystemInfo = {
	protocolVersion: PROTOCOL_VERSION,
	agents: AGENTS.map((agent) => agent.id),
};

const DEMO_ACCOUNTS: AccountsSnapshotDTO = {
	accounts: [
		{
			id: "default",
			agentId: "claude",
			label: "Default",
			isSystemDefault: true,
			isDefault: true,
			loggedIn: true,
			authChecked: true,
			plan: "max",
		},
		{
			id: "default",
			agentId: "codex",
			label: "Default",
			isSystemDefault: true,
			isDefault: true,
			loggedIn: true,
			authChecked: true,
			plan: "pro",
		},
	],
	quotas: [
		{
			accountKey: "claude:default",
			agentId: "claude",
			accountId: "default",
			source: "statusline",
			updatedAt: Date.now() - 120_000,
			windows: [
				{
					id: "5h",
					label: "5-hour",
					window: "5h",
					usedPercent: 34,
					resetsAt: Date.now() + 2.5 * 3_600_000,
				},
				{
					id: "weekly",
					label: "Weekly",
					window: "weekly",
					usedPercent: 48,
					resetsAt: Date.now() + 3.2 * 86_400_000,
				},
			],
		},
		{
			accountKey: "codex:default",
			agentId: "codex",
			accountId: "default",
			source: "app_server",
			updatedAt: Date.now() - 180_000,
			windows: [
				{
					id: "primary",
					label: "5-hour",
					window: "5h",
					usedPercent: 18,
					resetsAt: Date.now() + 3.8 * 3_600_000,
				},
			],
		},
		{
			accountKey: "antigravity:default",
			agentId: "antigravity",
			accountId: "default",
			source: "cli",
			updatedAt: Date.now() - 180_000,
			windows: [
				{
					id: "gemini-weekly",
					label: "Gemini Weekly",
					window: "weekly",
					usedPercent: 26,
					resetsAt: Date.now() + 4.1 * 86_400_000,
					group: "Gemini Models",
				},
			],
		},
	],
};

const PROJECT: ProjectDTO = {
	id: "demo-project",
	repoPath: "/home/demo/ateam",
	name: "ateam",
	defaultBranch: "main",
	githubOwner: "clawnify",
	githubName: "ateam",
	color: "#e6e6ea",
};

const T0 = Date.now();
function task(
	id: string,
	name: string,
	column: TaskDTO["column"],
	agentStatus: TaskDTO["agentStatus"],
	extra: Partial<TaskDTO> = {},
): TaskDTO {
	return {
		id,
		projectId: PROJECT.id,
		name,
		description: null,
		slug: id,
		branch: `ateam/${id}`,
		baseBranch: "main",
		worktreePath: `/home/demo/ateam/.ateam/worktrees/${id}`,
		column,
		agentStatus,
		agentId: "claude",
		mergeStatus: null,
		prNumber: null,
		prUrl: null,
		prState: null,
		gitStatus: null,
		lastEventAt: T0,
		isUnread: false,
		preparing: false,
		tags: null,
		waitingReason: null,
		waitingUntil: null,
		waitingFiredAt: null,
		browserUsedAt: null,
		archivedAt: null,
		triage: {
			bucket: column === "merged" ? "merged_done" : "active",
			done: column === "merged",
			reason: "Demo task",
		},
		...extra,
	};
}

const TASKS: TaskDTO[] = [
	task("onboarding-copy", "Rewrite the onboarding copy", "needs_attention", "awaiting_input", {
		lastEventAt: T0 - 30_000,
		isUnread: true,
	}),
	task("dark-mode", "Add a dark-mode toggle to settings", "running", "running", {
		lastEventAt: T0 - 5_000,
	}),
	task("stripe-webhooks", "Wire up the Stripe webhooks", "running", "running", {
		agentId: "codex",
		lastEventAt: T0 - 12_000,
	}),
	task("flaky-test", "Fix the flaky checkout test", "review", "idle", {
		prNumber: 128,
		prState: "open",
		prUrl: "https://github.com/clawnify/ateam/pull/128",
		gitStatus: { ahead: 3, behind: 0, dirty: 0, updatedAt: T0 },
	}),
	task("empty-states", "Design the empty states", "todo", null),
	task("bump-deps", "Bump dependencies to latest", "merged", "stopped", {
		prNumber: 121,
		prState: "merged",
		mergeStatus: null,
	}),
];

const ARCHIVED = task("old-release", "Archive the previous release notes", "merged", "stopped", {
	archivedAt: T0 - 86_400_000,
	prState: "merged",
	isUnread: true,
});

// A believable Claude Code session, as an ANSI transcript. Static (not streamed) so
// it's deterministic — good for App Store screenshots and a stable review.
const TRANSCRIPT =
	"\x1b[38;5;213m✻ Claude Code\x1b[0m \x1b[2m· ateam/dark-mode · claude-opus\x1b[0m\r\n\r\n" +
	"\x1b[1m>\x1b[0m add a dark-mode toggle to Settings, wired to the theme store\r\n\r\n" +
	"\x1b[2m● Reading\x1b[0m src/screens/Settings.tsx\r\n" +
	"\x1b[2m● Reading\x1b[0m src/theme/store.ts\r\n\r\n" +
	"\x1b[32m● Edited\x1b[0m src/screens/Settings.tsx \x1b[2m(+22 −1)\x1b[0m\r\n" +
	"  \x1b[2m added a <Toggle> bound to theme.mode, persisted via the store\x1b[0m\r\n" +
	"\x1b[32m● Edited\x1b[0m src/theme/store.ts \x1b[2m(+9 −0)\x1b[0m\r\n\r\n" +
	"\x1b[2m● Running\x1b[0m \x1b[36mnpm test -- theme\x1b[0m\r\n" +
	"  \x1b[32m✓\x1b[0m theme toggle persists across reloads\r\n" +
	"  \x1b[32m✓\x1b[0m respects the system preference on first launch\r\n\r\n" +
	"\x1b[32m●\x1b[0m Done. The toggle lives in Settings → Appearance and updates the\r\n" +
	"  theme immediately. Want me to open a PR?\r\n\r\n" +
	"\x1b[1m>\x1b[0m \x1b[7m \x1b[0m\r\n";

// What a shell shows instead: the Shell tab in the worktree, the box terminal in ~.
const prompt = (dir: string) => `\x1b[32mdemo@box\x1b[0m:\x1b[34m${dir}\x1b[0m$ `;

function sessionFor(taskId: string): SessionDTO {
	const t = TASKS.find((x) => x.id === taskId);
	return {
		id: `sess-${taskId}`,
		taskId,
		agentId: t?.agentId ?? "claude",
		agentSessionId: null,
		terminalId: `demo-term-${taskId}`,
		status: t?.agentStatus ?? "running",
		cwd: "/home/demo/ateam",
	};
}

const LISTING: DirListingDTO = {
	path: "/home/demo",
	parent: "/home",
	entries: [
		{ name: "ateam", path: "/home/demo/ateam", isRepo: true },
		{ name: "website", path: "/home/demo/website", isRepo: true },
		{ name: "scratch", path: "/home/demo/scratch", isRepo: false },
	],
};

// The Lead chat's canned conversation: the board briefing a reviewer would ask
// for, with the tasks as chips. A message gets a fixed answer, since nothing
// here can think.
const LEAD_ITEMS: LeadItem[] = [
	{ kind: "user", id: "lead-u1", text: "Which tasks need me?", at: T0 - 60_000 },
	{
		kind: "tool",
		id: "lead-t1",
		name: "get_board",
		input: { filter: "all" },
		result: "id | name | column | state | agent | updated\n\nateam\n4 tasks",
		at: T0 - 58_000,
	},
	{
		kind: "assistant",
		id: "lead-a1",
		text: "One waits on you: [the onboarding copy](task:onboarding-copy) is at a prompt in its terminal.\n\n- Working: [the dark-mode toggle](task:dark-mode) and [the Stripe webhooks](task:stripe-webhooks)\n- In review: [the flaky checkout test](task:flaky-test), PR #128",
		at: T0 - 55_000,
	},
];

function demoLead(push: (e: LeadEvent) => void) {
	const items = [...LEAD_ITEMS];
	let auto = false;
	const put = (item: LeadItem) => {
		items.push(item);
		push({ type: "item", item });
	};
	return {
		handles: (method: string) => method.startsWith("lead:"),
		handle(method: string, args: unknown[]): unknown {
			if (method === LEAD_CH.snapshot) return { items, draft: "", busy: false, auto };
			// A call's first ask: refused before the phone starts a system call or
			// opens its mic.
			if (method === LEAD_CH.callActive && args[0] === true)
				return new Error(
					"This is the demo board, so it takes no calls. On your own box, the Lead answers calls with your box's OpenAI key.",
				);
			if (method === LEAD_CH.setAuto) {
				auto = args[0] === true;
				push({ type: "auto", auto });
				return undefined;
			}
			if (method !== LEAD_CH.send) return undefined;
			put({
				kind: "user",
				id: `lead-u${items.length}`,
				text: String(args[0] ?? ""),
				at: Date.now(),
			});
			push({ type: "busy", busy: true });
			setTimeout(() => {
				put({
					kind: "assistant",
					id: `lead-a${items.length}`,
					text: "This is the demo board, so I can't act on it. On your own box I read the board, message its agents for you and pass on your answers.",
					at: Date.now(),
				});
				push({ type: "busy", busy: false });
			}, 700);
			return undefined;
		},
	};
}

/** Map an RPC method to its canned result. Unmapped methods resolve to undefined —
 *  the mobile UI only calls the handful covered here. */
function handle(method: string, args: unknown[]): unknown {
	switch (method) {
		case CH.systemHello:
			return INFO;
		case CH.agentsList:
			return AGENTS;
		case CH.accountsList:
		case CH.accountsRefreshQuota:
			return DEMO_ACCOUNTS;
		case CH.projectsList:
			return [PROJECT];
		case CH.tasksList:
			return TASKS;
		case CH.tasksListArchived:
			return [ARCHIVED];
		case CH.tasksMarkRead: {
			const t = [...TASKS, ARCHIVED].find((t) => t.id === args[0]);
			if (!t) throw new Error("Task not found");
			t.isUnread = false;
			return { ...t };
		}
		case CH.tasksCreate: {
			const input = args[0] as { projectId: string; name: string };
			return task(`new-${T0}`, input.name || "New task", "running", "running");
		}
		case CH.ptyListForTask: {
			const id = String(args[0]);
			const task = TASKS.find((t) => t.id === id);
			if (task && !task.agentStatus) return [];
			const agent = sessionFor(id);
			// Exercise live-only tiles and selecting/expanding a second session.
			return id === "flaky-test"
				? [
						{
							...agent,
							id: "sess-flaky-shell",
							terminalId: "demo-shell-flaky-test",
							agentId: "shell",
							status: "running",
						},
						agent,
					]
				: [agent];
		}
		case CH.ptySpawnShell:
			return { terminalId: `demo-shell-${(args[0] as { taskId: string }).taskId}` };
		case CH.ptyBoxShell:
			return { terminalId: "demo-box-shell" };
		case CH.ptySpawnAgent:
			return { terminalId: "demo-term-new" };
		case CH.ptySnapshot: {
			const id = String(args[0]);
			const data =
				id === "demo-box-shell"
					? prompt("~")
					: id.startsWith("demo-shell-")
						? prompt("~/ateam")
						: TRANSCRIPT;
			return { data, seq: 0 } satisfies PtySnapshot;
		}
		case CH.utilWriteImageBytes:
			return "/tmp/ateam-attachments/demo.png";
		case CH.fsListDir:
			return LISTING;
		case CH.loopsList:
		case CH.loopsTemplates:
			return [];
		default:
			// pty:write, pty:resize, pty:kill and anything else → a bare ack.
			return undefined;
	}
}

/** A Connection whose api is served entirely from the canned data above. */
export function demoConnection(): Connection {
	let onFrame: ((f: ServerFrame) => void) | null = null;
	const lead = demoLead((payload) => onFrame?.({ t: "evt", event: LEAD_EVENT, payload }));
	const transport: ClientTransport = {
		send: (frame) => {
			const result = lead.handles(frame.method)
				? lead.handle(frame.method, frame.args)
				: handle(frame.method, frame.args);
			// Resolve on a later tick so it behaves like a real async round-trip. An
			// Error is a refusal, as the box sends one.
			setTimeout(
				() =>
					onFrame?.(
						result instanceof Error
							? { t: "res", id: frame.id, ok: false, error: result.message }
							: { t: "res", id: frame.id, ok: true, result },
					),
				0,
			);
		},
		onFrame: (h) => {
			onFrame = h;
		},
		onClose: () => {},
	};
	const rpc = createRpcClient(transport);
	return {
		api: buildAteamApi(rpc, mobileNative),
		rpc,
		info: INFO,
		// The canned engine answers as this exact build, so it is never skewed and has
		// nothing to update itself to. Both members exist to satisfy Connection: demo
		// mode never renders the banner that would call them.
		skewed: false,
		update: async () => ({ started: false, logPath: "" }),
		// The demo box is offline by definition: it has no `gh` to ask and nowhere to
		// clone to. An empty list is what the picker renders as "no repos", which is
		// the truthful answer here rather than fake rows that go nowhere when tapped.
		box: {
			repos: async () => [],
			clone: async () => PROJECT,
		},
		lead: leadClient(rpc),
		// The demo box is never locked.
		pairing: undefined,
		lock: async () => {
			throw new Error("The demo box can't be locked.");
		},
		ping: async () => true,
		// Nothing queues on a socket that isn't there.
		hold: () => {},
		release: () => true,
		close: () => {
			onFrame = null;
		},
	};
}
