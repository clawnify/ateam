// How a question's markdown is split for its card: a short first line is the
// card's title, and the rest is the context under it.

/** The question's first line as plain text. */
export function headline(text: string): string {
	const line = text.split("\n").find((l) => l.trim()) ?? "";
	return line
		.replace(/^\s*(#+|[-*>]|\d+\.)\s+/, "")
		.replace(/[*_`]/g, "")
		.trim();
}

/** Longer than this and the first line is a paragraph, not a title. */
const TITLE_MAX = 120;

/**
 * The first line as the title and what follows it, or no title when that line
 * can't stand alone as plain text: a paragraph, a link (it would lose its
 * target), inline code or literal identifiers/wildcards, or the start of a
 * list, quote, table or code block.
 */
export function splitQuestion(text: string): { title: string | null; rest: string } {
	const lines = text.split("\n");
	const at = lines.findIndex((l) => l.trim());
	const first = (lines[at] ?? "").trim();
	const second = (lines[at + 1] ?? "").trim();
	const isTableHeader =
		first.includes("|") && /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?$/.test(second);
	if (
		!first ||
		first.length > TITLE_MAX ||
		isTableHeader ||
		/\]\(|^([-*>]\s|\d+\.\s|\||```|~~~)/.test(first)
	) {
		return { title: null, rest: text };
	}
	// Strip only a heading prefix and wrapping bold; if backticks, underscores
	// or asterisks remain, leave the line in the body so Markdown keeps them intact.
	const plain = first
		.replace(/^#+\s+/, "")
		.replace(/^\*\*(.+)\*\*$/, "$1")
		.trim();
	if (!plain || /[`*_]/.test(plain)) {
		return { title: null, rest: text };
	}
	return {
		title: plain,
		rest: lines
			.slice(at + 1)
			.join("\n")
			.replace(/^(?:[ \t]*\n)+/, "")
			.trimEnd(),
	};
}
