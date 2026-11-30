import { randomUUID } from "node:crypto";
import type { LeadItem, LeadSnapshot } from "@ateam/protocol";

interface Conversation {
	snapshot(tail: number): LeadSnapshot | Promise<LeadSnapshot>;
	older(
		before: string,
		limit: number,
	): { items: LeadItem[]; more: boolean } | Promise<{ items: LeadItem[]; more: boolean }>;
}

/** Read-only access for the configured fallback. */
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
			} | null;
			const count =
				typeof request?.count === "number" && Number.isSafeInteger(request.count)
					? Math.max(1, Math.min(request.count, 500))
					: 100;
			switch (request?.op) {
				case "version":
					return [boot, revision].join("/");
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
			}
			throw new Error("Invalid shared chat request.");
		},
	};
}
