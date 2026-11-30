import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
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
async function report() {
	const input = JSON.parse(fs.readFileSync(0, "utf8"));
	// Recovery can generate events for an older conversation on this process.
	const worktree = process.env.ATEAM_WORKTREE;
	if (!worktree || !input.workspacePaths?.some(dir => {
		if (dir === worktree) return true;
		try { return fs.realpathSync(dir) === fs.realpathSync(worktree); } catch { return false; }
	})) return {};
	const payload = {session_id: input.conversationId};
	let event;
	switch (input.hookEventName) {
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
	const url = new URL("/hook/complete", "http://127.0.0.1:" + process.env.ATEAM_HOOK_PORT);
	url.searchParams.set("terminalId", process.env.ATEAM_TERMINAL_ID);
	url.searchParams.set("eventType", event);
	const res = await fetch(url, {method: "POST", body: JSON.stringify(payload), signal: AbortSignal.timeout(2000)});
	if (res.status !== 200) return {};
	const reply = await res.json();
	if (event === "Stop" && reply.decision === "block") return {decision: "continue", reason: reply.reason};
	const note = reply.hookSpecificOutput?.additionalContext;
	return note ? {injectSteps: [{systemMessage: note}]} : {};
}
report().catch(() => ({})).then(output => process.stdout.write(JSON.stringify(output)));
`;

// Ateam's local MCP endpoints speak stateless JSON-RPC over HTTP. agy passes
// HTTP headers literally, so the plugin's stdio process supplies the launching
// terminal's headers from its environment. No token lives in the worktree.
const MCP_BRIDGE = String.raw`
const readline = require("node:readline");
const server = JSON.parse(process.env.ATEAM_MCP_CONFIG || "{}")[process.argv[2]];
async function forward(line) {
	const request = JSON.parse(line);
	let reply;
	try {
		if (!server) throw new Error("Ateam MCP endpoint unavailable");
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

const run = 'exec env ELECTRON_RUN_AS_NODE=1 "$ATEAM_RUNTIME" "$ATEAM_HOOKS_DIR/';
const handler = [
	{
		type: "command",
		command:
			'[ -n "$ATEAM_TERMINAL_ID" ] || { echo "{}"; exit 0; }; ' + run + 'antigravity-hook.cjs"',
	},
];
const files = {
	".gitignore": "# Generated by Ateam\n*\n",
	"plugin.json": JSON.stringify({
		name: "ateam-board",
		version: "1.0.0",
		description: "Ateam task status and board tools",
	}),
	"hooks.json": JSON.stringify({
		ateam: { SessionStart: handler, PreInvocation: handler, Stop: handler },
	}),
};

// A worktree-local plugin can coexist with the user's own MCP servers and hooks.
// Refuse symlinked parent directories rather than writing into shared dotfiles.
export async function ensureAntigravityConfig(worktree: string, names: string[]) {
	const servers = Object.fromEntries(
		names.map((name) => [
			name,
			{
				command: "sh",
				args: ["-c", run + 'antigravity-mcp.cjs" ' + name],
				...(name === "ateam_board" ? { tools: { ask_user: { eager: true } } } : {}),
			},
		]),
	);
	const mcpConfig = JSON.stringify({ mcpServers: servers });
	let parent = worktree;
	for (const segment of [".agents", "plugins"]) {
		parent = join(parent, segment);
		await mkdir(parent).catch((e) => {
			if (e.code !== "EEXIST") throw e;
		});
		if (!(await lstat(parent)).isDirectory()) throw new Error("Expected a directory at " + parent);
	}
	const dir = join(parent, "ateam-board");
	const installed = async () => {
		const stat = await lstat(dir).catch((e) => {
			if (e.code !== "ENOENT") throw e;
			return null;
		});
		if (!stat) return false;
		if (
			stat.isDirectory() &&
			(await readFile(join(dir, ".gitignore"), "utf8").catch(() => "")) === files[".gitignore"]
		)
			return true;
		throw new Error("Antigravity configuration already exists at " + dir);
	};
	if (await installed()) {
		const file = join(dir, "mcp_config.json");
		if ((await readFile(file, "utf8")) !== mcpConfig) {
			const staging = await mkdtemp(join(parent, ".ateam-update-"));
			try {
				await writeFile(join(staging, "config"), mcpConfig);
				await rename(join(staging, "config"), file);
			} finally {
				await rm(staging, { recursive: true, force: true });
			}
		}
		return;
	}
	const staging = await mkdtemp(join(parent, ".ateam-install-"));
	try {
		await Promise.all(
			Object.entries({ ...files, "mcp_config.json": mcpConfig }).map(([name, contents]) =>
				writeFile(join(staging, name), contents),
			),
		);
		await rename(staging, dir).catch(async (e) => {
			if (!(await installed())) throw e;
		});
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}
