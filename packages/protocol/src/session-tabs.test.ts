import { describe, expect, test } from "bun:test";
import type { AgentStatus } from "./index";
import { runsAgent } from "./session-tabs";

const tab = (agentId: string, status: AgentStatus) => ({ agentId, status });

describe("runsAgent", () => {
	test("an agent in any status but stopped runs one", () => {
		for (const status of ["idle", "running", "awaiting_input"] as const) {
			expect(runsAgent(tab("claude", status))).toBe(true);
		}
	});

	test("a plain shell never does", () => {
		expect(runsAgent(tab("shell", "idle"))).toBe(false);
		expect(runsAgent(tab("shell", "stopped"))).toBe(false);
	});

	test("a pane whose agent quit is a shell now", () => {
		expect(runsAgent(tab("claude", "stopped"))).toBe(false);
	});

	test("a quit pane whose listener is asking runs an agent again, a shell still does not", () => {
		expect(runsAgent(tab("opencode", "stopped"), true)).toBe(true);
		expect(runsAgent(tab("shell", "idle"), true)).toBe(false);
	});
});
