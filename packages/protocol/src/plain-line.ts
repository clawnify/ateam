// One line of Markdown as plain text, for places that show it without rendering
// it: a question's headline, a page title, a project name, a board line.

/**
 * Drops a heading, list or quote marker, code ticks, and the `*` or `_` that
 * open and close emphasis, but keeps the ones inside words and other text:
 * `**asks for TEST_SECRET**` reads "asks for TEST_SECRET", and `PR #723`,
 * `snake_case` and `5 * 3` stay as written.
 */
export function plainLine(line: string): string {
	return line
		.replace(/^\s*(#{1,6}|[-*+>]|\d+[.)])\s+/, "")
		.replace(/`+/g, "")
		.replace(/(^|[^\w*])(\*{1,3}|_{1,3})(\S(?:.*?\S)?)\2(?![\w*])/g, "$1$3")
		.trim();
}
