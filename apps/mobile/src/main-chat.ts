import {
	LEAD_CH,
	LEAD_CHAT_RELAY_RPC,
	LEAD_EVENT,
	LEAD_ROLE,
	type LeadSnapshot,
	leadClient,
	type RpcClient,
	withTimeout,
} from "@ateam/protocol";

const RPC_METHODS = new Set<string>(LEAD_CHAT_RELAY_RPC);

/** Access to the main Lead through the selected fallback. */
export function mainChatClient(rpc: RpcClient, id: string) {
	const request = (payload: unknown, timeoutMs = 15_000) =>
		withTimeout(rpc.call(LEAD_ROLE.mainChat, [id, payload]), timeoutMs, "the main Lead");
	const read = (count: number) =>
		request({ op: "snapshot", count }) as Promise<{ snapshot: LeadSnapshot }>;
	let listeners = 0;
	return leadClient({
		async call(method, args = []) {
			if (method === LEAD_CH.snapshot)
				return (await read((args[0] as { tail?: number } | undefined)?.tail ?? 100)).snapshot;
			if (method === LEAD_CH.older)
				return request({ op: "older", before: args[0], count: args[1] });
			if (RPC_METHODS.has(method))
				return request(
					{ op: "rpc", method, args, ...(listeners === 0 && { live: false }) },
					method === LEAD_CH.callStart ? 25_000 : 15_000,
				);
			throw new Error("Open the main machine to use this chat action.");
		},
		on(event, fn) {
			if (event !== LEAD_EVENT) return () => {};
			listeners++;
			const off = rpc.on(LEAD_ROLE.mainChatEvent, (payload) => {
				const p = payload as { id?: unknown; event?: unknown } | null;
				if (p?.id === id && p.event !== undefined) fn(p.event);
			});
			let done = false;
			return () => {
				if (done) return;
				done = true;
				off();
				listeners = Math.max(0, listeners - 1);
				if (listeners === 0) {
					queueMicrotask(() => {
						if (listeners === 0)
							void rpc.call(LEAD_ROLE.mainChat, [id, { op: "unsubscribe" }]).catch(() => {});
					});
				}
			};
		},
	});
}
