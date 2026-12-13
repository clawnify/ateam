import { describe, expect, it } from "bun:test";
import { effortForModel, modelLabel, resolveAgentModel } from "@ateam/protocol";
import {
	parseAntigravityCapabilities,
	parseClaudeCapabilities,
	parseCodexCapabilities,
	parseOpencodeCapabilities,
} from "../src/agent-effort";

describe("parseClaudeCapabilities", () => {
	it("excludes default/overflow models, marks the active default, and preserves per-model efforts", () => {
		const caps = parseClaudeCapabilities({
			appliedModel: "claude-sonnet-5-5",
			models: [
				{
					value: "default",
					resolvedModel: "claude-opus-5-5",
					displayName: "Default",
					supportedEffortLevels: ["low", "high"],
				},
				{
					value: "opus",
					resolvedModel: "claude-opus-5-5",
					displayName: "Opus",
					description: "Opus 5.5 · $4/$20 per Mtok",
					supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
				},
				{
					value: "claude-fable-5-2[1m]",
					resolvedModel: "claude-fable-5-2",
					displayName: "Fable",
					supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
				},
				{
					value: "sonnet",
					resolvedModel: "claude-sonnet-5-5",
					displayName: "Sonnet",
					supportedEffortLevels: ["low", "medium", "high"],
				},
				{
					value: "claude-haiku-4-5-20251001",
					resolvedModel: "claude-haiku-4-5-20251001",
					displayName: "Haiku 4.5",
					overflow: true,
					supportsEffort: false,
				},
			],
		});

		expect(caps?.model).toBe("claude-sonnet-5-5");
		expect(caps?.levels).toEqual(["low", "medium", "high"]);
		expect(caps?.models?.map((m) => m.id)).toEqual(["opus", "claude-fable-5-2[1m]", "sonnet"]);
		expect(caps?.models?.find((m) => m.id === "sonnet")?.isDefault).toBe(true);
		expect(effortForModel(caps, "opus")).toEqual({
			model: "Opus",
			levels: ["low", "medium", "high", "xhigh", "max"],
		});
	});

	it("clears effort levels on every model when CLAUDE_CODE_EFFORT_LEVEL locks effort", () => {
		const caps = parseClaudeCapabilities({
			appliedModel: "claude-opus-5-5",
			effortLocked: true,
			models: [
				{
					value: "opus",
					resolvedModel: "claude-opus-5-5",
					displayName: "Opus",
					supportedEffortLevels: ["low", "high"],
				},
			],
		});

		expect(caps?.effortLocked).toBe(true);
		expect(caps?.levels).toEqual([]);
		expect(caps?.models?.[0]?.levels).toEqual([]);
		expect(effortForModel(caps, "opus").levels).toEqual([]);
	});
});

describe("parseCodexCapabilities", () => {
	it("still exposes visible selectable models when config.model is absent from model/list", () => {
		const caps = parseCodexCapabilities(
			[
				{
					id: "gpt-reserve",
					model: "gpt-reserve",
					displayName: "GPT-Reserve",
					hidden: true,
					supportedReasoningEfforts: [{ reasoningEffort: "high" }],
				},
				{
					id: "gpt-6-luna",
					model: "gpt-6-luna",
					displayName: "GPT-6-Luna",
					description: "Fast and affordable model",
					hidden: false,
					isDefault: true,
					supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "xhigh" }],
				},
				{
					id: "codex-auto-review",
					model: "codex-auto-review",
					displayName: "Codex Auto Review",
					hidden: true,
				},
			],
			"gpt-6.2-astra",
		);

		expect(caps?.model).toBe("gpt-6.2-astra");
		expect(caps?.levels).toEqual([]);
		expect(caps?.models?.map((m) => m.id)).toEqual(["gpt-6-luna"]);
		expect(effortForModel(caps, "gpt-6-luna")).toEqual({
			model: "GPT-6-Luna",
			levels: ["low", "xhigh"],
		});
	});
});

describe("parseAntigravityCapabilities", () => {
	it("derives per-model effort levels from availableModels and omits them for orchestrators", () => {
		const caps = parseAntigravityCapabilities({
			models: {
				currentModelId: "gemini-4-neon-high",
				availableModels: [
					{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
					{ modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
					{ modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
					{ modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
					{ modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
					{ modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
				],
			},
			configOptions: [
				{
					id: "model",
					currentValue: "gemini-4-neon",
					options: [
						{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
						{ value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
						{ value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
					],
				},
			],
		});

		expect(caps?.model).toBe("gemini-4-neon");
		expect(caps?.levels).toEqual(["low", "high", "xhigh"]);
		expect(caps?.models).toEqual([
			{
				id: "gemini-4-neon",
				label: "Gemini 4 Neon",
				levels: ["low", "high", "xhigh"],
				isDefault: true,
			},
			{
				id: "gemini-4-carbon",
				label: "Gemini 4 Carbon",
				levels: ["low", "high"],
			},
			{
				id: "gemini-pro-orchestrator-neon",
				label: "Orchestrator (Neon)",
				levels: [],
			},
		]);
		expect(effortForModel(caps, "gemini-pro-orchestrator-neon").levels).toEqual([]);
	});
});

describe("parseOpencodeCapabilities", () => {
	it("orders favorites then recents then remaining valid models and ignores stale state entries", () => {
		const caps = parseOpencodeCapabilities({
			modelsStdout: [
				"opencode/big-pickle",
				"openrouter/z-ai/glm-5.3",
				"openrouter/anthropic/claude-opus-5.5",
				"openrouter/deepseek/deepseek-v4.1-flash",
			].join("\n"),
			configStdout: JSON.stringify({ model: "openrouter/z-ai/glm-5.3" }),
			stateJson: JSON.stringify({
				favorite: [{ providerID: "openrouter", modelID: "anthropic/claude-opus-5.5" }],
				recent: [
					{ providerID: "openrouter", modelID: "missing/retired-model" },
					{ providerID: "openrouter", modelID: "z-ai/glm-5.3" },
				],
			}),
		});

		expect(caps?.model).toBe("openrouter/z-ai/glm-5.3");
		expect(caps?.levels).toEqual([]);
		expect(
			caps?.models?.map((m) => ({ id: m.id, group: m.group, isDefault: m.isDefault })),
		).toEqual([
			{ id: "openrouter/anthropic/claude-opus-5.5", group: "favorite", isDefault: undefined },
			{ id: "openrouter/z-ai/glm-5.3", group: "recent", isDefault: true },
			{ id: "opencode/big-pickle", group: "other", isDefault: undefined },
			{ id: "openrouter/deepseek/deepseek-v4.1-flash", group: "other", isDefault: undefined },
		]);
		expect(modelLabel("openrouter/z-ai/glm-5.3", caps?.models)).toBe("z-ai/glm-5.3");
		expect(resolveAgentModel("openrouter/missing", caps?.models)).toBeNull();
	});
});
