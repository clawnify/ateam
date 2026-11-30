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
	const read = (count: number, version?: string) =>
		request({ op: "snapshot", count, version }) as Promise<{
			version: string;
			snapshot: LeadSnapshot | null;
		}>;
	const client = leadClient({
		async call(method, args = []) {
			if (method === LEAD_CH.snapshot)
				return (await read((args[0] as { tail?: number } | undefined)?.tail ?? 100)).snapshot;
			if (method === LEAD_CH.older)
				return request({ op: "older", before: args[0], count: args[1] });
			throw new Error("Open the main machine to use this chat action.");
		},
		// The screen reads changes while it is visible. Events on this connection
		// belong to the fallback's own conversation.
		on: () => () => {},
	});
	return { ...client, read };
}
