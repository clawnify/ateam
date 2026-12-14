// Multi-engine aggregation — the core of "per-task environment" (see the Cursor
// study + the connectivity decision doc). Instead of the global switch in host.ts
// (one `active` backend, others disposed), the desktop can hold SEVERAL backends at
// once — the local Mac engine plus any connected boxes — and present ONE board that
// unions their tasks, each task's "environment" being simply the backend that owns it.
//
// There is no shared task store to add an `environment` column to: every engine is
// sovereign over its own SQLite (see @ateam/server engine.ts). So aggregation is a
// CLIENT concern, and it reduces to routing each RPC to the right engine + merging
// the collection reads. Because every id (project/task/terminal) is a globally-unique
// randomUUID (packages/db schema.ts), a flat `id → backend` registry routes safely —
// no per-engine id namespacing needed.
//
// Pure, so both clients that hold several engines share it: the desktop's main
// process (main/host.ts: the Mac plus its boxes) and the phone (apps/mobile
// src/fleet.ts: every saved box). One routing table, so a channel added here
// routes the same on both.
import { CH } from "./channels";
import { withTimeout } from "./timeout";

/** One engine the aggregate can route to: a live one, or a box's last-seen board. */
export interface AggregateBackend<C = unknown> {
	readonly kind: "local" | "remote";
	handle(method: string, args: unknown[], ctx?: C): unknown;
}

/** Collection reads with no entity key — merge the results across every backend. */
const MERGE = new Set<string>([CH.projectsList, CH.agentsList, CH.loopsList]);

/** Pushes that name a task or a loop no read has returned yet (the phone, an agent,
 *  a loop or the Lead started it). Both clients learn their ids, so opening one
 *  reaches the engine that sent it rather than the fallback. */
export const LEARN_FROM: ReadonlySet<string> = new Set(["taskUpdated", "loopsUpdated"]);

// A merge read is a SQLite select on every engine, so slowness here means the WIRE, not
// the work: a box that's asleep, half-open, or wedged. The union must degrade to the
// engines that answered — "the rest of the board never waits for it" — and NOT take the
// whole board down with the one dead engine, which a bare Promise.all did twice over: it
// hung forever on a stale backend (an RPC has no per-call timeout), and rejected the
// entire list if one engine errored. Applies to merge reads only; entity calls still
// wait as long as their work takes (a clone, a merge, an installer).
const MERGE_TIMEOUT_MS = 10_000;

/** Entity-scoped calls — route to the backend that owns the id in the args. */
const ENTITY = new Set<string>([
	CH.tasksList, // projectId
	CH.tasksCreateFromIssue,
	CH.tasksCreate, // {projectId}
	CH.tasksRemove,
	CH.tasksMarkRead, // task id — marking a box task read must reach that box

	CH.tasksSetColumn,
	CH.tasksCleanup,
	CH.tasksCleanupPreview,
	CH.tasksCleanupCandidates,
	CH.tasksListArchived, // projectId
	CH.tasksSetArchived, // task id
	CH.tasksLastReply, // taskId — the Lead chat reads it from the task's engine
	CH.tasksGet, // taskId — the Lead looks a task up where it lives
	CH.tasksMessage, // {taskId} — the user's reply goes to the task's engine
	CH.peersSendFromLead, // {taskId} — delivered by the engine that owns the task
	CH.tasksAnswerQuestion, // {taskId} — the question lives on the task's engine
	CH.tasksClearProposal, // {taskId} — so do the proposals
	CH.tasksRunTerminalProposal, // {taskId} — runs on the task's engine, returns {task, terminalId}
	CH.tasksDismissTerminalProposal, // {taskId}
	CH.tasksPages, // taskId — saved artifact metadata
	CH.tasksPage, // taskId — main serves the page from the engine that owns the task
	CH.tasksChangeSteps, // taskId — written where the task's worktree and transcripts are
	CH.projectsRemove,
	CH.projectsRemoteUrl, // projectId — a box's project has a box's remote
	CH.gitCommit,
	CH.gitPush,
	CH.gitUpdate,
	CH.gitMerge,
	CH.gitDiff,
	CH.gitFileDiff,
	CH.gitStatus,
	CH.editorOpen, // taskId — the editor lives on the task's engine
	CH.editorInstall, // taskId — installs on that same engine
	CH.browserSessionSelect, // taskId, terminalId, destination
	CH.browserView, // taskId — the browser lives on the task's box
	CH.browserInstall, // taskId — installs on that same box
	CH.agentsInstall, // {projectId} — installs the agent CLI on that engine's machine
	CH.agentsEffort, // {projectId} — read the model on the machine that will launch it
	CH.ptySpawnAgent, // {taskId}
	CH.ptySpawnShell, // {taskId}
	// Loops live on the engine that runs them — that's what makes a loop local
	// or remote. Create routes by the target project's engine; the rest by the
	// loop id learned from the merged loopsList.
	CH.loopsCreate, // {projectId}
	CH.loopsSetEnabled, // loop id
	CH.loopsRunNow, // loop id
	CH.loopsUpdate, // {id}
	CH.loopsDelete, // loop id
	CH.loopsState, // loop id — its notes are on the engine that runs it
	CH.searchSessions, // {projectId} — a box searches the history on its own disk
	CH.ptyListForTask, // taskId
	CH.ptyListRestorable, // taskId
	// {taskId, terminalId}: routed by TASK, not terminal. The terminal being
	// restored is dead — it belongs to a previous run of the app, so it was
	// never learned by `learn()` and would fall back to the local engine,
	// looking for a box's session in the wrong db.
	CH.ptyRestoreSession,
	CH.skillsList, // terminalId — the skills the terminal's agent sees on its own machine
	CH.ptyWrite, // terminalId
	CH.ptyResize,
	CH.ptyKill,
	CH.ptySnapshot,
]);

/** Pull the owning-entity id out of a call's args (string arg, or an id-ish field). */
export function candidateId(args: unknown[]): string | undefined {
	const a = args[0];
	if (typeof a === "string") return a;
	if (a && typeof a === "object") {
		const o = a as Record<string, unknown>;
		for (const k of ["taskId", "projectId", "terminalId", "id"]) {
			if (typeof o[k] === "string") return o[k] as string;
		}
	}
	return undefined;
}

/** Register every id a result carries (project/task `id`, session `terminalId`) as
 *  owned by the backend that produced it, so later calls route back to it. */
function learn<B>(reg: Map<string, B>, backend: B, result: unknown): void {
	const add = (v: unknown): void => {
		if (v && typeof v === "object") {
			const o = v as Record<string, unknown>;
			for (const k of ["id", "terminalId"]) {
				if (typeof o[k] === "string") reg.set(o[k] as string, backend);
			}
			// createFromIssue returns { task, created }, including an existing task
			// on a repeated start. Its next launch must still reach this engine.
			if (o.task) add(o.task);
		}
	};
	if (Array.isArray(result)) for (const item of result) add(item);
	else add(result);
}

/** Merge collection results from several backends; dedupe by `id` (agents overlap). */
function merge(results: unknown[]): unknown[] {
	const out: unknown[] = [];
	const seen = new Set<string>();
	for (const r of results) {
		if (!Array.isArray(r)) continue;
		for (const item of r) {
			const id =
				item && typeof item === "object" ? (item as Record<string, unknown>).id : undefined;
			if (typeof id === "string") {
				if (seen.has(id)) continue;
				seen.add(id);
			}
			out.push(item);
		}
	}
	return out;
}

export interface Aggregate<B = AggregateBackend, C = unknown> {
	/** Route/merge one request across the held backends (drop-in for Router.handle). */
	handle(method: string, args: unknown[], ctx?: C): Promise<unknown>;
	/** Invoke a method ON the engine that owns `ownerId` (fallback when unknown) —
	 *  for calls whose own args carry no routable id (e.g. util:writeImageBytes
	 *  must land on the engine whose agent will read the file). */
	handleFor(ownerId: string, method: string, args: unknown[]): Promise<unknown>;
	/** Whether `ownerId` lives on a box or the local engine ("local" when unknown). */
	ownerKindOf(ownerId: string): "local" | "remote";
	/** The learned id→backend map (which environment owns each entity). Read-only use. */
	readonly ownerOf: ReadonlyMap<string, B>;
	/** Point every id `from` owns at `to`: the same box, now served another way
	 *  (its offline board giving way to the live engine, or the reverse). The
	 *  caller swaps the backend in the list; this keeps routing what's on screen. */
	rehome(from: B, to: B): void;
	/** Register the ids a result carries as `owner`'s, as a routed call's result is.
	 *  For what arrives outside a call: a pushed event about a task no read has
	 *  returned yet (one an agent or a loop just started on that engine). */
	learn(owner: B, result: unknown): void;
}

/**
 * Build an aggregate over `backends`, resolving un-routable calls (register, fs,
 * writeImageBytes, handshake) to `fallback` — the local engine by convention.
 * `backends` should include `fallback`.
 */
export function createAggregate<B extends AggregateBackend<C>, C = unknown>(
	backends: readonly B[],
	fallback: B,
	opts: { mergeTimeoutMs?: number } = {},
): Aggregate<B, C> {
	const reg = new Map<string, B>();
	const mergeTimeoutMs = opts.mergeTimeoutMs ?? MERGE_TIMEOUT_MS;

	async function handle(method: string, args: unknown[], ctx?: C): Promise<unknown> {
		if (MERGE.has(method)) {
			const results = await Promise.all(
				backends.map(async (b) => {
					try {
						// Promise.resolve: a backend may answer synchronously (the local engine's
						// in-process handler), and only a real promise can be raced against a timer.
						const r = await withTimeout(
							Promise.resolve(b.handle(method, args)),
							mergeTimeoutMs,
							method,
						);
						learn(reg, b, r);
						return r;
					} catch {
						// This engine contributes nothing to the union this time. Its ids stay
						// learned, so a task already on the board keeps routing to it; the
						// connection layer is what decides it's gone (host.ts).
						return [];
					}
				}),
			);
			return merge(results);
		}

		let backend = fallback;
		if (ENTITY.has(method)) {
			const id = candidateId(args);
			backend = (id && reg.get(id)) || fallback;
		}
		const result = await backend.handle(method, args, ctx);
		learn(reg, backend, result);
		return result;
	}

	async function handleFor(ownerId: string, method: string, args: unknown[]): Promise<unknown> {
		return (reg.get(ownerId) ?? fallback).handle(method, args);
	}

	return {
		handle,
		handleFor,
		ownerKindOf: (ownerId) => (reg.get(ownerId) ?? fallback).kind,
		ownerOf: reg,
		rehome(from, to) {
			for (const [id, b] of reg) if (b === from) reg.set(id, to);
		},
		learn: (owner, result) => learn(reg, owner, result),
	};
}
