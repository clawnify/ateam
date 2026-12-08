import { describe, expect, it } from "bun:test";
import { LEAD_CH, LEAD_ROLE, type LeadRole, type RpcClient } from "@ateam/protocol";
import { mainChatClient } from "./main-chat";
import { resolveLeadRole } from "./lead-role";

describe("the phone's shared Lead", () => {
	const pair = { id: "pair", main: "Laptop", fallback: "Sprite", mac: true };
	const observerKey = "first:8787";
	const fallbackKey = "second:8787";
	const keys = [observerKey, fallbackKey];
	const binding = { key: fallbackKey, pair };
	const row = (key: string, self: string, active: LeadRole["active"]) => ({
		key,
		role: { pair, self, active },
	});

	it("shows the Mac, then opens the fallback's own connection even with different phone names", () => {
		const report = row(fallbackKey, "Sprite", "main");
		const other = row(observerKey, "Observer", "fallback");
		expect(resolveLeadRole([other, report], keys, null).target).toMatchObject({
			key: null,
			label: "Main Lead on Laptop",
		});
		expect(
			resolveLeadRole([other, row(fallbackKey, "Sprite", "fallback")], keys, binding).target,
		).toEqual({
			key: fallbackKey,
			label: "Fallback Lead on Sprite",
			chatKey: JSON.stringify([pair.id, "fallback"]),
		});
	});
	it("opens the main through the fallback and keeps takeover bound to the pair", () => {
		const main = row(fallbackKey, "Sprite", "main");
		const report = {
			...main,
			role: { ...main.role, relay: true as const, control: true as const },
		};
		expect(resolveLeadRole([report], keys, binding).target).toMatchObject({
			key: fallbackKey,
			relay: pair.id,
			control: { key: fallbackKey, pairId: pair.id, target: "fallback" },
		});
		const held = {
			...report,
			role: { ...report.role, active: "fallback" as const, held: true as const },
		};
		const own = resolveLeadRole([held], keys, binding).target;
		expect(own?.mainHistory).toMatchObject({
			key: fallbackKey,
			relay: pair.id,
			chatKey: JSON.stringify([pair.id, "main"]),
		});
		expect(own?.relay).toBeUndefined();
		expect(own?.control?.target).toBe("main");
	});
	it("relays chat actions, history reads, and live events through the fallback", async () => {
		const calls: unknown[] = [];
		const handlers = new Map<string, (payload: unknown) => void>();
		const rpc: RpcClient = {
			call: async (method, args) => {
				calls.push([method, args]);
			},
			on: (event, fn) => {
				handlers.set(event, fn);
				return () => handlers.delete(event);
			},
		};
		const chat = mainChatClient(rpc, pair.id);
		const received: unknown[] = [];
		const off = chat.onEvent((e) => received.push(e));
		handlers.get(LEAD_ROLE.mainChatEvent)?.({
			id: "other",
			event: { type: "delta", text: "skip" },
		});
		handlers.get(LEAD_ROLE.mainChatEvent)?.({
			id: pair.id,
			event: { type: "delta", text: "live" },
		});
		off();
		handlers.get(LEAD_ROLE.mainChatEvent)?.({
			id: pair.id,
			event: { type: "delta", text: "after" },
		});
		await chat.send("For the main");
		await chat.interrupt();
		await chat.older("first", 20);
		expect(received).toEqual([{ type: "delta", text: "live" }]);
		expect(calls).toEqual([
			[
				LEAD_ROLE.mainChat,
				[pair.id, { op: "rpc", method: LEAD_CH.send, args: ["For the main", []], live: false }],
			],
			[LEAD_ROLE.mainChat, [pair.id, { op: "unsubscribe" }]],
			[
				LEAD_ROLE.mainChat,
				[pair.id, { op: "rpc", method: LEAD_CH.interrupt, args: [], live: false }],
			],
			[LEAD_ROLE.mainChat, [pair.id, { op: "older", before: "first", count: 20 }]],
		]);
	});
	it("enables full control and forwards relaySession when the fallback reports relayControl", () => {
		const writable = {
			key: fallbackKey,
			role: {
				pair,
				self: pair.fallback,
				active: "main" as const,
				relay: true as const,
				relayControl: true as const,
				relaySession: "session-1",
			},
		};
		const target = resolveLeadRole([writable], keys, null).target;
		expect(target).toMatchObject({ key: fallbackKey, relay: pair.id, relaySession: "session-1" });
		expect(target?.readOnly).toBeUndefined();
	});
	it("keeps a main conversation's draft key across direct, relayed and offline reads", () => {
		const boxPair = { ...pair, mac: false };
		const direct = {
			key: observerKey,
			role: { pair: boxPair, self: pair.main, active: "main" as const, control: true as const },
		};
		const fallback = {
			key: fallbackKey,
			role: { pair: boxPair, self: pair.fallback, active: "main" as const, relay: true as const },
		};
		const key = resolveLeadRole([direct, fallback], keys, null).target?.chatKey;
		expect(key).toBe(JSON.stringify([pair.id, "main"]));
		expect(resolveLeadRole([fallback], keys, null).target).toMatchObject({
			chatKey: key,
			readOnly: true,
		});
		expect(
			resolveLeadRole([{ ...direct, role: { ...direct.role, active: null } }], keys, null).target
				?.chatKey,
		).toBe(key);
	});
	it("offers offline control only on the configured box main", () => {
		const main = {
			key: observerKey,
			role: {
				pair: { ...pair, mac: false },
				self: pair.main,
				active: null,
				control: true as const,
			},
		};
		expect(resolveLeadRole([main], keys, binding).target).toMatchObject({
			key: observerKey,
			readOnly: true,
			control: { key: observerKey, target: "main" },
		});
		expect(
			resolveLeadRole([{ ...main, role: { ...main.role, self: "another box" } }], keys, binding)
				.target?.control,
		).toBeUndefined();
	});
	it("keeps the authority through an outage and returns to local selection when it removes the pair", () => {
		expect(resolveLeadRole([{ key: observerKey, role: null }], keys, binding)).toMatchObject({
			binding,
			target: { key: null, label: "Active Lead unknown" },
		});
		expect(resolveLeadRole([{ key: fallbackKey, role: null }], keys, binding)).toEqual({
			binding: null,
			target: null,
		});
	});
	it("can open a box serving as main and leaves ambiguous reports unresolved", () => {
		const main = {
			key: observerKey,
			role: { pair: { ...pair, mac: false }, self: "Laptop", active: "main" as const },
		};
		expect(resolveLeadRole([main], keys, null).target?.key).toBe(keys[0]);
		expect(
			resolveLeadRole([main, row("observer", "Observer", "fallback")], keys, null).target?.label,
		).toBe("Active Lead unknown");
	});
});
