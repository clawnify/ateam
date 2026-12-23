import {
	type AteamApi,
	BROWSER_NOT_INSTALLED_ERROR,
	type SessionDTO,
	type TaskDTO,
	type TaskPageDTO,
} from "@ateam/protocol";
import { useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import { TaskPanel } from "../src/renderer/src/App";
import { checkProjectSwitching } from "./project-switch.fixture";
import "../src/renderer/src/index.css";
import "@xterm/xterm/css/xterm.css";

const pause = () => new Promise((resolve) => setTimeout(resolve, 100));
const pages: TaskPageDTO[] = [
	{ id: "research", title: "Research", at: 1 },
	{ id: "plan", title: "Plan", at: 2 },
	{ id: "decision", title: "Decision", at: 3, fromQuestion: true },
];
const initial = {
	id: "task",
	name: "Task workspace",
	column: "review",
	agentId: "shell",
	page: pages[1],
} as TaskDTO;
let live = ["c", "b", "a"];
const exits = new Set<() => void>();
const snapshots = new Map<string, number>();
let kills = 0;
let errors: unknown[] = [];
let changeTask: (task: TaskDTO) => void;
let changeMode: (mode: "side" | "full") => void;
let nextBrowserView: (() => Promise<{ url: string }>) | undefined;
let installPrompts = 0;

const macListeners = new Set<() => void>();
let grantTerminal = "b";
let grantState: "pending" | "allowed" | null = null;
let browserRoute: SessionDTO["browserRoute"];
let browserFallback: SessionDTO["browserFallback"];
let macOnline = false;
window.ateamHost = {
	macBrowserSessions: async () =>
		grantState
			? [
					{
						id: "grant",
						box: "test-box",
						task: "Task workspace",
						taskId: "task",
						terminalId: grantTerminal,
						state: grantState,
						expiresAt: Date.now() + 3600000,
					},
				]
			: [],
	onMacBrowserSessions: (fn: () => void) => {
		macListeners.add(fn);
		return () => macListeners.delete(fn);
	},
	macBrowserDecide: async (_id: string, allow: boolean) => {
		grantState = allow ? "allowed" : null;
		for (const fn of macListeners) fn();
	},
} as typeof window.ateamHost;
window.ateam = {
	pty: {
		listForTask: async (id: string) =>
			id === "task"
				? (live.map((terminalId) => ({
						terminalId,
						taskId: id,
						browserRoute: terminalId === "a" ? browserRoute : undefined,
						browserFallback: terminalId === "a" ? browserFallback : undefined,
						agentId: "shell",
						status: "idle",
					})) as SessionDTO[])
				: [],
		listRestorable: async () => [],
		onExit: (fn: () => void) => {
			exits.add(fn);
			return () => exits.delete(fn);
		},
		onData: () => () => {},
		snapshot: async (id: string) => {
			snapshots.set(id, (snapshots.get(id) ?? 0) + 1);
			return { data: `${id}\r\n`, seq: 0 };
		},
		kill: async () => {
			kills++;
		},
		write() {},
		resize() {},
	},
	tasks: {
		pages: async (id: string) => (id === "task" ? [...pages] : []),
		markRead: async () => {},
		answerQuestion: async () => {},
	},
	events: { onTaskUpdated: () => () => {} },
	git: { diff: async () => ({ files: [], additions: 0, deletions: 0 }), status: async () => ({}) },
	settings: { get: async () => ({ settings: { client: { pinnedSkills: [] } } }) },
	skills: { list: async () => [] },
	browser: {
		selectSession: async (task: string, terminal: string, target: string) => {
			if (task !== "task" || terminal !== "a") throw new Error("Wrong session");
			// As Electron delivers a main-process error to the renderer.
			if (target === "preferred" && !macOnline)
				throw new Error(
					"Error invoking remote method 'ateam:browser:selectSession': Error: Browser unavailable",
				);
			browserRoute = target === "preferred" ? "preferred" : "own";
			for (const fn of exits) fn();
		},
		view: async (id: string) => {
			const next = nextBrowserView;
			nextBrowserView = undefined;
			return next?.() ?? { url: `about:blank#${id}` };
		},
	},
	utils: {},
} as unknown as AteamApi;

function Harness() {
	const [task, setTask] = useState(initial);
	const [terminal, setTerminal] = useState<string | null>("a");
	const [mode, setMode] = useState<"side" | "full">("full");
	changeTask = setTask;
	changeMode = setMode;
	const run = useCallback(async (fn: () => Promise<void>) => {
		try {
			await fn();
		} catch (e) {
			errors.push(e);
		}
	}, []);
	return (
		<div style={{ width: mode === "full" ? 1200 : 480, height: 760, display: "flex" }}>
			<TaskPanel
				key={mode}
				task={task}
				agents={[]}
				envAgents={{}}
				alias="test-box"
				onInstallAgent={async () => ({})}
				onOpenProposal={() => {}}
				waitActions={[]}
				mode={mode}
				onSetMode={setMode}
				terminalId={terminal}
				setTerminal={setTerminal}
				run={run}
				ask={async () => null}
				confirm={async () => {
					installPrompts++;
					return false;
				}}
				onDelete={() => {}}
				onClose={() => {}}
			/>
		</div>
	);
}

const root = createRoot(document.getElementById("root")!);
root.render(<Harness />);
const tab = (title: string) =>
	[...document.querySelectorAll<HTMLButtonElement>(".sess-tab-name")].find(
		(b) => b.textContent === title,
	);
const clickButton = (label: string) => {
	const button = document.querySelector<HTMLButtonElement>(`[aria-label="${CSS.escape(label)}"]`);
	if (!button) throw new Error(`Missing button: ${label}`);
	button.click();
};
const browser = () => document.querySelector<HTMLIFrameElement>('iframe[title="Browser"]');
const terminal = (id: string) => document.querySelector<HTMLElement>(`[data-terminal-id="${id}"]`);
const input = (id: string) => terminal(id)?.querySelector<HTMLTextAreaElement>("textarea");
const focused = () =>
	document.activeElement?.closest<HTMLElement>("[data-terminal-id]")?.dataset.terminalId;

Object.assign(window, {
	runTaskWorkspaceTests: async () => {
		const checks: string[] = [];
		const check = (ok: unknown, name: string) => {
			if (!ok) throw new Error(name);
			checks.push(name);
		};
		await pause();
		changeTask({ ...initial, browserHost: "mac:fixture" });
		grantState = "pending";
		for (const fn of macListeners) fn();
		await pause();
		const byText = (text: string) =>
			[...document.querySelectorAll<HTMLButtonElement>("button")].find(
				(b) => b.textContent?.trim() === text,
			)!;
		const stop = () =>
			document.querySelector('[aria-label="Stop Mac Chrome access for this session"]');
		const browserTab = (name: string) =>
			[...document.querySelectorAll<HTMLButtonElement>('.browser-tabs [role="tab"]')].find(
				(b) => b.firstChild?.textContent === name,
			)!;
		const selected = (name: string) => browserTab(name)?.getAttribute("aria-selected") === "true";
		const status = () => document.querySelector(".browser-status")?.textContent ?? "";
		byText("Allow for this task session").click();
		await pause();
		check(
			!document.querySelector(".panel-question") && stop() && selected("Mac"),
			"approval collapses into the browser tabs, Mac selected with Stop",
		);
		for (const mode of ["side", "full"] as const) {
			changeMode(mode);
			await pause();
			const body = document.querySelector(".panel-body")!.getBoundingClientRect();
			const tabs = document.querySelector(".browser-tabs")!.getBoundingClientRect();
			check(
				tabs.width > 0 &&
					tabs.left >= body.left &&
					tabs.right <= body.right &&
					tabs.top >= body.top,
				`the browser tabs fit over the ${mode} terminal`,
			);
		}
		clickButton("Stop Mac Chrome access for this session");
		await pause();
		check(!stop() && !document.querySelector(".browser-tabs"), "Stop ends the grant and its tabs");
		grantTerminal = "a";
		grantState = "pending";
		for (const fn of macListeners) fn();
		await pause();
		byText("Allow for this task session").click();
		await pause();
		check(terminal("a") && stop(), "approving a sibling selects its session and exposes Stop");
		clickButton("Stop Mac Chrome access for this session");
		await pause();
		browserRoute = "unavailable";
		for (const fn of exits) fn();
		await pause();
		check(
			selected("Mac") &&
				browserTab("Mac").querySelector(".browser-tab-warn") &&
				status().includes("unavailable"),
			"an unavailable Mac Chrome marks its tab and says so",
		);
		browserTab("Own").click();
		await pause();
		check(selected("Own") && !status(), "the Own tab selects the box browser");
		const mini = browser();
		check(
			mini?.closest(".browser-mini") && mini.closest(".browser-float"),
			"the box browser shows as a miniature under the tabs",
		);
		const miniBox = mini!.closest(".browser-mini")!;
		check(
			mini!.clientWidth === miniBox.clientWidth && mini!.clientHeight === miniBox.clientHeight,
			"the miniature's view fills it, so the box's screen isn't cut off",
		);
		browserFallback = true;
		for (const fn of exits) fn();
		await pause();
		check(
			selected("Own") && browserTab("Mac").querySelector(".browser-tab-warn") && !status(),
			"a session that fell back shows Own, with the Mac's tab marked",
		);
		browserFallback = undefined;
		for (const fn of exits) fn();
		await pause();
		check(!browserTab("Mac").querySelector(".browser-tab-warn"), "a picked Own marks nothing");
		clickButton("Open the browser");
		await pause();
		check(
			browser() === mini && mini?.closest(".browser-wrap") && selected("Own"),
			"the miniature opens the Browser panel on the same view, tabs on top",
		);
		clickButton("Back to terminal");
		await pause();
		check(
			browser() === mini && mini?.closest(".browser-mini"),
			"closing the panel puts the miniature back",
		);
		browserTab("Mac").click();
		await pause();
		check(
			selected("Own") && status() === "Browser unavailable",
			"a failed retry keeps the box browser and says why, without Electron's wrapper",
		);
		browserRoute = "own-unavailable";
		for (const fn of exits) fn();
		await pause();
		check(
			status().startsWith("This box’s Chrome is unavailable"),
			"a change of route replaces a failed retry's reason",
		);
		browserRoute = "own";
		for (const fn of exits) fn();
		await pause();
		macOnline = true;
		browserTab("Mac").click();
		await pause();
		check(
			selected("Mac") && !status() && !browser(),
			"a successful retry returns to Mac Chrome on the same terminal, with no miniature",
		);
		browserRoute = undefined;
		for (const fn of exits) fn();
		changeTask(initial);
		await pause();
		const firstSnapshot = snapshots.get("a");
		tab("Plan")!.click();
		await pause();
		check(
			document.querySelector(".page-pane") && terminal("a"),
			"doc opens beside the last session",
		);
		check(
			snapshots.get("a") === firstSnapshot,
			"opening a doc preserves the mounted primary terminal",
		);
		tab("Research")!.click();
		await pause();
		check(
			document.querySelector<HTMLIFrameElement>(".page-pane iframe")?.src.includes("research"),
			"older artifacts remain addressable",
		);
		check(!!tab("Plan"), "switching docs retains the other artifact tab");

		tab("Shell 2")!.click();
		await pause();
		check(terminal("b") && terminal("a"), "companion terminal keeps the primary mounted");
		input("a")!.focus();
		window.dispatchEvent(new CustomEvent("ateam:focus-terminal", { detail: "a" }));
		check(focused() === "a", "a focus request reaches only its intended terminal");
		document.querySelector<HTMLButtonElement>('[aria-label="Show beside the board"]')!.click();
		await pause();
		document.querySelector<HTMLButtonElement>('[aria-label="Expand to full width"]')!.click();
		await pause();
		check(focused() === "a", "layout remounts restore focus to the primary session");
		input("b")!.focus();
		live = ["c", "b"];
		for (const fn of exits) fn();
		await pause();
		check(terminal("c") && terminal("b"), "a primary exit keeps the surviving companion visible");
		check(focused() === "b", "a primary exit does not steal typing from the companion");
		document.querySelector<HTMLButtonElement>('[aria-label="Close split view"]')!.click();
		await pause();
		check(
			kills === 0 && !document.querySelector(".terminal-companion"),
			"closing a split does not kill either terminal",
		);

		const release = { id: "release", text: "Release?", options: [], allowText: true, askedAt: 4 };
		changeTask({
			...initial,
			question: {
				id: "question",
				text: "Which design?",
				options: [],
				allowText: true,
				askedAt: 3,
				pageId: "decision",
			},
			queuedQuestions: [release],
		});
		await pause();
		check(
			document.querySelector<HTMLIFrameElement>(".question iframe")?.src.includes("decision"),
			"a pending question keeps its page when another artifact is latest",
		);
		check(
			document.querySelector(".question-head")?.textContent?.includes("1 more waiting"),
			"the card shows another decision is waiting",
		);
		const draft = document.querySelector<HTMLTextAreaElement>(".question textarea")!;
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
			draft,
			"First answer",
		);
		draft.dispatchEvent(new Event("input", { bubbles: true }));
		await pause();
		check(
			!document.querySelector<HTMLButtonElement>(".question [type=submit]")!.disabled,
			"the first question has a draft",
		);
		changeTask({ ...initial, question: release });
		await pause();
		check(
			document.querySelector<HTMLTextAreaElement>(".question textarea")?.value === "",
			"the next question starts with an empty draft",
		);
		check(
			!tab("Decision"),
			"an answered question's page is not left behind as a tab whose buttons answer nothing",
		);
		tab("Plan")!.click();
		await pause();
		changeMode("side");
		await pause();
		window.dispatchEvent(new CustomEvent("ateam:focus-terminal", { detail: "c" }));
		check(
			document.querySelector(".page-pane.fills") && focused() !== "c",
			"a covered narrow-panel terminal cannot take keyboard focus",
		);
		changeMode("full");
		await pause();
		check(
			document.querySelector<HTMLIFrameElement>(".page-pane iframe")?.src.includes("plan"),
			"selected doc survives layout remounts",
		);
		changeTask({ ...initial, id: "other", page: null });
		await pause();
		check(
			!tab("Research") && !tab("Plan"),
			"a task switch cannot display another task's artifact tabs",
		);

		for (let i = 0; i < 205; i++) pages.push({ id: `extra-${i}`, title: `Doc ${i}`, at: 10 + i });
		changeTask({ ...initial, page: pages.at(-1) });
		await pause();
		for (const button of document.querySelectorAll<HTMLButtonElement>(
			'[aria-label^="Hide "][aria-label$=" tab"]',
		))
			button.click();
		await pause();
		const hidden = JSON.parse(localStorage.getItem("ateam.pageChoices") ?? "[]");
		check(
			hidden.length === pages.filter((p) => !p.fromQuestion).length &&
				hidden.every((entry: [string, boolean]) => entry[1] === false),
			"hiding more than 200 docs preserves every hidden-tab choice",
		);

		clickButton('Open the browser on "test-box"');
		await pause();
		check(
			browser()?.src === "about:blank#task" && document.querySelector(".panel-body.docked-term"),
			"the box browser opens beside the terminal",
		);
		changeTask({ ...initial, id: "other", page: null });
		await pause();
		check(!browser(), "the browser stays closed on a task that never opened it");
		changeTask({ ...initial, page: null });
		await pause();
		check(
			browser()?.src === "about:blank#task" && document.querySelector(".panel-body.docked-term"),
			"the browser split returns when revisiting its task",
		);
		changeMode("side");
		await pause();
		check(browser()?.src === "about:blank#task", "the browser survives a panel remount");
		clickButton("Back to terminal");
		changeTask({ ...initial, id: "other", page: null });
		await pause();
		changeTask({ ...initial, page: null });
		await pause();
		check(!browser(), "an explicitly closed browser stays closed on return");

		let finishOldView!: (view: { url: string }) => void;
		nextBrowserView = () =>
			new Promise((resolve) => {
				finishOldView = resolve;
			});
		clickButton('Open the browser on "test-box"');
		await pause();
		changeTask({ ...initial, id: "other", page: null });
		await pause();
		changeTask({ ...initial, page: null });
		await pause();
		finishOldView({ url: "about:blank#stale" });
		await pause();
		check(
			browser()?.src === "about:blank#task",
			"a browser request from an earlier visit cannot replace the current view",
		);
		changeTask({ ...initial, id: "other", page: null });
		await pause();
		nextBrowserView = async () => {
			throw new Error(BROWSER_NOT_INSTALLED_ERROR);
		};
		changeTask({ ...initial, page: null });
		await pause();
		check(
			!browser() &&
				installPrompts === 0 &&
				String(errors.pop()).includes(BROWSER_NOT_INSTALLED_ERROR),
			"a failed automatic restore returns to the terminal without offering installation",
		);
		changeTask({ ...initial, id: "other", page: null });
		await pause();
		changeTask({ ...initial, page: null });
		await pause();
		check(browser()?.src === "about:blank#task", "a failed restore keeps the next visit's choice");
		check(errors.length === 0, `no handler errors: ${errors.map(String).join(", ")}`);
		checks.push(...(await checkProjectSwitching(root)));
		return `${checks.length} task workspace checks passed\n${checks.join("\n")}`;
	},
});
