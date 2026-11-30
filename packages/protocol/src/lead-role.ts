// Only the fallback answers authority. A linked box can read it without
// gaining access to the chat, and never forwards that call to another box.
export const LEAD_ROLE = {
	authority: "lead:authority",
	changed: "lead:authorityChanged",
	status: "lead:role",
	configure: "lead:configureRole",
} as const;

export interface LeadPair {
	id: string;
	main: string;
	mac: boolean;
	fallback: string;
}

export interface LeadRole {
	pair: LeadPair;
	/** Null when the fallback cannot confirm the active machine. */
	active: "main" | "fallback" | null;
	/** The reporting machine's name in this pair. */
	self: string | null;
}

export function isLeadPair(value: unknown): value is LeadPair {
	const p = value as Partial<LeadPair> | null;
	const name = (s: unknown) => typeof s === "string" && !!s.trim() && s.length <= 100;
	return (
		!!p &&
		name(p.id) &&
		name(p.main) &&
		name(p.fallback) &&
		p.main !== p.fallback &&
		typeof p.mac === "boolean"
	);
}

export function isLeadRole(value: unknown): value is LeadRole {
	const role = value as Partial<LeadRole> | null;
	return (
		!!role &&
		isLeadPair(role.pair) &&
		(role.self === null || typeof role.self === "string") &&
		(role.active === "main" || role.active === "fallback" || role.active === null)
	);
}

export function activeLead(role: LeadRole): string | null {
	return role.active ? role.pair[role.active] : null;
}
