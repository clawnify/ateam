import {
	byLatestActivity,
	byWhatsNext,
	STATUS_RANK,
	type TaskDTO,
	type TaskSortMode,
} from "@ateam/protocol";

/** Sort a fresh sidebar list in place, before grouping and filtering. */
export function sortTasks(tasks: TaskDTO[], mode: TaskSortMode, customOrder: string[]): TaskDTO[] {
	if (mode === "next") return tasks.sort(byWhatsNext);
	if (mode === "updated") return tasks.sort(byLatestActivity);
	if (mode === "status") return tasks.sort((a, b) => STATUS_RANK[a.column] - STATUS_RANK[b.column]);
	const rank = new Map(customOrder.map((id, i) => [id, i]));
	return tasks.sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
}
