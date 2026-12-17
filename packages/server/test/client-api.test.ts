import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { type AteamDb, repo } from "@ateam/db";
import {
	buildAteamApi,
	CH,
	createRpcClient,
	type NativeClientApi,
	type RpcClient,
	serverHandshake,
} from "@ateam/protocol";
import { createTestDb } from "../../db/test/helpers/test-db";
import { createDispatcher } from "../src/dispatcher";
import type { Engine } from "../src/engine";
import { serveRpc } from "../src/rpc";
import { streamClientTransport, streamServerTransport } from "../src/transport/stream";
import { WorktreeGuard } from "../src/worktree-guard";

// Same fake engine as stream.test.ts: enough services for the dispatcher's
// read/update paths, with sendTaskUpdated wired to actually emit the event.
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
		ptyReady: () => Promise.resolve(),
		sendTaskUpdated: (id: string) => {
			const task = repo.getTask(db, id);
			if (task) ee.emit("taskUpdated", { id: task.id, column: task.column });
		},
		sendLoopsUpdated: () => ee.emit("loopsUpdated", []),
	} as unknown as Engine;
}

// The native slice is unreachable over RPC; assert buildAteamApi delegates to it
// verbatim rather than inventing a value.
const native: NativeClientApi = {
	pathForFile: () => "/native/path",
	pick: async () => "/native/pick",
	pickFiles: async () => ["/native/a"],
	attachImages: async () => ({ mode: "ctrlv" as const }),
	attachClipboardImage: async () => ({ mode: "none" as const }),
	deliverFiles: async (_terminalId, paths) => ({ paths }),
};

describe("buildAteamApi over a live serveRpc/dispatcher (the client's view)", () => {
	it("round-trips typed calls and streams task/loop events", async () => {
		const db = createTestDb();
		const engine = makeEngine(db);
		const c2s = new PassThrough();
		const s2c = new PassThrough();
		serveRpc(engine, createDispatcher(engine), streamServerTransport(c2s, s2c));
		const api = buildAteamApi(createRpcClient(streamClientTransport(s2c, c2s)), native);

		const project = repo.upsertProject(db, { repoPath: "/r/a", name: "A" });
		const task = repo.createTask(db, {
			projectId: project!.id,
			name: "t",
			slug: "t",
			branch: "t",
			baseBranch: "main",
			worktreePath: "/r/a/w/t",
		});

		// Push event → client subscription.
		const updated: string[] = [];
		api.events.onTaskUpdated((t) => updated.push(t.id));

		// A typed request returns the DTO shape, not `unknown`.
		const listed = await api.tasks.list(project!.id);
		expect(listed.map((t) => t.id)).toEqual([task.id]);

		const moved = await api.tasks.setColumn(task.id, "review");
		expect(moved.column).toBe("review");
		expect(updated).toContain(task.id);

		// Loops path resolves (empty from the fake runner) and doesn't hang.
		expect(await api.loops.list()).toEqual([]);
	});

	it("delegates client-native methods to the native adapter, not RPC", async () => {
		const db = createTestDb();
		const engine = makeEngine(db);
		const c2s = new PassThrough();
		const s2c = new PassThrough();
		serveRpc(engine, createDispatcher(engine), streamServerTransport(c2s, s2c));
		const api = buildAteamApi(createRpcClient(streamClientTransport(s2c, c2s)), native);

		expect(api.utils.pathForFile(new File([], "x"))).toBe("/native/path");
		expect(await api.projects.pick()).toBe("/native/pick");
		expect(await api.utils.pickFiles()).toEqual(["/native/a"]);
		expect(await api.utils.attachImages("t1", null)).toEqual({ mode: "ctrlv" });
		expect(await api.utils.attachClipboardImage("t1")).toEqual({ mode: "none" });
	});
});

describe("githubAccess over the wire (v25)", () => {
	it("routes check and connect to the engine, and a bad paste comes back as a sentence", async () => {
		const db = createTestDb();
		const engine = makeEngine(db);
		const c2s = new PassThrough();
		const s2c = new PassThrough();
		serveRpc(engine, createDispatcher(engine), streamServerTransport(c2s, s2c));
		const api = buildAteamApi(createRpcClient(streamClientTransport(s2c, c2s)), native);

		// Nothing here reaches GitHub: names that aren't owner/name are never probed,
		// and a project with no GitHub identity is not one of the box's repos to check.
		repo.upsertProject(db, { repoPath: "/r/a", name: "A" });
		expect(await api.githubAccess.check(["../etc", "not a repo"])).toEqual([]);
		expect(await api.githubAccess.check()).toEqual([]);
		await expect(api.githubAccess.connect("my token")).rejects.toThrow(
			"doesn't look like a GitHub token",
		);
	});
});

// An RpcClient that only records what it was asked, and answers as told.
function stubRpc(answer: (method: string, args: unknown[]) => Promise<unknown> = async () => {}) {
	const calls: { method: string; args: unknown[] }[] = [];
	const rpc = {
		call: (method: string, args: unknown[] = []) => {
			calls.push({ method, args });
			return answer(method, args);
		},
		on: () => () => {},
	} as unknown as RpcClient;
	return { rpc, calls };
}

describe("serverHandshake's hello (v47 ptyScoped)", () => {
	it("sends nothing it was not given, as before", async () => {
		const a = stubRpc();
		await serverHandshake(a.rpc);
		expect(a.calls).toEqual([{ method: CH.systemHello, args: [] }]);
		const b = stubRpc();
		await serverHandshake(b.rpc, undefined, undefined, false);
		expect(b.calls).toEqual([{ method: CH.systemHello, args: [] }]);
	});

	it("says ptyScoped only when asked to, next to the token and time zone", async () => {
		const a = stubRpc();
		await serverHandshake(a.rpc, undefined, undefined, true);
		expect(a.calls[0]?.args).toEqual([{ ptyScoped: true }]);
		const b = stubRpc();
		await serverHandshake(b.rpc, "tok", "Europe/Rome", true);
		expect(b.calls[0]?.args).toEqual([{ token: "tok", timeZone: "Europe/Rome", ptyScoped: true }]);
		const c = stubRpc();
		await serverHandshake(c.rpc, "tok");
		expect(c.calls[0]?.args).toEqual([{ token: "tok" }]);
	});
});

describe("pty.watch (v47)", () => {
	it("asks the box, and its release lets go once", async () => {
		const { rpc, calls } = stubRpc();
		const api = buildAteamApi(rpc, native);
		const release = await api.pty.watch("t1");
		expect(calls).toEqual([{ method: CH.ptyWatch, args: ["t1"] }]);
		release();
		release();
		expect(calls).toEqual([
			{ method: CH.ptyWatch, args: ["t1"] },
			{ method: CH.ptyUnwatch, args: ["t1"] },
		]);
	});

	it("resolves on a box before v47, which sends every terminal anyway, and asks nothing more", async () => {
		const { rpc, calls } = stubRpc(async (method) => {
			throw new Error(`Unknown method: ${method}`);
		});
		const api = buildAteamApi(rpc, native);
		const release = await api.pty.watch("t1");
		release();
		expect(calls).toEqual([{ method: CH.ptyWatch, args: ["t1"] }]);
	});

	it("takes a wrapped or non-Error 'Unknown method' for the same old box", async () => {
		const wrapped = stubRpc(async () => {
			throw new Error("box a: Unknown method: pty:watch");
		});
		await buildAteamApi(wrapped.rpc, native).pty.watch("t1");
		const plain = stubRpc(async () => {
			throw "Unknown method: pty:watch";
		});
		await buildAteamApi(plain.rpc, native).pty.watch("t1");
	});

	it("rejects on any other failure: the terminal would then never be sent", async () => {
		const { rpc } = stubRpc(async () => {
			throw new Error("RPC connection closed");
		});
		const api = buildAteamApi(rpc, native);
		await expect(api.pty.watch("t1")).rejects.toThrow("RPC connection closed");
	});

	it("does not fail when the release finds the connection gone", async () => {
		const { rpc } = stubRpc(async (method) => {
			if (method === CH.ptyUnwatch) throw new Error("RPC connection closed");
		});
		const api = buildAteamApi(rpc, native);
		const release = await api.pty.watch("t1");
		release();
		await Promise.resolve(); // the swallowed rejection must not surface as unhandled
	});

	it("over a live serveRpc: a scoped client is sent the terminals it watches and no others", async () => {
		const db = createTestDb();
		const ee = new EventEmitter();
		const engine = makeEngine(db);
		(engine as unknown as { on: unknown }).on = (event: string, cb: (p: unknown) => void) => {
			ee.on(event, cb);
			return () => ee.off(event, cb);
		};
		const c2s = new PassThrough();
		const s2c = new PassThrough();
		serveRpc(engine, createDispatcher(engine), streamServerTransport(c2s, s2c));
		const rpc = createRpcClient(streamClientTransport(s2c, c2s));
		const api = buildAteamApi(rpc, native);
		await serverHandshake(rpc, undefined, undefined, true);

		const got: string[] = [];
		api.pty.onData((e) => got.push(e.terminalId));
		const chunk = (terminalId: string, seq: number) => ({ terminalId, data: "x", seq });

		ee.emit("ptyData", chunk("a", 1));
		const release = await api.pty.watch("a");
		ee.emit("ptyData", chunk("a", 2));
		ee.emit("ptyData", chunk("b", 1));
		await new Promise((r) => setTimeout(r, 5));
		expect(got).toEqual(["a"]);

		release();
		await new Promise((r) => setTimeout(r, 5));
		ee.emit("ptyData", chunk("a", 3));
		await new Promise((r) => setTimeout(r, 5));
		expect(got).toEqual(["a"]);
	});
});
