// One line of Markdown as plain text, for places that show it without rendering
// it: a question's headline, a page title, a project name, a board line.

/** Quote marks, then list marks, then one heading mark: a heading's text is not
 *  read for more of them, so `# 1. My App` keeps "1. My App". */
const LEAD = /^\s*(?:>\s*)*(?:(?:[-*+]|\d+[.)])(?:\s+|$))*(#{1,6}(?:\s+|$))?/;
/** A `---`, `***` or `___` rule: nothing to show. */
const RULE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
/** Emphasis by the length of its marks, longest first, so `*a **b** c*` pairs its
 *  own marks. Looked for over at most 200 characters: an open-ended search made a
 *  long line of unclosed markers take seconds. Longer emphasis keeps its marks. */
const EMPHASIS = ["\\*{3}|_{3}", "\\*{2}|_{2}", "\\*|_"].map(
	(marks) => new RegExp(`(^|[^\\w*])(${marks})(\\S(?:.{0,198}?\\S)?)\\2(?![\\w*])`, "g"),
);
/** Stands in for a code span while emphasis is dropped: a noncharacter, which
 *  Unicode keeps for a program's own use, so it is not in real text. */
const CODE = "\uFDD0";

/**
 * Drops a heading, list or quote marker, code ticks, and the `*` or `_` that
 * open and close emphasis, but keeps the ones inside words, code and other text:
 * `**asks for TEST_SECRET**` reads "asks for TEST_SECRET", and `PR #723`,
 * `snake_case`, `` `__init__.py` `` and `5 * 3` stay as written.
 */
export function plainLine(line: string): string {
	const lead = LEAD.exec(line);
	let text = line.slice(lead?.[0].length ?? 0);
	if (!lead?.[1] && RULE.test(text)) return "";
	// A heading's closing hashes, as in `## Pick one ##`.
	if (lead?.[1]) text = text.replace(/(^|\s)#+\s*$/, "");
	const code: string[] = [];
	text = text.replace(/`([^`]+)`/g, (_, inner: string) => {
		code.push(inner);
		return CODE;
	});
	text = text.replace(/`+/g, "");
	// Twice, for emphasis inside emphasis in either order: `**_both_**`, `_**both**_`.
	for (let pass = 0; pass < 2; pass++)
		for (const emphasis of EMPHASIS) text = text.replace(emphasis, "$1$3");
	let i = 0;
	return text.replace(/\uFDD0/g, () => code[i++] ?? "").trim();
}
