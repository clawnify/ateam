import { expect, test } from "bun:test";
import { type AggregateBackend, candidateId, createAggregate } from "./aggregate";
import { CH } from "./index";

// A fake engine: canned per-method results + a log of which methods it was asked.
function fake(
	kind: "local" | "remote",
	data: Record<string, (args: unknown[]) => unknown>,
): AggregateBackend & { calls: string[] } {
	const calls: string[] = [];
	return {
		kind,
		calls,
		handle(method, args) {
			calls.push(method);
			return data[method]?.(args);
		},
	};
}

function fixtures() {
	const local = fake("local", {
		[CH.projectsList]: () => [{ id: "pA" }],
		[CH.agentsList]: () => [{ id: "claude" }],
		[CH.tasksList]: () => [{ id: "tA" }],
		[CH.ptySpawnShell]: () => ({ terminalId: "termA" }),
		[CH.ptyWrite]: () => undefined,
		[CH.tasksCreate]: () => ({ id: "tA-new" }),
		[CH.projectsRegister]: () => ({ id: "pA-new" }),
	});
	const remote = fake("remote", {
		[CH.projectsList]: () => [{ id: "pB" }],
		[CH.agentsList]: () => [{ id: "claude" }, { id: "codex" }],
		[CH.tasksList]: () => [{ id: "tB" }],
		[CH.ptySpawnShell]: () => ({ terminalId: "termB" }),
		[CH.tasksRunTerminalProposal]: () => ({ task: { id: "tB" }, terminalId: "termB-prop" }),
		[CH.tasksDismissTerminalProposal]: () => ({ id: "tB" }),
		[CH.ptyWrite]: () => undefined,
		[CH.tasksCreate]: () => ({ id: "tB-new" }),
		[CH.projectsRemoteUrl]: () => "git@github.com:acme/on-the-box.git",
	});
	return { local, remote, agg: createAggregate([local, remote], local) };
}

test("candidateId pulls the id from a string arg or an id-ish field", () => {
	expect(candidateId(["term-1"])).toBe("term-1");
	expect(candidateId([{ taskId: "t-1" }])).toBe("t-1");
	expect(candidateId([{ projectId: "p-1" }])).toBe("p-1");
	expect(candidateId([{ nope: 1 }])).toBeUndefined();
});

test("collection reads merge across backends (agents dedupe by id)", async () => {
	const { agg } = fixtures();
	expect(await agg.handle(CH.projectsList, [])).toEqual([{ id: "pA" }, { id: "pB" }]);
	// claude appears on both engines → deduped; codex only on remote.
	expect(await agg.handle(CH.agentsList, [])).toEqual([{ id: "claude" }, { id: "codex" }]);
});

test("entity calls route to the owning backend, learned from prior reads", async () => {
	const { local, remote, agg } = fixtures();
	await agg.handle(CH.projectsList, []); // learns pA→local, pB→remote

	await agg.handle(CH.tasksList, ["pB"]);
	expect(remote.calls).toContain(CH.tasksList);
	expect(local.calls).not.toContain(CH.tasksList);

	await agg.handle(CH.tasksList, ["pA"]);
	expect(local.calls).toContain(CH.tasksList);
});

test("a spawned terminal is learned, so later pty calls route to its engine", async () => {
	const { local, remote, agg } = fixtures();
	await agg.handle(CH.projectsList, []);
	await agg.handle(CH.tasksList, ["pB"]); // learns tB→remote
	await agg.handle(CH.ptySpawnShell, [{ taskId: "tB" }]); // routes to remote, learns termB→remote
	await agg.handle(CH.ptyWrite, ["termB", "ls\n"]);
	expect(remote.calls.filter((m) => m === CH.ptyWrite)).toHaveLength(1);
	expect(local.calls).not.toContain(CH.ptyWrite);
});

test("pty:watch and pty:unwatch go to the box whose terminal it is, not to every box", async () => {
	const { local, remote, agg } = fixtures();
	await agg.handle(CH.projectsList, []);
	await agg.handle(CH.tasksList, ["pB"]);
	await agg.handle(CH.ptySpawnShell, [{ taskId: "tB" }]); // learns termB→remote
	await agg.handle(CH.ptyWatch, ["termB"]);
	await agg.handle(CH.ptyUnwatch, ["termB"]);
	expect(remote.calls).toContain(CH.ptyWatch);
	expect(remote.calls).toContain(CH.ptyUnwatch);
	expect(local.calls).not.toContain(CH.ptyWatch);
	expect(local.calls).not.toContain(CH.ptyUnwatch);
});

test("tasksRunTerminalProposal routes by taskId and learns the returned terminalId", async () => {
	const { local, remote, agg } = fixtures();
	await agg.handle(CH.projectsList, []);
	await agg.handle(CH.tasksList, ["pB"]);
	await agg.handle(CH.tasksRunTerminalProposal, [{ taskId: "tB", proposalId: "p1" }]);
	expect(remote.calls).toContain(CH.tasksRunTerminalProposal);
	expect(local.calls).not.toContain(CH.tasksRunTerminalProposal);
	await agg.handle(CH.ptyWrite, ["termB-prop", "ls\n"]);
	expect(remote.calls.filter((m) => m === CH.ptyWrite)).toHaveLength(1);
	expect(local.calls).not.toContain(CH.ptyWrite);

	await agg.handle(CH.tasksDismissTerminalProposal, [{ taskId: "tB", proposalId: "p2" }]);
	expect(remote.calls).toContain(CH.tasksDismissTerminalProposal);
	expect(local.calls).not.toContain(CH.tasksDismissTerminalProposal);
});

test("tasksCreate routes by projectId and the new task is owned by that engine", async () => {
	const { remote, agg } = fixtures();
	await agg.handle(CH.projectsList, []); // learns pB→remote
	const created = (await agg.handle(CH.tasksCreate, [{ projectId: "pB", name: "x" }])) as {
		id: string;
	};
	expect(created.id).toBe("tB-new");
	expect(agg.ownerOf.get("tB-new")).toBe(remote);
});

// Regression: projectsRemoteUrl takes a projectId but was missing from ENTITY, so
// every remote project's remote-URL lookup asked the LOCAL engine, which doesn't
// have that project — "Project not found: <id>". Invisible while boxes were only
// connected by hand mid-session; on every launch once we reconnect known boxes.
test("projectsRemoteUrl routes to the engine that owns the project", async () => {
	const { local, remote, agg } = fixtures();
	await agg.handle(CH.projectsList, []); // learns pB→remote
	expect(await agg.handle(CH.projectsRemoteUrl, ["pB"])).toBe("git@github.com:acme/on-the-box.git");
	expect(remote.calls).toContain(CH.projectsRemoteUrl);
	expect(local.calls).not.toContain(CH.projectsRemoteUrl);
});

// Regression: a box whose wire died silently (laptop sleep, Tailscale flap) stayed in the
// aggregate, and an RPC into it never settles — so `Promise.all` over the merge reads meant
// the WHOLE board hung on the dead engine. It must degrade to the engines that answered.
test("a merge read survives an engine that never answers", async () => {
	const local = fake("local", { [CH.projectsList]: () => [{ id: "pA" }] });
	const dead = fake("remote", { [CH.projectsList]: () => new Promise(() => {}) });
	const agg = createAggregate([local, dead], local, { mergeTimeoutMs: 20 });
	expect(await agg.handle(CH.projectsList, [])).toEqual([{ id: "pA" }]);
});

test("a merge read survives an engine that errors", async () => {
	const local = fake("local", { [CH.projectsList]: () => [{ id: "pA" }] });
	const broken = fake("remote", {
		[CH.projectsList]: () => Promise.reject(new Error("RPC connection closed")),
	});
	const agg = createAggregate([local, broken], local);
	expect(await agg.handle(CH.projectsList, [])).toEqual([{ id: "pA" }]);
});

test("un-routable calls fall back to the local engine", async () => {
	const { local, agg } = fixtures();
	await agg.handle(CH.projectsRegister, ["/repo", {}]);
	expect(local.calls).toContain(CH.projectsRegister);
});

test("an entity call with an unknown id falls back rather than throwing", async () => {
	const { local, agg } = fixtures();
	await agg.handle(CH.gitStatus, ["unknown-task"]);
	expect(local.calls).toContain(CH.gitStatus);
});

// The image-attach fix: util:writeImageBytes carries no routable id in its args
// (base64, ext), yet the temp file must land on the machine whose agent will read
// it — so the desktop routes it explicitly by the owning terminal.
test("handleFor routes an id-less call to the engine that owns the terminal", async () => {
	const { local, remote, agg } = fixtures();
	await agg.handle(CH.projectsList, []);
	await agg.handle(CH.tasksList, ["pB"]);
	await agg.handle(CH.ptySpawnShell, [{ taskId: "tB" }]); // learns termB→remote

	await agg.handleFor("termB", CH.utilWriteImageBytes, ["aGk=", "png"]);
	expect(remote.calls).toContain(CH.utilWriteImageBytes);
	expect(local.calls).not.toContain(CH.utilWriteImageBytes);
	expect(agg.ownerKindOf("termB")).toBe("remote");

	// Unknown owner → the local fallback, like every other un-routable call.
	await agg.handleFor("term-unknown", CH.utilWriteImageBytes, ["aGk=", "png"]);
	expect(local.calls).toContain(CH.utilWriteImageBytes);
	expect(agg.ownerKindOf("term-unknown")).toBe("local");
});

test("issue reads use this Mac's login and created issue tasks retain their owning engine", async () => {
	const local = fake("local", { [CH.projectsIssues]: () => ({ issues: [] }) });
	const remote = fake("remote", {
		[CH.projectsList]: () => [{ id: "box-project" }],
		[CH.tasksCreateFromIssue]: () => ({ task: { id: "issue-task" }, created: true }),
		[CH.ptySpawnShell]: () => ({ terminalId: "issue-terminal" }),
	});
	const agg = createAggregate([local, remote], local);
	await agg.handle(CH.projectsList, []);
	await agg.handle(CH.projectsIssues, ["acme/repo"]);
	expect(local.calls).toContain(CH.projectsIssues);
	expect(remote.calls).not.toContain(CH.projectsIssues);
	await agg.handle(CH.tasksCreateFromIssue, [{ projectId: "box-project", issueNumber: 1 }]);
	expect(agg.ownerOf.get("issue-task")).toBe(remote);
	await agg.handle(CH.ptySpawnShell, [{ taskId: "issue-task" }]);
	expect(remote.calls).toContain(CH.ptySpawnShell);
	expect(local.calls).not.toContain(CH.ptySpawnShell);
});

// The phone learns a task from its engine's push: an agent or a loop can start one
// that no read has returned yet, and opening it must reach that engine.
test("learn routes ids that arrived outside a call", async () => {
	const { remote, agg } = fixtures();
	agg.learn(remote, { id: "pushed-task", projectId: "pB" });
	await agg.handle(CH.ptyListForTask, ["pushed-task"]);
	expect(remote.calls).toContain(CH.ptyListForTask);
});

test("artifact metadata and page reads route to the task's engine", async () => {
	const { local, remote, agg } = fixtures();
	await agg.handle(CH.projectsList, []);
	await agg.handle(CH.tasksList, ["pB"]);
	await agg.handle(CH.tasksPages, ["tB"]);
	await agg.handle(CH.tasksPage, ["tB", "artifact"]);
	expect(remote.calls).toContain(CH.tasksPages);
	expect(remote.calls).toContain(CH.tasksPage);
	expect(local.calls).not.toContain(CH.tasksPages);
	expect(local.calls).not.toContain(CH.tasksPage);
});

test("marking a remote task read routes to its owner, including archived tasks", async () => {
	const local = fake("local", {});
	const remote = fake("remote", {
		[CH.projectsList]: () => [{ id: "remote-project" }],
		[CH.tasksListArchived]: () => [{ id: "archived-task" }],
		[CH.tasksMarkRead]: () => ({ id: "archived-task", isUnread: false }),
	});
	const agg = createAggregate([local, remote], local);
	await agg.handle(CH.projectsList, []);
	await agg.handle(CH.tasksListArchived, ["remote-project"]);
	expect(await agg.handle(CH.tasksMarkRead, ["archived-task"])).toEqual({
		id: "archived-task",
		isUnread: false,
	});
	expect(remote.calls).toContain(CH.tasksMarkRead);
	expect(local.calls).not.toContain(CH.tasksMarkRead);
});

// Regression: tasksSetWaiting was left off the entity routing table, so setting
// or clearing a wait on any box task hit the Mac's engine ("Task not found").
test("tasksSetWaiting parks and clears a remote task on its owning engine", async () => {
	const until = Date.now() + 3_600_000;
	const local = fake("local", {
		[CH.tasksSetWaiting]: ([id]) => {
			throw new Error(`Task not found: ${String(id)}`);
		},
	});
	const remote = fake("remote", {
		[CH.projectsList]: () => [{ id: "remote-project" }],
		[CH.tasksList]: () => [{ id: "box-task" }],
		[CH.tasksSetWaiting]: ([id, wait]) => ({
			id,
			waitingReason: (wait as { reason?: string } | null)?.reason ?? null,
			waitingUntil: (wait as { until?: number } | null)?.until ?? null,
		}),
	});
	const agg = createAggregate([local, remote], local);
	await agg.handle(CH.projectsList, []);
	await agg.handle(CH.tasksList, ["remote-project"]);

	expect(
		await agg.handle(CH.tasksSetWaiting, ["box-task", { reason: "ElevenLabs approval", until }]),
	).toEqual({ id: "box-task", waitingReason: "ElevenLabs approval", waitingUntil: until });
	expect(await agg.handle(CH.tasksSetWaiting, ["box-task", null])).toEqual({
		id: "box-task",
		waitingReason: null,
		waitingUntil: null,
	});
	expect(remote.calls.filter((m) => m === CH.tasksSetWaiting)).toHaveLength(2);
	expect(local.calls).not.toContain(CH.tasksSetWaiting);
});
