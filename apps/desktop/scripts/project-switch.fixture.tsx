import type { TaskDTO } from "@ateam/protocol";
import type { Root } from "react-dom/client";
import { App } from "../src/renderer/src/App";

// Run inside the task workspace fixture, with its task panel and PTY bridge.
export async function checkProjectSwitching(root: Root) {
	const rendererErrors: string[] = [];
	const onError = (event: ErrorEvent) => rendererErrors.push(event.message);
	window.addEventListener("error", onError);
	const project = (id: string, name: string) => ({
		id,
		name,
		githubOwner: "example",
		githubName: name,
		repoPath: `/repos/${name}`,
	});
	const task = (projectId: string, id: string) =>
		({
			id,
			projectId,
			name: id,
			branch: id,
			column: "review",
			triage: { reason: "Review" },
		}) as TaskDTO;
	const alpha = task("alpha", "Alpha task");
	const draft = task("beta", "Draft");
	const boxTask = task("beta-box", "Box task");
	const second = task("beta", "Second");
	const archived = { ...alpha, id: "archived", name: "Archived", archivedAt: 1 };
	const otherArchived = { ...archived, id: "older", name: "Older" };
	const archivedTasks: TaskDTO[] = [archived, otherArchived];
	const tasks = [alpha, draft, second, boxTask];
	const projects = [
		project("alpha", "Alpha"),
		project("beta", "Beta"),
		project("beta-box", "Beta"),
	];
	let boxVisible = true;
	const connectionsChanged = new Set<() => void>();
	const updates = new Set<(t: TaskDTO) => void>();
	let finishRestore: (() => void) | undefined;
	let finishCreate: (() => void) | undefined;
	let spawned = false;
	let remove!: (id: string) => void;
	const empty = async () => [];
	const subscribe = () => () => {};
	let notify!: (t: TaskDTO) => void;
	Object.assign(window.ateam, {
		window: { boundProjectId: () => null },
		projects: {
			list: async () => projects.filter((p) => p.id !== "beta-box" || boxVisible),
			issues: async () => ({ issues: [], syncedAt: null, error: null }),
			remoteUrl: async () => null,
		},
		loops: { list: empty, onUpdated: subscribe },
		agents: { list: empty, effort: async () => null },
	});
	Object.assign(window.ateam.tasks, {
		list: async (id: string) => tasks.filter((t) => t.projectId === id),
		listArchived: async (id: string) => archivedTasks.filter((t) => t.projectId === id),
		setArchived: (id: string) =>
			new Promise<TaskDTO>((resolve) => {
				finishRestore = () => {
					const index = archivedTasks.findIndex((t) => t.id === id);
					const [entry] = archivedTasks.splice(index, 1);
					const restored = { ...entry!, archivedAt: null };
					tasks.push(restored);
					for (const fn of updates) fn(restored);
					resolve(restored);
				};
			}),
		create: ({ projectId }: { projectId: string }) =>
			new Promise<TaskDTO>((resolve) => {
				finishCreate = () => {
					const made = task(projectId, "Created");
					tasks.push(made);
					resolve(made);
				};
			}),
	});
	Object.assign(window.ateam.events, {
		onTaskUpdated: (fn: (t: TaskDTO) => void) => {
			updates.add(fn);
			return () => updates.delete(fn);
		},
		onTaskRemoved: (fn: typeof remove) => {
			remove = fn;
			return () => {};
		},
		onOpenTask: (fn: typeof notify) => {
			notify = fn;
			return () => {};
		},
	});
	Object.assign(window, {
		ateamWindow: { isFullScreen: () => false, onFullScreen: subscribe },
		ateamHost: {
			...window.ateamHost,
			origins: async () => ({ "beta-box": "box" }),
			connected: async () => [{ alias: "box", info: { agents: [], protocolVersion: 40 } }],
			list: empty,
			failures: async () => ({}),
			canUpdateBoxes: async () => false,
			appRelease: async () => "",
			boxGithub: empty,
			onConnectionsChanged: (fn: () => void) => {
				connectionsChanged.add(fn);
				return () => connectionsChanged.delete(fn);
			},
			onGithubChanged: subscribe,
			onConnectProgress: subscribe,
		},
		ateamLead: {
			home: async () => ({ box: null, connected: true, canReact: true, canCall: true }),
			snapshot: async () => ({ items: [], busy: false }),
			onHome: subscribe,
			onEvent: subscribe,
		},
	});
	Object.assign(window.ateam.pty, {
		spawnAgent: async () => {
			spawned = true;
			return { terminalId: "new-term" };
		},
	});
	const wait = async <T,>(read: () => T, label: string) => {
		const deadline = Date.now() + 3000;
		for (;;) {
			await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
			const value = read();
			if (value) {
				// Let queued renderer work finish before the next synthetic user action.
				await new Promise((resolve) => setTimeout(resolve, 0));
				return value;
			}
			if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
		}
	};
	const click = async (selector: string, text: string) => {
		const el = await wait(
			() =>
				[...document.querySelectorAll<HTMLElement>(selector)].find((e) => e.textContent === text),
			`${selector} ${text}`,
		);
		el.click();
	};
	const switchTo = async (name: string) => {
		const switcher = await wait(
			() => document.querySelector(".project-switcher"),
			"project switcher",
		);
		switcher.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
		await click('[role="menuitemradio"]', name);
		await wait(() => document.querySelector(".project-switcher")?.textContent === name, name);
	};
	const expectPanel = (name: string, mode = ".full") =>
		wait(
			() => document.querySelector(`.panel${mode} .head .title`)?.textContent === name,
			`${name} panel after navigation`,
		);
	const open = async (name: string) => {
		await click(".tasknode .tname", name);
		await expectPanel(name);
	};
	const setBoxVisible = (visible: boolean) => {
		boxVisible = visible;
		for (const fn of connectionsChanged) fn();
	};
	localStorage.setItem("ateam.sidebarView", JSON.stringify({ showArchived: true }));
	const checks: string[] = [];
	root.render(<App />);
	await open(alpha.name);
	await switchTo("Beta");
	await open(draft.name);
	await switchTo("Alpha");
	await switchTo("Beta");
	await expectPanel(draft.name);
	await open(boxTask.name);
	await switchTo("Alpha");
	await switchTo("Beta");
	await expectPanel(boxTask.name);
	await open(second.name);
	notify(alpha);
	await expectPanel(alpha.name);
	await switchTo("Beta");
	await expectPanel(second.name);
	await switchTo("All projects");
	await open(draft.name);
	await switchTo("Beta");
	await expectPanel(second.name);
	await switchTo("All projects");
	await expectPanel(draft.name);

	checks.push("project and All selections survive local tasks, box tasks, and notifications");
	await switchTo("Alpha");
	await click(".tasknode .tname", archived.name);
	const restore = await wait(() => finishRestore, "pending archive restore");
	await switchTo("Beta");
	await open(draft.name);
	restore();
	await expectPanel(draft.name);
	await switchTo("Alpha");
	await expectPanel(archived.name);
	await switchTo("Beta");
	await expectPanel(draft.name);

	await switchTo("Alpha");
	finishRestore = undefined;
	await click(".tasknode .tname", otherArchived.name);
	const restoreOlder = await wait(() => finishRestore, "second archive restore");
	await open(alpha.name);
	restoreOlder();
	await switchTo("Beta");
	await switchTo("Alpha");
	await expectPanel(alpha.name);

	checks.push("a delayed archive restore respects project switches and newer task choices");
	await click("button.navbtn", "New task");
	const prompt = await wait(
		() =>
			document.querySelector<HTMLTextAreaElement>(
				'textarea[placeholder="What do you want to do?"]',
			),
		"composer",
	);
	Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
		prompt,
		"Fixture task",
	);
	prompt.dispatchEvent(new Event("input", { bubbles: true }));
	await wait(
		() => document.querySelector<HTMLButtonElement>(".comp-go")?.disabled === false,
		"enabled submit",
	);
	prompt.dispatchEvent(
		new KeyboardEvent("keydown", { bubbles: true, key: "Enter", metaKey: true, shiftKey: true }),
	);
	const create = await wait(() => finishCreate, "pending create");
	await switchTo("Beta");
	await open(second.name);
	create();
	await wait(() => spawned, "completed create");
	await expectPanel(second.name);
	await switchTo("Alpha");
	await expectPanel("Created");
	checks.push("Create and open completes in the project that requested it");

	await switchTo("Beta");
	await open(boxTask.name);
	setBoxVisible(false);
	await expectPanel("Created");
	setBoxVisible(true);
	await switchTo("Beta");
	await expectPanel(boxTask.name);
	checks.push("box removal and reconnection restore each project's task");

	await open(boxTask.name);
	Object.assign(window.ateam.pty, {
		listForTask: async (id: string) =>
			[draft, second, boxTask].some((t) => t.id === id)
				? [{ taskId: id, terminalId: `term-${id}`, agentId: "codex", status: "running" }]
				: [],
	});
	const split = await wait(
		() => document.querySelector<HTMLButtonElement>('[aria-label="Mission Control: Split layout"]'),
		"Split layout",
	);
	split.click();
	const tiles = () =>
		[...document.querySelectorAll<HTMLElement>(".tile .tname")].map((e) => e.textContent);
	await wait(
		() => tiles().length === 2 && document.querySelectorAll(".tile .xterm-rows").length === 2,
		"first grid page",
	);
	window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", ctrlKey: true }));
	await wait(() => tiles().length === 1, "second grid page");
	const lastTile = tiles()[0]!;
	document
		.querySelector(".tile")!
		.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
	const highlighted = () => document.querySelector(".tile.highlighted .tname")?.textContent;
	await wait(() => highlighted() === lastTile, "tile highlight");
	await switchTo("Alpha");
	await switchTo("Beta");
	await wait(
		() => tiles().length === 1 && highlighted() === lastTile,
		"restored page and highlighted tile",
	);
	await click(".mcmode", "Loops");
	await wait(() => !tiles().length, "empty Loops grid");
	await click(".mcmode", "Tasks");
	await wait(() => tiles().length === 1 && highlighted() === lastTile, "restored Tasks grid");
	checks.push(
		"Mission Control restores the grid layout, page and highlighted tile across machines and modes",
	);

	const auto = document.querySelector<HTMLButtonElement>(
		'[aria-label="Mission Control: Auto layout"]',
	)!;
	const countButton = () =>
		document.querySelector<HTMLButtonElement>('[aria-label^="Terminals per page:"]');
	if (countButton()) throw new Error("Fixed layout showed the Auto count");
	auto.click();
	await wait(() => document.querySelector('.mc[data-layout="auto"] .tile'), "Auto grid");
	const count = await wait(countButton, "Auto count");
	const autoRect = auto.getBoundingClientRect();
	const countRect = count.getBoundingClientRect();
	if (
		auto.nextElementSibling !== count ||
		countRect.left < autoRect.right ||
		countRect.width !== autoRect.width ||
		countRect.height !== autoRect.height
	) {
		throw new Error("Auto count must sit to the right at the same size");
	}
	const initial = Number(count.textContent);
	for (let i = 0; i < 10; i++) {
		const expected = (Number(count.textContent) % 10) + 1;
		count.click();
		await wait(() => Number(count.textContent) === expected, `count ${expected}`);
		if (expected === 1 || expected >= 3) {
			await wait(() => tiles().length === Math.min(expected, 3), `visible tiles at ${expected}`);
		}
	}
	count.click();
	const saved = (initial % 10) + 1;
	await wait(() => Number(count.textContent) === saved, "manual count");
	split.click();
	await wait(() => !countButton(), "count hidden in Split");
	auto.click();
	await wait(() => Number(countButton()?.textContent) === saved, "saved Auto count");
	auto.click();
	await wait(() => Number(countButton()?.textContent) === initial, "automatic sizing restored");
	checks.push(
		"Auto count matches its icon, cycles through ten page sizes and restores automatic sizing",
	);
	Object.assign(window.ateam.pty, { listForTask: empty });
	await switchTo("All projects");
	await expectPanel(draft.name);
	await switchTo("Beta");
	await click(".tabs .tab", "Board");
	await click(".card .card-title", second.name);
	await expectPanel(second.name, ":not(.full)");
	await switchTo("Alpha");
	await switchTo("Beta");
	await expectPanel(second.name, ":not(.full)");
	document.querySelector<HTMLButtonElement>('.panel [aria-label="Close"]')!.click();
	await switchTo("Alpha");
	remove(draft.id);
	await switchTo("All projects");
	await wait(() => !document.querySelector(".panel"), "deleted selection cleared in hidden scope");
	await switchTo("Beta");
	await wait(() => !document.querySelector(".panel"), "closed panel stays closed");
	window.removeEventListener("error", onError);
	if (rendererErrors.length) throw new Error(rendererErrors.join("\n"));
	checks.push("side panels, closed panels and deletions are remembered per project");
	return checks;
}
