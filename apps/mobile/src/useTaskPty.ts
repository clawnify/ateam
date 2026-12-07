// Attach a terminal view to a PTY on the box. Shared by the full terminal screen,
// Mission Control's tiles and the box terminal: find or start the PTY, then paint
// the snapshot and stream every later chunk
// in sequence order, buffering what arrives before the view has reported a size.
import type { AteamApi, PtyDataEvent, TaskDTO } from "@ateam/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { resolveTaskPty, resolveTaskShell } from "./resolve-task-pty";

export type PtyStatus = "connecting" | "live" | "error" | "none";

export interface TaskPty {
	/** Active PTY id accepting input, or null while disconnected or switching sessions. */
	terminalId: string | null;
	/** True once a terminal has opened, so SwiftTermView stays mounted behind blur/switch. */
	mounted: boolean;
	status: PtyStatus;
	/** Progress or error text for the status line. */
	detail: string;
	/** Latest size the view reported; the terminal screen uses it to nudge repaints. */
	lastSize: React.MutableRefObject<{ cols: number; rows: number }>;
	/** The view's first size report is the "ready" signal that triggers the snapshot. */
	onSizeChange: (cols: number, rows: number) => void;
	write: (data: string) => void;
}

/** Find or start a task's terminal: its agent's conversation, or with `shell` the
 *  worktree's shell. Stable while its inputs are, so it can drive usePty. */
export function useTaskOpen(
	api: AteamApi | null,
	task: Pick<TaskDTO, "id" | "agentId">,
	spawnIfNone: boolean,
	shell = false,
) {
	const { id: taskId, agentId } = task;
	return useCallback(
		(cancelled: () => boolean) => {
			if (!api) return Promise.resolve(null);
			return shell
				? resolveTaskShell(api, taskId, cancelled)
				: resolveTaskPty(api, { id: taskId, agentId }, spawnIfNone, cancelled);
		},
		[api, taskId, agentId, spawnIfNone, shell],
	);
}

export function useTaskPty({
	api,
	task,
	feed,
	spawnIfNone,
	resizePty,
}: {
	api: AteamApi;
	task: TaskDTO;
	/** Push raw PTY bytes into the terminal view. */
	feed: (data: string) => void;
	/** Allow a shell for tasks without an agent. Tiles pass false. */
	spawnIfNone: boolean;
	/** Whether size reports resize the PTY on the box. */
	resizePty: boolean;
}): TaskPty {
	return usePty({ api, open: useTaskOpen(api, task, spawnIfNone), feed, resizePty });
}

export function usePty({
	api,
	open,
	feed,
	resizePty,
}: {
	/** Null while the box is disconnected/reconnecting: keep the last terminal frame mounted. */
	api: AteamApi | null;
	/** Find or start the PTY to show; null when there is none. A new function
	 *  re-attaches, so keep it stable. */
	open: (cancelled: () => boolean) => Promise<string | null>;
	/** Push raw PTY bytes into the terminal view. */
	feed: (data: string) => void;
	/** Whether size reports resize the PTY on the box. */
	resizePty: boolean;
}): TaskPty {
	const [terminalId, setTerminalId] = useState<string | null>(null);
	const [mounted, setMounted] = useState(false);
	const [status, setStatus] = useState<PtyStatus>("connecting");
	const [detail, setDetail] = useState("resolving session…");

	const buffered = useRef<PtyDataEvent[]>([]);
	const applied = useRef(false);
	const hadPainted = useRef(false);
	const lastSeq = useRef(-1);
	const snapped = useRef(false);
	const lastSize = useRef({ cols: 0, rows: 0 });
	const generation = useRef(0);
	const writeQueue = useRef<string[]>([]);
	const writeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const lastBackspaceAt = useRef(0);

	const applySnapshot = useCallback(
		async (activeApi: AteamApi, id: string, cols: number, rows: number, current: number) => {
			if (resizePty) activeApi.pty.resize(id, cols, rows);
			if (snapped.current) return;
			snapped.current = true;
			try {
				const snap = await activeApi.pty.snapshot(id);
				if (current !== generation.current) return;
				// Reattaching into an already-painted view (reconnect or agent/shell switch):
				// reset the emulator first so SerializeAddon's snapshot repaints cleanly.
				if (hadPainted.current) feed("\x1bc");
				if (snap.data) feed(snap.data);
				hadPainted.current = true;
				lastSeq.current = snap.seq;
				for (const c of buffered.current) {
					if (c.seq > lastSeq.current) {
						lastSeq.current = c.seq;
						feed(c.data);
					}
				}
			} catch (err) {
				if (current === generation.current) {
					setStatus("error");
					setDetail(err instanceof Error ? err.message : String(err));
				}
			} finally {
				if (current === generation.current) {
					buffered.current = [];
					applied.current = true;
				}
			}
		},
		[feed, resizePty],
	);

	useEffect(() => {
		generation.current++;
		const current = generation.current;
		let cancelled = false;
		buffered.current = [];
		applied.current = false;
		lastSeq.current = -1;
		snapped.current = false;
		// Always clear the active I/O target while disconnected or switching sessions so
		// input/resize can never go to a previous session; `mounted` keeps the last frame painted.
		setTerminalId(null);
		if (!api) {
			setStatus("connecting");
			setDetail("reconnecting to box…");
			return;
		}
		setStatus("connecting");
		setDetail("resolving session…");
		let offData = () => {};
		let offExit = () => {};
		// Restoring also probes the CLI and may scan conversation history.
		const withTimeout = <T>(p: Promise<T>): Promise<T> =>
			new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("Session connection timed out")), 60_000);
				p.then(
					(value) => {
						clearTimeout(timer);
						resolve(value);
					},
					(error) => {
						clearTimeout(timer);
						reject(error);
					},
				);
			});

		(async () => {
			try {
				const id = await withTimeout(open(() => cancelled));
				if (cancelled) return;
				if (!id) {
					setTerminalId(null);
					setMounted(false);
					setStatus("none");
					setDetail("no saved session");
					return;
				}
				setDetail("attached to session");
				offData = api.pty.onData((e) => {
					if (e.terminalId !== id) return;
					if (!applied.current) {
						buffered.current.push(e);
						return;
					}
					if (e.seq > lastSeq.current) {
						lastSeq.current = e.seq;
						feed(e.data);
					}
				});
				offExit = api.pty.onExit((e) => {
					if (e.terminalId === id) setDetail(`session exited (code ${e.exitCode})`);
				});
				setMounted(true);
				setTerminalId(id);
				setStatus("live");
				// If the view is already mounted & sized (reconnecting after a drop or toggling
				// agent/shell), SwiftTerm won't emit a fresh onSizeChange — fetch snapshot now.
				const { cols, rows } = lastSize.current;
				if (cols > 0 && rows > 0) {
					void applySnapshot(api, id, cols, rows, current);
				}
			} catch (err) {
				if (cancelled) return;
				cancelled = true;
				setStatus("error");
				setDetail(err instanceof Error ? err.message : String(err));
			}
		})();
		return () => {
			cancelled = true;
			generation.current++;
			offData();
			offExit();
		};
	}, [api, open, feed, applySnapshot]);

	const onSizeChange = useCallback(
		async (cols: number, rows: number) => {
			lastSize.current = { cols, rows };
			const current = generation.current;
			const id = terminalId;
			if (!api || !id) return;
			await applySnapshot(api, id, cols, rows, current);
		},
		[api, terminalId, applySnapshot],
	);

	// biome-ignore lint/correctness/useExhaustiveDependencies: flush queued writes whenever the bound api or terminalId changes.
	useEffect(() => {
		// Discard any queued keystrokes from a previous PTY session (e.g. agent <-> shell switch).
		writeQueue.current = [];
		if (writeTimer.current) {
			clearTimeout(writeTimer.current);
			writeTimer.current = null;
		}
		lastBackspaceAt.current = 0;
		return () => {
			writeQueue.current = [];
			if (writeTimer.current) {
				clearTimeout(writeTimer.current);
				writeTimer.current = null;
			}
			lastBackspaceAt.current = 0;
		};
	}, [api, terminalId]);

	const drainWriteQueue = useCallback(() => {
		if (!api || !terminalId) {
			writeQueue.current = [];
			writeTimer.current = null;
			return;
		}
		while (writeQueue.current.length > 0) {
			const now = Date.now();
			const elapsed = now - lastBackspaceAt.current;
			if (lastBackspaceAt.current > 0 && elapsed < 12) {
				if (!writeTimer.current) {
					writeTimer.current = setTimeout(() => {
						writeTimer.current = null;
						drainWriteQueue();
					}, 12 - elapsed);
				}
				return;
			}
			const chunk = writeQueue.current.shift();
			if (chunk === undefined) return;
			api.pty.write(terminalId, chunk);
			const isBs = chunk === "\x7f" || chunk === "\b" || chunk.startsWith("\x1b[127");
			lastBackspaceAt.current = isBs ? Date.now() : 0;
		}
	}, [api, terminalId]);

	// Ordered FIFO write path shared by keyboard input, KeyBar, and attachments.
	// Paces consecutive backspaces by 12ms (matching desktop Terminal.tsx) so TUIs
	// like Ink never misread an autocorrect burst as text; normal keystrokes flush immediately.
	const write = useCallback(
		(data: string) => {
			if (!api || !terminalId) return;
			writeQueue.current.push(data);
			if (!writeTimer.current) drainWriteQueue();
		},
		[api, terminalId, drainWriteQueue],
	);

	return { terminalId, mounted, status, detail, lastSize, onSizeChange, write };
}
