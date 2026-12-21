// read_terminal: an agent reads what a shell tab of its own task shows, so the
// user never has to paste back the output of a command it proposed
// (propose_terminal).
//
// The text comes from the PTY daemon's snapshot, the serialized state of the
// headless xterm it keeps per terminal, drawn again here on a headless xterm of
// our own. Asking the daemon for text would be simpler, but the daemon outlives
// app updates and is only replaced once no terminal runs in it, so a new
// request would go unanswered for days on a busy machine; every daemon already
// serves snapshots.
import type { AteamDb } from "@ateam/db";
import { repo } from "@ateam/db";
import { Terminal } from "@xterm/headless";

export const READ_LINES_DEFAULT = 200;
export const READ_LINES_MAX = 2000;
/** The most text one answer carries; the newest is kept. */
export const READ_CHARS_MAX = 20_000;

// Wider than any real terminal: drawn narrower than it was serialized, a
// cursor-forward that skipped blank cells stops at the edge and the row comes
// out mangled. Wider is mostly harmless, since a row that wrapped is joined
// anyway. Two cases are not: where the serializer forces a wrap (a wrapped row
// ending in blank cells, or a background colour changing across the wrap), its
// dashes stay in the line and cells of the row above can be blanked; and in a
// line past 500 columns, a run of blank cells crossing this reader's own edge
// comes out shorter.
// shortcut: a fixed width; draw at the PTY's own size (the dispatcher's size
// arbiter knows it) if a mangled row is ever seen.
const COLS = 500;
// Taller than any real terminal: a full-screen program's screen has no
// scrollback, so rows past this would be lost off its top.
const ROWS = 200;

export interface TerminalText {
	/** Logical lines (wrapped rows joined), oldest first, trailing blanks dropped. */
	lines: string[];
	/** Older output was left out. */
	more: boolean;
	/** A full-screen program (an editor, a wizard) holds the screen. */
	fullScreen: boolean;
}

/** The last `maxLines` lines of text a serialized terminal snapshot shows. */
export async function snapshotText(snapshot: string, maxLines: number): Promise<TerminalText> {
	// Room for the screen itself plus the lines asked for; what scrolls past
	// that is dropped as it is drawn, which bounds the memory a read takes.
	const scrollback = maxLines + ROWS;
	const term = new Terminal({ cols: COLS, rows: ROWS, scrollback, allowProposedApi: true });
	try {
		await new Promise<void>((resolve) => term.write(snapshot, resolve));
		const buf = term.buffer.active;
		const lines: string[] = [];
		for (let y = 0; y < buf.length; y++) {
			const row = buf.getLine(y);
			if (!row) continue;
			// Trimmed of the cells nothing was written to (where a wide character
			// did not fit before a wrap); spaces a program wrote are kept.
			const text = row.translateToString(true);
			if (row.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
			else lines.push(text);
		}
		// The top row continues a line whose start scrolled off this reader's
		// buffer: mark that fragment rather than pass it off as a whole line, or
		// drop it and lose a line longer than the buffer (a minified file). A line
		// the daemon's own history already cut (5000 rows at the tab's width)
		// shows no sign of it in the snapshot, so it still reads as whole.
		const cut = buf.getLine(0)?.isWrapped === true;
		if (cut && lines[0]?.trim()) lines[0] = `…${lines[0]}`;
		const trimmed = lines.map((l) => l.trimEnd());
		while (trimmed.length > 0 && trimmed[trimmed.length - 1] === "") trimmed.pop();
		const full = buf.length >= scrollback + ROWS;
		return {
			lines: trimmed.slice(-maxLines),
			more: trimmed.length > maxLines || full || cut,
			fullScreen: buf.type === "alternate",
		};
	} finally {
		term.dispose();
	}
}

export interface ReadTerminalRequest {
	callerTerminalId: string;
	/** The model's arguments, not yet trusted. */
	terminalId?: unknown;
	lines?: unknown;
}

export interface ReadTerminalDeps {
	db: AteamDb;
	isLive: (terminalId: string) => boolean;
	snapshot: (terminalId: string) => Promise<{ data: string }>;
}

/** read_terminal: a live shell tab of the caller's own task, as text. */
export async function readTerminal(
	deps: ReadTerminalDeps,
	req: ReadTerminalRequest,
): Promise<{ ok: boolean; reason: string }> {
	const caller = repo.getSessionByTerminal(deps.db, req.callerTerminalId);
	if (!caller)
		return { ok: false, reason: "only an agent working in a task can read its terminals" };
	const terminalId = typeof req.terminalId === "string" ? req.terminalId.trim() : "";
	if (!terminalId) return { ok: false, reason: "give the terminalId of a shell tab in your task" };
	let maxLines = READ_LINES_DEFAULT;
	if (req.lines !== undefined) {
		if (
			typeof req.lines !== "number" ||
			!Number.isInteger(req.lines) ||
			req.lines < 1 ||
			req.lines > READ_LINES_MAX
		)
			return { ok: false, reason: `lines must be a whole number from 1 to ${READ_LINES_MAX}` };
		maxLines = req.lines;
	}
	const target = repo.getSessionByTerminal(deps.db, terminalId);
	if (
		!target ||
		target.taskId !== caller.taskId ||
		target.agentId !== "shell" ||
		!deps.isLive(terminalId)
	)
		return {
			ok: false,
			reason: `terminalId "${terminalId}" is not a live shell tab in your task; list_sessions shows its shell tabs (a shell that exited can no longer be read)`,
		};

	const { lines, more, fullScreen } = await snapshotText(
		(await deps.snapshot(terminalId)).data,
		maxLines,
	);
	let body = lines.join("\n");
	let clipped = false;
	if (body.length > READ_CHARS_MAX) {
		// The newest characters, the first line marked as cut: going back to a
		// whole line would drop a line longer than the cap (a minified file) and
		// leave only the prompt after it.
		let from = body.length - READ_CHARS_MAX + 1;
		// Never start on the second half of a character outside the BMP (an emoji).
		const unit = body.charCodeAt(from);
		if (unit >= 0xdc00 && unit <= 0xdfff) from++;
		body = `…${body.slice(from)}`;
		clipped = true;
	}
	const tab = target.label?.trim() ? `Shell tab "${target.label.trim()}"` : "Shell tab";
	const head = [
		lines.length === 0
			? // Also what a snapshot the daemon did not answer within its 4 s looks like.
				`${tab} (terminalId ${terminalId}) shows nothing yet, or could not be read just now: if a command ran there, read it again in a moment.`
			: `${tab} (terminalId ${terminalId}) as it reads now, oldest line first, below.`,
		fullScreen ? "A full-screen program holds this tab, so this is its screen." : "",
		clipped
			? `Older output is left out: an answer stops at ${READ_CHARS_MAX} characters.`
			: more
				? maxLines < READ_LINES_MAX
					? `Older output is left out; pass a larger lines, up to ${READ_LINES_MAX}, to read further back.`
					: "Older output is left out: this is as far back as one read goes."
				: "",
		"Ateam cannot tell whether a command has finished: a shell prompt on the last line usually means it has.",
	].filter(Boolean);
	return { ok: true, reason: lines.length === 0 ? head.join(" ") : `${head.join(" ")}\n\n${body}` };
}
