import { EventEmitter } from "node:events";
import { describe, expect, it } from "bun:test";
import { type AteamDb, repo } from "@ateam/db";
import {
	CH,
	type ClientFrame,
	createRpcClient,
	LEAD_ROLE,
	type ServerFrame,
} from "@ateam/protocol";
import { createTestDb } from "../../db/test/helpers/test-db";
import { createDispatcher } from "../src/dispatcher";
import type { Engine } from "../src/engine";
import { serveRpc } from "../src/rpc";
import { WorktreeGuard } from "../src/worktree-guard";

// In-memory transport pair: whatever one side sends, the other receives — the
// stand-in for Electron IPC / SSH stdio, proving the layer is transport-neutral.
function makePair() {
	let toClient: ((f: ServerFrame) => void) | null = null;
	let toServer: ((f: ClientFrame) => void) | null = null;
	const server = {
		send: (f: ServerFrame) => toClient?.(f),
		onFrame: (cb: (f: ClientFrame) => void) => {
			toServer = cb;
		},
		onClose: () => {},
	};
	const client = {
		send: (f: ClientFrame) => toServer?.(f),
		onFrame: (cb: (f: ServerFrame) => void) => {
			toClient = cb;
		},
	};
	return { server, client };
}

// A fake engine with a real emitter: the dispatcher's DB-backed handlers run for
// real, and sendTaskUpdated emits so we can assert events reach the client.
function makeEngine(db: AteamDb): Engine {
	const ee = new EventEmitter();
	return {
		services: {
			db,
			pty: { has: () => false },
			mergeQueue: {},
			loopRunner: { describe: () => [] },
			pendingSeeds: new Map(),
			worktreeGuard: new WorktreeGuard(),
		},
		on: (event: string, cb: (p: unknown) => void) => {
			ee.on(event, cb);
			return () => ee.off(event, cb);
		},
		sendTaskUpdated: (id: string) => ee.emit("taskUpdated", { id }),
		sendTaskRemoved: (id: string) => ee.emit("taskRemoved", id),
		sendLoopsUpdated: () => ee.emit("loopsUpdated", []),
		ptyReady: () => Promise.resolve(),
	} as unknown as Engine;
}

function seedTask(db: AteamDb) {
	const project = repo.upsertProject(db, { repoPath: "/r/a", name: "A" });
	const task = repo.createTask(db, {
		projectId: project!.id,
		name: "t",
		slug: "t",
		branch: "t",
		baseBranch: "main",
		worktreePath: "/r/a/w/t",
	});
	return { projectId: project!.id, task };
}

describe("serveRpc + createRpcClient over an in-memory transport", () => {
	it("round-trips a request through the real dispatcher", async () => {
		const db = createTestDb();
		const engine = makeEngine(db);
		const { server, client } = makePair();
		serveRpc(engine, createDispatcher(engine), server);
		const rpc = createRpcClient(client);

		const { projectId, task } = seedTask(db);
		const listed = (await rpc.call(CH.tasksList, [projectId])) as Array<{ id: string }>;
		expect(listed.map((t) => t.id)).toEqual([task.id]);
	});

	it("rejects an unknown method with the server's error", async () => {
		const engine = makeEngine(createTestDb());
		const { server, client } = makePair();
		serveRpc(engine, createDispatcher(engine), server);
		const rpc = createRpcClient(client);
		expect(rpc.call("nope:nope", [])).rejects.toThrow(/Unknown method/);
	});

	it("delivers engine events triggered by a call as notifications", async () => {
		const db = createTestDb();
		const engine = makeEngine(db);
		const { server, client } = makePair();
		serveRpc(engine, createDispatcher(engine), server);
		const rpc = createRpcClient(client);

		const { task } = seedTask(db);
		const events: Array<{ id: string }> = [];
		rpc.on("taskUpdated", (p) => events.push(p as { id: string }));

		const moved = (await rpc.call(CH.tasksSetColumn, [task.id, "review"])) as { column: string };
		expect(moved.column).toBe("review");
		// The setColumn handler's sendTaskUpdated must reach the client as an event.
		expect(events.map((e) => e.id)).toContain(task.id);
	});

	it("tells the client a task is gone when it is removed", async () => {
		const engine = makeEngine(createTestDb());
		const { server, client } = makePair();
		serveRpc(engine, createDispatcher(engine), server);
		const rpc = createRpcClient(client);

		const removed: unknown[] = [];
		rpc.on("taskRemoved", (p) => removed.push(p));
		// What a delete, a cleanup and an idle archive all emit on the engine.
		engine.sendTaskRemoved("t-1");
		expect(removed).toEqual(["t-1"]);
	});

	it("stops delivering events after dispose", async () => {
		const db = createTestDb();
		const engine = makeEngine(db);
		const { server, client } = makePair();
		const dispose = serveRpc(engine, createDispatcher(engine), server);
		const rpc = createRpcClient(client);

		const { task } = seedTask(db);
		const events: string[] = [];
		rpc.on("taskUpdated", () => events.push("hit"));

		dispose(); // client disconnected — subscriptions freed
		engine.sendTaskUpdated(task.id);
		expect(events).toEqual([]);
	});

	it("cancels a pending peerChatEvents subscription when unsubscribe arrives before auth resolves", async () => {
		const engine = makeEngine(createTestDb());
		const { server, client } = makePair();
		let resolveAuth: ((off: () => void) => void) | null = null;
		let emitEvent: ((event: unknown) => void) | null = null;
		let unsubCount = 0;
		serveRpc(engine, createDispatcher(engine), server, [], {
			link: { name: "fallback" },
			peerChat: async () => ({ version: "v1", snapshot: { items: [], busy: false, more: false } }),
			peerChatEvents: async (_id, _key, emit) => {
				emitEvent = emit;
				return await new Promise<() => void>((resolve) => {
					resolveAuth = resolve;
				});
			},
		});
		const rpc = createRpcClient(client);
		const received: unknown[] = [];
		rpc.on(LEAD_ROLE.mainChatEvent, (p) => received.push(p));

		// First snapshot starts awaiting peerChatEvents authorization.
		const snap = rpc.call(LEAD_ROLE.peerChat, ["pair-1", "key-1", { op: "snapshot", count: 10 }]);
		await Promise.resolve();
		expect(resolveAuth).not.toBeNull();

		// Unsubscribe arrives before peerChatEvents finishes resolving.
		await rpc.call(LEAD_ROLE.peerChat, ["pair-1", "key-1", { op: "unsubscribe" }]);

		// Authorization now resolves: the returned listener must be cleaned up immediately.
		resolveAuth!(() => {
			unsubCount++;
		});
		await snap;
		expect(unsubCount).toBe(1);

		// Any subsequent emission must not be forwarded to the fallback link.
		emitEvent?.({ type: "busy", busy: true });
		expect(received).toEqual([]);

		// Unsubscribing unknown pairs is a no-op and does not interfere with later valid subscriptions.
		await rpc.call(LEAD_ROLE.peerChat, ["unknown-pair", "key-1", { op: "unsubscribe" }]);
	});

	it("stops forwarding mainChatEvent and unsubscribes when a connection narrows to a link", async () => {
		const engine = makeEngine(createTestDb());
		const { server, client } = makePair();
		let emitMain: ((event: string, payload: unknown) => void) | null = null;
		let dropped = 0;
		const mainChatExt = {
			methods: [LEAD_ROLE.mainChat],
			handle: async () => ({ version: "v1", snapshot: { items: [], busy: false, more: false } }),
			subscribe: (send: (event: string, payload: unknown) => void) => {
				emitMain = send;
				return () => {
					dropped++;
				};
			},
		};
		serveRpc(engine, createDispatcher(engine), server, [mainChatExt]);
		const rpc = createRpcClient(client);
		const events: unknown[] = [];
		rpc.on(LEAD_ROLE.mainChatEvent, (p) => events.push(p));

		await rpc.call(LEAD_ROLE.mainChat, ["pair-1", { op: "snapshot" }]);
		emitMain?.(LEAD_ROLE.mainChatEvent, { id: "pair-1", event: { type: "busy", busy: true } });
		expect(events).toHaveLength(1);

		// Narrow the same connection to a box link via hello({ link: true }).
		await rpc.call(CH.systemHello, [{ link: true }]);
		expect(dropped).toBe(1);
		emitMain?.(LEAD_ROLE.mainChatEvent, { id: "pair-1", event: { type: "busy", busy: false } });
		expect(events).toHaveLength(1);
	});

	it("unsubscribes mainChatExtension when client sends mainChat unsubscribe", async () => {
		const engine = makeEngine(createTestDb());
		const { server, client } = makePair();
		let emitMain: ((event: string, payload: unknown) => void) | null = null;
		let dropped = 0;
		const mainChatExt = {
			methods: [LEAD_ROLE.mainChat],
			handle: async () => ({ version: "v1", snapshot: { items: [], busy: false, more: false } }),
			subscribe: (send: (event: string, payload: unknown) => void) => {
				emitMain = send;
				return () => {
					dropped++;
				};
			},
		};
		serveRpc(engine, createDispatcher(engine), server, [mainChatExt]);
		const rpc = createRpcClient(client);
		const events: unknown[] = [];
		rpc.on(LEAD_ROLE.mainChatEvent, (p) => events.push(p));

		await rpc.call(LEAD_ROLE.mainChat, ["pair-1", { op: "snapshot" }]);
		emitMain?.(LEAD_ROLE.mainChatEvent, { id: "pair-1", event: { type: "busy", busy: true } });
		expect(events).toHaveLength(1);

		await rpc.call(LEAD_ROLE.mainChat, ["pair-1", { op: "unsubscribe" }]);
		expect(dropped).toBe(1);
		emitMain?.(LEAD_ROLE.mainChatEvent, { id: "pair-1", event: { type: "busy", busy: false } });
		expect(events).toHaveLength(1);
	});

	it("honors mainChat unsubscribe while a snapshot is still in flight", async () => {
		const engine = makeEngine(createTestDb());
		const { server, client } = makePair();
		let resolveSnap: ((v: unknown) => void) | null = null;
		let emitMain: ((event: string, payload: unknown) => void) | null = null;
		let dropped = 0;
		const mainChatExt = {
			methods: [LEAD_ROLE.mainChat],
			handle: async () =>
				await new Promise((resolve) => {
					resolveSnap = resolve;
				}),
			subscribe: (send: (event: string, payload: unknown) => void) => {
				emitMain = send;
				return () => {
					dropped++;
				};
			},
		};
		serveRpc(engine, createDispatcher(engine), server, [mainChatExt]);
		const rpc = createRpcClient(client);
		const events: unknown[] = [];
		rpc.on(LEAD_ROLE.mainChatEvent, (p) => events.push(p));

		const snap = rpc.call(LEAD_ROLE.mainChat, ["pair-1", { op: "snapshot" }]);
		await Promise.resolve();
		await rpc.call(LEAD_ROLE.mainChat, ["pair-1", { op: "unsubscribe" }]);
		resolveSnap!({ version: "v1", snapshot: { items: [], busy: false, more: false } });
		await snap;

		expect(dropped).toBe(1);
		emitMain?.(LEAD_ROLE.mainChatEvent, { id: "pair-1", event: { type: "busy", busy: true } });
		expect(events).toHaveLength(0);
	});

	it("preserves a shared peerChatEvents subscription when one concurrent request fails after another succeeds", async () => {
		const engine = makeEngine(createTestDb());
		const { server, client } = makePair();
		let rejectFirst: ((err: Error) => void) | null = null;
		let emitEvent: ((event: unknown) => void) | null = null;
		let unsubCount = 0;
		let callCount = 0;
		serveRpc(engine, createDispatcher(engine), server, [], {
			link: { name: "fallback" },
			peerChat: async () => {
				callCount++;
				if (callCount === 1) {
					return await new Promise((_, reject) => {
						rejectFirst = reject;
					});
				}
				return { version: "v1", snapshot: { items: [], busy: false, more: false } };
			},
			peerChatEvents: async (_id, _key, emit) => {
				emitEvent = emit;
				return () => {
					unsubCount++;
				};
			},
		});
		const rpc = createRpcClient(client);
		const received: unknown[] = [];
		rpc.on(LEAD_ROLE.mainChatEvent, (p) => received.push(p));

		const first = rpc.call(LEAD_ROLE.peerChat, ["pair-1", "key-1", { op: "snapshot", count: 10 }]);
		await Promise.resolve();
		await rpc.call(LEAD_ROLE.peerChat, ["pair-1", "key-1", { op: "snapshot", count: 10 }]);
		rejectFirst!(new Error("transient failure"));
		await expect(first).rejects.toThrow("transient failure");

		expect(unsubCount).toBe(0);
		emitEvent?.({ type: "busy", busy: true });
		expect(received).toEqual([{ id: "pair-1", event: { type: "busy", busy: true } }]);
	});

	it("does not start live event subscriptions on one-shot history reads (live: false or older)", async () => {
		const engine = makeEngine(createTestDb());
		const { server, client } = makePair();
		let extSubs = 0;
		const mainChatExt = {
			methods: [LEAD_ROLE.mainChat],
			handle: async () => ({ version: "v1", snapshot: { items: [], busy: false, more: false } }),
			subscribe: () => {
				extSubs++;
				return () => {};
			},
		};
		serveRpc(engine, createDispatcher(engine), server, [mainChatExt]);
		const rpc = createRpcClient(client);

		await rpc.call(LEAD_ROLE.mainChat, ["pair-1", { op: "snapshot", count: 20, live: false }]);
		await rpc.call(LEAD_ROLE.mainChat, ["pair-1", { op: "older", before: "1", count: 20 }]);
		expect(extSubs).toBe(0);

		const peerPair = makePair();
		let peerSubs = 0;
		serveRpc(engine, createDispatcher(engine), peerPair.server, [], {
			link: { name: "fallback" },
			peerChat: async () => ({ version: "v1", snapshot: { items: [], busy: false, more: false } }),
			peerChatEvents: async () => {
				peerSubs++;
				return () => {};
			},
		});
		const peerRpc = createRpcClient(peerPair.client);
		await peerRpc.call(LEAD_ROLE.peerChat, [
			"pair-1",
			"key-1",
			{ op: "snapshot", count: 20, live: false },
		]);
		await peerRpc.call(LEAD_ROLE.peerChat, [
			"pair-1",
			"key-1",
			{ op: "older", before: "1", count: 20 },
		]);
		expect(peerSubs).toBe(0);
	});
});
