import { randomUUID } from "node:crypto";
import { LEAD_CHAT_RELAY_RPC, type LeadItem, type LeadSnapshot } from "@ateam/protocol";

const RPC_METHODS = new Set<string>(LEAD_CHAT_RELAY_RPC);

interface Conversation {
	snapshot(tail: number): LeadSnapshot | Promise<LeadSnapshot>;
	older(
		before: string,
		limit: number,
	): { items: LeadItem[]; more: boolean } | Promise<{ items: LeadItem[]; more: boolean }>;
	rpc?(method: string, args: unknown[], caller?: string): unknown | Promise<unknown>;
	/** Increments when the host's authority link reconnects, so clients resync after any gap. */
	epoch?(): number;
}

/** Shared access to the main Lead for the configured fallback. */
export function sharedMainChat() {
	const boot = randomUUID();
	let revision = 0;
	return {
		changed() {
			revision++;
		},
		async handle(chat: Conversation, raw: unknown) {
			const request = raw as {
				op?: unknown;
				version?: unknown;
				count?: unknown;
				before?: unknown;
				method?: unknown;
				args?: unknown;
				caller?: unknown;
			} | null;
			const count =
				typeof request?.count === "number" && Number.isSafeInteger(request.count)
					? Math.max(1, Math.min(request.count, 500))
					: 100;
			switch (request?.op) {
				case "version":
					return [boot, revision].join("/");
				case "probe":
					return {
						version: [boot, revision].join("/"),
						control: typeof chat.rpc === "function",
						...(chat.epoch && { epoch: chat.epoch() }),
					};
				case "snapshot": {
					const version = [boot, revision, count].join("/");
					return {
						version,
						snapshot: request.version === version ? null : await chat.snapshot(count),
					};
				}
				case "older":
					if (typeof request.before === "string") return chat.older(request.before, count);
					break;
				case "rpc":
					if (typeof request.method === "string" && RPC_METHODS.has(request.method)) {
						if (!chat.rpc) throw new Error("Main history is read-only.");
						const caller =
							typeof request.caller === "string" && request.caller.trim()
								? request.caller.slice(0, 128)
								: undefined;
						return chat.rpc(
							request.method,
							Array.isArray(request.args) ? request.args : [],
							caller,
						);
					}
					break;
			}
			throw new Error("Invalid shared chat request.");
		},
	};
}
