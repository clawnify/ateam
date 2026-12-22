// The phone's connect(), against a fake box.
//
// apps/mobile is deliberately outside the workspaces ("!apps/mobile"), so it is
// outside `typecheck` and nothing here is covered by CI the way the rest is. This
// file is the part that can be: connection.ts imports @ateam/protocol and nothing
// from React Native or Expo, so it runs under plain bun.
//
// What it pins is the behaviour that changed, and that used to be a throw: a box
// on another protocol is CONNECTED, flagged, and updatable. Getting that wrong is
// invisible from the desktop, because the phone is the client with no SSH to fall
// back on.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PROTOCOL_VERSION } from "@ateam/protocol";
import { boxHost, connect, MAX_HELD_FRAMES } from "./connection";

/** A box that answers the handshake with whatever version the test asks for. */
function fakeBox(
	protocolVersion: number,
	sharedHost?: string,
	onCall?: (method: string, args: unknown[]) => void,
) {
	return Bun.serve({
		port: 0,
		fetch: (req, server) => (server.upgrade(req) ? undefined : new Response("no")),
		websocket: {
			message(ws, raw) {
				const frame = JSON.parse(String(raw));
				if (frame.t !== "req") return;
				onCall?.(frame.method, frame.args);
				const result =
					frame.method === "system:hello"
						? { protocolVersion, agents: ["claude"] }
						: frame.method === "system:update"
							? { started: true, logPath: "/home/ateam/.ateam/update.log" }
							: frame.method === "browser:view" && sharedHost
								? { host: sharedHost }
								: frame.method === "browser:view" || frame.method === "browser:hostView"
									? { port: 6080, password: "pw123456" }
									: null;
				ws.send(JSON.stringify({ t: "res", id: frame.id, ok: true, result }));
			},
		},
	});
}

let older: ReturnType<typeof fakeBox>;
let level: ReturnType<typeof fakeBox>;
beforeAll(() => {
	older = fakeBox(PROTOCOL_VERSION - 2);
	level = fakeBox(PROTOCOL_VERSION);
});
afterAll(() => {
	older.stop(true);
	level.stop(true);
});

describe("connect", () => {
	test("holds a box on an older protocol instead of refusing it", async () => {
		const c = await connect(`ws://127.0.0.1:${older.port}`);
		try {
			expect(c.skewed).toBe(true);
			expect(c.info.protocolVersion).toBe(PROTOCOL_VERSION - 2);
			// The point of holding it: the board surface is live, not a rejected promise.
			expect(typeof c.api.tasks.list).toBe("function");
		} finally {
			c.close(); // also clears the keepalive, which would hold the test process open
		}
	});

	test("says in its hello that it shows only some terminals, so the box scopes its output (v47)", async () => {
		const hellos: unknown[][] = [];
		const box = fakeBox(PROTOCOL_VERSION, undefined, (method, args) => {
			if (method === "system:hello") hellos.push(args);
		});
		try {
			const c = await connect(`ws://127.0.0.1:${box.port}`);
			c.close();
			expect(hellos[0]?.[0]).toMatchObject({ ptyScoped: true });
		} finally {
			box.stop(true);
		}
	});

	test("tells a box which secrets the phone keeps, names only, and whether it may be asked others, on each change", async () => {
		const held: unknown[][] = [];
		const box = fakeBox(PROTOCOL_VERSION, undefined, (method, args) => {
			if (method === "secrets:hold") held.push(args);
		});
		const oldBox = fakeBox(48, undefined, (method, args) => {
			if (method === "secrets:hold") held.push(["old box", ...args]);
		});
		let tell: (names: string[], any: boolean) => void = () => {};
		let subscribed = 0;
		const secretsHeld = (fn: (names: string[], any: boolean) => void) => {
			subscribed++;
			tell = fn;
			fn(["API_TOKEN"], false);
			return () => {
				subscribed--;
				tell = () => {};
			};
		};
		try {
			const c = await connect(`ws://127.0.0.1:${box.port}`, { secretsHeld });
			tell(["API_TOKEN", "OTHER"], true);
			await Bun.sleep(30);
			expect(held).toEqual([
				[["API_TOKEN"], { any: false }],
				[["API_TOKEN", "OTHER"], { any: true }],
			]);
			c.close();
			expect(subscribed).toBe(0);
			// A box before v49 would answer "Unknown method": it is told nothing.
			const o = await connect(`ws://127.0.0.1:${oldBox.port}`, { secretsHeld });
			await Bun.sleep(30);
			o.close();
			expect(held).toHaveLength(2);
		} finally {
			box.stop(true);
			oldBox.stop(true);
		}
	});

	test("a box on this protocol is not flagged", async () => {
		const c = await connect(`ws://127.0.0.1:${level.port}`);
		try {
			expect(c.skewed).toBe(false);
		} finally {
			c.close();
		}
	});

	test("update() reaches the box's self-update", async () => {
		const c = await connect(`ws://127.0.0.1:${older.port}`);
		try {
			expect(await c.update()).toEqual({
				started: true,
				logPath: "/home/ateam/.ateam/update.log",
			});
		} finally {
			c.close();
		}
	});
});

describe("browser view", () => {
	test("resolves against the host this socket dialed, with the engine's port", async () => {
		const c = await connect(`ws://127.0.0.1:${level.port}`);
		try {
			const { url } = await c.api.browser.view("task-1");
			expect(url.startsWith("http://127.0.0.1:6080/vnc.html#")).toBe(true);
			expect(url).toContain("password=pw123456");
		} finally {
			c.close();
		}
	});

	test("selection and viewer both address the terminal chosen on the phone", async () => {
		const calls: unknown[] = [];
		const worker = fakeBox(PROTOCOL_VERSION, undefined, (method, args) => {
			if (method.startsWith("browser:")) calls.push([method, args]);
		});
		const c = await connect(`ws://127.0.0.1:${worker.port}`);
		try {
			await c.api.browser.selectSession("task", "second-tab", "own");
			await c.api.browser.view("task", "second-tab");
			await c.api.browser.selectSession("task", "second-tab", "preferred");
			expect(calls).toEqual([
				["browser:sessionSelect", ["task", "second-tab", "own"]],
				["browser:view", ["task", true, "second-tab"]],
				["browser:sessionSelect", ["task", "second-tab", "preferred"]],
			]);
		} finally {
			c.close();
			worker.stop(true);
		}
	});

	test("opens a shared host through the phone’s own authenticated connection", async () => {
		const ownerUrl = `ws://127.0.0.1:${level.port}`;
		const worker = fakeBox(PROTOCOL_VERSION, ownerUrl);
		const owner = await connect(ownerUrl);
		const c = await connect(`ws://127.0.0.1:${worker.port}`, {
			browserHost: async (url) => (url === ownerUrl ? owner : undefined),
		});
		try {
			expect((await c.api.browser.view("task")).url).toContain("password=pw123456");
		} finally {
			c.close();
			owner.close();
			worker.stop(true);
		}
	});

	test("boxHost reads IPv4, names and bracketed IPv6", () => {
		expect(boxHost("ws://100.94.46.10:8787")).toBe("100.94.46.10");
		expect(boxHost("ws://box.tail.ts.net:8787/x")).toBe("box.tail.ts.net");
		expect(boxHost("ws://[fd7a::1]:8787")).toBe("[fd7a::1]");
	});
});

// A socket whose far end stops answering, and whose close never completes: what a
// phone holds after its tunnel drops. Nothing here ever fires `onclose`.
describe("a half-open socket", () => {
	let muted = false;
	let slowMs = 0;
	class HalfOpen {
		onopen: (() => void) | null = null;
		onmessage: ((e: { data: string }) => void) | null = null;
		onclose: (() => void) | null = null;
		onerror: (() => void) | null = null;
		constructor() {
			setTimeout(() => this.onopen?.(), 0);
		}
		send(raw: string) {
			if (muted) return;
			const frame = JSON.parse(raw);
			const result =
				frame.method === "system:hello" ? { protocolVersion: PROTOCOL_VERSION, agents: [] } : null;
			setTimeout(
				() =>
					this.onmessage?.({ data: JSON.stringify({ t: "res", id: frame.id, ok: true, result }) }),
				frame.method === "system:hello" ? 0 : slowMs,
			);
		}
		close() {}
	}
	const real = globalThis.WebSocket;
	const dial = (onClose: () => void, log?: (event: string) => void) => {
		muted = false;
		slowMs = 0;
		globalThis.WebSocket = HalfOpen as never;
		return connect("ws://box:8787", {
			onClose,
			log,
			timing: { stallProbeMs: 20, pingTimeoutMs: 20 },
		});
	};
	afterAll(() => {
		globalThis.WebSocket = real;
	});

	test("a call that goes unanswered has the socket probed, then rejects and reports the drop", async () => {
		let drops = 0;
		const c = await dial(() => drops++);
		expect(await c.rpc.call("tasks:list")).toBeNull();
		muted = true;
		const started = Date.now();
		await expect(c.rpc.call("tasks:list")).rejects.toThrow("RPC connection closed");
		expect(drops).toBe(1);
		expect(Date.now() - started).toBeLessThan(1_000);
		// Gone for good: a later call rejects rather than waiting on a reply.
		await expect(c.rpc.call("tasks:list")).rejects.toThrow("RPC connection closed");
		expect(await c.ping()).toBe(false);
		c.close();
		expect(drops).toBe(1);
	});

	test("the log says which call went unanswered, and nothing when the app closes it", async () => {
		const events: string[] = [];
		const c = await dial(
			() => {},
			(e) => events.push(e),
		);
		muted = true;
		await expect(c.rpc.call("tasks:list")).rejects.toThrow("RPC connection closed");
		expect(events).toEqual(["no answer in 20 ms (tasks:list unanswered for 20 ms): socket closed"]);
		const quiet: string[] = [];
		const d = await dial(
			() => {},
			(e) => quiet.push(e),
		);
		d.close();
		expect(quiet).toEqual([]);
	});

	test("a slow call on a socket that still answers carries on", async () => {
		let drops = 0;
		const c = await dial(() => drops++);
		// Slower than the stall wait, so the probe runs; its hello is answered.
		slowMs = 100;
		expect(await c.rpc.call("tasks:list")).toBeNull();
		expect(drops).toBe(0);
		c.close();
	});

	test("closing it is not a drop, and rejects what was in flight", async () => {
		let drops = 0;
		const c = await dial(() => drops++);
		muted = true;
		const pending = c.rpc.call("tasks:list");
		c.close();
		await expect(pending).rejects.toThrow("RPC connection closed");
		expect(drops).toBe(0);
	});
});

// What iOS queued on a socket while it had the app suspended played through the
// board and terminals when it woke, on the thread that also takes touches. Held,
// a connection keeps what comes in for the app to hand over or drop.
describe("held in the background", () => {
	let box: Pushy | null = null;
	let muted = false;
	class Pushy {
		onopen: (() => void) | null = null;
		onmessage: ((e: { data: string }) => void) | null = null;
		onclose: (() => void) | null = null;
		onerror: (() => void) | null = null;
		constructor() {
			box = this;
			setTimeout(() => this.onopen?.(), 0);
		}
		send(raw: string) {
			if (muted) return;
			const frame = JSON.parse(raw);
			const result =
				frame.method === "system:hello" ? { protocolVersion: PROTOCOL_VERSION, agents: [] } : null;
			setTimeout(
				() =>
					this.onmessage?.({ data: JSON.stringify({ t: "res", id: frame.id, ok: true, result }) }),
				0,
			);
		}
		push(seq: number) {
			const payload = { terminalId: "t", seq, data: "x" };
			this.onmessage?.({ data: JSON.stringify({ t: "evt", event: "ptyData", payload }) });
		}
		close() {}
	}
	const real = globalThis.WebSocket;
	const dial = (onClose: () => void = () => {}) => {
		muted = false;
		globalThis.WebSocket = Pushy as never;
		return connect("ws://box:8787", { onClose, timing: { stallProbeMs: 20, pingTimeoutMs: 20 } });
	};
	afterAll(() => {
		globalThis.WebSocket = real;
	});

	test("keeps what comes in while held, and hands it over in order on release", async () => {
		const c = await dial();
		const seen: number[] = [];
		c.api.pty.onData((e) => seen.push(e.seq));
		box?.push(1);
		c.hold();
		box?.push(2);
		box?.push(3);
		expect(seen).toEqual([1]);
		expect(c.release()).toBe(true);
		expect(seen).toEqual([1, 2, 3]);
		box?.push(4);
		expect(seen).toEqual([1, 2, 3, 4]);
		c.close();
	});

	test("a reply still goes through while held: a call made as the app left isn't lost", async () => {
		const c = await dial();
		c.hold();
		expect(await c.rpc.call("tasks:list")).toBeNull();
		expect(c.release()).toBe(true);
		c.close();
	});

	test("a reply while held first hands over the events that came before it", async () => {
		const c = await dial();
		const seen: string[] = [];
		c.api.pty.onData((e) => seen.push(`evt ${e.seq}`));
		c.hold();
		box?.push(1);
		const reply = c.rpc.call("tasks:list").then(() => seen.push("reply"));
		await reply;
		box?.push(2);
		expect(seen).toEqual(["evt 1", "reply"]);
		expect(c.release()).toBe(true);
		expect(seen).toEqual(["evt 1", "reply", "evt 2"]);
		c.close();
	});

	test("past what it keeps, release says to reconnect and hands nothing over", async () => {
		const c = await dial();
		const seen: number[] = [];
		c.api.pty.onData((e) => seen.push(e.seq));
		c.hold();
		for (let i = 0; i <= MAX_HELD_FRAMES; i++) box?.push(i);
		expect(c.release()).toBe(false);
		expect(seen).toEqual([]);
		c.close();
	});

	test("nothing probes a held socket, so a quiet suspension doesn't close it", async () => {
		let drops = 0;
		const c = await dial(() => drops++);
		c.hold();
		muted = true;
		// A call made just before iOS suspends the app: its answer would be kept too.
		void c.rpc.call("tasks:list").catch(() => {});
		await new Promise((r) => setTimeout(r, 100));
		expect(drops).toBe(0);
		expect(c.release()).toBe(true);
		c.close();
	});

	test("once closed, what still arrives on the socket goes nowhere", async () => {
		const c = await dial();
		const seen: number[] = [];
		c.api.pty.onData((e) => seen.push(e.seq));
		c.hold();
		box?.push(1);
		c.close();
		box?.push(2);
		expect(c.release()).toBe(false);
		expect(seen).toEqual([]);
	});
});
