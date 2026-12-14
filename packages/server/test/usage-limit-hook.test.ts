import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexHookArgs, ensureClaudeHooks, ensureNotifyScript } from "../src/agent-setup";
import { type HookEvent, HookServer } from "../src/hooks/hook-server";

/**
 * Both agents' usage-limit hooks, end to end through the real pieces: the
 * hooks Ateam registers run the shipped notify.sh with "Limit", and the hook
 * server turns the POSTed body into a Limit event carrying the limit's own
 * line (usage-limits.ts files the question from it).
 */
let dir: string;
let notifyPath: string;
let server: HookServer;
let events: HookEvent[] = [];

async function runNotify(event: string, payload: unknown, terminalId = "term-1"): Promise<number> {
	const proc = Bun.spawn(["sh", notifyPath, event], {
		env: {
			...process.env,
			ATEAM_HOOK_PORT: String(server.port),
			ATEAM_TERMINAL_ID: terminalId,
		},
		stdin: new TextEncoder().encode(JSON.stringify(payload)),
		stdout: "pipe",
		stderr: "pipe",
	});
	return proc.exited;
}

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "ateam-limit-hook-"));
	notifyPath = await ensureNotifyScript(dir);
	server = new HookServer();
	server.on("hook", (e: HookEvent) => events.push(e));
	await server.start();
});

beforeEach(() => {
	events = [];
});

afterAll(async () => {
	server.stop();
	await rm(dir, { recursive: true, force: true });
});

describe("a Claude Code usage limit", () => {
	test("is registered as a StopFailure hook for rate and billing errors only", async () => {
		const wt = join(dir, "wt");
		await ensureClaudeHooks(wt, notifyPath);
		await ensureClaudeHooks(wt, notifyPath);
		const settings = JSON.parse(await readFile(join(wt, ".claude", "settings.local.json"), "utf8"));
		expect(settings.hooks.StopFailure).toEqual([
			{
				matcher: "rate_limit|billing_error",
				hooks: [{ type: "command", command: `sh ${JSON.stringify(notifyPath)} Limit` }],
			},
		]);
	});

	test("reaches the engine as a Limit event with the limit's line", async () => {
		const payload = {
			session_id: "s1",
			hook_event_name: "StopFailure",
			error: "rate_limit",
			error_details: "429 Too Many Requests",
			last_assistant_message: "You've hit your weekly limit · resets 7pm (Europe/Amsterdam)",
		};
		expect(await runNotify("Limit", payload)).toBe(0);
		expect(events).toEqual([
			expect.objectContaining({
				terminalId: "term-1",
				eventType: "Limit",
				sessionId: "s1",
				lastAssistantMessage: "You've hit your weekly limit · resets 7pm (Europe/Amsterdam)",
			}),
		]);
	});
});

describe("a Codex usage limit", () => {
	test("is registered as a PostModelRequest hook on the launch line", () => {
		expect(codexHookArgs(notifyPath)).toContain("hooks.PostModelRequest=");
		expect(codexHookArgs(notifyPath)).toContain("Limit");
	});

	test("reaches the engine as a Limit event with the error line", async () => {
		const error =
			"You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 15th, 2026 3:00 AM.";
		const payload = {
			kind: "sampling",
			request_id: "req-1",
			attempt_number: 1,
			session_id: "01a275dd-48aa-78b0-a20d-622c30eb8233",
			thread_id: "01a275dd-48aa-78b0-a20d-622c30eb8233",
			hook_event_name: "PostModelRequest",
			status: "failed",
			error,
			token_usage: null,
			response_id: null,
		};
		expect(await runNotify("Limit", payload, "codex-1")).toBe(0);
		expect(events).toEqual([
			expect.objectContaining({
				terminalId: "codex-1",
				eventType: "Limit",
				sessionId: "01a275dd-48aa-78b0-a20d-622c30eb8233",
				lastAssistantMessage: error,
			}),
		]);
	});

	test("ignores completed, cancelled, background compaction and non-limit failures", async () => {
		const ignored = [
			{
				kind: "sampling",
				session_id: "s-ok",
				hook_event_name: "PostModelRequest",
				status: "completed",
				error: null,
			},
			{
				kind: "sampling",
				session_id: "s-cancel",
				hook_event_name: "PostModelRequest",
				status: "cancelled",
				error: null,
			},
			{
				kind: "sampling",
				session_id: "s-500",
				hook_event_name: "PostModelRequest",
				status: "failed",
				error: "We’re currently experiencing high demand, which may cause temporary errors.",
			},
			{
				kind: "background_compaction",
				session_id: "s-bg",
				hook_event_name: "PostModelRequest",
				status: "failed",
				error: "You’ve hit your usage limit. Try again later.",
			},
			{
				kind: "sampling",
				session_id: "s-cwd",
				cwd: "/tmp/hit your usage limit",
				hook_event_name: "PostModelRequest",
				status: "failed",
				error: "We’re currently experiencing high demand, which may cause temporary errors.",
			},
		];
		for (const payload of ignored) {
			expect(await runNotify("Limit", payload, "codex-1")).toBe(0);
		}
		expect(events).toEqual([]);
	});

	test("does not filter Stop events whose text mentions PostModelRequest", async () => {
		const payload = {
			session_id: "s-stop",
			hook_event_name: "Stop",
			last_assistant_message: 'Implemented "hook_event_name":"PostModelRequest" support.',
		};
		expect(await runNotify("Stop", payload, "codex-1")).toBe(0);
		expect(events).toEqual([
			expect.objectContaining({
				terminalId: "codex-1",
				eventType: "Stop",
				sessionId: "s-stop",
			}),
		]);
	});
});
