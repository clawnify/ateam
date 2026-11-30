import { type SessionDTO, type TaskDTO, tileSessions } from "@ateam/protocol";

type Tile = { task: TaskDTO; sessions: SessionDTO[] };
type Entry = {
	task: TaskDTO;
	loaded: boolean;
	tile?: Tile;
	// Exits seen since this read started. An old reply must not revive a terminal.
	exitsDuringRead?: Set<string>;
};

/** Follow the task DTOs delivered by the board. A pushed update replaces one DTO;
 * a fresh project list after reconnect replaces all of that project's DTOs.
 * The first listForTask read also registers terminal IDs with the host router.
 * A box can have identical task IDs and agent glyphs after its PTYs change. */
export function watchMcSessions(
	list: (taskId: string) => Promise<SessionDTO[]>,
	publish: (tiles: Tile[], loadedIds: string | null) => void,
) {
	const entries = new Map<string, Entry>();
	let ids: string | null = null;
	let awaitingFirstRead = 0;
	let frame: number | undefined;
	let disposed = false;

	const changed = () => {
		if (frame !== undefined || disposed) return;
		frame = requestAnimationFrame(() => {
			frame = undefined;
			const tiles: Tile[] = [];
			for (const { tile } of entries.values()) if (tile) tiles.push(tile);
			publish(tiles, awaitingFirstRead ? null : ids);
		});
	};

	const read = async (entry: Entry) => {
		if (entry.exitsDuringRead) return;
		const exits = new Set<string>();
		entry.exitsDuringRead = exits;
		const task = entry.task;
		let tileChanged = false;
		try {
			const sessions = await list(task.id);
			const shown = tileSessions(sessions.filter((s) => !exits.has(s.terminalId))).reverse();
			tileChanged = shown.length > 0 || !!entry.tile;
			entry.tile = shown.length ? { task, sessions: shown } : undefined;
		} catch {
			// Retain the last good sessions for this task; its next update retries.
		}
		entry.exitsDuringRead = undefined;
		if (entries.get(task.id) !== entry) return;
		const firstRead = !entry.loaded;
		if (firstRead) {
			entry.loaded = true;
			awaitingFirstRead--;
		}
		// Publish a batch of new tiles together so fixed layouts preserve rank.
		if (!awaitingFirstRead && (firstRead || tileChanged)) changed();
		// Coalesce updates for this task while its request was in flight. Its
		// final update always gets a read, even on a slow connection.
		if (task !== entry.task) void read(entry);
	};

	return {
		sync(tasks: TaskDTO[], taskIds: string) {
			const scopeChanged = taskIds !== ids;
			ids = taskIds;
			if (scopeChanged) {
				const keep = new Set(tasks.map((t) => t.id));
				for (const [id, entry] of entries) {
					if (keep.has(id)) continue;
					if (!entry.loaded) awaitingFirstRead--;
					entries.delete(id);
				}
			}
			for (const task of tasks) {
				let entry = entries.get(task.id);
				if (entry?.task === task) continue;
				if (entry) entry.task = task;
				else {
					entry = { task, loaded: false };
					entries.set(task.id, entry);
					awaitingFirstRead++;
				}
				void read(entry);
			}
			if (scopeChanged && !awaitingFirstRead) changed();
		},
		exit(terminalId: string) {
			for (const entry of entries.values()) {
				entry.exitsDuringRead?.add(terminalId);
				const tile = entry.tile;
				if (!tile?.sessions.some((s) => s.terminalId === terminalId)) continue;
				const sessions = tileSessions(tile.sessions.filter((s) => s.terminalId !== terminalId));
				entry.tile = sessions.length ? { task: tile.task, sessions } : undefined;
				changed();
			}
		},
		dispose() {
			disposed = true;
			entries.clear();
			if (frame !== undefined) cancelAnimationFrame(frame);
		},
	};
}
