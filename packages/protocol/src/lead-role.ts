// Only the fallback answers authority. A linked box can read it without
// gaining access to the chat, and never forwards that call to another box.
import { LEAD_CH } from "./lead";

/** Conversation-scoped write/call actions allowed over the main-chat relay
 *  (excludes machine-wide Chat settings/Auto and unbounded history reads, which
 *  use the bounded `snapshot` / `older` operations). */
export const LEAD_CHAT_RELAY_RPC = [
	LEAD_CH.send,
	LEAD_CH.interrupt,
	LEAD_CH.reset,
	LEAD_CH.reply,
	LEAD_CH.react,
	LEAD_CH.answer,
	LEAD_CH.permission,
	LEAD_CH.attachBytes,
	LEAD_CH.proposal,
	LEAD_CH.callActive,
	LEAD_CH.callStart,
	LEAD_CH.callJudge,
	LEAD_CH.callNudge,
] as const;

export const LEAD_ROLE = {
	authority: "lead:authority",
	changed: "lead:authorityChanged",
	status: "lead:role",
	configure: "lead:configureRole",
	control: "lead:control",
	/** User device on the fallback asking for the main conversation. */
	mainChat: "lead:mainChat",
	/** Live LeadEvent pushed from main through the fallback to subscribed mainChat clients. */
	mainChatEvent: "lead:mainChatEvent",
	/** The fallback's scoped request on the link to the main. */
	peerChat: "lead:peerChat",
	relayKey: "lead:relayKey",
	grantRelay: "lead:grantRelay",
} as const;

export interface LeadPair {
	id: string;
	/** The main's name: the box's, or the Mac's hostname, which changes with its network. */
	main: string;
	mac: boolean;
	/** The Mac main's link id (macLinkId), which the fallback finds it by. A fallback
	 *  too old to know it, or a pair made before it, goes by `main`. */
	mainId?: string;
	/** Set when the owner enables read-only sharing with this fallback. */
	shareHistory?: true;
	/** Set when the owner enables relayed control of the main Lead through this fallback. */
	allowControl?: true;
	fallback: string;
}

export interface LeadRole {
	pair: LeadPair;
	/** Null when the fallback cannot confirm the active machine. */
	active: "main" | "fallback" | null;
	/** The reporting machine's name in this pair. */
	self: string | null;
	/** Updated fallback understands explicit handoff. */
	control?: true;
	/** Main offers its chat through the fallback. */
	relay?: true;
	/** Fallback and main support relayed chat actions, not only read-only history. */
	relayControl?: true;
	/** Identifies the fallback's current connection to main, so clients resync after an upstream reconnect. */
	relaySession?: string;
	/** Confirmed by the main over the current relay connection. */
	historyVersion?: string;
	/** The user selected the fallback and it stays active until released. */
	held?: true;
	/** Main is accepting messages independently until it hears from the fallback. */
	offline?: true;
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
		typeof p.mac === "boolean" &&
		(p.mainId === undefined || (p.mac && name(p.mainId))) &&
		(p.shareHistory === undefined || p.shareHistory === true) &&
		(p.allowControl === undefined || p.allowControl === true)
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

export function leadControlTarget(role: Pick<LeadRole, "active" | "held">): "main" | "fallback" {
	return role.active === "main" || (role.active === "fallback" && !role.held) ? "fallback" : "main";
}

export function activeLead(role: LeadRole): string | null {
	return role.active ? role.pair[role.active] : null;
}
