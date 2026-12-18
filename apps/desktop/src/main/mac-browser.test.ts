import { expect, setSystemTime, test } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { MacBrowser } from "./mac-browser";

const a = { taskId: randomUUID(), terminalId: randomUUID() };
const b = { taskId: randomUUID(), terminalId: randomUUID() };
const raw = JSON.stringify({
	jsonrpc: "2.0",
	id: 1,
	method: "tools/call",
	params: { name: "tabs_list" },
});

function fixture() {
	let awake = true;
	let connection = randomUUID();
	const sent: string[] = [];
	let asked = 0;
	const host = new MacBrowser(
		(request) => {
			if (request) asked++;
		},
		() => awake,
		async (scope) => {
			sent.push(scope);
			return { body: "{}", status: 200 };
		},
		async () => connection,
	);
	const call = (who = a, body = raw) =>
		host.call(
			"box",
			who,
			body,
			async () => "Check page",
			() => true,
		);
	const pending = async (who = a) => {
		await Bun.sleep(0);
		const request = host.list().find((item) => item.terminalId === who.terminalId);
		if (!request) throw new Error("Missing request");
		return request.id;
	};
	return {
		host,
		sent,
		asked: () => asked,
		reconnect: () => {
			connection = randomUUID();
		},
		call,
		pending,
		lock: () => {
			awake = false;
			host.end();
		},
		wake: () => {
			awake = true;
		},
	};
}

test("two tasks and a second terminal of the same task need separate decisions", async () => {
	const { host, call, sent, pending } = fixture();
	try {
		const first = call();
		const id = await pending();
		expect(sent).toHaveLength(0);
		host.decide(id, true);
		await first;
		await call();
		const second = call(b);
		const bId = await pending(b);
		expect(sent).toHaveLength(2);
		expect(sent[0]).toBe(sent[1]);
		host.decide(bId, true);
		await second;
		expect(sent[2]).not.toBe(sent[0]);
		const sibling = { ...b, taskId: a.taskId, terminalId: randomUUID() };
		const third = call(sibling);
		host.decide(await pending(sibling), false);
		await expect(third).rejects.toThrow("declined");
		expect(sent).toHaveLength(3);
	} finally {
		host.end();
	}
});

test("Stop, session exit, lock and wake, and a restart require fresh approval", async () => {
	const { host, call, sent, pending, lock, wake } = fixture();
	for (const reason of ["stop", "lock", "exit"]) {
		const running = call();
		const id = await pending();
		host.decide(id, true);
		await running;
		if (reason === "stop") host.decide(id, false);
		if (reason === "exit") host.sessionEnded("box", a.terminalId);
		if (reason === "lock") {
			lock();
			await expect(call()).rejects.toThrow("unavailable");
			wake();
		}
		expect(host.list()).toEqual([]);
		expect(() => host.decide(id, true)).toThrow("ended");
	}
	expect(
		new MacBrowser(
			() => {},
			() => true,
		).list(),
	).toEqual([]);
	// After Stop and after a lock, the next Allow finds the session's own tab
	// group again. Once the session has ended, its group is not handed out.
	const after = call();
	host.decide(await pending(), true);
	await after;
	expect(sent).toHaveLength(4);
	expect(sent[1]).toBe(sent[0]);
	expect(sent[2]).toBe(sent[0]);
	expect(sent[3]).not.toBe(sent[0]);
	host.end();
});

test("expiry is enforced even if the OS delays timers", async () => {
	const { host, call, pending, sent } = fixture();
	try {
		const first = call();
		host.decide(await pending(), true);
		await first;
		const [allowed] = host.list();
		assert(allowed);
		setSystemTime(new Date(allowed.expiresAt + 1));
		const after = call();
		await Bun.sleep(0);
		const [renewed] = host.list();
		assert(renewed);
		expect(renewed.state).toBe("pending");
		host.decide(renewed.id, false);
		await expect(after).rejects.toThrow();
		expect(sent).toHaveLength(1);
	} finally {
		host.end();
		setSystemTime();
	}
});

test("MCP discovery needs no approval, and raw JSON-RPC batches are refused", async () => {
	const { host, call, sent } = fixture();
	await call(a, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
	expect(host.list()).toEqual([]);
	await expect(call(a, `[${raw}]`)).rejects.toThrow("Unknown");
	expect(sent).toHaveLength(1);
});

test("Stop during dispatch aborts the request and suppresses a late reply", async () => {
	let finish!: () => void;
	let signal: AbortSignal | undefined;
	const dispatching = new Promise<void>((resolve) => {
		finish = resolve;
	});
	let began!: () => void;
	const started = new Promise<void>((resolve) => {
		began = resolve;
	});
	const host = new MacBrowser(
		() => {},
		() => true,
		async (_scope, _raw, cancel) => {
			signal = cancel;
			began();
			await dispatching;
			return { status: 200, body: "late result" };
		},
		async () => "test-connection",
	);
	const operation = host.call(
		"box",
		a,
		raw,
		async () => "First",
		() => true,
	);
	await Bun.sleep(0);
	const [request] = host.list();
	assert(request);
	const id = request.id;
	host.decide(id, true);
	await started;
	host.decide(id, false);
	expect(signal?.aborted).toBe(true);
	finish();
	await expect(operation).rejects.toThrow("ended");
});

test("a cancelled read leaves its prompt up for the retry; changing Chrome requires new consent", async () => {
	const { host, call, sent, pending, reconnect, asked } = fixture();
	const abandoned = call();
	const id = await pending();
	const rejected = abandoned.then(() => "", (err) => err.message);
	await call(
		a,
		JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }),
	);
	expect(await rejected).toContain("ended");
	expect(sent).toHaveLength(0);
	// The agent's client gave up waiting; its retry joins the same prompt.
	const first = call();
	expect(await pending()).toBe(id);
	expect(asked()).toBe(1);
	host.decide(id, true);
	await first;
	reconnect();
	const second = call();
	host.decide(await pending(), false);
	await expect(second).rejects.toThrow();
	expect(sent).toHaveLength(1);
});

test("a dropped box connection ends the calls in flight, not the grant or a waiting request", async () => {
	const { host, call, sent, pending, asked } = fixture();
	try {
		const waiting = call();
		const id = await pending();
		const dropped = waiting.then(
			() => "",
			(err) => err.message,
		);
		host.disconnected("box");
		expect(await dropped).toContain("ended");
		expect(host.list().map((s) => s.id)).toEqual([id]);
		const retry = call();
		expect(await pending()).toBe(id);
		host.decide(id, true);
		await retry;
		host.disconnected("box");
		await call();
		expect(host.list().map((s) => [s.id, s.state])).toEqual([[id, "allowed"]]);
		expect(sent).toHaveLength(2);
		expect(sent[1]).toBe(sent[0]);
		expect(asked()).toBe(1);
	} finally {
		host.end();
	}
});

test("a dropped box connection aborts a dispatch in flight", async () => {
	let signal: AbortSignal | undefined;
	let began!: () => void;
	const started = new Promise<void>((resolve) => {
		began = resolve;
	});
	const host = new MacBrowser(
		() => {},
		() => true,
		async (_scope, _raw, cancel) => {
			signal = cancel;
			began();
			await new Promise((resolve) => cancel.addEventListener("abort", resolve));
			return { status: 200, body: "late result" };
		},
		async () => "test-connection",
	);
	const operation = host.call(
		"box",
		a,
		raw,
		async () => "First",
		() => true,
	);
	await Bun.sleep(0);
	const [request] = host.list();
	assert(request);
	host.decide(request.id, true);
	await started;
	host.disconnected("other box");
	expect(signal?.aborted).toBe(false);
	host.disconnected("box");
	expect(signal?.aborted).toBe(true);
	await expect(operation).rejects.toThrow("ended");
	expect(host.list().map((s) => s.state)).toEqual(["allowed"]);
	host.end();
});

test("a session with a live grant keeps its tab group when the remembered list is full", async () => {
	const { host, call, sent, pending } = fixture();
	try {
		const first = call();
		const id = await pending();
		host.decide(id, true);
		await first;
		// 256 other sessions ask and are declined, filling the remembered list.
		for (let i = 0; i < 256; i++) {
			const other = { taskId: randomUUID(), terminalId: randomUUID() };
			const asking = call(other).catch(() => {});
			host.decide(await pending(other), false);
			await asking;
		}
		host.decide(id, false);
		const again = call();
		host.decide(await pending(), true);
		await again;
		expect(sent).toHaveLength(2);
		expect(sent[1]).toBe(sent[0]);
	} finally {
		host.end();
	}
});
