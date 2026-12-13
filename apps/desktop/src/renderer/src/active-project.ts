// Which project is active on the main dashboard: remembered across reloads in
// localStorage (by both engine projectId and repo card key, so a box's copy
// dropping falls back to this Mac's copy of the same repo), and when the
// selected project disappears, falls back to the switcher's most-recent order
// instead of SQLite's last_opened_at order.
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
 * Pick the active projectId after `projects` reloads. Preserves the current
 * selection (falling back to a sibling member of the same repo card if a box
 * dropped), restores the saved selection on mount/reload, and otherwise picks
 * the switcher's most recently used project before falling back to `projects[0]`.
 */
export function resolveActiveProject(opts: {
	boundProjectId: string | null;
	currentId: string | null;
	currentCardKey: string | null;
	saved: SavedActiveProject | null;
	projects: ProjectDTO[];
	origins: Record<string, Alias>;
	projectOrder: string[];
}): string | null {
	if (opts.boundProjectId) return opts.boundProjectId;
	if (opts.projects.length === 0) return null;

	const hasId = (id: string) => opts.projects.some((p) => p.id === id);
	const cards = unifyProjects(opts.projects, opts.origins);
	const byCardKey = (key: string | null) => {
		if (!key) return null;
		const card = cards.find((c) => c.key === key);
		return card ? primaryMemberId(card) : null;
	};

	if (opts.currentId) {
		if (hasId(opts.currentId)) return opts.currentId;
		const key =
			opts.currentCardKey ?? (opts.saved?.projectId === opts.currentId ? opts.saved.cardKey : null);
		const sibling = byCardKey(key);
		if (sibling) return sibling;
	} else if (opts.saved) {
		if (hasId(opts.saved.projectId)) return opts.saved.projectId;
		const sibling = byCardKey(opts.saved.cardKey);
		if (sibling) return sibling;
	}

	const firstOrdered = orderProjects(cards, opts.projectOrder)[0];
	return (firstOrdered ? primaryMemberId(firstOrdered) : null) ?? opts.projects[0]?.id ?? null;
}
