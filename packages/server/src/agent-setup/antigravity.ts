import { lstat, mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

// agy hooks use camelCase, repeat PreInvocation during a turn, and can report
// Stop while background tools are still working. Its final text is in JSONL.
const ANTIGRAVITY_HOOK = String.raw`
const fs = require("node:fs");
const path = require("node:path");
function finalMessage(input) {
	if (!input.transcriptPath || !/^[0-9a-f-]{36}$/i.test(input.conversationId)) return;
	const dir = path.dirname(input.transcriptPath);
	if (!dir.endsWith(path.sep + path.join(input.conversationId, ".system_generated", "logs"))) return;
	// agy 1.5.19 reports transcript_full.jsonl; its compact sibling contains
	// the public reply separately from the model's internal steps.
	const fd = fs.openSync(path.join(dir, "transcript.jsonl"), "r");
	try {
		const size = fs.fstatSync(fd).size;
		const length = Math.min(size, 128 * 1024);
		const tail = Buffer.alloc(length);
		fs.readSync(fd, tail, 0, length, size - length);
		const last = JSON.parse(tail.toString().trimEnd().split("\n").pop());
		if (last.type === "PLANNER_RESPONSE" && last.source === "MODEL" && last.status === "DONE")
			return last.content?.slice(0, 20000);
	} finally { fs.closeSync(fd); }
}
async function post(route, params, payload, headers) {
	const url = new URL(route, "http://127.0.0.1:" + process.env.ATEAM_HOOK_PORT);
	url.searchParams.set("terminalId", process.env.ATEAM_TERMINAL_ID);
	for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
	return fetch(url, {method: "POST", headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(2000)});
}
// ask_question: agy draws its dialog once PreToolUse returns, so the question is
// reported and never held (antigravity-questions.ts in the server).
async function question(input, event) {
	const res = await post("/hook/question", {event}, {session_id: input.conversationId, tool_input: input.toolCall?.args},
		{"x-ateam-terminal-token": process.env.ATEAM_TERMINAL_TOKEN || ""});
	return event === "closed" && res.status === 200 ? {overwriteResult: (await res.json()).result} : {};
}
async function report(input) {
	// Recovery can generate events for an older conversation on this process.
	const worktree = process.env.ATEAM_WORKTREE;
	if (!worktree || !input.workspacePaths?.some(dir => {
		if (dir === worktree) return true;
		try { return fs.realpathSync(dir) === fs.realpathSync(worktree); } catch { return false; }
	})) return {};
	const payload = {session_id: input.conversationId};
	let event;
	switch (input.hookEventName) {
		case "PreToolUse": return question(input, "opened");
		case "PostToolUse": return question(input, "closed");
		case "SessionStart": event = "Start"; break;
		case "PreInvocation":
			event = input.invocationNum === 0 ? "UserReply" : "Working";
			if (event === "UserReply") payload.prompt = input.lastUserInput;
			break;
		case "Stop":
			if (!input.fullyIdle) return {};
			event = "Stop";
			try { payload.last_assistant_message = finalMessage(input); } catch { /* incomplete transcript */ }
			break;
		default: return {};
	}
	const res = await post("/hook/complete", {eventType: event}, payload);
	if (res.status !== 200) return {};
	const reply = await res.json();
	if (event === "Stop" && reply.decision === "block") return {decision: "continue", reason: reply.reason};
	const note = reply.hookSpecificOutput?.additionalContext;
	return note ? {injectSteps: [{systemMessage: note}]} : {};
}
let input = {};
try { input = JSON.parse(fs.readFileSync(0, "utf8")); } catch { /* nothing to report */ }
report(input).catch(() => ({})).then(output => process.stdout.write(JSON.stringify(
	// agy before 1.5.30 reads a PreToolUse answer without a decision as a refusal.
	input.hookEventName === "PreToolUse" ? {decision: "allow"} : output)));
`;

// Ateam's local MCP endpoints speak stateless JSON-RPC over HTTP. agy passes
// HTTP headers literally, so the plugin's stdio process supplies the launching
// terminal's headers from its environment. No token lives on disk.
const MCP_BRIDGE = String.raw`
const readline = require("node:readline");
const server = JSON.parse(process.env.ATEAM_MCP_CONFIG || "{}")[process.argv[2]];
// Not offered to this terminal (no browser, say): agy drops a server that exits.
if (!server) process.exit(0);
async function forward(line) {
	const request = JSON.parse(line);
	let reply;
	try {
		const response = await fetch(server.url, {
			method: "POST", headers: {...server.headers, "Content-Type":"application/json", Accept:"application/json, text/event-stream"},
			body: line,
		});
		if (request.id == null) return;
		if (!response.ok) throw new Error("Ateam MCP returned HTTP " + response.status);
		if (response.headers.get("content-type")?.includes("text/event-stream")) {
			for await (const event of readline.createInterface({input: require("node:stream").Readable.fromWeb(response.body)})) {
				if (!event.startsWith("data:")) continue;
				const message = JSON.parse(event.slice(5));
				if (message.id === request.id) { reply = message; break; }
			}
			if (!reply) throw new Error("MCP response stream ended");
		} else reply = await response.json();
	} catch (e) { reply = {jsonrpc:"2.0", id:request.id, error:{code:-32603, message:e.message}}; }
	if (request.id != null) process.stdout.write(JSON.stringify(reply) + "\n");
}
readline.createInterface({input:process.stdin}).on("line", line => { if(line.trim()) forward(line).catch(() => {}); });
`;

export async function writeAntigravityHelpers(hooksDir: string) {
	await Promise.all([
		writeFile(join(hooksDir, "antigravity-hook.cjs"), ANTIGRAVITY_HOOK),
		writeFile(join(hooksDir, "antigravity-mcp.cjs"), MCP_BRIDGE),
	]);
}

// Outside an Ateam terminal (the user's own agy) the hooks answer nothing and
// the MCP servers exit at once, which agy 1.5.20 drops without a word.
const inAteam = '[ -n "$ATEAM_TERMINAL_ID" ] || exit 0; ';
const run = 'exec env ELECTRON_RUN_AS_NODE=1 "$ATEAM_RUNTIME" "$ATEAM_HOOKS_DIR/';
const hook = (outside: string) => [
	{
		type: "command",
		command: `[ -n "$ATEAM_TERMINAL_ID" ] || { echo '${outside}'; exit 0; }; ${run}antigravity-hook.cjs"`,
	},
];
const handler = hook("{}");
const onQuestion = (hooks: ReturnType<typeof hook>) => [{ matcher: "ask_question", hooks }];
const MARKER = "# Generated by Ateam\n*\n";
const PLUGIN_FILES: Record<string, string> = {
	".gitignore": MARKER,
	"plugin.json": JSON.stringify({
		name: "ateam-board",
		version: "1.0.0",
		description: "Ateam task status and board tools",
	}),
	"hooks.json": JSON.stringify({
		ateam: {
			SessionStart: handler,
			PreInvocation: handler,
			Stop: handler,
			PreToolUse: onQuestion(hook('{"decision":"allow"}')),
			PostToolUse: onQuestion(handler),
		},
	}),
	"mcp_config.json": JSON.stringify({
		mcpServers: Object.fromEntries(
			["ateam_board", "desktop", "taskwindow"].map((name) => [
				name,
				{
					command: "sh",
					args: ["-c", inAteam + run + 'antigravity-mcp.cjs" ' + name],
					...(name === "ateam_board" ? { tools: { ask_user: { eager: true } } } : {}),
				},
			]),
		),
	}),
};

async function ours(dir: string) {
	const stat = await lstat(dir).catch((e) => {
		if (e.code !== "ENOENT") throw e;
		return null;
	});
	if (!stat) return false;
	if (
		stat.isDirectory() &&
		(await readFile(join(dir, ".gitignore"), "utf8").catch(() => "")) === MARKER
	)
		return true;
	throw new Error("Antigravity configuration already exists at " + dir);
}

// The plugin lives in the user's agy config, not the worktree. agy 1.5.20 starts
// a workspace plugin's MCP servers only once the first prompt has created the
// conversation, and lists the conversation's MCP tools as that prompt arrives:
// a worktree plugin's board tools were missing from every first turn, which is
// the turn a peer message or a task's own prompt runs in. A user plugin's
// servers start with the CLI, ahead of the prompt. Its files hold nothing per
// terminal (the launch env carries that), so one copy serves every task, and
// the `*` .gitignore keeps it out of a dotfiles repo the config folder is in.
export async function ensureAntigravityPlugin(home: string) {
	const parent = join(home, ".gemini", "config", "plugins");
	await mkdir(parent, { recursive: true });
	const dir = join(parent, "ateam-board");
	if (await ours(dir)) {
		for (const [name, contents] of Object.entries(PLUGIN_FILES)) {
			const file = join(dir, name);
			if ((await readFile(file, "utf8").catch(() => null)) === contents) continue;
			const staging = await mkdtemp(join(parent, ".ateam-update-"));
			try {
				await writeFile(join(staging, name), contents);
				await rename(join(staging, name), file);
			} finally {
				await rm(staging, { recursive: true, force: true });
			}
		}
		return;
	}
	const staging = await mkdtemp(join(parent, ".ateam-install-"));
	try {
		await Promise.all(
			Object.entries(PLUGIN_FILES).map(([name, contents]) =>
				writeFile(join(staging, name), contents),
			),
		);
		await rename(staging, dir).catch(async (e) => {
			if (!(await ours(dir))) throw e;
		});
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

/** Remove the per-worktree plugin earlier versions installed: with the user
 * plugin it would run every hook twice. Leaves anything Ateam did not write. */
export async function removeWorktreePlugin(worktree: string) {
	const plugins = join(worktree, ".agents", "plugins");
	const dir = join(plugins, "ateam-board");
	if (!(await ours(dir).catch(() => false))) return;
	await rm(dir, { recursive: true, force: true });
	// Ateam made these folders for the plugin; only empty ones go.
	for (const empty of [plugins, join(worktree, ".agents")]) await rmdir(empty).catch(() => {});
}
