import { expect, test } from "bun:test";
import { plainLine } from "./plain-line";

test("emphasis and code marks go, the text inside stays", () => {
	expect(plainLine("**A shell of this task asks for TEST_SECRET**")).toBe(
		"A shell of this task asks for TEST_SECRET",
	);
	expect(plainLine("_Run it now?_")).toBe("Run it now?");
	expect(plainLine("***Both*** and __strong__ and *one*")).toBe("Both and strong and one");
	expect(plainLine("Delete `build_cache/*`?")).toBe("Delete build_cache/*?");
	expect(plainLine("**Pick one** of these")).toBe("Pick one of these");
});

test("underscores, asterisks and hashes that aren't marks are kept", () => {
	expect(plainLine("Rename user_id to account_id?")).toBe("Rename user_id to account_id?");
	expect(plainLine("Merge PR #723?")).toBe("Merge PR #723?");
	expect(plainLine("Is 5 * 3 * 2 right?")).toBe("Is 5 * 3 * 2 right?");
	expect(plainLine("my_tool")).toBe("my_tool");
});

test("a line's block marker goes", () => {
	expect(plainLine("## Which one?")).toBe("Which one?");
	expect(plainLine("- one")).toBe("one");
	expect(plainLine("* one")).toBe("one");
	expect(plainLine("> quoted")).toBe("quoted");
	expect(plainLine("1. first")).toBe("first");
	expect(plainLine("  ")).toBe("");
});

test("a long line of unclosed markers stays fast", () => {
	// An open-ended search for the closing mark took 2 to 4 s on these.
	for (const line of [" _a".repeat(33_333), " **a".repeat(25_000)]) {
		const start = performance.now();
		expect(plainLine(line)).toBe(line.trim());
		expect(performance.now() - start).toBeLessThan(1000);
	}
	expect(plainLine(`**${"word ".repeat(30).trim()}**`)).toBe("word ".repeat(30).trim());
});
