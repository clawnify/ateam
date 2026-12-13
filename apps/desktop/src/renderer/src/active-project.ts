// Which project is active on the main dashboard: remembered across reloads in
// localStorage (by both engine projectId and repo card key, so a box's copy
// dropping falls back to this Mac's copy of the same repo), and when a box-only
// project is temporarily absent, holds it as pending while showing the
// switcher's most recent project instead of overwriting storage or jumping to
// SQLite's last_opened_at order.
//
// Pure + unit-tested (see active-project.test.ts); only readActiveProject and
// saveActiveProject touch storage.
import { type Alias, type ProjectDTO, type UnifiedProject, unifyProjects } from "@ateam/protocol";
import { orderProjects } from "./project-order";

const KEY = "ateam.activeProject";

export interface SavedActiveProject {
	projectId: string;
	cardKey: string;
}

export interface ActiveProjectSelection {
	/** The projectId currently displayed (null when no projects exist yet). */
	id: string | null;
	/** A desired project waiting for its box to connect/recover; non-null keeps
	 *  localStorage from being overwritten by an automatic fallback. */
	pending: SavedActiveProject | null;
}

/** The remembered active project (`projectId` + `UnifiedProject.key`), or null. */
export function readActiveProject(): SavedActiveProject | null {
	try {
		const raw = localStorage.getItem(KEY);
		if (!raw) return null;
		const v: unknown = JSON.parse(raw);
		if (
			v &&
			typeof v === "object" &&
			typeof (v as SavedActiveProject).projectId === "string" &&
			typeof (v as SavedActiveProject).cardKey === "string"
		) {
			return {
				projectId: (v as SavedActiveProject).projectId,
				cardKey: (v as SavedActiveProject).cardKey,
			};
		}
		return null;
	} catch {
		return null;
	}
}

export function saveActiveProject(active: SavedActiveProject | null): void {
	try {
		if (!active) localStorage.removeItem(KEY);
		else localStorage.setItem(KEY, JSON.stringify(active));
	} catch {
		// Storage full or off: selection keeps this session's state only.
	}
}

function primaryMemberId(card: UnifiedProject): string | null {
	return (card.members.find((m) => m.alias === null) ?? card.members[0])?.projectId ?? null;
}

/**
 * Pick the active project after `projects` reloads.
 * - Detached windows stay pinned to `boundProjectId`.
 * - If a `pending` desired project is waiting (saved across reload, or a box
 *   project that temporarily dropped), restores it once its projectId or repo
 *   card appears; otherwise holds `pending` intact while showing a fallback so
 *   automatic fallbacks never clobber the user's saved project.
 * - Otherwise preserves `currentId` (or a sibling member of the same repo card),
 *   and if it vanishes with no sibling, remembers it in `pending` while showing
 *   the switcher's most recently used project before `projects[0]`.
 */
export function resolveActiveProject(opts: {
	boundProjectId: string | null;
	current: ActiveProjectSelection;
	currentCardKey: string | null;
	projects: ProjectDTO[];
	origins: Record<string, Alias>;
	projectOrder: string[];
}): ActiveProjectSelection {
	if (opts.boundProjectId) return { id: opts.boundProjectId, pending: null };
	if (opts.projects.length === 0) {
		return {
			id: null,
			pending:
				opts.current.pending ??
				(opts.current.id && opts.currentCardKey
					? { projectId: opts.current.id, cardKey: opts.currentCardKey }
					: null),
		};
	}

	const hasId = (id: string) => opts.projects.some((p) => p.id === id);
	const cards = unifyProjects(opts.projects, opts.origins);
	const byCardKey = (key: string | null) => {
		if (!key) return null;
		const card = cards.find((c) => c.key === key);
		return card ? primaryMemberId(card) : null;
	};
	const fallbackId = () => {
		const firstOrdered = orderProjects(cards, opts.projectOrder)[0];
		return (firstOrdered ? primaryMemberId(firstOrdered) : null) ?? opts.projects[0]?.id ?? null;
	};

	const { id: currentId, pending } = opts.current;
	if (pending) {
		if (hasId(pending.projectId)) return { id: pending.projectId, pending: null };
		const sibling = byCardKey(pending.cardKey);
		if (sibling) return { id: sibling, pending: null };
		return {
			id: currentId && hasId(currentId) ? currentId : fallbackId(),
			pending,
		};
	}

	if (currentId) {
		if (hasId(currentId)) return { id: currentId, pending: null };
		const sibling = byCardKey(opts.currentCardKey);
		if (sibling) return { id: sibling, pending: null };
		return {
			id: fallbackId(),
			pending: opts.currentCardKey ? { projectId: currentId, cardKey: opts.currentCardKey } : null,
		};
	}

	return { id: fallbackId(), pending: null };
}
