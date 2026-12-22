import type { CreateLoopInput, LoopDTO } from "@ateam/protocol";

/** Electron's wrapper around a main-process error, cut so the reason reads mid-sentence. */
const IPC_PREFIX = /^Error invoking remote method '[^']+': (Error: )?/;

/** The loop calls a move makes, routed by the aggregate to each loop's engine. */
export interface LoopMoveApi {
	create(input: CreateLoopInput): Promise<LoopDTO[]>;
	remove(id: string, opts?: { archiveTask?: boolean }): Promise<LoopDTO[]>;
	state(id: string): Promise<string | null>;
}

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(IPC_PREFIX, "");

/**
 * The line a move adds at the end of the loop's notes. Each run is a fresh
 * agent, so the notes are the only way the first run on the new machine learns
 * it moved, and that the earlier runs' branch and worktree are not in its own.
 */
export function movedLine(labels: { from: string; to: string }, at: Date): string {
	const when = `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
	return `Moved from ${labels.from} to ${labels.to} on ${when}. Earlier runs' task, branch and worktree stayed on ${labels.from}; this run starts a new branch here.`;
}

/**
 * Move a loop to another environment. A loop is a row on the engine that runs
 * it, so there is nothing to re-point: the copy is created on the target, then
 * the original is deleted. Create comes first so a failure loses nothing. If
 * the original can't be deleted (its box asleep or out of reach), the new copy
 * is deleted again, because both would otherwise run on schedule.
 *
 * With `notes`, the loop's notes (its `.ateam/loop-state.md`) go along: read
 * from the old engine first, so one out of reach stops the move before anything
 * changes, and handed to the copy as `movedNotes`, which its first run writes
 * into its new task. They end with a line saying when the loop moved and from
 * where (movedLine), so that run knows the work before it is on another
 * machine. The task itself stays on the old engine with its worktree,
 * archived by the delete (an engine older than v43 ignores that and leaves it).
 *
 * `updatedAt` is when the loop was last updated (loopUpdatedAt, 0 for never). The
 * copy keeps it as `movedUpdatedAt`, so a move doesn't send it to the bottom of
 * the list as a loop that never ran.
 */
export async function moveLoop(
	api: LoopMoveApi,
	from: LoopDTO,
	to: CreateLoopInput & { projectId: string },
	labels: { from: string; to: string },
	opts: { notes: boolean; updatedAt: number; now?: Date },
): Promise<void> {
	let notes: string | null = null;
	if (opts.notes) {
		let kept: string | null;
		try {
			kept = await api.state(from.id);
		} catch (e) {
			throw new Error(
				`Couldn't read the loop's notes on ${labels.from}, so nothing moved: ${reason(e)}`,
			);
		}
		const line = movedLine(labels, opts.now ?? new Date());
		notes = kept?.trim() ? `${kept.trimEnd()}\n\n${line}\n` : `${line}\n`;
	}
	const created = await api.create({
		...to,
		config: {
			...to.config,
			...(notes === null ? {} : { movedNotes: notes }),
			...(opts.updatedAt > 0 ? { movedUpdatedAt: opts.updatedAt } : {}),
		},
	});
	try {
		await api.remove(from.id, { archiveTask: true });
	} catch (e) {
		const why = reason(e);
		// create returns the target engine's whole list. The new copy is the one
		// there that has this name and has never run. Undo only when exactly one
		// loop matches, so a never-run loop of the same name is never deleted.
		const fresh = created.filter(
			(l) =>
				l.projectId === to.projectId &&
				l.title === to.name &&
				l.runs === 0 &&
				l.lastRunAt === null &&
				l.taskId === null,
		);
		const copy = fresh.length === 1 ? fresh[0] : undefined;
		const undone =
			copy !== undefined &&
			(await api.remove(copy.id).then(
				() => true,
				() => false,
			));
		if (undone) {
			throw new Error(`Couldn't take the loop off ${labels.from}, so it stays there: ${why}`);
		}
		throw new Error(
			`The loop is now on ${labels.to} too, but couldn't be taken off ${labels.from}: ${why}. Delete one of the two, or both will run.`,
		);
	}
}
