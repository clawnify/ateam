import { activeLead, isLeadRole, type LeadPair, type LeadRole } from "@ateam/protocol";

export interface Binding {
	key: string;
	pair: LeadPair;
}
export interface Target {
	key: string | null;
	label: string;
	notice?: string;
}
export const checking: Target = {
	key: null,
	label: "Lead",
	notice: "Checking which machine has the Lead…",
};

// Saved phone keys can be addresses even when the desktop calls a box by an SSH alias.
// Identify a chat by the box's own report, and prefer the fallback's direct answer.
export function resolveLeadRole(
	rows: { key: string; role: LeadRole | null | undefined }[],
	keys: string[],
	previous: Binding | null,
): { binding: Binding | null; target: Target | null } {
	const reports = rows.flatMap(({ key, role }) => (isLeadRole(role) ? [{ key, role }] : []));
	const direct = reports.find(({ role }) => role.self === role.pair.fallback);
	const found = direct ?? reports.find(({ role }) => role.active) ?? reports[0];
	if (!found) {
		if (
			previous &&
			keys.includes(previous.key) &&
			!rows.some((r) => r.key === previous.key && r.role === null)
		) {
			return {
				binding: previous,
				target: {
					key: null,
					label: "Active Lead unknown",
					notice: `Reconnect ${previous.pair.fallback} to find the active Lead.`,
				},
			};
		}
		return { binding: null, target: rows.some((r) => r.role !== null) ? checking : null };
	}

	const { pair, active } = found.role;
	const binding = {
		key: direct?.key ?? (previous?.pair.id === pair.id ? previous.key : found.key),
		pair,
	};
	const name = activeLead(found.role);
	if (
		!name ||
		reports.some(
			({ role }) => role.pair.id !== pair.id || (!direct && role.active && role.active !== active),
		)
	) {
		return {
			binding,
			target: {
				key: null,
				label: "Active Lead unknown",
				notice: `Check the Lead configuration on ${pair.fallback}.`,
			},
		};
	}
	const label = `${active === "main" ? "Main" : "Fallback"} Lead on ${name}`;
	if (pair.mac && active === "main") {
		return {
			binding,
			target: {
				key: null,
				label,
				notice: `Open the chat on ${pair.main}. When ${pair.fallback} takes over, its chat opens here.`,
			},
		};
	}
	const key = reports.find((r) => r.role.self === name)?.key ?? null;
	return {
		binding,
		target: { key, label, ...(!key ? { notice: `Connect ${name} to open its chat.` } : {}) },
	};
}
