// A connection that says it shows only some terminals (system:hello `ptyScoped`,
// protocol v47) is sent the output of the ones it asked for with pty:watch and no
// others (rpc.ts serveRpc). A connection that never says so is sent everything.
import { describe, expect, it } from "bun:test";
import { CH, type ClientFrame, type ServerFrame } from "@ateam/protocol";
import type { Dispatcher } from "./dispatcher";
import type { Engine } from "./engine";
import { serveRpc } from "./rpc";

function fakeBox() {
	const listeners = new Map<string, Set<(p: unknown) => void>>();
	const engine = {
		on: (event: string, l: (p: unknown) => void) => {
			const set = listeners.get(event) ?? new Set();
			set.add(l);
			listeners.set(event, set);
			return () => set.delete(l);
		},
	} as unknown as Engine;
	const emit = (event: string, payload: unknown) => {
		for (const l of listeners.get(event) ?? []) l(payload);
	};
	const handled: string[] = [];
	const dispatcher = {
		methods: [],
		handle: async (method: string) => {
			handled.push(method);
			return method === CH.systemHello ? { protocolVersion: 47, agents: [] } : undefined;
		},
		release: () => {},
	} as unknown as Dispatcher;
	return { engine, emit, dispatcher, handled };
}

const tick = () => new Promise((r) => setTimeout(r, 2));

function connect(box: ReturnType<typeof fakeBox>) {
	const sent: ServerFrame[] = [];
	let onFrame: (f: ClientFrame) => void = () => {};
	serveRpc(
		box.engine,
		box.dispatcher,
		{
			send: (f) => sent.push(f),
			onFrame: (h) => {
				onFrame = h;
			},
			close: () => {},
		},
		[],
		{},
	);
	let n = 0;
	const call = async (method: string, ...args: unknown[]) => {
		const id = ++n;
		onFrame({ t: "req", id, method, args });
		for (let i = 0; i < 50; i++) {
			const res = sent.find((f) => f.t === "res" && f.id === id);
			if (res?.t === "res") {
				if (!res.ok) throw new Error(res.error);
				return res.result;
			}
			await tick();
		}
		throw new Error(`no reply to ${method}`);
	};
	/** The terminals whose output this connection has been sent, in order. */
	const dataFor = () =>
		sent.flatMap((f) =>
			f.t === "evt" && f.event === "ptyData"
				? [(f.payload as { terminalId: string }).terminalId]
				: [],
		);
	const exits = () =>
		sent.flatMap((f) => (f.t === "evt" && f.event === "ptyExit" ? [f.payload] : []));
	return { call, dataFor, exits };
}

const out = (terminalId: string, seq = 1) => ({ terminalId, data: "x", seq });

describe("a connection that did not scope itself", () => {
	it("is sent every terminal's output, as before v47", async () => {
		const box = fakeBox();
		const c = connect(box);
		await c.call(CH.systemHello);
		box.emit("ptyData", out("a"));
		box.emit("ptyData", out("b"));
		expect(c.dataFor()).toEqual(["a", "b"]);
	});

	it("is still sent everything when it watches a terminal (an unscoped client may call it)", async () => {
		const box = fakeBox();
		const c = connect(box);
		await c.call(CH.systemHello);
		await c.call(CH.ptyWatch, "a");
		box.emit("ptyData", out("a"));
		box.emit("ptyData", out("b"));
		expect(c.dataFor()).toEqual(["a", "b"]);
	});
});

describe("a connection that said ptyScoped in its hello", () => {
	it("is sent no terminal's output until it asks for one", async () => {
		const box = fakeBox();
		const c = connect(box);
		await c.call(CH.systemHello, { ptyScoped: true });
		box.emit("ptyData", out("a"));
		box.emit("ptyData", out("b"));
		expect(c.dataFor()).toEqual([]);
	});

	it("is sent the terminals it watches and no others", async () => {
		const box = fakeBox();
		const c = connect(box);
		await c.call(CH.systemHello, { ptyScoped: true });
		await c.call(CH.ptyWatch, "a");
		box.emit("ptyData", out("a", 1));
		box.emit("ptyData", out("b", 1));
		box.emit("ptyData", out("a", 2));
		expect(c.dataFor()).toEqual(["a", "a"]);
	});

	it("stops being sent a terminal once it lets go of it", async () => {
		const box = fakeBox();
		const c = connect(box);
		await c.call(CH.systemHello, { ptyScoped: true });
		await c.call(CH.ptyWatch, "a");
		box.emit("ptyData", out("a", 1));
		await c.call(CH.ptyUnwatch, "a");
		box.emit("ptyData", out("a", 2));
		expect(c.dataFor()).toEqual(["a"]);
	});

	it("counts watches: two views of one terminal each let go on their own", async () => {
		const box = fakeBox();
		const c = connect(box);
		await c.call(CH.systemHello, { ptyScoped: true });
		await c.call(CH.ptyWatch, "a");
		await c.call(CH.ptyWatch, "a");
		await c.call(CH.ptyUnwatch, "a");
		box.emit("ptyData", out("a", 1));
		expect(c.dataFor()).toEqual(["a"]);
		await c.call(CH.ptyUnwatch, "a");
		box.emit("ptyData", out("a", 2));
		expect(c.dataFor()).toEqual(["a"]);
	});

	it("does not go negative: an unwatch of what was never watched leaves a later watch whole", async () => {
		const box = fakeBox();
		const c = connect(box);
		await c.call(CH.systemHello, { ptyScoped: true });
		// The watch went to a connection that has since dropped; its unwatch arrives here.
		await c.call(CH.ptyUnwatch, "a");
		await c.call(CH.ptyUnwatch, "a");
		await c.call(CH.ptyWatch, "a");
		box.emit("ptyData", out("a"));
		expect(c.dataFor()).toEqual(["a"]);
		await c.call(CH.ptyUnwatch, "a");
		box.emit("ptyData", out("a", 2));
		expect(c.dataFor()).toEqual(["a"]);
	});

	it("is still told when any terminal exits: Mission Control refreshes its tiles on it", async () => {
		const box = fakeBox();
		const c = connect(box);
		await c.call(CH.systemHello, { ptyScoped: true });
		box.emit("ptyExit", { terminalId: "never-watched", exitCode: 0 });
		expect(c.exits()).toEqual([{ terminalId: "never-watched", exitCode: 0 }]);
	});

	it("stays scoped when a later hello leaves the flag out", async () => {
		const box = fakeBox();
		const c = connect(box);
		await c.call(CH.systemHello, { ptyScoped: true });
		await c.call(CH.systemHello);
		box.emit("ptyData", out("a"));
		expect(c.dataFor()).toEqual([]);
	});

	it("only a literal true scopes it", async () => {
		const box = fakeBox();
		const c = connect(box);
		await c.call(CH.systemHello, { ptyScoped: "yes" });
		box.emit("ptyData", out("a"));
		expect(c.dataFor()).toEqual(["a"]);
	});

	it("keeps each connection's watches to itself", async () => {
		const box = fakeBox();
		const phone = connect(box);
		const desktop = connect(box);
		await phone.call(CH.systemHello, { ptyScoped: true });
		await desktop.call(CH.systemHello);
		await phone.call(CH.ptyWatch, "a");
		box.emit("ptyData", out("a"));
		box.emit("ptyData", out("b"));
		expect(phone.dataFor()).toEqual(["a"]);
		expect(desktop.dataFor()).toEqual(["a", "b"]);
	});

	it("answers watch and unwatch itself: they are not the dispatcher's", async () => {
		const box = fakeBox();
		const c = connect(box);
		await c.call(CH.systemHello, { ptyScoped: true });
		await c.call(CH.ptyWatch, "a");
		await c.call(CH.ptyUnwatch, "a");
		expect(box.handled).not.toContain(CH.ptyWatch);
		expect(box.handled).not.toContain(CH.ptyUnwatch);
	});

	it("refuses a watch that names no terminal", async () => {
		const box = fakeBox();
		const c = connect(box);
		await c.call(CH.systemHello, { ptyScoped: true });
		await expect(c.call(CH.ptyWatch)).rejects.toThrow("takes a terminal id");
		await expect(c.call(CH.ptyWatch, "")).rejects.toThrow("takes a terminal id");
		await expect(c.call(CH.ptyUnwatch, 7)).rejects.toThrow("takes a terminal id");
	});
});
