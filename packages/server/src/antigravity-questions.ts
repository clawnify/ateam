/**
 * Antigravity's own question tool, `ask_question`, answerable from any Ateam
 * client like Claude Code's AskUserQuestion (permissions.ts).
 *
 * The two CLIs differ in one way that decides everything here. Claude shows its
 * dialog while the hook runs, so Ateam holds the hook until someone answers.
 * Antigravity draws its dialog only once the PreToolUse hook has returned:
 * holding it would leave the terminal on "Working..." with nothing to answer.
 * So the hook reports the question and returns, and an answer given in Ateam is
 * typed into the dialog that is then on screen. What the model reads does not
 * depend on those keys: the PostToolUse hook, which runs as the dialog closes,
 * replaces the tool's result with the answer as it was given in Ateam.
 *
 * All verified on agy 1.6.5 in a real terminal against a stand-in model.
 */
import { type AskedQuestion, cardLabel } from "./permissions";
import { snapshotText } from "./terminal-read";

/** The call's input in the shape Claude documents, which the cards are drawn from. */
export function claudeShape(input: Record<string, unknown>): Record<string, unknown> {
	const raw = input.questions;
	if (!Array.isArray(raw)) return {};
	return {
		questions: raw.map((q: Record<string, unknown> | null) => ({
			question: q?.question,
			options: Array.isArray(q?.options) ? q.options.map((label: unknown) => ({ label })) : null,
			multiSelect: q?.is_multi_select === true,
		})),
	};
}

/** One question's answer: the options picked, by position, or what the user typed. */
export type DialogAnswer = { picked: number[] } | { typed: string };

/** A card's answer as the dialog takes it: a card shows the options' labels. */
export function dialogAnswer(q: AskedQuestion, given: string | string[]): DialogAnswer {
	const at = (label: string) => q.options.findIndex((o) => cardLabel(o.label) === label);
	if (Array.isArray(given)) return { picked: given.map(at).filter((n) => n >= 0) };
	return at(given) >= 0 ? { picked: [at(given)] } : { typed: given };
}

/** The tool's result as Antigravity itself words it: one "A<n>: ..." line per question. */
export function resultText(questions: AskedQuestion[], answers: DialogAnswer[]): string {
	return answers
		.map((a, i) => {
			const labels = "picked" in a ? a.picked.map((n) => questions[i]?.options[n]?.label) : [];
			return `A${i + 1}: ${"typed" in a ? a.typed : labels.join(", ") || "None"}`;
		})
		.join("\n");
}

const ESC = "\x1b";
const LEFT = `${ESC}[D`;

/**
 * The keys that put `answers` into the dialog. Each entry is its own write: an
 * Esc directly followed by another key reads as Alt plus that key.
 *
 * A digit picks a single choice and moves on, or ticks a box in a checklist,
 * which Enter then submits. The entry after the last option opens the text
 * field. A choice no digit reaches is skipped with Esc instead, since the hook
 * hands the model the real answer either way.
 */
export function dialogKeys(questions: AskedQuestion[], answers: DialogAnswer[]): string[] {
	// Back to the first question, wherever the user left it; no effect when there.
	const writes = [LEFT.repeat(questions.length - 1)];
	const type = (keys: string) => {
		if (writes.at(-1) === ESC) writes.push(keys);
		else writes[writes.length - 1] += keys;
	};
	questions.forEach((q, i) => {
		const a = answers[i] as DialogAnswer;
		const digits = "typed" in a ? [q.options.length + 1] : a.picked.map((n) => n + 1);
		if (digits.some((d) => d > 9)) writes.push(ESC);
		else if ("typed" in a) {
			// The field is one line, and a control character would be a key.
			// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
			type(`${digits[0]}${a.typed.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")}\r`);
		} else type(digits.join("") + (q.multiSelect ? "\r" : ""));
	});
	return writes.filter(Boolean);
}

/** Does the dialog have the keyboard, and is its text field open? Null when it
 *  isn't there, or something else may be taking the keys. */
export function dialogOnScreen(lines: string[]): { typing: boolean } | null {
	// Agent View (Alt+[) draws beside the dialog and takes the keys, where `1`
	// approves another conversation's command and `s` stops one. Its heading
	// stays up in every layout, whichever side has the keyboard.
	if (lines.some((l) => /^\s*◆ Agent View\b/.test(l))) return null;
	// The dialog is the last thing drawn: its heading, then its key hints.
	const at = lines.findLastIndex((l) => /^\s*Question \d+\/\d+:/.test(l));
	if (at < 0) return null;
	// The last hint decides: the question's own words come before it.
	const hint = [
		...lines
			.slice(at)
			.join(" ")
			.matchAll(/\besc\s+(Back|Skip)\b/g),
	].at(-1);
	return hint ? { typing: hint[1] === "Back" } : null;
}

export interface AntigravityQuestionsDeps {
	snapshot: (terminalId: string) => Promise<{ data: string }>;
	write: (terminalId: string, data: string) => void;
	/** Between two writes, so an Esc is read on its own. */
	gapMs?: number;
	/** How long the dialog has to close after the last key. */
	closeMs?: number;
}

export class AntigravityQuestions {
	/** Terminals whose dialog Ateam is answering now. */
	private answering = new Map<string, { result: string; closed: () => void }>();

	constructor(private deps: AntigravityQuestionsDeps) {}

	/** Answer the dialog open in this terminal with what its cards were given. Rejects when it did not close, so
	 *  the card stays and the user is told, instead of an answer that went nowhere. */
	async submit(
		terminalId: string,
		questions: AskedQuestion[],
		given: (string | string[])[],
	): Promise<void> {
		const answers = questions.map((q, i) => dialogAnswer(q, given[i] ?? []));
		if (this.answering.has(terminalId)) throw new Error("This question is already being answered.");
		let closed!: () => void;
		const done = new Promise<true>((r) => {
			closed = () => r(true);
		});
		const mine = { result: resultText(questions, answers), closed };
		this.answering.set(terminalId, mine);
		try {
			// Never type blind: with another panel over the dialog, or none open, the
			// digits would land in whatever has the keyboard.
			const { lines } = await snapshotText((await this.deps.snapshot(terminalId)).data, 200);
			const dialog = dialogOnScreen(lines);
			if (!dialog)
				throw new Error(
					"Antigravity's question is not in front in the task's terminal. Answer it there.",
				);
			const pause = (ms: number) => new Promise<false>((r) => setTimeout(() => r(false), ms));
			const writes = dialogKeys(questions, answers);
			for (const keys of dialog.typing ? [ESC, ...writes] : writes) {
				this.deps.write(terminalId, keys);
				await pause(this.deps.gapMs ?? 150);
			}
			if (!(await Promise.race([done, pause(this.deps.closeMs ?? 8000)])))
				throw new Error("Antigravity did not take the answer. Answer it in the task's terminal.");
		} finally {
			this.answering.delete(terminalId);
		}
	}

	/** The dialog closed. The result the model should read when Ateam answered it,
	 *  or null when the user did in the terminal. */
	closed(terminalId: string): string | null {
		const a = this.answering.get(terminalId);
		a?.closed();
		return a?.result ?? null;
	}
}
