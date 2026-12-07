import {
	activeLead,
	leadControlTarget,
	isLeadRole,
	type LeadPair,
	type LeadRole,
} from "@ateam/protocol";

export interface Binding {
	key: string;
	pair: LeadPair;
}
export interface Target {
	key: string | null;
	label: string;
	notice?: string;
	control?: { key: string; pairId: string; target: "main" | "fallback"; label: string };
	relay?: string;
	relayMac?: true;
	relaySession?: string;
	readOnly?: true;
	chatKey?: string;
	historyVersion?: string;
	mainHistory?: Pick<Target, "key" | "label" | "relay" | "historyVersion" | "chatKey"> & {
		pairId: string;
	};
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
	if (!direct && !pair.mac && reports.every((r) => r.role.pair.id === pair.id)) {
		const main = reports.find(
			(r) => r.role.self === pair.main && r.role.control && (!r.role.active || r.role.offline),
		);
		if (main && !reports.some((r) => r.role.active && !r.role.offline)) {
			return {
				binding,
				target: {
					key: main.key,
					chatKey: JSON.stringify([pair.id, "main"]),
					label: "Main Lead on " + pair.main + " (offline)",
					...(!main.role.offline && {
						readOnly: true,
						control: {
							key: main.key,
							pairId: pair.id,
							target: "main",
							label: "Take control on " + pair.main,
						},
					}),
				},
			};
		}
	}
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
	const keepFallback = leadControlTarget(direct?.role ?? found.role) === "fallback";
	const control: Target["control"] = direct?.role.control
		? {
				key: direct.key,
				pairId: pair.id,
				target: keepFallback ? "fallback" : "main",
				label: keepFallback
					? (active === "main" ? "Take control on " : "Keep control on ") + pair.fallback
					: "Return control to " + pair.main,
			}
		: undefined;
	const owner = reports.find((r) => r.role.pair.id === pair.id && r.role.self === name);
	const directKey = pair.mac && active === "main" ? null : owner?.key;
	const relay = active === "main" && !directKey && direct?.role.relay === true;
	const main =
		!pair.mac && reports.find((r) => r.role.pair.id === pair.id && r.role.self === pair.main);
	const mainKey = main && main.key;
	const mainHistory =
		active === "fallback" && (mainKey || direct?.role.relay)
			? {
					key: mainKey || direct!.key,
					pairId: pair.id,
					chatKey: JSON.stringify([pair.id, "main"]),
					label: "Main Lead on " + pair.main,
					...(!mainKey && { relay: pair.id, historyVersion: direct?.role.historyVersion }),
				}
			: undefined;
	const key = directKey ?? (relay ? direct?.key : null) ?? null;
	return {
		binding,
		target: {
			key,
			label,
			chatKey: JSON.stringify([pair.id, active]),
			...(relay && {
				relay: pair.id,
				...(pair.mac && { relayMac: true as const }),
				...(direct?.role.relayControl === true
					? direct.role.relaySession
						? { relaySession: direct.role.relaySession }
						: {}
					: { readOnly: true as const }),
				historyVersion: direct?.role.historyVersion,
			}),
			...(mainHistory && { mainHistory }),
			...(control && { control }),
			...(!key && {
				notice:
					pair.mac && active === "main"
						? "Open the chat on " +
							pair.main +
							", or pair and update both machines to open it here."
						: "Connect " + name + " to open its chat.",
			}),
		},
	};
}
