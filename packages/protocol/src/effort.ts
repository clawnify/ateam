export const EFFORT_LEVELS = [
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	"ultra",
] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

export interface AgentModelOption {
	/** Exact CLI value passed to `--model` / `-m`. */
	id: string;
	/** Display name shown in the picker. */
	label: string;
	/** Optional short subtitle (description or provider). */
	description?: string;
	/** Effort levels this specific model supports when effort is not locked by env. */
	levels: Effort[];
	/** True when this is the model the CLI uses by default. */
	isDefault?: boolean;
	/** Optional grouping hint for large catalogs (e.g. OpenCode favorites/recents). */
	group?: "favorite" | "recent" | "other";
}

export interface AgentEffort {
	/** Active default model id/name (empty string when unknown). */
	model: string;
	/** Effort levels supported by the default model. */
	levels: Effort[];
	/** Selectable models reported by the CLI on this machine (protocol v45+). */
	models?: AgentModelOption[];
	/** True when an env var pins effort regardless of which model is chosen. */
	effortLocked?: boolean;
}

export function isEffort(value: unknown): value is Effort {
	return EFFORT_LEVELS.some((level) => level === value);
}

export function isAgentModel(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const trimmed = value.trim();
	return (
		trimmed.length > 0 &&
		trimmed.length <= 200 &&
		!trimmed.startsWith("-") &&
		!/[\r\n\0]/.test(trimmed)
	);
}

export function resolveEffort(requested: Effort, levels: readonly Effort[]): Effort | null {
	return (
		EFFORT_LEVELS.slice(0, EFFORT_LEVELS.indexOf(requested) + 1)
			.reverse()
			.find((level) => levels.includes(level)) ?? null
	);
}

export function resolveAgentModel(
	requested: string,
	models: readonly AgentModelOption[] | undefined,
): AgentModelOption | null {
	return models?.find((entry) => entry.id === requested) ?? null;
}

export function effortForModel(
	data: AgentEffort | null,
	selectedModel: string | null,
): { model: string; levels: Effort[] } {
	if (!data) return { model: "", levels: [] };
	if (selectedModel) {
		const matched = resolveAgentModel(selectedModel, data.models);
		if (matched) {
			return {
				model: matched.label || matched.id,
				levels: data.effortLocked ? [] : matched.levels,
			};
		}
	}
	return {
		model: data.model,
		levels: data.effortLocked ? [] : data.levels,
	};
}

export function effortLabel(effort: Effort | null): string {
	if (!effort) return "Default";
	return effort === "xhigh" ? "Extra high" : effort.charAt(0).toUpperCase() + effort.slice(1);
}

export function modelLabel(model: string | null, models?: readonly AgentModelOption[]): string {
	if (!model) return "Default";
	return models?.find((entry) => entry.id === model)?.label ?? model;
}
