import { describe, expect, it } from "bun:test";
import {
	BOARD_INSTRUCTIONS,
	type BoardHandlers,
	dispatchMcp,
	parseUntil,
} from "../src/hooks/board-mcp";

// A fake board that records what it was called with.
function fakeBoard() {
	const calls: {
		setStatus: unknown[];
		createSession: unknown[];
		setWaiting: unknown[];
		sendMessage: unknown[];
		askUser: unknown[];
		showPage: unknown[];
		propose: unknown[];
		proposeTerminal: unknown[];
		readTerminal: unknown[];
		listPeers: unknown[];
		getHandoff: unknown[];
	} = {
		setStatus: [],
		createSession: [],
		setWaiting: [],
		sendMessage: [],
		askUser: [],
		showPage: [],
		propose: [],
		proposeTerminal: [],
		readTerminal: [],
		listPeers: [],
		getHandoff: [],
	};
	const board: BoardHandlers = {
		get: async () => ({ tasks: [{ taskId: "t1" }] }),
		listSessions: async (caller) => [{ terminalId: caller, you: true }],
		getHandoff: async (caller, before) => {
			calls.getHandoff.push({ caller, before });
			return { turns: [], earlier: null };
		},
		createSession: async (req) => {
			calls.createSession.push(req);
			return { taskId: "t1", terminalId: "new-terminal", agent: req.agent };
		},
		setStatus: async (req) => {
			calls.setStatus.push(req);
			return { ok: true, reason: `moved ${req.taskId}` };
		},
		setWaiting: async (req) => {
			calls.setWaiting.push(req);
			return { ok: true, reason: `parked ${req.taskId}` };
		},
		listPeers: async (callerTerminalId, search) => {
			calls.listPeers.push({ callerTerminalId, search });
			return [{ taskId: "t2", name: "other" }];
		},
		sendMessage: async (req) => {
			calls.sendMessage.push(req);
			return { ok: true, reason: `sent to ${req.to}` };
		},
		askUser: async (req) => {
			calls.askUser.push(req);
			return { ok: true, reason: "asked" };
		},
		showPage: async (req) => {
			calls.showPage.push(req);
			return { ok: true, reason: "shown" };
		},
		propose: async (req) => {
			calls.propose.push(req);
			return { ok: true, reason: "proposed" };
		},
		proposeTerminal: async (req) => {
			calls.proposeTerminal.push(req);
			return { ok: true, reason: "proposed terminal" };
		},
		readTerminal: async (req) => {
			calls.readTerminal.push(req);
			return { ok: true, reason: "$ done" };
		},
	};
	return { board, calls };
}

const rpc = (method: string, params?: unknown, id: number | null = 1) => ({
	jsonrpc: "2.0" as const,
	id,
	method,
	params,
});

describe("dispatchMcp", () => {
	it("initialize echoes the client protocol version and advertises tools", async () => {
		const { board } = fakeBoard();
		const r = await dispatchMcp(rpc("initialize", { protocolVersion: "2025-06-18" }), board);
		expect(r.kind).toBe("json");
		if (r.kind === "json") {
			const body = r.body as { result: { protocolVersion: string; capabilities: unknown } };
			expect(body.result.protocolVersion).toBe("2025-06-18");
			expect(body.result.capabilities).toHaveProperty("tools");
			// Agents list MCP tools by name only, so this is how a session learns it has peers.
			expect(body.result).toHaveProperty("instructions", BOARD_INSTRUCTIONS);
		}
	});

	it("acknowledges the initialized notification with 202 (no reply)", async () => {
		const { board } = fakeBoard();
		const r = await dispatchMcp({ jsonrpc: "2.0", method: "notifications/initialized" }, board);
		expect(r.kind).toBe("accepted");
	});

	it("tools/list returns the board tools and the peer tools", async () => {
		const { board } = fakeBoard();
		const r = await dispatchMcp(rpc("tools/list"), board);
		if (r.kind === "json") {
			const names = (r.body as { result: { tools: { name: string }[] } }).result.tools.map(
				(t) => t.name,
			);
			expect(names).toEqual([
				"get_board",
				"list_sessions",
				"get_handoff",
				"create_session",
				"set_status",
				"set_waiting",
				"list_peers",
				"send_message",
				"ask_user",
				"show_page",
				"propose_task",
				"propose_loop",
				"propose_terminal",
				"read_terminal",
			]);
		}
	});

	it("set_status only offers the assignable columns in its schema", async () => {
		const { board } = fakeBoard();
		const r = await dispatchMcp(rpc("tools/list"), board);
		if (r.kind === "json") {
			const set = (
				r.body as {
					result: {
						tools: { name: string; inputSchema: { properties: { to: { enum: string[] } } } }[];
					};
				}
			).result.tools.find((t) => t.name === "set_status");
			expect(set?.inputSchema.properties.to.enum).toEqual(["todo", "review"]);
		}
	});

	it("tools/call get_board returns the board JSON as text content", async () => {
		const { board } = fakeBoard();
		const r = await dispatchMcp(rpc("tools/call", { name: "get_board", arguments: {} }, 2), board);
		if (r.kind === "json") {
			const result = (r.body as { result: { content: { type: string; text: string }[] } }).result;
			expect(result.content[0].type).toBe("text");
			expect(result.content[0].text).toContain("t1");
		}
	});

	it("get_board names the caller only when it is a verified agent (its proposals are listed then)", async () => {
		const { board } = fakeBoard();
		const asked: (string | undefined)[] = [];
		board.get = async (caller) => {
			asked.push(caller);
			return { tasks: [] };
		};
		const get = rpc("tools/call", { name: "get_board", arguments: {} }, 2);
		await dispatchMcp(get, board, { callerTerminalId: "term-1", callerVerified: true });
		await dispatchMcp(get, board, { callerTerminalId: "term-1", callerVerified: false });
		await dispatchMcp(get, board);
		expect(asked).toEqual(["term-1", undefined, undefined]);
	});

	it("tools/call set_status threads the caller terminal id through as a self-move", async () => {
		const { board, calls } = fakeBoard();
		await dispatchMcp(
			rpc("tools/call", { name: "set_status", arguments: { taskId: "t1", to: "review" } }, 3),
			board,
			{ callerTerminalId: "term-9" },
		);
		expect(calls.setStatus[0]).toMatchObject({
			taskId: "t1",
			to: "review",
			callerTerminalId: "term-9",
		});
	});

	it("set_status requires taskId and to", async () => {
		const { board } = fakeBoard();
		const r = await dispatchMcp(rpc("tools/call", { name: "set_status", arguments: {} }, 4), board);
		if (r.kind === "json") {
			const result = (r.body as { result: { isError: boolean } }).result;
			expect(result.isError).toBe(true);
		}
	});

	it("unknown method → JSON-RPC method-not-found", async () => {
		const { board } = fakeBoard();
		const r = await dispatchMcp(rpc("frobnicate"), board);
		if (r.kind === "json") {
			expect((r.body as { error: { code: number } }).error.code).toBe(-32601);
		}
	});

	it("unknown tool → invalid params error", async () => {
		const { board } = fakeBoard();
		const r = await dispatchMcp(rpc("tools/call", { name: "nope", arguments: {} }, 5), board);
		if (r.kind === "json") {
			expect((r.body as { error: { code: number } }).error.code).toBe(-32602);
		}
	});
});

describe("get_handoff", () => {
	const call = (args: unknown) => rpc("tools/call", { name: "get_handoff", arguments: args });
	const verified = { callerTerminalId: "term-1", callerVerified: true };
	const result = (r: Awaited<ReturnType<typeof dispatchMcp>>) => {
		if (r.kind !== "json") throw new Error("expected JSON");
		return (r.body as { result: { content: { text: string }[]; isError: boolean } }).result;
	};

	it("reads the caller's own task, paging back with before", async () => {
		const { board, calls } = fakeBoard();
		expect(result(await dispatchMcp(call({}), board, verified)).isError).toBe(false);
		const before = "2026-12-08T09:00:00.000Z";
		expect(result(await dispatchMcp(call({ before }), board, verified)).isError).toBe(false);
		expect(calls.getHandoff).toEqual([
			{ caller: "term-1", before: undefined },
			{ caller: "term-1", before: Date.parse(before) },
		]);
	});

	it("refuses another task, a bad cursor and an unverified caller", async () => {
		const { board, calls } = fakeBoard();
		for (const args of [{ taskId: "other" }, { before: "yesterday-ish" }, { before: 5 }])
			expect(result(await dispatchMcp(call(args), board, verified)).isError).toBe(true);
		expect(result(await dispatchMcp(call({}), board, { callerTerminalId: "term-1" })).isError).toBe(true);
		expect(calls.getHandoff).toHaveLength(0);
	});
});

describe("create_session", () => {
	const call = (args: unknown) => rpc("tools/call", { name: "create_session", arguments: args });
	const verified = { callerTerminalId: "term-1", callerVerified: true };
	const result = (r: Awaited<ReturnType<typeof dispatchMcp>>) => {
		if (r.kind !== "json") throw new Error("expected JSON");
		return (r.body as { result: { content: { text: string }[]; isError: boolean } }).result;
	};

	it("creates each kind of session for the authenticated caller and returns its handle", async () => {
		const { board, calls } = fakeBoard();
		for (const agent of ["shell", "claude", "codex", "opencode", "antigravity"]) {
			const args = agent === "shell" ? { agent } : { agent, prompt: "review the diff" };
			const r = result(await dispatchMcp(call(args), board, verified));
			expect(r.isError).toBe(false);
			expect(JSON.parse(r.content[0]!.text)).toEqual({
				taskId: "t1",
				terminalId: "new-terminal",
				agent,
			});
			expect(calls.createSession.at(-1)).toEqual({
				callerTerminalId: "term-1",
				agent,
				prompt: "prompt" in args ? args.prompt : undefined,
			});
		}
	});

	it("requires a verified terminal token", async () => {
		const { board, calls } = fakeBoard();
		for (const ctx of [{}, { callerTerminalId: "term-1" }, { callerVerified: true }]) {
			expect(result(await dispatchMcp(call({ agent: "shell" }), board, ctx)).isError).toBe(true);
		}
		expect(calls.createSession).toHaveLength(0);
	});

	it("validates arguments even when a client bypasses the advertised schema", async () => {
		const { board, calls } = fakeBoard();
		for (const args of [
			{},
			{ agent: "other" },
			{ agent: ["shell"] },
			{ agent: "shell", prompt: "echo hello" },
			{ agent: "codex", prompt: false },
			{ agent: "codex", prompt: null },
			{ agent: "codex", prompt: "x".repeat(20_001) },
			{ agent: "codex", prompt: "bad\0prompt" },
			{ agent: "shell", taskId: "another-task" },
			{ agent: "shell", callerTerminalId: "another-terminal" },
			{ agent: "shell", cwd: "/" },
			{ agent: "shell", command: "echo hello" },
			{ agent: "codex", yolo: true },
			{ agent: "codex", resume: true },
		]) {
			expect(result(await dispatchMcp(call(args), board, verified)).isError).toBe(true);
		}
		expect(calls.createSession).toHaveLength(0);
	});

	it("reports launch failures as tool errors", async () => {
		const { board } = fakeBoard();
		board.createSession = async () => {
			throw new Error("Codex is not installed");
		};
		const r = result(await dispatchMcp(call({ agent: "codex" }), board, verified));
		expect(r.isError).toBe(true);
		expect(r.content[0]!.text).toContain("Codex is not installed");
	});
});

describe("set_waiting", () => {
	it("parses the ISO date and hands the caller's terminal to the board, taskId optional", async () => {
		const { board, calls } = fakeBoard();
		const r = await dispatchMcp(
			rpc("tools/call", {
				name: "set_waiting",
				arguments: { reason: "Twilio approval", until: "2030-01-02T09:00:00Z" },
			}),
			board,
			{ callerTerminalId: "term-1" },
		);
		expect(r.kind).toBe("json");
		expect(calls.setWaiting).toEqual([
			{
				taskId: undefined,
				reason: "Twilio approval",
				until: Date.parse("2030-01-02T09:00:00Z"),
				callerTerminalId: "term-1",
			},
		]);
	});

	it("reads a bare date in the zone the user's apps reported to the board", async () => {
		const { board, calls } = fakeBoard();
		board.userTimeZone = () => "America/New_York";
		await dispatchMcp(
			rpc("tools/call", {
				name: "set_waiting",
				arguments: { reason: "CI rerun", until: "2030-01-02" },
			}),
			board,
			{ callerTerminalId: "term-1" },
		);
		// 09:00 in New York in winter (UTC-5).
		expect(calls.setWaiting).toMatchObject([{ until: Date.UTC(2030, 0, 2, 14) }]);
	});

	it("refuses a date it cannot read without touching the board", async () => {
		const { board, calls } = fakeBoard();
		const r = await dispatchMcp(
			rpc("tools/call", {
				name: "set_waiting",
				arguments: { taskId: "t1", reason: "x", until: "next tuesday" },
			}),
			board,
		);
		if (r.kind !== "json") throw new Error("expected json");
		expect((r.body as { result: { isError: boolean } }).result.isError).toBe(true);
		expect(calls.setWaiting).toEqual([]);
	});
});

describe("parseUntil", () => {
	it("reads a bare date as 09:00 local, not UTC midnight", () => {
		const ms = parseUntil("2030-03-04");
		expect(ms).not.toBeNull();
		const d = new Date(ms as number);
		expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()]).toEqual([2030, 2, 4, 9]);
	});
	it("passes a full timestamp through and rejects junk", () => {
		expect(parseUntil("2030-03-04T10:30:00Z")).toBe(Date.parse("2030-03-04T10:30:00Z"));
		expect(parseUntil("soon")).toBeNull();
		expect(parseUntil("")).toBeNull();
	});
	it("reads a time without an offset by the engine's clock when it has no zone", () => {
		expect(parseUntil("2030-03-04T15:00")).toBe(new Date(2030, 2, 4, 15, 0).getTime());
	});
	it("reads a bare date and a time without an offset in the user's zone", () => {
		// 09:00 in Amsterdam in winter (UTC+1) is 08:00 UTC, whatever zone the box keeps.
		expect(parseUntil("2030-03-04", "Europe/Amsterdam")).toBe(Date.UTC(2030, 2, 4, 8));
		// Los Angeles before its clocks change on the 10th (UTC-8).
		expect(parseUntil("2030-03-04T15:00", "America/Los_Angeles")).toBe(Date.UTC(2030, 2, 4, 23));
		expect(parseUntil("2030-03-04 15:00:30", "America/Los_Angeles")).toBe(
			Date.UTC(2030, 2, 4, 23, 0, 30),
		);
		// A half-hour zone, ahead of UTC across midnight.
		expect(parseUntil("2030-07-01T02:00", "Asia/Kolkata")).toBe(Date.UTC(2030, 5, 30, 20, 30));
		// The day the clocks go forward takes that day's offset (UTC+2 by 09:00).
		expect(parseUntil("2030-03-31", "Europe/Amsterdam")).toBe(Date.UTC(2030, 2, 31, 7));
		// And the hour before the change, the old one (UTC+1 until 02:00).
		expect(parseUntil("2030-03-31T01:30", "Europe/Amsterdam")).toBe(Date.UTC(2030, 2, 31, 0, 30));
	});
	it("keeps an explicit offset over the user's zone, and rejects an impossible time", () => {
		const zone = "Europe/Amsterdam";
		expect(parseUntil("2030-03-04T21:00:00Z", zone)).toBe(Date.UTC(2030, 2, 4, 21));
		expect(parseUntil("2030-03-04T21:00:00-05:00", zone)).toBe(Date.UTC(2030, 2, 5, 2));
		expect(parseUntil("2030-13-04", zone)).toBeNull();
		expect(parseUntil("2030-03-04T25:00", zone)).toBeNull();
		expect(parseUntil("2030-03-04T15:60", zone)).toBeNull();
		// A day the month doesn't have is refused rather than rolled into the next.
		expect(parseUntil("2030-02-29", zone)).toBeNull();
		expect(parseUntil("2030-04-31T10:00", zone)).toBeNull();
		expect(parseUntil("2028-02-29", zone)).toBe(Date.UTC(2028, 1, 29, 8));
	});
	it("reads 24:00 as the end of that day, as ISO 8601 has it", () => {
		expect(parseUntil("2030-03-04T24:00", "Europe/Amsterdam")).toBe(Date.UTC(2030, 2, 4, 23));
		expect(parseUntil("2030-03-04T24:00")).toBe(new Date(2030, 2, 5, 0, 0).getTime());
		expect(parseUntil("2030-03-04T24:01", "Europe/Amsterdam")).toBeNull();
	});
});

describe("peer tools", () => {
	const call = (name: string, args: unknown = {}) => rpc("tools/call", { name, arguments: args });
	const text = (r: Awaited<ReturnType<typeof dispatchMcp>>) =>
		r.kind === "json"
			? (r.body as { result: { content: { text: string }[]; isError: boolean } }).result
			: undefined;

	// The terminal-id header alone is a claim any local process can make.
	it("refuse a caller without a verified Ateam token", async () => {
		const { board, calls } = fakeBoard();
		for (const ctx of [
			{},
			{ callerTerminalId: "term-1" },
			{ callerTerminalId: "term-1", callerVerified: false },
		]) {
			const r = text(
				await dispatchMcp(call("send_message", { to: "t2", message: "hi" }), board, ctx),
			);
			expect(r?.isError).toBe(true);
			expect(text(await dispatchMcp(call("list_peers"), board, ctx))?.isError).toBe(true);
			expect(text(await dispatchMcp(call("list_sessions"), board, ctx))?.isError).toBe(true);
		}
		expect(calls.sendMessage).toHaveLength(0);
	});

	it("lists only the verified caller's sessions", async () => {
		const { board } = fakeBoard();
		const ctx = { callerTerminalId: "term-1", callerVerified: true };
		const got = text(await dispatchMcp(call("list_sessions"), board, ctx));
		expect(got?.content[0]?.text).toBe(JSON.stringify([{ terminalId: "term-1", you: true }]));
		expect(
			text(await dispatchMcp(call("list_sessions", { taskId: "t2" }), board, ctx))?.isError,
		).toBe(true);
	});

	it("send_message passes the verified caller as the sender", async () => {
		const { board, calls } = fakeBoard();
		const ctx = { callerTerminalId: "term-1", callerVerified: true };
		const r = text(
			await dispatchMcp(call("send_message", { to: "t2", message: "hi" }), board, ctx),
		);
		expect(r?.isError).toBe(false);
		expect(calls.sendMessage).toEqual([{ fromTerminalId: "term-1", to: "t2", body: "hi" }]);
		const peers = text(await dispatchMcp(call("list_peers"), board, ctx));
		expect(peers?.content[0]?.text).toContain('"t2"');
	});

	it("list_peers passes a search through, and drops a blank one", async () => {
		const { board, calls } = fakeBoard();
		const ctx = { callerTerminalId: "term-1", callerVerified: true };
		await dispatchMcp(call("list_peers", { search: "  propose loop " }), board, ctx);
		await dispatchMcp(call("list_peers", { search: "   " }), board, ctx);
		await dispatchMcp(call("list_peers"), board, ctx);
		expect(calls.listPeers).toEqual([
			{ callerTerminalId: "term-1", search: "propose loop" },
			{ callerTerminalId: "term-1", search: undefined },
			{ callerTerminalId: "term-1", search: undefined },
		]);
	});
});

describe("ask_user", () => {
	const ask = (args: unknown) => rpc("tools/call", { name: "ask_user", arguments: args });

	it("files the question for the verified caller's task", async () => {
		const { board, calls } = fakeBoard();
		const r = await dispatchMcp(
			ask({ question: "Deploy to prod?", options: ["Deploy", "Wait"], allowText: false }),
			board,
			{ callerTerminalId: "term-1", callerVerified: true },
		);
		expect(r.kind === "json" && (r.body as { result: { isError: boolean } }).result.isError).toBe(
			false,
		);
		expect(calls.askUser).toEqual([
			{
				callerTerminalId: "term-1",
				text: "Deploy to prod?",
				options: ["Deploy", "Wait"],
				allowText: false,
			},
		]);
	});

	it("is refused to a caller without a valid terminal token", async () => {
		const { board, calls } = fakeBoard();
		const r = await dispatchMcp(ask({ question: "x" }), board, { callerTerminalId: "term-1" });
		expect(r.kind === "json" && (r.body as { result: { isError: boolean } }).result.isError).toBe(
			true,
		);
		expect(calls.askUser).toHaveLength(0);
	});
});

describe("show_page", () => {
	const show = (args: unknown) => rpc("tools/call", { name: "show_page", arguments: args });

	it("passes an explicit revision id to the verified caller's task", async () => {
		const { board, calls } = fakeBoard();
		await dispatchMcp(show({ pageId: "artifact-1", html: "revised" }), board, {
			callerTerminalId: "term-1",
			callerVerified: true,
		});
		expect(calls.showPage).toEqual([
			{ callerTerminalId: "term-1", pageId: "artifact-1", html: "revised" },
		]);
	});

	it("passes files on as the model sent them, for the engine to check", async () => {
		const { board, calls } = fakeBoard();
		const files = [
			{ path: "pages", from: "/abs/out" },
			{ path: "old.png", remove: true },
		];
		await dispatchMcp(show({ pageId: "artifact-1", files }), board, {
			callerTerminalId: "term-1",
			callerVerified: true,
		});
		expect(calls.showPage).toEqual([{ callerTerminalId: "term-1", pageId: "artifact-1", files }]);
		const listed = await dispatchMcp(rpc("tools/list", {}), board, {
			callerTerminalId: "term-1",
			callerVerified: true,
		});
		const tools =
			listed.kind === "json"
				? (listed.body as { result: { tools: { name: string; inputSchema: unknown }[] } }).result
						.tools
				: [];
		const schema = tools.find((t) => t.name === "show_page")?.inputSchema as {
			required?: string[];
			properties: Record<string, { type: string }>;
		};
		// html is optional: a revision can change only its files.
		expect(schema.required ?? []).not.toContain("html");
		expect(schema.properties.files?.type).toBe("array");
	});

	it("shows the page on the verified caller's task, and only theirs", async () => {
		const { board, calls } = fakeBoard();
		await dispatchMcp(show({ title: "Tests", html: "<h1>3</h1>" }), board, {
			callerTerminalId: "term-1",
			callerVerified: true,
		});
		expect(calls.showPage).toEqual([
			{ callerTerminalId: "term-1", title: "Tests", html: "<h1>3</h1>" },
		]);
		const r = await dispatchMcp(show({ html: "<p>x</p>" }), board, { callerTerminalId: "term-1" });
		expect(r.kind === "json" && (r.body as { result: { isError: boolean } }).result.isError).toBe(
			true,
		);
		expect(calls.showPage).toHaveLength(1);
	});
});

describe("propose_task and propose_loop", () => {
	const propose = (name: string, args: unknown) => rpc("tools/call", { name, arguments: args });
	const verified = { callerTerminalId: "term-1", callerVerified: true };

	it("files a task proposal for the verified caller, dropping any schedule sent with it", async () => {
		const { board, calls } = fakeBoard();
		await dispatchMcp(
			propose("propose_task", { name: "Fix flake", prompt: "Fix it", dailyAt: "09:00" }),
			board,
			verified,
		);
		expect(calls.propose).toEqual([
			{
				callerTerminalId: "term-1",
				kind: "task",
				name: "Fix flake",
				prompt: "Fix it",
				reason: undefined,
				agent: undefined,
				yolo: undefined,
			},
		]);
	});

	it("files a loop proposal with its schedule", async () => {
		const { board, calls } = fakeBoard();
		await dispatchMcp(
			propose("propose_loop", { name: "Deps", prompt: "Check deps", dailyAt: "09:00" }),
			board,
			verified,
		);
		expect(calls.propose).toEqual([
			expect.objectContaining({ kind: "loop", dailyAt: "09:00", everyMinutes: undefined }),
		]);
	});

	it("is refused to a caller without a valid terminal token", async () => {
		const { board, calls } = fakeBoard();
		const r = await dispatchMcp(propose("propose_task", { name: "x", prompt: "y" }), board, {
			callerTerminalId: "term-1",
		});
		expect(r.kind === "json" && (r.body as { result: { isError: boolean } }).result.isError).toBe(
			true,
		);
		expect(calls.propose).toHaveLength(0);
	});

	it("propose_terminal forwards command, name, reason and terminalId for verified callers only", async () => {
		const { board, calls } = fakeBoard();
		const ok = await dispatchMcp(
			propose("propose_terminal", {
				command: "gh auth login",
				name: "Auth",
				reason: "Interactive OAuth",
				terminalId: "sh-1",
			}),
			board,
			verified,
		);
		expect(ok.kind === "json" && (ok.body as { result: { isError: boolean } }).result.isError).toBe(
			false,
		);
		expect(calls.proposeTerminal).toEqual([
			{
				callerTerminalId: "term-1",
				command: "gh auth login",
				name: "Auth",
				reason: "Interactive OAuth",
				terminalId: "sh-1",
			},
		]);
		const unverified = await dispatchMcp(
			propose("propose_terminal", { command: "ls" }),
			board,
			{ callerTerminalId: "term-1" },
		);
		expect(
			unverified.kind === "json" &&
				(unverified.body as { result: { isError: boolean } }).result.isError,
		).toBe(true);
		expect(calls.proposeTerminal).toHaveLength(1);
	});

	it("read_terminal forwards terminalId and lines for verified callers only", async () => {
		const { board, calls } = fakeBoard();
		const ok = await dispatchMcp(
			propose("read_terminal", { terminalId: "sh-1", lines: 50 }),
			board,
			verified,
		);
		expect(ok.kind === "json" && (ok.body as { result: { isError: boolean } }).result.isError).toBe(
			false,
		);
		expect(calls.readTerminal).toEqual([
			{ callerTerminalId: "term-1", terminalId: "sh-1", lines: 50 },
		]);
		const unverified = await dispatchMcp(propose("read_terminal", { terminalId: "sh-1" }), board, {
			callerTerminalId: "term-1",
		});
		const other = await dispatchMcp(
			propose("read_terminal", { terminalId: "sh-1", taskId: "t2" }),
			board,
			verified,
		);
		for (const r of [unverified, other])
			expect(r.kind === "json" && (r.body as { result: { isError: boolean } }).result.isError).toBe(
				true,
			);
		expect(calls.readTerminal).toHaveLength(1);
	});

	it("BOARD_INSTRUCTIONS names read_terminal, so an agent knows it can read a shell tab", () => {
		expect(BOARD_INSTRUCTIONS).toContain("read_terminal");
	});

	it("BOARD_INSTRUCTIONS stays free of quotes and backslashes for Codex TOML quoting", () => {
		expect(BOARD_INSTRUCTIONS).not.toMatch(/['"\\]/);
	});

	it("BOARD_INSTRUCTIONS fits in the 4096 characters Claude Code keeps, waits included", () => {
		// Past 4096 Claude Code cuts the text and marks it [truncated], so the
		// closing sentences silently never reach the agent.
		expect(BOARD_INSTRUCTIONS.length).toBeLessThanOrEqual(4096);
		// Tools are listed by name only until loaded: without this sentence an
		// agent tells the user to remind it tomorrow instead of parking the task.
		expect(BOARD_INSTRUCTIONS).toContain("set_waiting");
	});
});
