import {
	LEAD_CH,
	LEAD_ROLE,
	type LeadSnapshot,
	leadClient,
	type RpcClient,
	withTimeout,
} from "@ateam/protocol";

/** Read-only access to the main through the selected fallback. */
export function mainChatClient(rpc: RpcClient, id: string) {
	const request = (payload: unknown) =>
		withTimeout(rpc.call(LEAD_ROLE.mainChat, [id, payload]), 15_000, "the main Lead");
	const read = (count: number) =>
		request({ op: "snapshot", count }) as Promise<{ snapshot: LeadSnapshot }>;
	return leadClient({
		async call(method, args = []) {
			if (method === LEAD_CH.snapshot)
				return (await read((args[0] as { tail?: number } | undefined)?.tail ?? 100)).snapshot;
			if (method === LEAD_CH.older)
				return request({ op: "older", before: args[0], count: args[1] });
			throw new Error("Open the main machine to use this chat action.");
		},
		// Role checks report changes to main history. Lead events on this
		// connection belong to the fallback's own conversation.
		on: () => () => {},
	});
}
