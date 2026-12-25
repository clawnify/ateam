import type { AttachDelivery } from "@ateam/protocol";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { FileUp, ImageUp, Plus } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { checkGrammar } from "../grammar/check";
import { DraftTracker, retype } from "../grammar/draft";
import type { GrammarIssue } from "../grammar/filter";
import { onThemeChange, terminalTheme } from "../lib/theme";
import { osc52Text } from "../terminal-clipboard";
import { terminalScroll } from "../terminal-scroll";
import { GrammarFixes } from "./GrammarFixes";
import { Menu } from "./Menu";
import { SkillsBar } from "./SkillsBar";

/**
 * Backslash-escape a path so it survives being TYPED into a PTY. Drops and the
 * file picker type paths as keystrokes (not bracketed paste) so Claude Code's
 * "typed path → [Image #N]" detection fires — that wants shell-style escaping,
 * not quoting.
 */
const escapePath = (p: string) => p.replace(/([ '"\\!$&*()[\]{};<>?#~`|])/g, "\\$1");

/** Paths we hand to the host's image-attach delivery rather than typing as-is. */
const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|tiff?|heic|heif|avif|ico)$/i;

/**
 * Act on the host's attach decision: forward a bare Ctrl+V (a bitmap was staged
 * on the local clipboard), or TYPE the returned paths — box-side temp files when
 * the agent runs on a box — as escaped keystrokes so path detection fires.
 */
const writeDelivery = (terminalId: string, d: AttachDelivery) => {
	if (d.mode === "ctrlv") window.ateam.pty.write(terminalId, "\x16");
	else if (d.mode === "paths" && d.paths.length)
		window.ateam.pty.write(terminalId, `${d.paths.map(escapePath).join(" ")} `);
};

/**
 * Type files' escaped paths into the PTY, as paths the agent there can open: an
 * agent on a box gets copies sent to the box first, since a Mac path points at
 * nothing there. Resolves to why the files could not be sent, or null.
 */
async function typeFiles(terminalId: string, paths: string[]): Promise<string | null> {
	if (!paths.length) return null;
	const d = await window.ateam.utils.deliverFiles(terminalId, paths);
	if ("error" in d) return d.error;
	window.ateam.pty.write(terminalId, `${d.paths.map(escapePath).join(" ")} `);
	return null;
}

/**
 * One xterm.js view bound to a main-process PTY by terminalId. Replays the
 * ring-buffer snapshot on mount (so re-attaching shows recent scrollback),
 * streams live output, and forwards keystrokes + resize back to the PTY.
 * A slim toolbar underneath offers a `+` menu (e.g. attach files by path),
 * for an agent session its skills on the left, and on the right a grammar
 * check of the prompt being typed.
 */
export function TerminalView({
	terminalId,
	autoFocus = true,
	grammar = false,
	skills = false,
	skillButtons,
	onAddSkill,
	quotaSlot,
	showDone,
	onDone,
}: {
	terminalId: string;
	/** Grids opt out so a newly visible terminal cannot take keyboard input. */
	autoFocus?: boolean;
	/** Grammar-check the prompt as it's typed. For agent sessions, not a shell. */
	grammar?: boolean;
	/** Offer the agent's skills on the toolbar. For an agent session, not a shell. */
	skills?: boolean;
	/** Which skills get a button beside the menu (see SkillsBar); pinned by default. */
	skillButtons?: "pinned" | "sent";
	/** Link a new skill from the Skills menu. Only where the picked path means something (this Mac). */
	onAddSkill?: () => Promise<void>;
	/** Optional compact quota display placed left of grammar fixes and Done. */
	quotaSlot?: ReactNode;
	/** Show a "Done" action in the toolbar (e.g. task is in Review). */
	showDone?: boolean;
	/** Called when Done is clicked — the parent owns the status change. */
	onDone?: () => void;
}) {
	const ref = useRef<HTMLDivElement>(null);
	const termRef = useRef<Terminal | null>(null);
	const autoFocusRef = useRef(autoFocus);
	autoFocusRef.current = autoFocus;
	const [issues, setIssues] = useState<GrammarIssue[]>([]);
	// Why the last files dropped, pasted or picked could not reach the agent.
	const [fileNote, setFileNote] = useState<string | null>(null);
	// Prompts sent from this terminal, counted so the skills bar knows to recount.
	const [submits, setSubmits] = useState(0);
	const grammarRef = useRef(grammar);
	grammarRef.current = grammar;
	const skillsRef = useRef(skills);
	skillsRef.current = skills;
	const applyFixRef = useRef<(result: string) => void>(() => {});
	const insertSkillRef = useRef<(command: string) => void>(() => {});

	useEffect(() => {
		// The view is reused for another terminal: a note about the last one's files goes.
		setFileNote(null);
		const el = ref.current;
		if (!el) return;

		const term = new Terminal({
			fontSize: 12.5,
			fontFamily: 'ui-monospace, Menlo, "SF Mono", monospace',
			cursorBlink: true,
			theme: terminalTheme(),
			scrollback: 5000,
			// A TUI that captures the mouse (OpenCode turns on modes 1000-1006 at
			// startup; so does Claude Code's fullscreen renderer) gets every drag as mouse reports, so
			// xterm's own text selection is off. On macOS xterm offers no way around
			// that unless this flag is set: Option+drag then selects text while the
			// app keeps the mouse otherwise. Same convention as VS Code and iTerm2.
			macOptionClickForcesSelection: true,
			// Forcing selection also arms xterm's Option+click "move the cursor here"
			// (its default), which types a path of arrow keys towards the click.
			// Reproduced here: one Option+click on OpenCode's alt screen sent the
			// renderer into an unbounded loop in that path computation and killed
			// the window (out of memory). No agent wants those arrows anyway.
			altClickMovesCursor: false,
			// A link an agent prints (OSC 8) opens in the user's own browser, signed
			// in there: main turns this window.open into shell.openExternal. xterm's
			// default asks in a confirm() and opens a blank in-app window instead.
			linkHandler: { activate: (_e, uri) => window.open(uri, "_blank") },
		});
		const fit = new FitAddon();
		term.loadAddon(fit);
		term.open(el);
		const scroll = terminalScroll(term, el);
		let disposed = false;
		termRef.current = term;
		try {
			fit.fit();
		} catch {
			/* not laid out yet */
		}

		// A terminal never takes focus by itself from under an open dialog, or the
		// keys typed into the dialog (Esc included, which interrupts an agent) go
		// to the agent. A proposal's dialog opens by itself, so it can be up when
		// this terminal mounts (its session attaches a moment after the panel
		// opens) and when the window comes back (it opened while you were away).
		const mayTakeFocus = () =>
			el.clientWidth > 0 && el.clientHeight > 0 && !document.querySelector(".overlay");

		// A single terminal focuses on mount; a grid focuses only on a click or
		// an explicit jump, since background reordering can mount another tile.
		if (
			autoFocusRef.current &&
			mayTakeFocus() &&
			!document.activeElement?.classList.contains("xterm-helper-textarea")
		)
			term.focus();
		const focusTerm = () => term.focus();
		el.addEventListener("mousedown", focusTerm);

		// OSC 52: copies made by the program itself (see osc52Text). Without this,
		// selecting text in Claude Code on a box "copies" into the void. Writes
		// only; a clipboard read request is swallowed unanswered.
		term.parser.registerOscHandler(52, (data) => {
			const text = osc52Text(data);
			if (text !== null) navigator.clipboard.writeText(text).catch(() => {});
			return true;
		});

		// Type dropped files' backslash-escaped paths straight to the PTY, exactly
		// like a real terminal (iTerm/Terminal.app) does on a file drop.
		//
		// This is deliberately NOT term.paste(): a paste arrives wrapped in
		// bracketed-paste markers, which Claude Code treats as a literal text block
		// and does NOT scan for a droppable file path — so the image never attaches
		// and you're left with a literal path. Typed keystrokes are what trigger its
		// "path → [Image #N]" detection.
		const typeFilePaths = async (files: File[]) => {
			const paths = files.map((f) => window.ateam.utils.pathForFile(f)).filter(Boolean);
			if (!paths.length) return;
			setFileNote(await typeFiles(terminalId, paths).catch((e) => String(e?.message ?? e)));
			term.focus();
		};
		const showDelivery = (d: AttachDelivery) => {
			setFileNote(d.mode === "error" ? d.error : null);
			writeDelivery(terminalId, d);
			term.focus();
		};

		// Bring copied/dropped file(s) into the terminal. Image files (one or many)
		// go through the host's attach delivery, which knows where the agent runs:
		// a single local image is staged as a real bitmap + Ctrl+V (a bare Ctrl+V
		// grabs a Finder file's generic icon), several local images come back as
		// paths to type, and for an agent on a box the bytes are shipped over and
		// the box-side temp paths come back instead — a typed Mac path would point
		// at a file the box doesn't have. Non-images (or a mixed drop) type their
		// paths like a real terminal, after a copy to the box when the agent is on one.
		const attachFiles = (files: File[]) => {
			const paths = files.map((f) => window.ateam.utils.pathForFile(f)).filter(Boolean);
			if (paths.length && paths.every((p) => IMAGE_RE.test(p))) {
				void window.ateam.utils.attachImages(terminalId, paths).then((d) => {
					// None: on this Mac, an image that would not decode. Type its path.
					if (d.mode === "none") void typeFilePaths(files);
					else showDelivery(d);
				});
				return;
			}
			void typeFilePaths(files);
		};

		// Pasting an image. The menu's Paste role fires a DOM `paste` event with a
		// populated clipboardData (the renderer never sees ⌘V's keydown — the menu
		// owns that accelerator), intercepted here in capture phase before xterm's
		// own textarea handler. We classify straight off the event — no IPC.
		//
		// Plain text pastes normally. A non-text payload splits two ways:
		//   - a copied file (Finder) has a real path → attachFiles (a single image
		//     is staged as a bitmap + Ctrl+V; other files type their path).
		//   - a raw bitmap (screenshot) has no path → the host decides: a local
		//     agent gets a bare Ctrl+V and reads the bitmap off the clipboard
		//     itself, like a raw terminal; an agent on a box (no shared clipboard)
		//     gets the bitmap shipped over as a box-side temp file to type.
		const onPaste = (e: ClipboardEvent) => {
			const dt = e.clipboardData;
			if (!dt || dt.getData("text/plain")) return; // text → xterm
			if (dt.files.length === 0) return; // nothing image/file-like
			e.preventDefault();
			e.stopPropagation();
			const files = Array.from(dt.files);
			if (files.every((f) => window.ateam.utils.pathForFile(f))) {
				attachFiles(files); // copied file(s) on disk
			} else {
				void window.ateam.utils.attachClipboardImage(terminalId).then(showDelivery);
			}
		};
		el.addEventListener("paste", onPaste, true);

		// Dropping files behaves like pasting copied files.
		const onDragOver = (e: DragEvent) => e.preventDefault();
		const onDrop = (e: DragEvent) => {
			e.preventDefault();
			attachFiles(Array.from(e.dataTransfer?.files ?? []));
		};
		el.addEventListener("dragover", onDragOver);
		el.addEventListener("drop", onDrop);

		// Forward app-level focus to the terminal: macOS app switches don't
		// change DOM focus, so without this an agent that asked for focus
		// reporting (mode 1004) never hears you came back — Claude Code uses
		// that to re-check the clipboard for its "Image in clipboard" hint.
		// xterm only emits CSI I/O if the app enabled 1004, so this is inert
		// for everything else. Guarded so only the focused tile re-focuses
		// (Mission Control mounts many terminals).
		let hadFocus = false;
		const onWinBlur = () => {
			hadFocus = document.activeElement === term.textarea;
			if (hadFocus) term.textarea?.blur();
		};
		const onWinFocus = () => {
			if (hadFocus && mayTakeFocus()) term.focus();
		};
		window.addEventListener("blur", onWinBlur);
		window.addEventListener("focus", onWinFocus);

		// The task panel asks us to take focus after layout toggles, so Enter
		// reaches the agent instead of re-triggering the clicked button.
		const onFocusRequest = (event: Event) => {
			if ((event as CustomEvent<string | null>).detail === terminalId && mayTakeFocus())
				term.focus();
		};
		window.addEventListener("ateam:focus-terminal", onFocusRequest);

		// Reattach ordering matters: the snapshot is a point-in-time serialize of
		// the whole screen + modes, while live chunks keep streaming. If we wrote
		// live bytes straight away and the snapshot afterward, the two interleave —
		// recent bytes get applied twice and out of order, and a snapshot write can
		// land in the middle of a half-parsed live escape sequence (that's how a
		// CSI like `\x1b[21;57H` loses its prefix and leaks as literal `21;57H`).
		//
		// So we buffer live chunks until the snapshot is applied, then replay only
		// the ones the snapshot doesn't already include (seq > the snapshot's cut),
		// and finally switch to writing live directly. JS is single-threaded, so no
		// chunk can slip in between the flush and flipping `ready`.
		let ready = false;
		let pending: { data: string; seq: number }[] = [];
		const writeOutput = (data: string) => {
			const following = scroll.following;
			term.write(data);
			if (following) scroll.bottom();
		};
		const offData = window.ateam.pty.onData((e) => {
			if (e.terminalId !== terminalId) return;
			if (ready) writeOutput(e.data);
			else pending.push({ data: e.data, seq: e.seq });
		});

		void window.ateam.pty.snapshot(terminalId).then(({ data, seq }) => {
			if (disposed) return;
			if (data) term.write(data);
			for (const c of pending) if (c.seq > seq) term.write(c.data);
			pending = [];
			ready = true;
			scroll.bottom();
		});

		// Grammar: follow the draft from our own keystrokes (see DraftTracker) and
		// lint it once typing pauses. A submit, or a draft we lost track of, clears
		// the count straight away rather than leaving stale issues up.
		const draft = new DraftTracker();
		let lintTimer = 0;
		let lintSeq = 0;
		let checked = ""; // the draft the shown issues were found in
		let fixing = false; // a suggestion is being typed in (see applyFixRef)
		let injecting = false; // the onData now firing is the fix's own keystroke
		let heldKeys: string[] = []; // what you typed meanwhile, sent once it's done
		const forward = (d: string) => {
			window.ateam.pty.write(terminalId, d);
			// The draft is followed for the grammar check and for putting a skill
			// in front of it; only the grammar check lints it.
			if (!grammarRef.current && !skillsRef.current) return;
			const before = draft.draft;
			draft.feed(d);
			// A non-empty draft emptied by Enter went to the agent (a trailing `\`
			// + Enter is a newline in Claude Code, and leaves the draft non-empty).
			if (before && d.includes("\r") && draft.draft === "") setSubmits((n) => n + 1);
			if (!grammarRef.current) return;
			clearTimeout(lintTimer);
			const text = draft.draft;
			const seq = ++lintSeq;
			if (!text || !/\p{L}{2}/u.test(text)) {
				setIssues((cur) => (cur.length ? [] : cur));
				return;
			}
			lintTimer = window.setTimeout(() => {
				void checkGrammar(text).then((found) => {
					if (seq !== lintSeq || disposed) return;
					checked = text;
					setIssues(found);
				});
			}, 500);
		};
		const disposeInput = term.onData((d) => {
			if (fixing && !injecting) heldKeys.push(d);
			else forward(d);
		});

		// Apply a suggestion by editing the agent's input the way you would:
		// backspace to where the fix starts, then retype the rest. Both go through
		// term.input/paste, so onData above forwards them and keeps the tracker in
		// step. Only while the draft is still the one the issues were found in, so
		// a stale suggestion can never land on text that has moved. Keys you press
		// while it runs are held and sent after, or they'd land mid-fix.
		const inject = (d: string, paste = false) => {
			injecting = true; // onData fires synchronously inside input/paste
			if (paste) term.paste(d);
			else term.input(d);
			injecting = false;
		};
		// Press `keys`, then type `tail`.
		const edit = async (keys: string[], tail: string) => {
			fixing = true;
			setIssues([]);
			for (const key of keys) {
				if (disposed) break;
				inject(key);
				// One key per write, paced like key repeat: an agent that reads a
				// burst of keys as one chunk may take it as text, not keys.
				await new Promise((r) => setTimeout(r, 12));
			}
			if (!disposed && tail) inject(tail, tail.includes("\n"));
			fixing = false;
			for (const d of heldKeys) forward(d);
			heldKeys = [];
			term.focus();
		};
		// Turn the draft `from` into `to` in the agent's input. False when it
		// can't be done safely, before anything is typed.
		const rewrite = async (from: string, to: string): Promise<boolean> => {
			const { backspaces, tail } = retype(from, to);
			// Without bracketed paste a newline would reach the agent as Enter.
			if (tail.includes("\n") && !term.modes.bracketedPasteMode) return false;
			await edit(Array(backspaces).fill("\x7f"), tail);
			return true;
		};
		applyFixRef.current = (result) => {
			const from = draft.draft;
			if (fixing || from === null || from !== checked) return;
			void rewrite(from, result);
		};
		// Put a skill's command in front of whatever is being typed, so the draft
		// becomes its arguments: "fix the login test" → "/research-topic fix the
		// login test". Every agent wants the command first (Codex accepts `$name`
		// anywhere, but first works there too) and, with nothing after it, a
		// trailing space: an open `/` or `$` menu would take the user's Enter.
		// Never presses Enter itself.
		insertSkillRef.current = (command) => {
			if (fixing) return;
			const from = draft.draft;
			if (from === null) {
				// Lost track of the draft (arrows, history, Tab, Esc, a deletion we
				// can't follow): put the command at the start of the caret's line.
				// Ctrl+A is "start of line" in Claude Code, Codex and OpenCode alike,
				// so an empty or one-line draft comes out as above. In a longer one
				// the command lands mid-text: Codex runs `$name` anywhere, and the
				// others' model still reads `/name` there.
				void edit(["\x01"], `${command} `);
				return;
			}
			const rest = from.trimStart();
			void rewrite(from, rest ? `${command} ${rest}` : `${command} `).then((ok) => {
				if (!ok) term.focus();
			});
		};

		// Resize handling. Layout toggles fire several ResizeObserver callbacks
		// in quick succession (sometimes while the element is mid-layout at zero
		// size); each PTY resize SIGWINCHes the TUI agent, and a storm of them —
		// or one bogus zero-size fit — can leave it painted blank until the next
		// resize. So: coalesce to one fit per frame, never fit a hidden element,
		// and only notify the PTY when the grid actually changed.
		//
		// One more wrinkle: while the element is hidden (changes view open, etc.)
		// output still streams in via term.write(), but the DOM renderer can't
		// paint those rows correctly with zero layout. When we're revealed again
		// at the *same* window size, fit() is a no-op and the cols/rows guard
		// below would early-return without ever repainting — leaving the rows
		// written while hidden missing until an actual resize. So on the
		// hidden→visible transition we force a full refresh.
		let raf = 0;
		let lastCols = 0;
		let lastRows = 0;
		let lastW = 0;
		let lastH = 0;
		let wasHidden = false;
		const syncSize = () => {
			cancelAnimationFrame(raf);
			raf = requestAnimationFrame(() => {
				const w = el.clientWidth;
				const h = el.clientHeight;
				if (w === 0 || h === 0) {
					wasHidden = true;
					return;
				}
				const following = scroll.following;
				try {
					fit.fit();
				} catch {
					return; /* not laid out yet */
				}
				const justRevealed = wasHidden;
				wasHidden = false;
				const gridChanged = term.cols !== lastCols || term.rows !== lastRows;
				const boxChanged = w !== lastW || h !== lastH;
				lastW = w;
				lastH = h;
				if (gridChanged) {
					lastCols = term.cols;
					lastRows = term.rows;
					window.ateam.pty.resize(terminalId, term.cols, term.rows);
				}
				// Repaint whenever the box changed, not just when the grid did: fit()
				// is a no-op on a sub-row resize (or a width change within the same
				// cols), but the DOM renderer can still be left with stale geometry —
				// which makes the visible height look wrong and mouse selection miss
				// until a remount. A forced refresh keeps it in sync without one.
				if (gridChanged || boxChanged || justRevealed) {
					term.refresh(0, term.rows - 1);
				}
				if ((gridChanged && following) || justRevealed) scroll.bottom(justRevealed);
			});
		};
		const ro = new ResizeObserver(syncSize);
		ro.observe(el);
		// A ResizeObserver on the absolutely-positioned host can miss a window
		// resize (its box tracks the containing block, and a reflow that ends at the
		// same size never fires), so also re-fit on the window's own resize.
		const onWinResize = () => syncSize();
		window.addEventListener("resize", onWinResize);
		syncSize();
		// xterm paints on a canvas, so a theme change has to be handed to it.
		const offTheme = onThemeChange(() => {
			term.options.theme = terminalTheme();
		});

		return () => {
			disposed = true;
			clearTimeout(lintTimer);
			scroll.dispose();
			cancelAnimationFrame(raf);
			el.removeEventListener("mousedown", focusTerm);
			el.removeEventListener("dragover", onDragOver);
			el.removeEventListener("drop", onDrop);
			el.removeEventListener("paste", onPaste, true);
			window.removeEventListener("blur", onWinBlur);
			window.removeEventListener("focus", onWinFocus);
			window.removeEventListener("ateam:focus-terminal", onFocusRequest);
			window.removeEventListener("resize", onWinResize);
			offTheme();
			offData();
			disposeInput.dispose();
			ro.disconnect();
			termRef.current = null;
			term.dispose();
		};
	}, [terminalId]);

	// "+ → Files…": native picker, then type the paths into the PTY — same
	// effect as dragging the files onto the terminal.
	const addFiles = async () => {
		const paths = await window.ateam.utils.pickFiles();
		if (paths.length)
			setFileNote(await typeFiles(terminalId, paths).catch((e) => String(e?.message ?? e)));
		termRef.current?.focus();
	};

	// "+ → Attach images": main opens a multi-select picker and delivers the
	// chosen images to wherever this terminal's agent runs — one local image is
	// staged as a bitmap for our Ctrl+V, several (or any on a box) come back as
	// paths to type. Each click re-opens the picker, so you can keep adding more.
	const attachImages = async () => {
		const d = await window.ateam.utils.attachImages(terminalId, null);
		setFileNote(d.mode === "error" ? d.error : null);
		writeDelivery(terminalId, d);
		termRef.current?.focus();
	};

	return (
		<div className="term-shell" data-terminal-id={terminalId}>
			{/* .term-area is the flex-sized box; .term is absolutely positioned to
			    fill it, so the xterm canvas can never prop the layout open — the
			    available space drives the terminal size, not the other way round. */}
			<div className="term-area">
				<div className="term" ref={ref} />
			</div>
			<div className="term-toolbar">
				<Menu
					icon={Plus}
					label="Add to terminal"
					items={[
						{ label: "Attach images", icon: ImageUp, onClick: attachImages },
						{ label: "Files…", icon: FileUp, onClick: addFiles },
					]}
				/>
				{skills && (
					<SkillsBar
						terminalId={terminalId}
						submits={submits}
						buttons={skillButtons}
						onInsert={(command) => insertSkillRef.current(command)}
						onAddSkill={onAddSkill}
					/>
				)}
				{fileNote && (
					<button
						type="button"
						className="term-file-note"
						title={fileNote}
						onClick={() => setFileNote(null)}
					>
						{fileNote}
					</button>
				)}
				<div className="term-toolbar-end">
					{quotaSlot}
					{grammar && <GrammarFixes issues={issues} onApply={(r) => applyFixRef.current(r)} />}
					{showDone && (
						<button type="button" className="term-done primary" onClick={onDone}>
							Done
						</button>
					)}
				</div>
			</div>
		</div>
	);
}
