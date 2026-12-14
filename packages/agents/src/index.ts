export type {
	AgentDefinition,
	AgentId,
	AvailableAgent,
	BinaryPresence,
	HeadlessInvocation,
	PromptTransport,
	SessionScan,
	ShellExecOptions,
} from "./registry";
export {
	AGENTS,
	agentCommand,
	defaultShell,
	getAgent,
	installAgentCli,
	isAgentAvailable,
	latestSessionInDir,
	listAgents,
	probeAgentBinary,
} from "./registry";
export type { LabelOptions, TaskLabels } from "./tagging";
export {
	describeAttachments,
	generateTaskLabels,
	MAX_TAGS,
	MAX_TITLE_CHARS,
	parseLabelReply,
	sanitizeTags,
	sanitizeTitle,
	TAG_VOCABULARY,
} from "./tagging";
