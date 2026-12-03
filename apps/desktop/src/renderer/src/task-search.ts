import type { TaskDTO } from "@ateam/protocol";

export type SearchableTask = Pick<
	TaskDTO,
	"name" | "branch" | "summary" | "description" | "lastEventAt"
>;

/**
 * The tasks a search box query names, best first, at most `limit`.
 *
 * Every word must appear somewhere in the task, in any order: its name or
 * branch, its summary (where it stands), or the prompt it started from. So
 * "invoices crm" finds "Export invoices from the billing and CRM pages".
 *
 * Ranked by where the words sit: all in the title first, then the title and
 * summary, then anything that needs the prompt. A prompt is long and mentions
 * everything in passing, so without the tiers one common word let any task
 * that merely mentioned it crowd the ones named for it off the list.
 * Within a tier, the task that moved last comes first. The window's own order
 * is creation, and under All it is one project after another.
 *
 * Not lead-refs' matchTasks on purpose: the Lead's "@" picker names a task you
 * know, so a name that starts with the query wins there. This finds one you
 * half remember, where a name prefix would put older "Invoices …" tasks above
 * a recent "Export invoices …" one.
 */
export function findTasks<T extends SearchableTask>(
	tasks: readonly T[],
	query: string,
	limit: number,
): T[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 0) return [];
	const hits: { task: T; tier: number }[] = [];
	for (const task of tasks) {
		const tier = tierOf(task, words);
		if (tier !== null) hits.push({ task, tier });
	}
	return hits
		.sort((a, b) => a.tier - b.tier || (b.task.lastEventAt ?? 0) - (a.task.lastEventAt ?? 0))
		.slice(0, limit)
		.map((h) => h.task);
}

/** 0: every word is in the title, 1: some need the summary, 2: some need the
 *  prompt; null when a word is nowhere. The prompt is the long field, so it is
 *  only lowered once a word misses the rest. */
function tierOf(task: SearchableTask, words: string[]): number | null {
	const title = `${task.name} ${task.branch}`.toLowerCase();
	const summary = task.summary?.toLowerCase() ?? "";
	let prompt: string | undefined;
	let tier = 0;
	for (const word of words) {
		if (title.includes(word)) continue;
		if (summary.includes(word)) {
			tier = Math.max(tier, 1);
			continue;
		}
		prompt ??= task.description?.toLowerCase() ?? "";
		if (!prompt.includes(word)) return null;
		tier = 2;
	}
	return tier;
}
