import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetOomPriority } from "../src/pty/oom-priority";

// A stand-in for /proc/self/oom_score_adj holding `value`. The real file, and the
// inheritance from a systemd-started engine, are checked on a real box by the
// install.sh workflow's service job.
function adjFile(value: string): string {
	const file = join(mkdtempSync(join(tmpdir(), "ateam-oom-")), "oom_score_adj");
	writeFileSync(file, value);
	return file;
}

describe("resetOomPriority", () => {
	test("the engine's inherited -500 goes back to 0", () => {
		const file = adjFile("-500\n");
		expect(resetOomPriority(file, "linux")).toBe(true);
		expect(readFileSync(file, "utf8")).toBe("0");
	});

	test("0 and a higher value an owner chose are left as they are", () => {
		for (const value of ["0\n", "300\n"]) {
			const file = adjFile(value);
			expect(resetOomPriority(file, "linux")).toBe(false);
			expect(readFileSync(file, "utf8")).toBe(value);
		}
	});

	test("does nothing outside Linux", () => {
		const file = adjFile("-500\n");
		expect(resetOomPriority(file, "darwin")).toBe(false);
		expect(readFileSync(file, "utf8")).toBe("-500\n");
	});

	test("a file it cannot read is not an error", () => {
		expect(resetOomPriority(join(tmpdir(), "ateam-oom-missing", "oom_score_adj"), "linux")).toBe(
			false,
		);
	});
});
