import { execFile, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import {
	type AgentEffort,
	type AgentModelOption,
	EFFORT_LEVELS,
	type Effort,
	isEffort,
} from "@ateam/protocol";
import { JsonProcess } from "./lead/runtime";
import { childShellEnv, defaultShell, hasResolvedLoginEnv } from "./login-env";

const pexec = promisify(execFile);

const PROBE_TIMEOUT_MS = 6_000;
const CACHE_TTL_MS = 60_000;
const pendingProbes = new Map<string, Promise<AgentEffort | null>>();
const cachedProbes = new Map<string, { expiresAt: number; value: AgentEffort }>();
const CLAUDE_EFFORT_ENV = "ateam-claude-effort-env";

/** Sort valid effort values in canonical EFFORT_LEVELS order and dedupe. */
function normalizeEfforts(values: readonly unknown[]): Effort[] {
	const set = new Set<Effort>();
	for (const v of values) {
		if (isEffort(v)) set.add(v);
	}
	return EFFORT_LEVELS.filter((level) => set.has(level));
}

export type CodexModelEntry = {
	id?: string;
	model?: string;
	displayName?: string;
	description?: string;
	hidden?: boolean;
	isDefault?: boolean;
	supportedReasoningEfforts?: Array<{ reasoningEffort?: unknown }>;
};

export function parseCodexCapabilities(
	entries: readonly CodexModelEntry[],
	configModel?: string | null,
): AgentEffort | null {
	const levelsOf = (entry?: CodexModelEntry): Effort[] =>
		Array.isArray(entry?.supportedReasoningEfforts)
			? normalizeEfforts(entry.supportedReasoningEfforts.map((r) => r.reasoningEffort))
			: [];

	const idOf = (entry: CodexModelEntry): string =>
		typeof entry.model === "string" && entry.model
			? entry.model
			: typeof entry.id === "string"
				? entry.id
				: "";

	const configured = typeof configModel === "string" ? configModel.trim() : "";
	const defaultEntry = entries.find((entry) =>
		configured ? entry.model === configured || entry.id === configured : entry.isDefault === true,
	);
	const defaultModel = (defaultEntry ? idOf(defaultEntry) : "") || configured;
	const defaultLevels = levelsOf(defaultEntry);

	const seen = new Set<string>();
	const models: AgentModelOption[] = [];
	for (const entry of entries) {
		if (entry.hidden) continue;
		const id = idOf(entry);
		if (!id || id.startsWith("-") || seen.has(id)) continue;
		seen.add(id);
		const desc = entry.description?.trim();
		models.push({
			id,
			label: entry.displayName?.trim() || id,
			...(desc ? { description: desc } : {}),
			levels: levelsOf(entry),
			...(defaultEntry && id === idOf(defaultEntry) ? { isDefault: true } : {}),
		});
	}

	if (!defaultModel && models.length === 0) return null;
	return { model: defaultModel, levels: defaultLevels, models };
}

async function codexEffort(
	cwd: string,
	accountEnv?: Record<string, string>,
): Promise<AgentEffort | null> {
	const peer = new JsonProcess(
		"codex",
		["app-server"],
		cwd,
		accountEnv ?? {},
		() => {},
		() => {},
	);
	const timeout = setTimeout(() => peer.close(), PROBE_TIMEOUT_MS);
	try {
		await peer.request("initialize", {
			clientInfo: { name: "ateam_effort", version: "1.0.0" },
			capabilities: { experimentalApi: true },
		});
		peer.notify("initialized");
		const { config } = await peer.request("config/read", { cwd, includeLayers: false });
		const entries: CodexModelEntry[] = [];
		let cursor: string | undefined;
		do {
			const page = await peer.request("model/list", {
				cursor,
				includeHidden: true,
				modelProvider: config?.model_provider ?? undefined,
			});
			if (Array.isArray(page?.data)) {
				entries.push(...page.data);
			}
			cursor = page?.nextCursor ?? undefined;
		} while (cursor);
		return parseCodexCapabilities(entries, config?.model);
	} finally {
		clearTimeout(timeout);
		peer.close();
	}
}

export type ClaudeModelEntry = {
	value: string;
	resolvedModel?: string;
	displayName?: string;
	description?: string;
	overflow?: boolean;
	supportsEffort?: boolean;
	supportedEffortLevels?: unknown[];
};

export function parseClaudeCapabilities(input: {
	models: readonly ClaudeModelEntry[];
	appliedModel?: string | null;
	effortLocked?: boolean;
}): AgentEffort | null {
	const appliedModel = typeof input.appliedModel === "string" ? input.appliedModel.trim() : "";
	const effortLocked = Boolean(input.effortLocked);

	const levelsOf = (entry?: ClaudeModelEntry): Effort[] => {
		if (effortLocked || !entry || entry.supportsEffort === false) return [];
		return Array.isArray(entry.supportedEffortLevels)
			? normalizeEfforts(entry.supportedEffortLevels)
			: [];
	};

	const defaultEntry = appliedModel
		? input.models.find(
				(entry) => entry.resolvedModel === appliedModel || entry.value === appliedModel,
			)
		: input.models.find((entry) => entry.value === "default");
	const activeModel = appliedModel || defaultEntry?.resolvedModel?.trim() || "";

	const nonDefault = input.models.filter((entry) => entry.value && entry.value !== "default");
	const primary = nonDefault.filter((entry) => !entry.overflow);
	const selectable = primary.length > 0 ? primary : nonDefault;

	const seen = new Set<string>();
	const models: AgentModelOption[] = [];
	for (const entry of selectable) {
		if (seen.has(entry.value) || entry.value.startsWith("-")) continue;
		seen.add(entry.value);
		const desc = entry.description?.trim();
		const isDefault = Boolean(
			activeModel && (entry.resolvedModel === activeModel || entry.value === activeModel),
		);
		models.push({
			id: entry.value,
			label: entry.displayName?.trim() || entry.value,
			...(desc ? { description: desc } : {}),
			levels: levelsOf(entry),
			...(isDefault ? { isDefault: true } : {}),
		});
	}

	if (!activeModel && models.length === 0) return null;
	return {
		model: activeModel,
		levels: levelsOf(defaultEntry),
		models,
		...(effortLocked ? { effortLocked: true } : {}),
	};
}

type ClaudeControlResponse = {
	type?: string;
	response?: {
		subtype: string;
		request_id: string;
		response?: {
			models?: ClaudeModelEntry[];
			applied?: { model?: string };
			effective?: { env?: Record<string, string> };
		};
	};
};

async function claudeEffort(
	cwd: string,
	accountEnv?: Record<string, string>,
): Promise<AgentEffort | null> {
	// Send only SDK control requests. Safe mode retains the configured model
	// while skipping project hooks, plugins, skills, and MCP servers.
	const child = spawn(
		defaultShell(),
		[
			hasResolvedLoginEnv() ? "-c" : "-lc",
			`test -n "$CLAUDE_CODE_EFFORT_LEVEL" && echo ${CLAUDE_EFFORT_ENV}; ` +
				"exec claude -p --safe-mode --no-session-persistence --input-format stream-json --output-format stream-json --verbose",
		],
		{ cwd, env: childShellEnv(process.env, accountEnv), stdio: ["pipe", "pipe", "ignore"] },
	);
	const lines = createInterface({ input: child.stdout });
	const stop = () => {
		lines.close();
		child.kill("SIGKILL");
	};
	const timeout = setTimeout(stop, PROBE_TIMEOUT_MS);
	child.on("error", stop);
	child.stdin.on("error", stop);
	const request = (subtype: string) =>
		child.stdin.write(
			`${JSON.stringify({ type: "control_request", request_id: subtype, request: { subtype } })}\n`,
		);
	try {
		let models: ClaudeModelEntry[] = [];
		let effortFromEnv = false;
		request("initialize");
		for await (const line of lines) {
			if (line === CLAUDE_EFFORT_ENV) {
				effortFromEnv = true;
				continue;
			}
			let message: ClaudeControlResponse | null;
			try {
				message = JSON.parse(line);
			} catch {
				continue;
			}
			if (message?.type !== "control_response") continue;
			const response = message.response;
			if (response?.subtype !== "success") return null;
			if (response.request_id === "initialize") {
				models = response.response?.models ?? [];
				request("get_settings");
			} else if (response.request_id === "get_settings") {
				const settings = response.response;
				// Claude's environment wins over --effort. Its returned model levels
				// already account for organization and local effort caps.
				const effortLocked = Boolean(
					effortFromEnv || settings?.effective?.env?.CLAUDE_CODE_EFFORT_LEVEL,
				);
				return parseClaudeCapabilities({
					models,
					appliedModel: settings?.applied?.model,
					effortLocked,
				});
			}
		}
		return null;
	} finally {
		clearTimeout(timeout);
		stop();
	}
}

export type AgySessionNewResult = {
	models?: {
		availableModels?: Array<{ modelId?: string; name?: string }>;
		currentModelId?: string;
	};
	configOptions?: Array<{
		id?: string;
		category?: string;
		currentValue?: string;
		options?: Array<{ value?: string; name?: string }>;
	}>;
};

export function parseAntigravityCapabilities(
	result: AgySessionNewResult | null | undefined,
): AgentEffort | null {
	if (!result || typeof result !== "object") return null;
	const configOptions = Array.isArray(result.configOptions) ? result.configOptions : [];
	const modelConfig = configOptions.find((c) => c.id === "model" || c.category === "model");
	const thoughtConfig = configOptions.find(
		(c) => c.id === "thought_level" || c.category === "thought_level",
	);
	const available = Array.isArray(result.models?.availableModels)
		? result.models.availableModels
		: [];

	const seen = new Set<string>();
	const models: AgentModelOption[] = [];

	if (Array.isArray(modelConfig?.options) && modelConfig.options.length > 0) {
		const defaultModel =
			typeof modelConfig.currentValue === "string"
				? modelConfig.currentValue
				: typeof result.models?.currentModelId === "string"
					? result.models.currentModelId
					: "";
		const fallbackThoughtLevels = Array.isArray(thoughtConfig?.options)
			? normalizeEfforts(thoughtConfig.options.map((o) => o.value))
			: [];

		for (const opt of modelConfig.options) {
			const id = typeof opt.value === "string" ? opt.value.trim() : "";
			if (!id || id.startsWith("-") || seen.has(id)) continue;
			seen.add(id);

			const prefix = `${id}-`;
			const suffixEfforts: unknown[] = [];
			let hasExactNoEffort = false;
			for (const am of available) {
				const mid = typeof am.modelId === "string" ? am.modelId : "";
				if (mid === id) hasExactNoEffort = true;
				else if (mid.startsWith(prefix)) {
					suffixEfforts.push(mid.slice(prefix.length));
				}
			}
			const derivedLevels = normalizeEfforts(suffixEfforts);
			const levels =
				derivedLevels.length > 0
					? derivedLevels
					: !hasExactNoEffort && id === defaultModel
						? fallbackThoughtLevels
						: [];

			models.push({
				id,
				label: opt.name?.trim() || id,
				levels,
				...(id === defaultModel ? { isDefault: true } : {}),
			});
		}

		const defaultLevels = models.find((m) => m.id === defaultModel)?.levels ?? [];
		if (!defaultModel && models.length === 0) return null;
		return { model: defaultModel, levels: defaultLevels, models };
	}

	if (available.length > 0) {
		const defaultModel =
			typeof result.models?.currentModelId === "string" ? result.models.currentModelId : "";
		for (const am of available) {
			const id = typeof am.modelId === "string" ? am.modelId.trim() : "";
			if (!id || id.startsWith("-") || seen.has(id)) continue;
			seen.add(id);
			models.push({
				id,
				label: am.name?.trim() || id,
				levels: [],
				...(id === defaultModel ? { isDefault: true } : {}),
			});
		}
		return { model: defaultModel, levels: [], models };
	}

	return null;
}

async function antigravityEffort(cwd: string): Promise<AgentEffort | null> {
	const peer = new JsonProcess(
		"agy",
		["acp", "--include-default-customizations=false"],
		cwd,
		{},
		() => {},
		() => {},
	);
	const timeout = setTimeout(() => peer.close(), PROBE_TIMEOUT_MS);
	try {
		await peer.request(
			"initialize",
			{ protocolVersion: 1, clientCapabilities: {} },
			PROBE_TIMEOUT_MS,
		);
		const result = await peer.request("session/new", { cwd, mcpServers: [] }, PROBE_TIMEOUT_MS);
		return parseAntigravityCapabilities(result);
	} finally {
		clearTimeout(timeout);
		peer.close();
	}
}

type OpencodeStateEntry = { providerID?: string; modelID?: string };
type OpencodeModelState = {
	favorite?: OpencodeStateEntry[];
	recent?: OpencodeStateEntry[];
};

export function parseOpencodeCapabilities(input: {
	modelsStdout: string;
	configStdout?: string | null;
	stateJson?: string | null;
}): AgentEffort | null {
	const allIds: string[] = [];
	const validSet = new Set<string>();
	for (const rawLine of input.modelsStdout.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line.startsWith("-") || !/^[^\s/]+\/[^\s]+$/.test(line) || validSet.has(line)) continue;
		validSet.add(line);
		allIds.push(line);
	}

	let defaultModel = "";
	if (input.configStdout) {
		try {
			const cfg = JSON.parse(input.configStdout) as { model?: unknown };
			if (typeof cfg?.model === "string") defaultModel = cfg.model.trim();
		} catch {
			// Best-effort: opencode debug config may not be JSON on older versions.
		}
	}

	const toIds = (list?: OpencodeStateEntry[]): string[] => {
		if (!Array.isArray(list)) return [];
		const out: string[] = [];
		for (const item of list) {
			if (typeof item?.providerID === "string" && typeof item?.modelID === "string") {
				out.push(`${item.providerID}/${item.modelID}`);
			}
		}
		return out;
	};

	let favorites: string[] = [];
	let recents: string[] = [];
	if (input.stateJson) {
		try {
			const parsed = JSON.parse(input.stateJson) as OpencodeModelState;
			favorites = toIds(parsed.favorite);
			recents = toIds(parsed.recent);
		} catch {
			// Ignore corrupt/absent local state.
		}
	}

	if (!defaultModel && recents.length > 0) {
		defaultModel = recents.find((id) => validSet.has(id)) ?? "";
	}

	const toOption = (id: string, group: "favorite" | "recent" | "other"): AgentModelOption => {
		const slash = id.indexOf("/");
		const provider = slash > 0 ? id.slice(0, slash) : "";
		const rest = slash > 0 ? id.slice(slash + 1) : id;
		return {
			id,
			label: rest,
			...(provider ? { description: provider } : {}),
			levels: [],
			group,
			...(id === defaultModel ? { isDefault: true } : {}),
		};
	};

	const added = new Set<string>();
	const models: AgentModelOption[] = [];
	const pushIfValid = (id: string, group: "favorite" | "recent" | "other") => {
		if (!id || added.has(id) || !validSet.has(id)) return;
		added.add(id);
		models.push(toOption(id, group));
	};

	for (const id of favorites) pushIfValid(id, "favorite");
	for (const id of recents) pushIfValid(id, "recent");
	if (defaultModel) pushIfValid(defaultModel, "recent");
	for (const id of allIds) pushIfValid(id, "other");

	if (models.length === 0) return null;
	return { model: defaultModel, levels: [], models };
}

async function opencodeEffort(cwd: string): Promise<AgentEffort | null> {
	const env = childShellEnv();
	const stateHome = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
	const statePath = join(stateHome, "opencode", "model.json");
	const shellPath = defaultShell();
	const flag = hasResolvedLoginEnv() ? "-c" : "-lc";

	const [modelsOut, configOut, stateJson] = await Promise.all([
		pexec(shellPath, [flag, "opencode models --pure"], {
			cwd,
			env,
			timeout: PROBE_TIMEOUT_MS,
			maxBuffer: 4 * 1024 * 1024,
		}).then(
			(r) => r.stdout,
			() => "",
		),
		pexec(shellPath, [flag, "opencode debug config --pure"], {
			cwd,
			env,
			timeout: PROBE_TIMEOUT_MS,
			maxBuffer: 4 * 1024 * 1024,
		}).then(
			(r) => r.stdout,
			() => null,
		),
		readFile(statePath, "utf8").catch(() => null),
	]);

	return parseOpencodeCapabilities({
		modelsStdout: modelsOut,
		configStdout: configOut,
		stateJson,
	});
}

export function clearAgentEffortCache(): void {
	cachedProbes.clear();
}

/** Null means the CLI could not tell us what this worktree supports. */
export function readAgentEffort(
	agentId: string,
	cwd: string,
	opts?: { accountKey?: string | null; accountEnv?: Record<string, string> },
): Promise<AgentEffort | null> {
	const probe =
		agentId === "codex"
			? (dir: string) => codexEffort(dir, opts?.accountEnv)
			: agentId === "claude"
				? (dir: string) => claudeEffort(dir, opts?.accountEnv)
				: agentId === "antigravity"
					? antigravityEffort
					: agentId === "opencode"
						? opencodeEffort
						: null;
	if (!probe) return Promise.resolve(null);

	const key = `${agentId}:${opts?.accountKey ?? "default"}:${cwd}`;
	const cached = cachedProbes.get(key);
	if (cached && cached.expiresAt > Date.now()) {
		return Promise.resolve(cached.value);
	}
	const pending = pendingProbes.get(key);
	if (pending) return pending;

	const next = probe(cwd)
		.then((value) => {
			if (value) {
				const now = Date.now();
				for (const [k, entry] of cachedProbes) {
					if (entry.expiresAt <= now) cachedProbes.delete(k);
				}
				cachedProbes.set(key, { expiresAt: now + CACHE_TTL_MS, value });
			}
			return value;
		})
		.catch(() => null)
		.finally(() => pendingProbes.delete(key));
	pendingProbes.set(key, next);
	return next;
}
