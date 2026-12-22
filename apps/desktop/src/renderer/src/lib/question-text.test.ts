import { expect, test } from "bun:test";
import { headline, splitQuestion } from "./question-text";

test("a short first line is the title, the rest is the context", () => {
	expect(splitQuestion("**Run it now?**\n\nIt only reads.\n\nIt's Saturday.")).toEqual({
		title: "Run it now?",
		rest: "It only reads.\n\nIt's Saturday.",
	});
	expect(splitQuestion("## Which one?\nA or B")).toEqual({ title: "Which one?", rest: "A or B" });
});

test("a one-line question is all title", () => {
	expect(splitQuestion("Merge it?")).toEqual({ title: "Merge it?", rest: "" });
});

test("a first line that can't be a plain title stays in the text", () => {
	const long = `${"word ".repeat(30)}?`;
	for (const text of [
		`${long}\nmore`,
		"See [the PR](https://example.com/1)?\nmore",
		"- one\n- two",
		"1. one\n2. two",
		"> quoted\nmore",
		"```mermaid\ngraph TD\n```",
		"~~~mermaid\ngraph TD\n~~~",
		"| a | b |\n|---|---|",
		"Option | Risk\n--- | ---\nA | low",
		"Delete `build_cache/*`?",
		"Rename user_id?",
	]) {
		expect(splitQuestion(text)).toEqual({ title: null, rest: text });
	}
});

test("preserves leading indentation in the context after the title", () => {
	expect(splitQuestion("**Run this?**\n\n    rm -rf build\n")).toEqual({
		title: "Run this?",
		rest: "    rm -rf build",
	});
});

test("headline strips the markdown marks", () => {
	expect(headline("\n# Pick `one`")).toBe("Pick one");
	expect(headline("**A shell of this task asks for TEST_SECRET**\n\nmore")).toBe(
		"A shell of this task asks for TEST_SECRET",
	);
});
