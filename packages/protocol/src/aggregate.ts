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

type RpcChannel = Exclude<(typeof CH)[keyof typeof CH], `evt:${string}`>;
type Route = "merge" | "entity" | "fallback";

/**
 * How the aggregate routes every RPC channel in CH:
 * - "merge":    collection read with no entity key — union across every backend
 * - "entity":   scoped to a project, task, terminal or loop id in args — route to its owner
 * - "fallback": local-only, box-addressed (called on a box's own wire), handleFor, or client-native
 *
 * Keyed by every non-event value in CH so adding a channel fails typecheck here
 * until its routing is chosen. A hand-kept Set twice left entity methods off
 * (`projectsRemoteUrl`, `tasksSetWaiting`), silently routing box calls to the Mac.
 */
const ROUTES: Record<RpcChannel, Route> = {
	// ---- collection reads (merge across every backend) ----
	[CH.projectsList]: "merge",
	[CH.agentsList]: "merge",
	[CH.loopsList]: "merge",

	// ---- entity-scoped calls (route to the backend that owns the id in args) ----
	[CH.tasksList]: "entity", // projectId
	[CH.tasksCreateFromIssue]: "entity",
	[CH.tasksCreate]: "entity", // {projectId}
	[CH.tasksRemove]: "entity",
	[CH.tasksMarkRead]: "entity", // task id — marking a box task read must reach that box
	[CH.tasksSetWaiting]: "entity", // task id — parking or clearing a wait must reach that box
	[CH.tasksSetColumn]: "entity",
	[CH.tasksCleanup]: "entity",
	[CH.tasksCleanupPreview]: "entity",
	[CH.tasksCleanupCandidates]: "entity",
	[CH.tasksListArchived]: "entity", // projectId
	[CH.tasksSetArchived]: "entity", // task id
	[CH.tasksLastReply]: "entity", // taskId — the Lead chat reads it from the task's engine
	[CH.tasksGet]: "entity", // taskId — the Lead looks a task up where it lives
	[CH.tasksMessage]: "entity", // {taskId} — the user's reply goes to the task's engine
	[CH.peersSendFromLead]: "entity", // {taskId} — delivered by the engine that owns the task
	[CH.tasksAnswerQuestion]: "entity", // {taskId} — the question lives on the task's engine
	[CH.tasksClearProposal]: "entity", // {taskId} — so do the proposals
	[CH.tasksRunTerminalProposal]: "entity", // {taskId} — runs on the task's engine, returns {task, terminalId}
	[CH.tasksDismissTerminalProposal]: "entity", // {taskId}
	[CH.tasksPages]: "entity", // taskId — saved artifact metadata
	[CH.tasksPage]: "entity", // taskId — main serves the page from the engine that owns the task
	[CH.tasksPageFile]: "entity", // taskId — and the files beside it, from where the agent left them
	[CH.tasksChangeSteps]: "entity", // taskId — written where the task's worktree and transcripts are
	[CH.projectsRemove]: "entity",
	[CH.projectsRemoteUrl]: "entity", // projectId — a box's project has a box's remote
	[CH.gitCommit]: "entity",
	[CH.gitPush]: "entity",
	[CH.gitUpdate]: "entity",
	[CH.gitMerge]: "entity",
	[CH.gitDiff]: "entity",
	[CH.gitFileDiff]: "entity",
	[CH.gitStatus]: "entity",
	[CH.editorOpen]: "entity", // taskId — the editor lives on the task's engine
	[CH.editorInstall]: "entity", // taskId — installs on that same engine
	[CH.browserSessionSelect]: "entity", // taskId, terminalId, destination
	[CH.browserView]: "entity", // taskId — the browser lives on the task's box
	[CH.browserInstall]: "entity", // taskId — installs on that same box
	[CH.agentsInstall]: "entity", // {projectId} — installs the agent CLI on that engine's machine
	[CH.agentsEffort]: "entity", // {projectId} — read the model on the machine that will launch it
	[CH.ptySpawnAgent]: "entity", // {taskId}
	[CH.ptySpawnShell]: "entity", // {taskId}
	// Loops live on the engine that runs them — that's what makes a loop local
	// or remote. Create routes by the target project's engine; the rest by the
	// loop id learned from the merged loopsList.
	[CH.loopsCreate]: "entity", // {projectId}
	[CH.loopsSetEnabled]: "entity", // loop id
	[CH.loopsRunNow]: "entity", // loop id
	[CH.loopsUpdate]: "entity", // {id}
	[CH.loopsDelete]: "entity", // loop id
	[CH.loopsState]: "entity", // loop id — its notes are on the engine that runs it
	[CH.searchSessions]: "entity", // {projectId} — a box searches the history on its own disk
	[CH.ptyListForTask]: "entity", // taskId
	[CH.ptyListRestorable]: "entity", // taskId
	// {taskId, terminalId}: routed by TASK, not terminal. The terminal being
	// restored is dead — it belongs to a previous run of the app, so it was
	// never learned by `learn()` and would fall back to the local engine,
	// looking for a box's session in the wrong db.
	[CH.ptyRestoreSession]: "entity",
	[CH.skillsList]: "entity", // terminalId — the skills the terminal's agent sees on its own machine
	[CH.ptyWrite]: "entity", // terminalId
	[CH.ptyResize]: "entity",
	[CH.ptyKill]: "entity",
	[CH.ptySnapshot]: "entity",
	[CH.ptyWatch]: "entity", // terminalId: asked of the box whose terminal it is
	[CH.ptyUnwatch]: "entity",

	// ---- fallback (local-only, box-addressed, handleFor, or client-native) ----
	[CH.projectsPick]: "fallback",
	[CH.projectsRegister]: "fallback",
	[CH.projectsClone]: "fallback",
	[CH.projectsIssues]: "fallback",
	[CH.projectsCreateIssue]: "fallback",
	[CH.projectsRemoteRepos]: "fallback",
	[CH.windowOpenProject]: "fallback",
	[CH.peersList]: "fallback",
	[CH.peersSendFromBox]: "fallback",
	[CH.loopsTemplates]: "fallback",
	[CH.skillsLink]: "fallback",
	[CH.skillsPick]: "fallback",
	[CH.systemHello]: "fallback",
	[CH.systemUpdate]: "fallback",
	[CH.pairingStatus]: "fallback",
	[CH.pairingInvite]: "fallback",
	[CH.pairingRedeem]: "fallback",
	[CH.pairingRevoke]: "fallback",
	[CH.pairingLock]: "fallback",
	[CH.linksList]: "fallback",
	[CH.linksSet]: "fallback",
	[CH.linksRemove]: "fallback",
	[CH.linksOffer]: "fallback",
	[CH.linksWithdraw]: "fallback",
	[CH.linksSecrets]: "fallback",
	[CH.macBrowserSelect]: "fallback",
	[CH.macBrowserCall]: "fallback",
	[CH.macSecretRead]: "fallback",
	[CH.secretsHold]: "fallback",
	[CH.secretsAnswer]: "fallback",
	[CH.sharedBrowserSelect]: "fallback",
	[CH.sharedBrowserGrant]: "fallback",
	[CH.sharedBrowserCall]: "fallback",
	[CH.sharedBrowserView]: "fallback",
	[CH.fsListDir]: "fallback",
	[CH.utilPickFiles]: "fallback",
	[CH.utilAttachImages]: "fallback",
	[CH.utilAttachClipboardImage]: "fallback",
	[CH.utilDeliverFiles]: "fallback",
	[CH.utilWriteImageBytes]: "fallback",
	[CH.utilOpenInEditor]: "fallback",
	[CH.utilOpenBrowser]: "fallback",
	[CH.settingsGet]: "fallback",
	[CH.settingsUpdate]: "fallback",
	[CH.dotfilesStatus]: "fallback",
	[CH.dotfilesPrepare]: "fallback",
	[CH.dotfilesApply]: "fallback",
	[CH.proxyStatus]: "fallback",
	[CH.proxyUpdate]: "fallback",
	[CH.proxyCheck]: "fallback",
	[CH.credentialsGet]: "fallback",
	[CH.credentialsUpdate]: "fallback",
	[CH.githubAccessStatus]: "fallback",
	[CH.githubAccessConnect]: "fallback",
	[CH.githubAccessCheck]: "fallback",
	[CH.accountsList]: "fallback",
	[CH.accountsAdd]: "fallback",
	[CH.accountsRelogin]: "fallback",
	[CH.accountsRename]: "fallback",
	[CH.accountsRemove]: "fallback",
	[CH.accountsSetDefault]: "fallback",
	[CH.accountsRefreshQuota]: "fallback",
	[CH.editorOpenUrl]: "fallback",
	[CH.browserViewUrl]: "fallback",
	[CH.ptyBoxShell]: "fallback",
};

const ROUTE_BY_METHOD = new Map<string, Route>(Object.entries(ROUTES));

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
		const route = ROUTE_BY_METHOD.get(method);
		if (route === "merge") {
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
		if (route === "entity") {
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
