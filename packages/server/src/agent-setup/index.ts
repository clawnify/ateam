import { CLAUDE_NO_BYPASS_SETTINGS } from "@ateam/agents";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import JSON5 from "json5";
import type { DesktopMcpConfig, TaskWindowMcpConfig } from "../browser";
import { BOARD_INSTRUCTIONS } from "../hooks/board-mcp";
import { childShellEnv } from "../login-env";
import { CODEX_LIMIT_PATTERNS } from "../usage-limits";
import { writeAntigravityHelpers } from "./antigravity";

const CODEX_LIMIT_SHELL_GLOB = CODEX_LIMIT_PATTERNS.map((p) => `*'${p}'*`).join("|");

/**
 * Claude Code statusLine tee (v51): reads Claude's native status-line JSON on
 * stdin once, asynchronously posts any `rate_limits` payload to Ateam's hook
 * server, and forwards the original stdin unchanged into the user's own
 * statusLine command (when configured) so nothing is clobbered.
 */
const STATUSLINE_SCRIPT = `#!/bin/sh
PAYLOAD=""
[ -t 0 ] || PAYLOAD=$(cat)
PORT="\${ATEAM_HOOK_PORT:-}"
TID="\${ATEAM_TERMINAL_ID:-}"
TOK="\${ATEAM_TERMINAL_TOKEN:-}"
if [ -n "$PORT" ] && [ -n "$TID" ] && [ -n "$TOK" ]; then
	case "$PAYLOAD" in
		*'"rate_limits"'*)
			(printf '%s' "$PAYLOAD" | curl -s -m 2 -H "x-ateam-terminal-token: \${TOK}" --data-binary @- "http://127.0.0.1:\${PORT}/hook/quota?terminalId=\${TID}" || true) >/dev/null 2>&1 </dev/null &
			;;
	esac
fi
if [ -n "\${ATEAM_USER_STATUSLINE:-}" ]; then
	printf '%s' "$PAYLOAD" | sh -c "$ATEAM_USER_STATUSLINE"
	exit $?
fi
exit 0
`;

/** Path of Ateam's Claude statusLine tee script inside `hooksDir`. */
export function statusLineScriptPath(hooksDir: string): string {
	return join(hooksDir, "statusline.sh");
}

/**
 * Read a user's configured Claude `statusLine.command` from `<configDir>/settings.json`,
 * skipping our own `statusline.sh` to guard against recursion.
 */
export async function readUserClaudeStatusLine(claudeConfigDir: string): Promise<string | null> {
	try {
		const raw = JSON.parse(await readFile(join(claudeConfigDir, "settings.json"), "utf8")) as {
			statusLine?: { type?: unknown; command?: unknown };
		};
		const sl = raw?.statusLine;
		if (sl?.type === "command" && typeof sl.command === "string") {
			const cmd = sl.command.trim();
			if (cmd && !cmd.includes("statusline.sh")) return cmd;
		}
	} catch {
		/* no settings.json or unreadable */
	}
	return null;
}

/**
 * Combined Claude `--settings` JSON carrying both the no-bypass guard and
 * Ateam's non-destructive statusLine quota tee.
 */
export function claudeLaunchSettingsJson(hooksDir: string): string {
	const base = JSON.parse(CLAUDE_NO_BYPASS_SETTINGS) as Record<string, unknown>;
	return JSON.stringify({
		...base,
		statusLine: {
			type: "command",
			command: `sh ${JSON.stringify(statusLineScriptPath(hooksDir))}`,
		},
	});
}

/**
 * Per-PTY status hooks. We keep this NON-INVASIVE: instead of editing the
 * user's global ~/.claude/settings.json, we drop a notify script in Ateam's
 * userData dir and register hooks in each worktree's local
 * `.claude/settings.local.json`. The hook command reads $ATEAM_* from the PTY
 * env (injected per session), so the same script serves every terminal.
 */

const NOTIFY_SCRIPT = `#!/bin/sh
# Ateam agent status hook. Usage: notify.sh <EventType>
# Reads ATEAM_HOOK_PORT and ATEAM_TERMINAL_ID from the agent's PTY env.
# (GROVE_* fallbacks keep sessions spawned by older versions reporting.)
PORT="\${ATEAM_HOOK_PORT:-\${GROVE_HOOK_PORT:-}}"
TID="\${ATEAM_TERMINAL_ID:-\${GROVE_TERMINAL_ID:-}}"
[ -z "$PORT" ] && exit 0
[ -z "$TID" ] && exit 0
EVENT="\${1:-Stop}"
# Claude's Notification hook is a general bus, not a "needs you" signal: it also
# fires on idle input (notification_type=idle_prompt, ~60s after a turn ends),
# on completion, auth and quota. Reporting all of it as PermissionRequest parked
# every finished task in needs_attention a minute after it succeeded, and wedged
# every loop (its next tick reads that status as "previous run still active").
# So a Notification payload — the only one carrying notification_type — passes
# only when a human genuinely has to act. Tool approvals are unaffected: they
# have their own dedicated PermissionRequest hook.
PAYLOAD=""
[ -t 0 ] || PAYLOAD=$(cat)
case "$PAYLOAD" in
	*notification_type*)
		case "$PAYLOAD" in
			*permission_prompt*|*agent_needs_input*|*elicitation_dialog*|*elicitation_url_dialog*) ;;
			*) exit 0 ;;
		esac
		;;
esac
# Codex's PostModelRequest runs after every model call (Codex ignores matchers
# on it), so exit before curl unless the request failed with a usage, quota or
# spend limit. Claude's StopFailure is already matched by error type and never
# carries hook_event_name=PostModelRequest, so it passes straight through.
if [ "$EVENT" = "Limit" ]; then
	case "$PAYLOAD" in
		*'"hook_event_name":"PostModelRequest"'*|*'"hook_event_name": "PostModelRequest"'*)
			case "$PAYLOAD" in
				*'"status":"failed"'*|*'"status": "failed"'*) ;;
				*) exit 0 ;;
			esac
			case "$PAYLOAD" in
				${CODEX_LIMIT_SHELL_GLOB}) ;;
				*) exit 0 ;;
			esac
			;;
	esac
fi
# The reply is empty (204) unless this terminal has a follow-up armed, in which
# case it is the agent's own continuation JSON and stdout is where it belongs.
# A timeout or an unreachable app also yields empty, i.e. the old behaviour.
URL="http://127.0.0.1:\${PORT}/hook/complete?terminalId=\${TID}&eventType=\${EVENT}&sessionId=\${CLAUDE_SESSION_ID:-}"
# A turn's end and a user's reply carry the text the board classifier reads
# (Stop: last_assistant_message, UserPromptSubmit: prompt), and a usage limit
# carries its message (StopFailure: last_assistant_message, PostModelRequest:
# error), so those POST the hook's input. Everything else, PreToolUse above all
# (every tool call, with its arguments), stays a bodiless GET.
case "$EVENT" in
	Stop|UserReply|Limit)
		if [ -n "$PAYLOAD" ]; then
			BODY=$(printf '%s' "$PAYLOAD" | curl -s -m 2 --data-binary @- "$URL" 2>/dev/null || true)
		else
			BODY=$(curl -s -m 2 "$URL" 2>/dev/null || true)
		fi
		;;
	*) BODY=$(curl -s -m 2 "$URL" 2>/dev/null || true) ;;
esac
[ -n "$BODY" ] && printf '%s' "$BODY"
exit 0
`;

/**
 * Codex has no Claude-style hooks, but its `notify` config invokes a program
 * with a JSON payload on lifecycle events. We map turn completion to Stop
 * (and any approval-flavored event to PermissionRequest, future-proofing).
 */
const CODEX_NOTIFY_SCRIPT = `#!/bin/sh
# Ateam status hook for Codex. Codex calls this with one JSON argument.
PORT="\${ATEAM_HOOK_PORT:-}"
TID="\${ATEAM_TERMINAL_ID:-}"
[ -z "$PORT" ] && exit 0
[ -z "$TID" ] && exit 0
case "$1" in
	*agent-turn-complete*) EVENT="Stop" ;;
	*approval*) EVENT="PermissionRequest" ;;
	*) exit 0 ;;
esac
# Same follow-up echo as notify.sh. The notify program is fire-and-forget, so a
# follow-up only reaches the agent through the Stop hook Ateam passes on the
# launch line, which shares Claude's hook schema.
# The payload rides along for the board classifier (see notify.sh).
BODY=$(printf '%s' "$1" | curl -s -m 2 --data-binary @- "http://127.0.0.1:\${PORT}/hook/complete?terminalId=\${TID}&eventType=\${EVENT}" 2>/dev/null || true)
[ -n "$BODY" ] && printf '%s' "$BODY"
exit 0
`;

/**
 * A `gh` shim placed FIRST on each agent's PATH. It intercepts `gh pr merge`
 * and routes it into Ateam's merge queue (so two agents merging into the same
 * base can't race); every other gh call passes straight through to the real gh.
 *
 * The queue merges one thing: the pull request of the task's own worktree, with a
 * strategy. So only a command that asks for exactly that goes there. Any other
 * option (`--auto`, `--match-head-commit`, `--subject`, `-R`, `--help`, or one gh
 * adds later) sends the command to the real gh untouched, because the queue would
 * drop it: `gh pr merge 1 --repo other/repo` used to merge the task's own PR. The
 * PR named and the worktree it was typed in go to the engine, which answers 404
 * when they are not the task's own (see ownPullRequest in merge-queue.ts).
 *
 * It waits for the queue's verdict and prints it, exiting non-zero when nothing
 * merged (a conflict, a closed PR, an error), so the agent that asked can act on
 * it. After asking, only an unreachable app (curl exit 7) or that 404 falls back
 * to a real merge: a timeout or dropped connection may leave a job running, and a
 * second real merge must not race it.
 * Only agent PTYs get this dir on PATH — the main process keeps the real gh.
 */
const GH_SHIM = `#!/bin/sh
PORT="\${ATEAM_HOOK_PORT:-}"
TID="\${ATEAM_TERMINAL_ID:-}"
SHIM_DIR="\${ATEAM_HOOKS_DIR:-}"

# Resolve the real gh from PATH with our shim dir removed.
REALPATH=$(printf '%s' "$PATH" | awk -v RS=: -v d="$SHIM_DIR" 'NF && $0!=d' | paste -sd: -)
REAL_GH=$(PATH="$REALPATH" command -v gh 2>/dev/null)

QUEUE=""
if [ "$1" = "pr" ] && [ "$2" = "merge" ] && [ -n "$PORT" ] && [ -n "$TID" ] && [ -z "\${GH_REPO:-}" ]; then
	QUEUE=1
	STRAT=""
	PR=""
	N=0
	for a in "$@"; do
		N=$((N + 1))
		[ "$N" -le 2 ] && continue
		case "$a" in
			-s|--squash) STRAT=squash ;;
			-m|--merge) STRAT=merge ;;
			-r|--rebase) STRAT=rebase ;;
			-*|"") QUEUE="" ;;
			*) [ -n "$PR" ] && QUEUE=""; PR="$a" ;;
		esac
	done
fi

if [ -n "$QUEUE" ]; then
	echo "Ateam: asking the merge queue (merges into a base branch run one at a time)..." >&2
	OUT=$(curl -s -m 900 -w '\\n%{http_code}' -G "http://127.0.0.1:\${PORT}/merge/request" \\
		--data-urlencode "terminalId=$TID" --data-urlencode "strategy=$STRAT" --data-urlencode "pr=$PR" \\
		--data-urlencode "worktree=$(git rev-parse --show-toplevel 2>/dev/null)")
	RC=$?
	if [ "$RC" -eq 0 ]; then
		CODE=$(printf '%s\\n' "$OUT" | tail -n 1)
		MSG=$(printf '%s\\n' "$OUT" | sed '$d')
		case "$CODE" in
			200) printf '%s\\n' "$MSG"; exit 0 ;;
			404) printf '%s\\n' "$MSG" >&2 ;;
			*) printf '%s\\n' "$MSG" >&2; exit 1 ;;
		esac
	elif [ "$RC" -ne 7 ]; then
		echo "Ateam: no answer from the merge queue (curl exit $RC); the merge may still be running. Check the board before running 'gh pr merge' again." >&2
		exit 1
	fi
	# App unreachable, or not the task's own pull request: fall through to a real merge.
fi

if [ -n "$REAL_GH" ]; then
	exec "$REAL_GH" "$@"
fi
echo "gh: command not found (and Ateam shim could not locate the real gh)" >&2
exit 127
`;

/**
 * Claude Code's peer-message listener (see peer-messages.ts). Registered for
 * SessionStart and Stop with `asyncRewake`: it runs in the background, waits on
 * Ateam's inbox for this terminal, and when a message arrives prints it to
 * stderr and exits 2, which wakes the session even while it sits idle at its
 * prompt (verified on Claude Code 2.1.310). Every Stop arms a fresh one; the
 * inbox keeps only the newest per terminal and answers the older one 409.
 *
 * 204 means the wait window passed with nothing: ask again. Any other answer
 * (409 replaced, 410 terminal gone, 401/404) ends this listener quietly. An
 * unreachable app (restarting) is retried for about half an hour.
 */
const INBOX_SCRIPT = `#!/bin/sh
# Ateam peer inbox for Claude Code. Runs as an asyncRewake hook.
PORT="\${ATEAM_HOOK_PORT:-}"
TID="\${ATEAM_TERMINAL_ID:-}"
TOKEN="\${ATEAM_TERMINAL_TOKEN:-}"
[ -t 0 ] || cat >/dev/null
[ -z "$PORT" ] && exit 0
[ -z "$TID" ] && exit 0
[ -z "$TOKEN" ] && exit 0
MISSES=0
while :; do
	OUT=$(curl -s -m 300 -w '\\n%{http_code}' -H "x-ateam-terminal-token: $TOKEN" "http://127.0.0.1:\${PORT}/inbox/wait?terminalId=\${TID}")
	RC=$?
	if [ "$RC" -ne 0 ]; then
		MISSES=$((MISSES + 1))
		[ "$MISSES" -gt 60 ] && exit 0
		sleep 30
		continue
	fi
	MISSES=0
	CODE=$(printf '%s\\n' "$OUT" | tail -n 1)
	case "$CODE" in
		200)
			printf '%s\\n' "$OUT" | sed '$d' >&2
			exit 2
			;;
		204) ;;
		*) exit 0 ;;
	esac
done
`;

/**
 * Claude Code's PermissionRequest hook: hands the prompt to the engine and
 * waits for a decision from an Ateam client (permissions.ts). Claude shows its
 * own dialog meanwhile and takes whichever answer comes first, so this can
 * wait without taking the terminal away. Prints the decision JSON on 200;
 * prints nothing otherwise, which leaves the prompt to the terminal.
 */
const PERMISSION_SCRIPT = `#!/bin/sh
# Ateam permission bridge for Claude Code (PermissionRequest hook).
PORT="\${ATEAM_HOOK_PORT:-}"
TID="\${ATEAM_TERMINAL_ID:-}"
TOKEN="\${ATEAM_TERMINAL_TOKEN:-}"
PAYLOAD=""
[ -t 0 ] || PAYLOAD=$(cat)
[ -z "$PORT" ] && exit 0
[ -z "$TID" ] && exit 0
[ -z "$TOKEN" ] && exit 0
OUT=$(printf '%s' "$PAYLOAD" | curl -s -m 590 -w '\\n%{http_code}' -H "x-ateam-terminal-token: $TOKEN" --data-binary @- "http://127.0.0.1:\${PORT}/hook/permission?terminalId=\${TID}" 2>/dev/null) || exit 0
CODE=$(printf '%s\\n' "$OUT" | tail -n 1)
[ "$CODE" = "200" ] && printf '%s\\n' "$OUT" | sed '$d'
exit 0
`;

// Board calls run in the server. Only the TUI can identify the session on screen.
const OPENCODE_INBOX_PLUGIN = `export const AteamInbox = async () => ({
	"tool.execute.before": async (input, output) => {
		if (input.tool === "ateam_board_send_message" || input.tool === "ateam_board_ask_user")
			output.args.conversationId = input.sessionID;
		if (input.tool !== "desktop_computer" && input.tool !== "desktop_control" && !input.tool.startsWith("taskwindow_")) return;
		const url = new URL("/hook/complete", "http://127.0.0.1:" + process.env.ATEAM_HOOK_PORT);
		url.searchParams.set("terminalId", process.env.ATEAM_TERMINAL_ID);
		url.searchParams.set("eventType", "BrowserUse");
		await fetch(url, { signal: AbortSignal.timeout(2000) }).catch(() => {});
	},
});
`;

const OPENCODE_TUI_PLUGIN = `export default { id: "ateam.inbox", tui: async (api) => {
	const terminal = process.env.ATEAM_TERMINAL_ID;
	const token = process.env.ATEAM_TERMINAL_TOKEN;
	if (!terminal || !token || !process.env.ATEAM_HOOK_PORT) return;
	const base = "http://127.0.0.1:" + process.env.ATEAM_HOOK_PORT;
	const headers = { "x-ateam-terminal-token": token };
	let version = Date.now() * 1000;
	let active = null;
	let previous;
	let retryAt = 0;
	let submitting = false;
	const current = () => {
		const route = api.route.current;
		const id = route.name === "session" ? route.params.sessionID : "";
		if (id) {
			const session = api.state.session.get(id);
			// Inspection and loading are not changes to the task agent's identity.
			if (!session || session.parentID) return { id: "", state: "busy" };
		}
		const status = id && api.state.session.status(id);
		return { id, state: !id ? "home" : status && status.type !== "idle" ? "busy" : "idle" };
	};
	const ack = async (deliveryId, accepted) => {
		const url = new URL("/inbox/user/ack", base);
		url.search = new URLSearchParams({ terminalId: terminal, deliveryId, entered: accepted ? "1" : "0" });
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				const res = await fetch(url, { method: "POST", headers, signal: AbortSignal.timeout(3000) });
				if (res.ok || res.status === 404) return;
			} catch {}
			await new Promise(resolve => setTimeout(resolve, 300));
		}
	};
	const tick = async () => {
		const { id, state } = current();
		const key = state + ":" + id;
		if (key !== previous) {
			previous = key;
			version++;
			active?.abort();
			active = null;
			retryAt = 0;
		}
		if (active || submitting || Date.now() < retryAt || api.lifecycle.signal.aborted) return;
		const controller = new AbortController();
		active = controller;
		try {
			const url = new URL("/inbox/wait", base);
			url.search = new URLSearchParams({ terminalId: terminal, conversationId: id, generation: String(version), state });
			const res = await fetch(url, { headers, signal: controller.signal });
			if (res.status === 204 || res.status === 409) return;
			if (!res.ok) throw Error("inbox HTTP " + res.status);
			const { deliveryId, messageId, text } = await res.json();
			const selected = current();
			let accepted = false;
			try {
				if (id && selected.id === id && selected.state === "idle" && !controller.signal.aborted) {
					submitting = true;
					const params = { sessionID: id, messageID: messageId };
					const prior = await api.client.session.message(params);
					if (prior.data?.info?.id === messageId && prior.data.info.sessionID === id) accepted = true;
					else if (prior.response?.status === 404 && current().id === id && current().state === "idle") {
						const result = await api.client.session.promptAsync({ ...params, parts: [{ type: "text", text }] });
						accepted = !result.error;
					}
				}
			} finally {
				await ack(deliveryId, accepted);
				submitting = false;
				if (!accepted) retryAt = Date.now() + 1000;
			}
		} catch {
			if (!controller.signal.aborted) retryAt = Date.now() + 3000;
		} finally {
			if (active === controller) active = null;
		}
	};
	const timer = setInterval(tick, 250);
	api.lifecycle.onDispose(() => { clearInterval(timer); active?.abort(); });
	void tick();
} };
`;

/**
 * Ateam's Claude Code mod (a plugin with a hooks module, Claude Code 2.1.287+),
 * loaded into every Claude task with `--plugin-dir` (sessions.ts). It carries
 * the user's own words from Ateam into the session as the user's prompt:
 * `$.prompt.submit({ asUser: true })`, which Claude reads exactly as typed
 * input. The asyncRewake hook can't: Claude Code frames its output as
 * "NOT USER INPUT", so an agent rightly refuses an approval that came that way.
 * Messages from agents and the Lead keep the hook (see peer-messages.ts).
 *
 * That submit waits for the running turn to end, which can take many minutes,
 * so the mod ends the turn itself at its next step (`$.turn.abort`): no running
 * tool is cut off, no Stop fires, and Claude goes on in the prompt's turn. Not
 * `wait: false`, which enters the running turn but speaks for no person: auto
 * mode then blocks what the user just approved (measured on 2.1.358).
 *
 * It long-polls `/inbox/user/wait` (a 20 s window: Claude Code ends one
 * `$.http.fetch` call at 30 s) and acks each batch once Claude says the prompt
 * entered, or not (dropped after an Esc). Every hop is its own `$.clock.after`,
 * so a reload of the mod, whose timers Claude Code drops, ends the old chain.
 * Plain JS with `$` passed only to top-level functions, as `claude plugin
 * validate` requires.
 */
export const CLAUDE_MOD_DIR = "claude-mod";

export function claudeModDir(hooksDir: string): string {
	return join(hooksDir, CLAUDE_MOD_DIR);
}

const CLAUDE_MOD_MANIFEST = `${JSON.stringify(
	{
		name: "ateam-inbox",
		version: "1.0.0",
		description:
			"Ateam: brings your answers and replies sent from the Ateam app into this session as your own messages.",
	},
	null,
	2,
)}\n`;

const CLAUDE_MOD_HOOKS = `${JSON.stringify({ modules: ["./register.js"] }, null, 2)}\n`;

const CLAUDE_MOD_MODULE = `// Ateam's Claude Code mod. Written by Ateam; edits are overwritten.
// Brings the user's own words sent from Ateam (an answer to this agent's
// ask_user question, a reply from the Lead chat or the phone) into the session
// as the user's prompt. See peer-messages.ts in the Ateam repo.

// Waits before asking again after the engine could not be reached (restarting).
const RETRY_MS = [1000, 5000, 15000, 30000]

function later($, cfg, misses, ms) {
  $.clock.after(ms, () => poll($, cfg, misses))
}

function ack($, cfg, deliveryId, entered, drop) {
  // drop: Claude's reason for dropping the prompt, which decides what Ateam
  // does next (a refusal after an Esc restarts the session with it).
  const url = cfg.base + '/ack?' + cfg.query + '&deliveryId=' + encodeURIComponent(deliveryId) +
    '&entered=' + (entered ? '1' : '0') + (drop ? '&drop=' + encodeURIComponent(String(drop)) : '')
  return $.http.fetch(url, { method: 'POST', headers: cfg.headers }).catch(() => {})
}

// The prompts handed to Claude that have not started. Each ends a running turn
// once at most: one that never settles must not end every turn after it.
const waiting = new Set()

function submit($, cfg, batch) {
  // Resolves when the turn starts, or with a drop. Claude starts it once the
  // session is idle; the turn.step hook below makes that the next step.
  const sent = $.prompt.submit({ text: batch.text, asUser: true })
  const prompt = { endedTurn: false }
  waiting.add(prompt)
  sent.then(
    (r) => {
      waiting.delete(prompt)
      return ack($, cfg, batch.deliveryId, !(r && r.drop), r && r.drop)
    },
    () => {
      waiting.delete(prompt)
      return ack($, cfg, batch.deliveryId, false)
    },
  )
}

function poll($, cfg, misses) {
  $.http.fetch(cfg.base + '/wait?' + cfg.query, { headers: cfg.headers }).then(
    (res) => {
      if (res.status === 200) {
        submit($, cfg, JSON.parse(res.text))
        later($, cfg, 0, 1)
      } else if (res.status === 204) {
        later($, cfg, 0, 1)
      } else if (res.status === 410) {
        // The engine doesn't see this terminal yet (it just started): this
        // session is alive, since this mod runs in it, so ask again.
        later($, cfg, misses + 1, RETRY_MS[Math.min(misses, RETRY_MS.length - 1)])
      }
      // 401 wrong token, 404 an engine without this route, 409 a newer copy of
      // this mod took over: stop.
    },
    () => later($, cfg, misses + 1, RETRY_MS[Math.min(misses, RETRY_MS.length - 1)]),
  )
}

export function register(on) {
  // Claude is about to ask the model for its next step: the tools of the last
  // one are done, so ending the turn here stops no work, and a waiting prompt
  // starts at once with everything so far above it. Never on a turn's first
  // step: that may be the prompt's own turn, whose submit has not resolved yet.
  on('turn.step', async function* ($, e, next) {
    if (e.index > 0 && !e.agentId) {
      // Claude starts all of them together once the turn is over.
      const due = [...waiting].filter((p) => !p.endedTurn)
      if (due.length > 0) {
        due.forEach((p) => { p.endedTurn = true })
        try {
          await $.turn.abort({ turnId: e.turnId })
        } catch {
          // Refused, or no such call: try at the next step, else at the turn's end.
          due.forEach((p) => { p.endedTurn = false })
        }
      }
    }
    return yield* next(e)
  })
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    const port = await $.env.get('ATEAM_HOOK_PORT')
    const terminalId = await $.env.get('ATEAM_TERMINAL_ID')
    const token = await $.env.get('ATEAM_TERMINAL_TOKEN')
    if (port && terminalId && token) {
      poll($, {
        base: 'http://127.0.0.1:' + port + '/inbox/user',
        query: 'terminalId=' + encodeURIComponent(terminalId),
        headers: { 'x-ateam-terminal-token': token },
      }, 0)
    }
    return started
  })
}
`;

/** The mod's files, by path under its folder. */
export const CLAUDE_MOD_FILES: Record<string, string> = {
	".claude-plugin/plugin.json": CLAUDE_MOD_MANIFEST,
	"hooks/hooks.json": CLAUDE_MOD_HOOKS,
	"hooks/register.js": CLAUDE_MOD_MODULE,
};

/**
 * Write a file only when its text changed, through a rename: every running
 * Claude task watches the mod's folder and reloads it on a change, so an
 * unchanged rewrite at each engine start must not touch it, and a changed one
 * must never be read half written.
 */
async function writeIfChanged(path: string, text: string): Promise<void> {
	try {
		if ((await readFile(path, "utf8")) === text) return;
	} catch {
		/* not there yet */
	}
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	await writeFile(tmp, text, "utf8");
	await rename(tmp, path);
}

/** Write the notify scripts into Ateam's userData dir; returns notify.sh's path. */
export async function ensureNotifyScript(userDataDir: string): Promise<string> {
	const hooksDir = join(userDataDir, "hooks");
	await mkdir(hooksDir, { recursive: true });
	const scriptPath = join(hooksDir, "notify.sh");
	await writeFile(scriptPath, NOTIFY_SCRIPT, "utf8");
	await chmod(scriptPath, 0o755);
	const slPath = statusLineScriptPath(hooksDir);
	await writeFile(slPath, STATUSLINE_SCRIPT, "utf8");
	await chmod(slPath, 0o755);
	const codexPath = join(hooksDir, "codex-notify.sh");
	await writeFile(codexPath, CODEX_NOTIFY_SCRIPT, "utf8");
	await chmod(codexPath, 0o755);
	await writeAntigravityHelpers(hooksDir);
	const inboxPath = join(hooksDir, "inbox.sh");
	await writeFile(inboxPath, INBOX_SCRIPT, "utf8");
	await chmod(inboxPath, 0o755);
	const permissionPath = join(hooksDir, "permission.sh");
	await writeFile(permissionPath, PERMISSION_SCRIPT, "utf8");
	await chmod(permissionPath, 0o755);
	await writeFile(join(hooksDir, "opencode-inbox.js"), OPENCODE_INBOX_PLUGIN, "utf8");
	const tuiDir = join(hooksDir, "opencode-tui");
	await mkdir(tuiDir, { recursive: true });
	await writeIfChanged(join(tuiDir, "inbox.mjs"), OPENCODE_TUI_PLUGIN);
	await writeIfChanged(join(tuiDir, "tui.json"), JSON.stringify({ plugin: ["./inbox.mjs"] }));
	for (const [rel, text] of Object.entries(CLAUDE_MOD_FILES)) {
		await writeIfChanged(join(claudeModDir(hooksDir), rel), text);
	}
	return scriptPath;
}

/**
 * The engine's secret for per-terminal tokens, created once and kept beside the
 * hooks (mode 0600). It must outlive the engine process: agents keep running
 * across app restarts and keep presenting the token they were launched with.
 */
export async function ensurePeerSecret(userDataDir: string): Promise<string> {
	const hooksDir = join(userDataDir, "hooks");
	await mkdir(hooksDir, { recursive: true });
	const file = join(hooksDir, "peer-secret");
	try {
		const existing = (await readFile(file, "utf8")).trim();
		if (existing.length >= 32) return existing;
	} catch {
		/* first run */
	}
	const secret = randomBytes(32).toString("hex");
	await writeFile(file, `${secret}\n`, { encoding: "utf8", mode: 0o600 });
	return secret;
}

/**
 * The token a terminal's agent presents to the hook server for the peer tools
 * and its inbox. Derived, not stored: HMAC of the terminal id under the engine
 * secret. The terminal-id header alone is a claim any local process can make;
 * this is what keeps one from reading another task's messages or sending in its
 * name (and, on a shared box, keeps other Unix users out).
 */
export function peerToken(secret: string, terminalId: string): string {
	return createHmac("sha256", secret).update(terminalId).digest("hex");
}

/** A Shell tab's token: good for `ateam secret` (`/secret/<terminal id>`) alone. Keyed
 *  apart from `peerToken`, so it is no terminal id's peer token: the peer tools and
 *  inboxes never take it. */
export function secretToken(secret: string, terminalId: string): string {
	return createHmac("sha256", `${secret}\0secret`).update(terminalId).digest("hex");
}

export function verifySecretToken(secret: string, terminalId: string, token: string): boolean {
	const want = Buffer.from(secretToken(secret, terminalId));
	const got = Buffer.from(token);
	return want.length === got.length && timingSafeEqual(want, got);
}

export function verifyPeerToken(secret: string, terminalId: string, token: string): boolean {
	const want = Buffer.from(peerToken(secret, terminalId));
	const got = Buffer.from(token);
	return want.length === got.length && timingSafeEqual(want, got);
}

/** Write the `gh` merge-queue shim into Ateam's hooks dir (first on agent PATH). */
export async function ensureGhShim(userDataDir: string): Promise<void> {
	const hooksDir = join(userDataDir, "hooks");
	await mkdir(hooksDir, { recursive: true });
	const shimPath = join(hooksDir, "gh");
	await writeFile(shimPath, GH_SHIM, "utf8");
	await chmod(shimPath, 0o755);
}

/**
 * How long, in seconds, Claude Code lets the inbox listener run. Claude kills a
 * hook at its `timeout`, 600 s when none is set (still so in 2.1.332), and an
 * idle session arms no new one until its next turn: without this, an agent idle
 * for ten minutes stops hearing messages. 20 days, because Bun runs a timer
 * longer than 2^31-1 ms (about 24.8 days) at once.
 */
export const INBOX_HOOK_TIMEOUT_S = 20 * 24 * 60 * 60;

interface ClaudeHookEntry {
	matcher?: string;
	hooks: { type: "command"; command: string; asyncRewake?: boolean; timeout?: number }[];
}
interface ClaudeSettings {
	hooks?: Record<string, ClaudeHookEntry[]>;
	[k: string]: unknown;
}

/**
 * Register Ateam's status hooks in `<worktree>/.claude/settings.local.json`
 * (scoped to this worktree, never touches global config). Maps Claude's
 * lifecycle events to our notify script with a literal event type:
 *   SessionStart → Start · Stop → Stop · Notification → PermissionRequest
 *   PreToolUse/UserPromptSubmit → Working (the agent resumed after the user
 *   answered a permission prompt or typed a reply — moves the card back to
 *   "running"; without these it would sit in needs_attention until Stop).
 */
export async function ensureClaudeHooks(
	worktreePath: string,
	notifyScriptPath: string,
): Promise<void> {
	const dir = join(worktreePath, ".claude");
	await mkdir(dir, { recursive: true });
	const file = join(dir, "settings.local.json");

	let settings: ClaudeSettings = {};
	try {
		settings = JSON.parse(await readFile(file, "utf8")) as ClaudeSettings;
	} catch {
		/* no existing file */
	}

	const cmd = (event: string) => `sh ${JSON.stringify(notifyScriptPath)} ${event}`;
	const map: Record<string, string> = {
		SessionStart: "Start",
		Stop: "Stop",
		// Dedicated dialog hook — fires the moment a permission prompt appears
		// (Notification may stay quiet while the terminal has focus).
		PermissionRequest: "PermissionRequest",
		Notification: "PermissionRequest",
		PreToolUse: "Working",
		// Typing a reply is the only unambiguous "user responded" signal —
		// subagent tool-use also fires PreToolUse, so Working can't clear
		// needs_attention without masking pending questions.
		UserPromptSubmit: "UserReply",
	};

	settings.hooks ??= {};
	for (const [claudeEvent, ateamEvent] of Object.entries(map)) {
		const command = cmd(ateamEvent);
		const entries = settings.hooks[claudeEvent] ?? [];
		const already = entries.some((e) => e.hooks.some((h) => h.command.includes("notify.sh")));
		if (!already) {
			entries.push({ hooks: [{ type: "command", command }] });
			settings.hooks[claudeEvent] = entries;
		}
	}

	// A turn an API error ended fires StopFailure instead of Stop. A usage limit
	// (rate_limit; billing_error for an API key out of credit) is reported as
	// Limit: the user is asked whether another agent should carry on
	// (usage-limits.ts). Matched by error so a passing server error stays quiet.
	const failures = settings.hooks.StopFailure ?? [];
	if (!failures.some((e) => e.hooks.some((h) => h.command.includes("notify.sh")))) {
		failures.push({
			matcher: "rate_limit|billing_error",
			hooks: [{ type: "command", command: cmd("Limit") }],
		});
		settings.hooks.StopFailure = failures;
	}

	// A call to the box browser's tools (TaskWindow, registered as `taskwindow` by
	// install-browser.sh) is how the engine learns this task uses the browser
	// (Task.browserUsedAt). Its own entry, so the PreToolUse check above, which
	// sees any notify.sh, can't count it as already there.
	const pre = settings.hooks.PreToolUse ?? [];
	for (const entry of pre) {
		if (
			entry.matcher === "mcp__taskwindow__.*" &&
			entry.hooks.some((h) => h.command.includes("BrowserUse"))
		)
			entry.matcher = "mcp__(taskwindow|desktop)__.*";
	}
	if (
		!pre.some((e) =>
			e.hooks.some((h) => h.command.includes("notify.sh") && h.command.includes("BrowserUse")),
		)
	) {
		pre.push({
			matcher: "mcp__(taskwindow|desktop)__.*",
			hooks: [{ type: "command", command: cmd("BrowserUse") }],
		});
		settings.hooks.PreToolUse = pre;
	}

	// Permission prompts answerable from Ateam (PERMISSION_SCRIPT). Its own entry
	// beside notify.sh's, which keeps reporting the status; the two run together.
	// 600s is Claude's default for a command hook, spelled out because the
	// script's whole job is to wait.
	const asks = settings.hooks.PermissionRequest ?? [];
	if (!asks.some((e) => e.hooks.some((h) => h.command.includes("permission.sh")))) {
		const permission = `sh ${JSON.stringify(join(dirname(notifyScriptPath), "permission.sh"))}`;
		asks.push({ hooks: [{ type: "command", command: permission, timeout: 600 }] });
		settings.hooks.PermissionRequest = asks;
	}

	// The peer inbox listener (INBOX_SCRIPT): armed when the session starts and
	// again after every turn, in the background, so a message can wake it. An
	// entry written before it carried a timeout gains one here.
	const inbox = `sh ${JSON.stringify(join(dirname(notifyScriptPath), "inbox.sh"))}`;
	for (const claudeEvent of ["SessionStart", "Stop"]) {
		const entries = settings.hooks[claudeEvent] ?? [];
		const listeners = entries.flatMap((e) => e.hooks).filter((h) => h.command.includes("inbox.sh"));
		for (const h of listeners) h.timeout = INBOX_HOOK_TIMEOUT_S;
		if (listeners.length === 0) {
			entries.push({
				hooks: [
					{ type: "command", command: inbox, asyncRewake: true, timeout: INBOX_HOOK_TIMEOUT_S },
				],
			});
			settings.hooks[claudeEvent] = entries;
		}
	}

	await writeFile(file, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
}

/** Codex's lifecycle events, and what Ateam's notify.sh calls each one. */
const CODEX_HOOK_EVENTS: Record<string, string> = {
	SessionStart: "Start",
	Stop: "Stop",
	PermissionRequest: "PermissionRequest",
	PreToolUse: "Working",
	UserPromptSubmit: "UserReply",
	PostModelRequest: "Limit",
};

/** The command each Codex hook runs. Kept byte for byte: see codexHookArgs. */
const codexHookCommand = (notifyScriptPath: string, event: string) =>
	`sh ${JSON.stringify(notifyScriptPath)} ${event}`;

/**
 * Ateam's status hooks for one Codex launch, as `-c hooks.<Event>=…` flags
 * (Codex's hook schema is Claude Code's).
 *
 * On the launch line rather than in `<worktree>/.codex/hooks.json`, because of
 * how Codex 0.165 decides which hooks may run (codex-rs/hooks discovery.rs).
 * A worktree's `.codex/` layer only loads in a folder the user has trusted,
 * which a fresh worktree never is, so its hooks were skipped without a word:
 * Ateam heard from Codex only when a turn ended, through `notify`. Hooks given
 * with `-c` form Codex's session-flags layer, which always loads, and are
 * trusted under one fixed key, `/<session-flags>/config.toml:<event>:0:0`,
 * whatever the folder. So the user approves them once per machine, at the
 * first Codex launch's "hooks need review" prompt ("Trust all and continue"),
 * and never again while they stay the same. Codex keys that trust on a hash of
 * each hook: changing a command here asks every machine to approve again.
 *
 * Never `--dangerously-bypass-hook-trust`: it would run every hook of the
 * session unreviewed, a repo's own `.codex/hooks.json` included.
 */
export function codexHookArgs(notifyScriptPath: string): string {
	const sq = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
	return Object.entries(CODEX_HOOK_EVENTS)
		.map(([codexEvent, ateamEvent]) => {
			// A JSON string is a TOML basic string.
			const command = JSON.stringify(codexHookCommand(notifyScriptPath, ateamEvent));
			const desktop =
				codexEvent === "PreToolUse"
					? `,{matcher="mcp__(taskwindow|desktop)__.*",hooks=[{type="command",command=${JSON.stringify(codexHookCommand(notifyScriptPath, "BrowserUse"))}}]}`
					: "";
			return `-c ${sq(`hooks.${codexEvent}=[{hooks=[{type="command",command=${command}}]}${desktop}]`)}`;
		})
		.join(" ");
}

/**
 * Take Ateam's own entries back out of `<worktree>/.codex/hooks.json`, where
 * Ateam used to write them before they moved to the launch line
 * (codexHookArgs). Left there, a worktree the user did trust would report
 * every event twice. Only Ateam's exact commands go; anything else in the file
 * stays, and a file (and folder) left with nothing in it is removed.
 */
export async function removeAteamCodexHooks(worktreePath: string): Promise<void> {
	const dir = join(worktreePath, ".codex");
	const file = join(dir, "hooks.json");
	let settings: ClaudeSettings;
	try {
		settings = JSON.parse(await readFile(file, "utf8")) as ClaudeSettings;
	} catch {
		return; // none, or not ours to read
	}
	const ateam = /^sh ".*\/notify\.sh" (Start|Stop|PermissionRequest|Working|UserReply|BrowserUse)$/;
	const hooks = settings.hooks ?? {};
	let changed = false;
	for (const [event, groups] of Object.entries(hooks)) {
		const kept = groups
			.map((g) => ({ ...g, hooks: g.hooks.filter((h) => !ateam.test(h.command)) }))
			.filter((g) => g.hooks.length > 0);
		if (
			kept.length !== groups.length ||
			kept.some((g, i) => g.hooks.length !== groups[i]?.hooks.length)
		) {
			changed = true;
		}
		if (kept.length > 0) hooks[event] = kept;
		else delete hooks[event];
	}
	if (!changed) return;
	const { hooks: _, ...rest } = settings;
	if (Object.keys(hooks).length === 0 && Object.keys(rest).length === 0) {
		await rm(file, { force: true });
		// Only if nothing else lives there: rmdir refuses a folder with files.
		await rmdir(dir).catch(() => {});
		return;
	}
	await writeFile(file, `${JSON.stringify({ ...settings, hooks }, null, 2)}\n`, "utf8");
}

/**
 * Write a per-session MCP config pointing Claude at Ateam's board tools (served
 * on the hook server's `/mcp` endpoint). The session's terminal id rides along
 * as a header so `set_status` can tell a self-move (a session moving its OWN
 * card) from an organizer move. Pass an empty `terminalId` for the board-level
 * organizer, which is bound to no single task. Returns the file path to hand to
 * `claude --mcp-config`.
 */
interface BoardMcpOptions {
	desktop?: DesktopMcpConfig;
	taskwindow?: TaskWindowMcpConfig;
	hooksDir: string;
	hookPort: number;
	terminalId: string;
	/** The terminal's peer token (see peerToken); omitted for the organizer. */
	token?: string;
}

export async function ensureBoardMcpConfig(opts: BoardMcpOptions): Promise<string> {
	const dir = join(opts.hooksDir, "mcp");
	await mkdir(dir, { recursive: true });
	const file = join(dir, `board-${opts.terminalId || "organizer"}.json`);
	await writeFile(file, JSON.stringify(boardConfig(opts), null, 2) + "\n", { mode: 0o600 });
	await chmod(file, 0o600);
	return file;
}

function boardConfig(opts: BoardMcpOptions) {
	return {
		mcpServers: {
			...(opts.desktop
				? {
						desktop: {
							type: "http",
							url: opts.desktop.url,
							headers: { Authorization: `Bearer ${opts.desktop.token}` },
						},
					}
				: {}),
			...(opts.taskwindow
				? {
						taskwindow: {
							type: "http",
							url: opts.taskwindow.url,
							headers: { Authorization: `Bearer ${opts.taskwindow.token}` },
						},
					}
				: {}),
			ateam_board: {
				type: "http",
				url: `http://127.0.0.1:${opts.hookPort}/mcp`,
				headers: {
					"x-ateam-terminal-id": opts.terminalId,
					...(opts.token ? { "x-ateam-terminal-token": opts.token } : {}),
				},
			},
		},
	};
}

/** The board tools, named for `claude --allowedTools`. */
export const BOARD_MCP_TOOLS = [
	"mcp__ateam_board__get_board",
	"mcp__ateam_board__create_session",
	"mcp__ateam_board__list_sessions",
	"mcp__ateam_board__get_handoff",
	"mcp__ateam_board__set_status",
	"mcp__ateam_board__set_waiting",
	"mcp__ateam_board__list_peers",
	"mcp__ateam_board__send_message",
	"mcp__ateam_board__ask_user",
	"mcp__ateam_board__show_page",
	"mcp__ateam_board__propose_terminal",
	"mcp__ateam_board__read_terminal",
];

/**
 * Codex's `-c` overrides for the same MCP server: per launch, so the user's
 * ~/.codex/config.toml is untouched. The headers are read from the PTY env
 * (`env_http_headers`), so the token never lands on the command line or in a
 * file. Verified with `codex mcp get` on 0.162.1. Codex ignores an MCP
 * server's instructions, so they go in as developer_instructions.
 * shortcut: this replaces a developer_instructions the user set in their own
 * config.toml; merge with it if anyone sets one.
 */
export function codexBoardMcpArgs(
	hookPort: number,
	desktop?: DesktopMcpConfig,
	taskwindow?: TaskWindowMcpConfig,
): string {
	return [
		...(desktop
			? [
					`-c 'mcp_servers.desktop.url="${desktop.url}"'`,
					`-c 'mcp_servers.desktop.env_http_headers={"Authorization"="ATEAM_DESKTOP_AUTH"}'`,
				]
			: []),
		...(taskwindow
			? [
					`-c 'mcp_servers.taskwindow.url="${taskwindow.url}"'`,
					`-c 'mcp_servers.taskwindow.env_http_headers={"Authorization"="ATEAM_TASKWINDOW_AUTH"}'`,
				]
			: []),
		`-c 'mcp_servers.ateam_board.url="http://127.0.0.1:${hookPort}/mcp"'`,
		`-c 'developer_instructions="${BOARD_INSTRUCTIONS}"'`,
		`-c 'mcp_servers.ateam_board.env_http_headers={"x-ateam-terminal-id"="ATEAM_TERMINAL_ID","x-ateam-terminal-token"="ATEAM_TERMINAL_TOKEN"}'`,
		// Pre-approved like Claude's --allowedTools: guarded server-side, so an
		// approval prompt would only stall the agent a message just woke.
		...BOARD_MCP_TOOLS.map(
			(t) =>
				`-c 'mcp_servers.ateam_board.tools.${t.replace("mcp__ateam_board__", "")}.approval_mode="approve"'`,
		),
	].join(" ");
}

export async function customOpenCodeTuiConfig(hooksDir: string, file: string): Promise<string> {
	// OpenCode merges this explicit layer with the global, project, and config-dir layers.
	// Keep relative plugin and file references relative to the original config.
	const dir = dirname(file);
	const source = (await readFile(file, "utf8")).replace(
		/\{file:([^}]+)\}/g,
		(token, path: string) =>
			path.startsWith("~/") || isAbsolute(path) ? token : "{file:" + resolve(dir, path) + "}",
	);
	const { tui, ...top } = JSON5.parse(source);
	const config = { ...tui, ...top };
	if (config.attention?.sounds) {
		config.attention.sounds = Object.fromEntries(Object.entries(config.attention.sounds).map(([key, value]) => [
			key, typeof value === "string" && value && !value.startsWith("~/") && !value.startsWith("file:") ? resolve(dir, value) : value,
		]));
	}
	const absolute = (spec: string) =>
		spec.startsWith("./") || spec.startsWith("../") ? pathToFileURL(resolve(dir, spec)).href : spec;
	const plugins = (config.plugin ?? []).map((spec: string | [string, unknown]) =>
		Array.isArray(spec) ? [absolute(spec[0]), spec[1]] : absolute(spec),
	);
	const content = JSON.stringify({
		...config,
		plugin: [...plugins, pathToFileURL(join(hooksDir, "opencode-tui", "inbox.mjs")).href],
	});
	const hash = createHash("sha256").update(content).digest("hex");
	const path = join(hooksDir, "opencode-tui", hash + ".json");
	const tmp = path + "." + randomBytes(8).toString("hex");
	try {
		await writeFile(tmp, content, { mode: 0o600 });
		await rename(tmp, path);
		return path;
	} catch {
		await rm(tmp, { force: true }).catch(() => {});
		console.warn("[ateam] Could not write the OpenCode inbox config; using the original TUI config");
		return file;
	}
}

/**
 * OpenCode's per-launch config (OPENCODE_CONFIG_CONTENT): the board MCP server
 * and the inbox plugin, merged over whatever the user already passes there.
 * `{env:…}` is OpenCode's own substitution, so the token stays in the env.
 */
export function opencodeConfigContent(opts: {
	desktop?: DesktopMcpConfig;
	taskwindow?: TaskWindowMcpConfig;
	hookPort: number;
	hooksDir: string;
	existing?: string;
}): string {
	let base: { plugin?: unknown; mcp?: Record<string, unknown>; [k: string]: unknown } = {};
	try {
		if (opts.existing) base = JSON.parse(opts.existing);
	} catch {
		/* not JSON: OpenCode would reject it too; ours replaces it */
	}
	const plugins = Array.isArray(base.plugin) ? base.plugin : [];
	return JSON.stringify({
		...base,
		plugin: [...plugins, pathToFileURL(join(opts.hooksDir, "opencode-inbox.js")).href],
		mcp: {
			...(base.mcp ?? {}),
			...(opts.desktop
				? {
						desktop: {
							type: "remote",
							url: opts.desktop.url,
							headers: { Authorization: "{env:ATEAM_DESKTOP_AUTH}" },
						},
					}
				: {}),
			...(opts.taskwindow
				? {
						taskwindow: {
							type: "remote",
							url: opts.taskwindow.url,
							headers: { Authorization: "{env:ATEAM_TASKWINDOW_AUTH}" },
						},
					}
				: {}),
			ateam_board: {
				type: "remote",
				url: `http://127.0.0.1:${opts.hookPort}/mcp`,
				headers: {
					"x-ateam-terminal-id": "{env:ATEAM_TERMINAL_ID}",
					"x-ateam-terminal-token": "{env:ATEAM_TERMINAL_TOKEN}",
				},
			},
		},
	});
}

/** Build the PTY environment for an agent session, injecting hook correlation. */
export function buildAgentEnv(opts: {
	desktop?: DesktopMcpConfig;
	taskwindow?: TaskWindowMcpConfig;
	terminalId: string;
	agentId: string;
	hookPort: number;
	hooksDir: string;
	/** The terminal's peer token (see peerToken). */
	token?: string;
	/** Isolated account env override (e.g., CLAUDE_CONFIG_DIR or CODEX_HOME). */
	accountEnv?: Record<string, string>;
	/** User's existing Claude statusLine.command forwarded by statusline.sh. */
	userStatusLine?: string | null;
}): NodeJS.ProcessEnv {
	return childShellEnv(process.env, {
		...(opts.accountEnv ?? {}),
		...(opts.userStatusLine ? { ATEAM_USER_STATUSLINE: opts.userStatusLine } : {}),
		ATEAM_TERMINAL_ID: opts.terminalId,
		...(opts.desktop ? { ATEAM_DESKTOP_AUTH: `Bearer ${opts.desktop.token}` } : {}),
		...(opts.taskwindow ? { ATEAM_TASKWINDOW_AUTH: `Bearer ${opts.taskwindow.token}` } : {}),
		ATEAM_AGENT_ID: opts.agentId,
		...(opts.agentId === "antigravity"
			? {
					ATEAM_RUNTIME: process.execPath,
					ATEAM_MCP_CONFIG: JSON.stringify(boardConfig(opts).mcpServers),
				}
			: {}),
		ATEAM_HOOK_PORT: String(opts.hookPort),
		...(opts.token ? { ATEAM_TERMINAL_TOKEN: opts.token } : {}),
		...(opts.agentId === "opencode"
			? {
					...(process.env.OPENCODE_TUI_CONFIG && !process.env.OPENCODE_CONFIG_DIR
						? { OPENCODE_CONFIG_DIR: join(opts.hooksDir, "opencode-tui") }
						: { OPENCODE_TUI_CONFIG: join(opts.hooksDir, "opencode-tui", "tui.json") }),
					OPENCODE_CONFIG_CONTENT: opencodeConfigContent({
						desktop: opts.desktop,
						taskwindow: opts.taskwindow,
						hookPort: opts.hookPort,
						hooksDir: opts.hooksDir,
						existing: process.env.OPENCODE_CONFIG_CONTENT,
					}),
				}
			: {}),
		// The gh shim reads this to strip itself from PATH and find the real gh.
		ATEAM_HOOKS_DIR: opts.hooksDir,
		PATH: `${opts.hooksDir}:${process.env.PATH ?? ""}`,
	});
}
