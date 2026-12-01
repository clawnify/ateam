// An agent that quits leaves its pane open as a shell, its session `stopped` on
// a live PTY (server pty/agent-quit.ts), so `stopped` means two things, and
// every hand-written test of it is one more place to get that pane wrong (#584
// and #632 each fixed one). Whether an agent is running in a tab is runsAgent's
// to say (session-tabs.ts). This fails on any other comparison of a session's
// `status` with "stopped".
//
// What it cannot see: a comparison through another name (`current` in
// sessionStatusAfter), a task's `agentStatus`, and a test of `agentId` alone,
// which asks whose conversation a row holds, not whether an agent is running.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");

/** The one place that may read it: the definition. */
const ALLOWED = new Set(["packages/protocol/src/session-tabs.ts"]);

const STOPPED_READ = /\bstatus\s*[!=]==?\s*"stopped"|"stopped"\s*[!=]==?\s*[\w.?]*\bstatus\b/g;

test("the pattern sees a session's status read against stopped, however it is written", () => {
	for (const code of [
		's.status === "stopped"',
		'session.status !== "stopped"',
		'row?.status != "stopped"',
		's.status\n\t\t=== "stopped"',
		'"stopped" === s.status',
	]) {
		expect(code.match(STOPPED_READ)).not.toBeNull();
	}
});

test("the pattern leaves a task's agentStatus, a write, and other names alone", () => {
	for (const code of [
		'task.agentStatus === "stopped"',
		'{ status: "stopped" }',
		'current === "stopped" ? "idle" : current',
		'before === "stopped"',
	]) {
		expect(code.match(STOPPED_READ)).toBeNull();
	}
});

test("no source file tests a session's status against stopped by hand", () => {
	const files = [
		...new Bun.Glob("{packages,apps}/*/src/**/*.{ts,tsx}").scanSync({ cwd: ROOT }),
	].filter((f) => !f.includes("node_modules") && !/\.test\.tsx?$/.test(f) && !ALLOWED.has(f));
	expect(files.length).toBeGreaterThan(100);
	const found: string[] = [];
	for (const file of files) {
		const text = readFileSync(join(ROOT, file), "utf8");
		for (const m of text.matchAll(STOPPED_READ)) {
			found.push(
				`${file}:${text.slice(0, m.index).split("\n").length}  ${m[0].replace(/\s+/g, " ")}`,
			);
		}
	}
	// Ask runsAgent (packages/protocol/src/session-tabs.ts), or liveAgent on the server.
	expect(found).toEqual([]);
});
