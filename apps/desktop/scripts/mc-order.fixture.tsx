import type { AteamApi, TaskDTO } from "@ateam/protocol";
import { type SetStateAction, useState } from "react";
import { createRoot } from "react-dom/client";
import { MissionControl } from "../src/renderer/src/App";
import { type McPins, readMcPins } from "../src/renderer/src/mc-order";
import { TASK_DRAG_MIME } from "../src/renderer/src/task-drag";
import "@xterm/xterm/css/xterm.css";

const delay = (ms = 100) => new Promise((resolve) => setTimeout(resolve, ms));
const initial = Array.from(
	{ length: 8 },
	(_, i) =>
		({
			id: String.fromCharCode(97 + i),
			name: String.fromCharCode(97 + i),
			column: "running",
			agentStatus: "running",
			lastEventAt: 10 + i,
		}) as TaskDTO,
);
let updateTasks: (tasks: SetStateAction<TaskDTO[]>) => void;
let orderSidebar: (ids: string[]) => void;
let refresh: () => void;
let remount: () => void;
let setLayout: (layout: "auto" | "grid") => void;
let latestPins: McPins = {};
let fetches = 0;
const exitListeners = new Set<(e: { terminalId: string; exitCode: number }) => void>();
let holdFetch = false;
let releaseFetch: (() => void) | undefined;
let awake = false;
let boxConnected = true;
let boxTerminal = "term-a";
let failRead = false;
let shellOpen = false;
let finishWake: (() => void) | undefined;
const sessions = (id: string) => [
	{ terminalId: `term-${id}`, taskId: id, agentId: "claude", status: "running" },
];
window.ateam = {
	pty: {
		listForTask: async (id: string) => {
			fetches++;
			if (id === "a" && failRead) throw Error("box timeout");
			const reply =
				(id === "z" && !awake) || (id === "a" && !boxConnected)
					? []
					: sessions(id).map((s) => (id === "a" ? { ...s, terminalId: boxTerminal } : s));
			if (id === "a" && shellOpen)
				reply.unshift({ taskId: id, terminalId: "shell-a", agentId: "shell", status: "idle" });
			if (holdFetch && id === "a")
				await new Promise<void>((resolve) => {
					releaseFetch = resolve;
				});
			return reply;
		},
		onExit: (fn: (e: { terminalId: string; exitCode: number }) => void) => {
			exitListeners.add(fn);
			return () => exitListeners.delete(fn);
		},
		onData: () => () => {},
		snapshot: async () => ({ data: "test terminal\r\n", seq: 0 }),
		write() {},
		resize() {},
	},
	git: { diff: async () => ({ files: [], additions: 0, deletions: 0 }) },
	settings: { get: async () => ({ settings: { client: { pinnedSkills: [] } } }) },
	skills: { list: async () => [] },
} as unknown as AteamApi;

function Harness() {
	const [tasks, setTasks] = useState(initial);
	const [sidebarOrder, setSidebarOrder] = useState(initial.map((t) => t.id));
	orderSidebar = setSidebarOrder;
	const [pins, setPins] = useState<McPins>(() => readMcPins("test.pins"));
	const [syncSeq, setSync] = useState(0);
	const [generation, setGeneration] = useState(0);
	const [layout, chooseLayout] = useState<"auto" | "grid">("auto");
	const [shown, setShown] = useState({});
	const [page, setPage] = useState(0);
	const [highlight, setHighlight] = useState<string | null>(null);
	updateTasks = setTasks;
	setLayout = chooseLayout;
	const savePins = (update: SetStateAction<McPins>) => {
		const next = typeof update === "function" ? update(readMcPins("test.pins")) : update;
		latestPins = next;
		setPins(next);
		localStorage.setItem("test.pins", JSON.stringify(next));
	};
	refresh = () => {
		savePins({});
		setSync((s) => s + 1);
	};
	remount = () => {
		setPins(readMcPins("test.pins"));
		setGeneration((g) => g + 1);
	};
	return (
		<MissionControl
			key={generation}
			page={page}
			setPage={setPage}
			tasksReady
			mode="tasks"
			shownByTask={shown}
			setShownByTask={setShown}
			tasks={tasks}
			agents={[]}
			order={initial.map((t) => t.id).reverse()}
			sidebarOrder={sidebarOrder}
			pins={pins}
			onPinsChange={savePins}
			layout={layout}
			syncSeq={syncSeq}
			onExpand={() => {}}
			highlightId={highlight}
			onHighlight={setHighlight}
			jump={null}
			onJumpMissing={() => {}}
			onReorder={() => {}}
			onWake={() =>
				new Promise<boolean>((resolve) => {
					finishWake = () => {
						awake = true;
						resolve(true);
						updateTasks((tasks) => tasks.map((t) => (t.id === "z" ? { ...t } : t)));
					};
				})
			}
		/>
	);
}

function assert(ok: boolean, label: string) {
	if (!ok) throw new Error(label);
}
const order = () =>
	[...document.querySelectorAll(".bar .tname")].map((el) => el.textContent).join("");
function element<T extends HTMLElement = HTMLElement>(
	selector: string,
	parent: ParentNode = document,
): T {
	const found = parent.querySelector<T>(selector);
	if (!found) throw new Error(`Missing fixture element: ${selector}`);
	return found;
}
function tile(id: string) {
	const found = [...document.querySelectorAll<HTMLElement>(".tile")].find(
		(el) => el.querySelector(".bar .tname")?.textContent === id,
	);
	if (!found) throw new Error(`Missing fixture tile: ${id}`);
	return found;
}
// Select a tile the way a click does: the pointerdown highlights it (an
// offscreen window fires no focus events), then its terminal takes the keys.
function select(id: string): HTMLTextAreaElement {
	tile(id).dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
	const textarea = element<HTMLTextAreaElement>("textarea", tile(id));
	textarea.focus();
	return textarea;
}
async function drop(from: string, onto: string, during?: () => void | Promise<void>) {
	const transfer = new DataTransfer();
	const held = order();
	// Use the real dragstart handler to set its private dataTransfer type.
	element(".bar", tile(from)).dispatchEvent(
		new DragEvent("dragstart", { bubbles: true, dataTransfer: transfer }),
	);
	await delay(20);
	if (during) {
		await during();
		await delay();
		assert(order() === held, "live activity moved a drop target during a drag");
	}
	tile(onto).dispatchEvent(
		new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }),
	);
	await delay();
}

async function run() {
	const root = createRoot(element("#root"));
	root.render(<Harness />);
	await delay(350);
	assert(order() === "abcdef", `Auto must open in sidebar order: ${order()}`);
	const shape = element(".mc").style.cssText;
	const before = fetches;
	const selected = select("b");
	updateTasks(
		[...initial].reverse().map((t) => (t.id === "g" ? { ...t, column: "needs_attention" } : t)),
	);
	await delay();
	assert(order() === "abcdef", "activity independently changed Auto order");
	assert(fetches === before + 1, "the one updated task should get one session read");

	holdFetch = true;
	updateTasks((tasks) => tasks.map((t) => (t.id === "a" ? { ...t } : t)));
	await delay();
	const pending = fetches;
	orderSidebar([..."chadbgfe"]);
	await delay();
	assert(order() === "cbhadg", `sidebar reorder during slow discovery: ${order()}`);
	assert(fetches === pending && pending > before, "sidebar reorder fetched sessions");
	assert(tile("b").querySelector("textarea") === selected, "selected terminal remounted");
	assert(document.activeElement === selected, "reorder moved keyboard focus");
	assert(element(".mc").style.cssText === shape, "sidebar reorder changed the layout shape");
	updateTasks((tasks) => tasks.map((t) => (t.id === "a" ? { ...t } : t)));
	await delay();
	updateTasks((tasks) => tasks.map((t) => (t.id === "a" ? { ...t } : t)));
	await delay();
	assert(fetches === pending, "overlapping updates started duplicate reads");
	holdFetch = false;
	releaseFetch?.();
	await delay();
	assert(fetches === pending + 1, "the last update during a read was lost");
	assert(order() === "cbhadg", "stale session fetch restored old order");

	const flip = (key: "ArrowDown" | "ArrowUp") =>
		window.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey: true }));
	flip("ArrowDown");
	await delay();
	assert(order() === "fe", `page two in sidebar order: ${order()}`);
	const working = select("e");
	orderSidebar([..."ehgfdcba"]);
	await delay();
	assert(order() === "ae", `selected terminal left its page or slot: ${order()}`);
	assert(document.activeElement === working, "cross-page reorder moved focus");
	flip("ArrowUp");
	await delay();
	assert(order() === "ehgfdc", `leaving the selected page did not release its slot: ${order()}`);

	await drop("g", "e", () => orderSidebar([..."abcdefgh"]));
	assert(latestPins.g === 0, "drag did not pin the target slot");
	assert(order() === "gabcde", `queued order or pin was lost: ${order()}`);
	remount();
	await delay(200);
	assert(order() === "gabcde", "pin did not survive remount");
	refresh();
	await delay();
	assert(order() === "abcdef", "Refresh did not clear pins and fully apply sidebar order");
	assert(Object.keys(latestPins).length === 0, "Refresh did not clear persisted pins");

	// A late wake must use the latest sidebar position once Refresh clears its pin.
	updateTasks([...initial, { ...initial[0], id: "z", name: "z" } as TaskDTO]);
	orderSidebar([..."zabcdefgh"]);
	await delay();
	assert(order() === "abcdef", "a task without a live session took a slot");
	const pill = new DataTransfer();
	pill.setData(TASK_DRAG_MIME, "z");
	tile("d").dispatchEvent(
		new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: pill }),
	);
	await delay();
	assert(latestPins.z === 3, "waking task did not reserve its drop slot");
	refresh();
	await delay();
	finishWake?.();
	await delay();
	assert(order() === "zabcde", `late wake restored stale placement: ${order()}`);
	assert(Object.keys(latestPins).length === 0, "late wake restored cleared pins");
	assert(!document.activeElement?.closest(".tile"), "late wake restored cleared focus");

	// Connection changes deliver a fresh project list, even when the task IDs
	// and agent names are identical. Here the box contains task a.
	const reloadBox = () => updateTasks((tasks) => tasks.map((t) => (t.id === "a" ? { ...t } : t)));
	failRead = true;
	reloadBox();
	await delay();
	assert(
		tile("a").querySelector('[data-terminal-id="term-a"]') !== null,
		"a transient read error removed the last good tile",
	);
	failRead = false;
	holdFetch = true;
	reloadBox();
	await delay();
	const atExit = fetches;
	boxConnected = false;
	for (const fn of exitListeners) fn({ terminalId: "term-a", exitCode: 0 });
	await delay();
	assert(
		!order().includes("a") && fetches === atExit,
		"PTY exit alone must retire a tile without a board scan",
	);
	holdFetch = false;
	releaseFetch?.();
	await delay();
	assert(!order().includes("a"), "a stale in-flight response revived the exited terminal");
	reloadBox();
	await delay();
	assert(!order().includes("a"), "offline box still has a tile");
	boxConnected = true;
	boxTerminal = "replacement";
	reloadBox();
	await delay();
	assert(
		tile("a").querySelector('[data-terminal-id="replacement"]') !== null,
		"same-ID reconnect missed the replacement terminal",
	);

	shellOpen = true;
	reloadBox();
	await delay();
	assert(tile("a").querySelectorAll(".mc-tab").length === 2, "agent and shell need separate tabs");
	const agentView = element('[data-terminal-id="replacement"]', tile("a"));
	const beforeShellExit = fetches;
	shellOpen = false;
	for (const fn of exitListeners) fn({ terminalId: "shell-a", exitCode: 0 });
	await delay();
	assert(
		!tile("a").querySelector(".mc-tab") && agentView.isConnected && fetches === beforeShellExit,
		"a shell-only exit must keep the agent mounted",
	);

	setLayout("grid");
	await delay();
	const fixed = order();
	orderSidebar([..."hgfedcbaz"]);
	await delay();
	assert(order() === fixed, "fixed layout began automatically reordering");
	updateTasks(initial.filter((t) => t.id !== fixed[0]));
	await delay();
	assert(!order().includes(fixed[0]), "deleted task retained a tile");
	root.unmount();
	return "PASS: live sidebar order, held selection and focus, drag, Refresh, per-task reads, exit during discovery, same-ID reconnect and fixed layout";
}
(window as unknown as { runMcOrderTests: typeof run }).runMcOrderTests = run;
