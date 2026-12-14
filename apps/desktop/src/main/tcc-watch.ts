// Watches macOS TCC privacy prompts attributed to Ateam so the user knows which
// task and CLI triggered a system modal ("Ateam would like to ...").
//
// macOS attributes child-process TCC requests to the responsible parent app
// (Ateam.app). While the modal waits on screen, the offending child process is
// blocked inside tccd, so inspecting its environment (`ATEAM_TERMINAL_ID` /
// `ATEAM_ORIGIN`) or walking parent PIDs up to a live PTY shell resolves the
// task reliably.
//
// Caveats by design:
// - `/usr/bin/log stream` requires membership in the macOS `admin` group. On a
//   standard non-admin account it exits with an error at startup and this
//   watcher disables itself silently with no retry loop.
// - `tccd`'s `AUTHREQ_PROMPTING` message format is not a public Apple API; any
//   unrecognized line is ignored so future OS changes degrade cleanly to silence.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import type { MacPermissionNotice } from "../shared/host";

const execFileAsync = promisify(execFile);

export const TCC_LOG_BIN = "/usr/bin/log";
export const TCC_LOG_ARGS = [
	"stream",
	"--predicate",
	'subsystem == "com.apple.TCC" AND category == "access" AND eventMessage CONTAINS "AUTHREQ_PROMPTING"',
	"--style",
	"ndjson",
] as const;

export const TCC_COALESCE_MS = 60_000;
const PS_TIMEOUT_MS = 1_500;
const PS_MAX_BUFFER = 2 * 1024 * 1024;
const MAX_LINE_BUFFER = 1024 * 1024;
const MAX_ANCESTOR_HOPS = 64;
const EARLY_EXIT_MS = 3_000;
const MAX_CONSECUTIVE_FAILURES = 5;
const BACKOFF_MS = [2_000, 5_000, 15_000, 30_000];

export interface TccPromptEvent {
	service: string;
	identifier: string;
	pid: number;
	responsiblePath: string;
	binaryPath: string;
}

export interface AppIdentity {
	execPath: string;
	bundleId: string;
	isPackaged: boolean;
	selfPid: number;
}

export interface LivePtyEntry {
	terminalId: string;
	pid?: number;
}

export interface TaskAttribution {
	taskId: string;
	projectId: string;
	taskName: string;
	projectName: string | null;
}

export type PromptOrigin =
	| ({ kind: "task" } & TaskAttribution)
	| { kind: "lead" }
	| { kind: "headless" }
	| { kind: "unknown" };

export interface ProcessEnvInfo {
	ppid: number | null;
	terminalId: string | null;
	origin: "lead" | "headless" | null;
}

export interface AttributionDeps {
	inspectEnv(pid: number): Promise<ProcessEnvInfo | null>;
	readProcessTable(): Promise<Map<number, number>>;
	listPtys(): Promise<LivePtyEntry[]>;
	lookupTerminal(terminalId: string): TaskAttribution | null;
	selfPid: number;
}

const SERVICE_LABELS: Record<string, string> = {
	kTCCServiceSystemPolicyAppData: "data from other apps",
	kTCCServiceSystemPolicyDesktopFolder: "access to Desktop",
	kTCCServiceSystemPolicyDocumentsFolder: "access to Documents",
	kTCCServiceSystemPolicyDownloadsFolder: "access to Downloads",
	kTCCServiceSystemPolicyRemovableVolumes: "access to removable volumes",
	kTCCServiceSystemPolicyNetworkVolumes: "access to network volumes",
	kTCCServiceSystemPolicyAllFiles: "Full Disk Access",
	kTCCServiceSystemPolicySysAdminFiles: "system administration files",
	kTCCServiceAppleEvents: "control of another app",
	kTCCServiceAccessibility: "Accessibility control",
	kTCCServiceScreenCapture: "Screen Recording",
	kTCCServiceListenEvent: "input monitoring",
	kTCCServicePostEvent: "simulated input",
	kTCCServiceMicrophone: "Microphone access",
	kTCCServiceCamera: "Camera access",
	kTCCServiceAddressBook: "Contacts access",
	kTCCServiceCalendar: "Calendar access",
	kTCCServiceReminders: "Reminders access",
	kTCCServicePhotos: "Photos access",
	kTCCServiceBluetoothAlways: "Bluetooth access",
	kTCCServiceLocalNetwork: "local network access",
};

function cleanField(raw: string | undefined): string {
	const v = raw?.trim() ?? "";
	return !v || v === "<private>" || v === "(null)" ? "" : v;
}

/**
 * Parse one line from `log stream --style ndjson` (or a raw `AUTHREQ_PROMPTING`
 * message). Returns null for headers, non-prompt lines, or incomplete records.
 */
export function parseTccLogLine(line: string): TccPromptEvent | null {
	const trimmed = line.trim();
	if (!trimmed) return null;
	let msg = trimmed;
	if (trimmed.startsWith("{")) {
		try {
			const parsed = JSON.parse(trimmed) as { eventMessage?: unknown };
			if (typeof parsed.eventMessage !== "string") return null;
			msg = parsed.eventMessage;
		} catch {
			return null;
		}
	}
	if (!msg.includes("AUTHREQ_PROMPTING:")) return null;

	const service = cleanField(msg.match(/\bservice=([^,\s}]+)/)?.[1]);
	const pidRaw = msg.match(/\bpid=(\d+)\b/)?.[1];
	const pid = pidRaw ? Number.parseInt(pidRaw, 10) : 0;
	if (!service || !Number.isFinite(pid) || pid <= 0) return null;

	const identifier = cleanField(msg.match(/\bidentifier=([^,}]+)/)?.[1]);
	// Executable paths can contain spaces, so stop before the next key=value or closing brace.
	const responsiblePath = cleanField(
		msg.match(/\bresponsible_path=(.+?)(?=,\s*[a-zA-Z_]+=|\}|$)/)?.[1],
	);
	const binaryPath = cleanField(msg.match(/\bbinary_path=(.+?)(?=,\s*[a-zA-Z_]+=|\}|$)/)?.[1]);
	return { service, identifier, pid, responsiblePath, binaryPath };
}

/** True when this TCC prompt is attributed to THIS Ateam build/instance. */
export function matchesThisApp(event: TccPromptEvent, app: AppIdentity): boolean {
	if (app.isPackaged) {
		if (event.responsiblePath && event.responsiblePath === app.execPath) return true;
		if (event.identifier && event.identifier === app.bundleId) return true;
		if (!event.responsiblePath && event.binaryPath === app.execPath) return true;
		return false;
	}
	// Dev builds share the prod PTY daemon; match only our own Electron binary
	// path so running a dev worktree beside prod Ateam does not double-alert.
	return event.responsiblePath === app.execPath;
}

/** Prefix through `.app/Contents/` for an app bundle executable, or null. */
export function appContentsPrefix(execPath: string): string | null {
	const idx = execPath.indexOf(".app/Contents/");
	return idx === -1 ? null : execPath.slice(0, idx + ".app/Contents/".length);
}

/** True when `binaryPath` is Ateam itself or one of its bundled Electron helpers. */
export function isAppOwnBinary(binaryPath: string, execPath: string): boolean {
	if (!binaryPath) return false;
	if (binaryPath === execPath) return true;
	const prefix = appContentsPrefix(execPath);
	return prefix !== null && binaryPath.startsWith(prefix);
}

/** Human-readable name for the binary that triggered a TCC prompt. */
export function describeProgram(binaryPath: string): string {
	if (!binaryPath) return "a background command";
	const name = basename(binaryPath) || binaryPath;
	const appMatch = binaryPath.match(/\/([^/]+)\.app\//);
	const bundleApp = appMatch?.[1];
	if (bundleApp && bundleApp.toLowerCase() !== name.toLowerCase()) {
		return `${name} (${bundleApp})`;
	}
	return name;
}

/** Human-readable description of a macOS `kTCCService*` key. */
export function describeService(service: string): string {
	const known = SERVICE_LABELS[service];
	if (known) return known;
	const stripped = service.replace(/^kTCCService/, "").replace(/^SystemPolicy/, "");
	if (!stripped) return "macOS permission";
	const words = stripped.replace(/([a-z])([A-Z])/g, "$1 $2").trim();
	return words || "macOS permission";
}

/** Return the last capture group match so env values (appended after argv by `ps eww`) win. */
function lastMatch(text: string, re: RegExp): string | null {
	let last: string | null = null;
	for (const m of text.matchAll(re)) {
		if (m[1]) last = m[1];
	}
	return last;
}

/** Parse one line of `/bin/ps eww -o ppid=,command= -p <pid>`. */
export function parseEnvLine(stdout: string): ProcessEnvInfo | null {
	const line = stdout.trim();
	if (!line) return null;
	const ppidRaw = line.match(/^(\d+)\s+/)?.[1];
	const ppid = ppidRaw ? Number.parseInt(ppidRaw, 10) : null;
	const terminalId = lastMatch(line, /(?:^|\s)ATEAM_TERMINAL_ID=([A-Za-z0-9_-]+)(?=\s|$)/g);
	const originRaw = lastMatch(line, /(?:^|\s)ATEAM_ORIGIN=(lead|headless)(?=\s|$)/g);
	const origin = originRaw === "lead" || originRaw === "headless" ? originRaw : null;
	return { ppid: ppid && Number.isFinite(ppid) ? ppid : null, terminalId, origin };
}

/** Parse `/bin/ps -eo pid=,ppid=` into a pid -> ppid map. */
export function parseProcessTable(stdout: string): Map<number, number> {
	const map = new Map<number, number>();
	for (const raw of stdout.split("\n")) {
		const m = raw.trim().match(/^(\d+)\s+(\d+)$/);
		if (!m?.[1] || !m[2]) continue;
		const pid = Number.parseInt(m[1], 10);
		const ppid = Number.parseInt(m[2], 10);
		if (pid > 0 && ppid >= 0) map.set(pid, ppid);
	}
	return map;
}

export async function inspectProcessEnv(pid: number): Promise<ProcessEnvInfo | null> {
	try {
		const { stdout } = await execFileAsync(
			"/bin/ps",
			["eww", "-o", "ppid=,command=", "-p", String(pid)],
			{ timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER },
		);
		return parseEnvLine(stdout);
	} catch {
		return null;
	}
}

export async function readProcessTable(): Promise<Map<number, number>> {
	try {
		const { stdout } = await execFileAsync("/bin/ps", ["-eo", "pid=,ppid="], {
			timeout: PS_TIMEOUT_MS,
			maxBuffer: PS_MAX_BUFFER,
		});
		return parseProcessTable(stdout);
	} catch {
		return new Map();
	}
}

/**
 * Attribute a prompting child PID back to a task terminal, Lead chat, headless
 * job, or unknown. Prefers kernel `ppid` parentage against live PTY shell PIDs
 * (immune to argv collisions), then falls back to `ATEAM_TERMINAL_ID` /
 * `ATEAM_ORIGIN` in process env (survives double-forking, pre-update daemons,
 * and direct Lead/headless spawns).
 */
export async function attributeProcess(pid: number, deps: AttributionDeps): Promise<PromptOrigin> {
	const [table, ptys] = await Promise.all([
		deps.readProcessTable(),
		deps.listPtys().catch(() => []),
	]);
	const ptyByPid = new Map<number, string>();
	for (const p of ptys) {
		if (typeof p.pid === "number" && p.pid > 0) ptyByPid.set(p.pid, p.terminalId);
	}

	const visited = new Set<number>();
	let cur = pid;
	let childOfSelf: number | null = null;
	for (let hops = 0; hops < MAX_ANCESTOR_HOPS && cur > 1 && !visited.has(cur); hops++) {
		visited.add(cur);
		const terminalId = ptyByPid.get(cur);
		if (terminalId) {
			const task = deps.lookupTerminal(terminalId);
			if (task) return { kind: "task", ...task };
		}
		const ppid = table.get(cur) ?? 0;
		if (!ppid || ppid <= 1) break;
		if (ppid === deps.selfPid) {
			childOfSelf = cur;
			break;
		}
		cur = ppid;
	}

	const envInfo = await deps.inspectEnv(pid);
	if (envInfo?.terminalId) {
		const task = deps.lookupTerminal(envInfo.terminalId);
		if (task) return { kind: "task", ...task };
	}
	if (envInfo?.origin) {
		return { kind: envInfo.origin };
	}

	// If a Lead or headless child stripped env in a leaf binary, check the
	// immediate child spawned by Ateam's main process.
	if (childOfSelf !== null && childOfSelf !== pid) {
		const rootEnv = await deps.inspectEnv(childOfSelf);
		if (rootEnv?.origin) return { kind: rootEnv.origin };
	}

	return { kind: "unknown" };
}

export function buildBaseNotice(
	event: TccPromptEvent,
	origin: PromptOrigin,
): Omit<MacPermissionNotice, "count" | "body"> & { program: string; permission: string } {
	const program = describeProgram(event.binaryPath);
	const permission = describeService(event.service);
	const originKey = origin.kind === "task" ? `task:${origin.taskId}` : origin.kind;
	const key = `${originKey}|${event.binaryPath}|${event.service}`;

	if (origin.kind === "task") {
		const title = origin.projectName
			? `${origin.projectName} / ${origin.taskName}`
			: origin.taskName;
		return { key, title, taskId: origin.taskId, program, permission };
	}
	if (origin.kind === "lead") {
		return { key, title: "Lead chat", program, permission };
	}
	if (origin.kind === "headless") {
		return { key, title: "Ateam background job", program, permission };
	}
	return { key, title: "macOS permission prompt", program, permission };
}

export function formatNoticeBody(program: string, permission: string, count: number): string {
	const repeat = count > 1 ? ` (${count}x)` : "";
	return `${program} asked macOS for ${permission}${repeat}. Allowing grants this to all tasks in Ateam.`;
}

export interface CoalescedNotice {
	notice: MacPermissionNotice;
	isFirstInBurst: boolean;
}

/** Collapse bursts of identical prompts within `windowMs` into one running count. */
export function createTccCoalescer(windowMs = TCC_COALESCE_MS) {
	const seen = new Map<string, { count: number; lastAt: number }>();
	return {
		record(base: ReturnType<typeof buildBaseNotice>, now = Date.now()): CoalescedNotice {
			for (const [k, entry] of seen) {
				if (now - entry.lastAt > windowMs) seen.delete(k);
			}
			const prev = seen.get(base.key);
			const count = prev ? prev.count + 1 : 1;
			seen.set(base.key, { count, lastAt: now });
			return {
				isFirstInBurst: count === 1,
				notice: {
					key: base.key,
					title: base.title,
					body: formatNoticeBody(base.program, base.permission, count),
					count,
					...(base.taskId ? { taskId: base.taskId } : {}),
				},
			};
		},
	};
}

/** True when startup `log stream` stderr indicates a permanent permission/usage block. */
export function isPermanentLogStreamError(stderr: string): boolean {
	return /must be|not permitted|permission denied|admin|privilege|invalid/i.test(stderr);
}

export interface TccWatcherOptions {
	app: AppIdentity;
	deps: AttributionDeps;
	onPrompt(result: CoalescedNotice): void;
	log?(line: string): void;
	/** Test seam for spawning `/usr/bin/log stream`. */
	spawnLogStream?(): ChildProcess;
	now?(): number;
	coalesceMs?: number;
}

export interface TccWatcher {
	start(): void;
	restart(): void;
	stop(): void;
}

/**
 * Supervise `/usr/bin/log stream` on macOS, attribute matching `AUTHREQ_PROMPTING`
 * events to their originating task or Ateam background process, and emit
 * coalesced notices. Safe to stop on `will-quit` and restart on `resume`.
 */
export function createTccWatcher(opts: TccWatcherOptions): TccWatcher {
	const log = opts.log ?? ((line: string) => console.log(line));
	const now = opts.now ?? (() => Date.now());
	const coalescer = createTccCoalescer(opts.coalesceMs);
	const spawnStream =
		opts.spawnLogStream ??
		(() =>
			spawn(TCC_LOG_BIN, [...TCC_LOG_ARGS], {
				stdio: ["ignore", "pipe", "pipe"],
			}));

	let proc: ChildProcess | null = null;
	let respawnTimer: ReturnType<typeof setTimeout> | null = null;
	let stopped = false;
	let disabled = false;
	let consecutiveFailures = 0;

	const clearRespawn = () => {
		if (respawnTimer) {
			clearTimeout(respawnTimer);
			respawnTimer = null;
		}
	};

	const handleLine = async (line: string) => {
		const event = parseTccLogLine(line);
		if (!event) return;
		if (!matchesThisApp(event, opts.app)) return;
		if (event.pid === opts.app.selfPid) return;

		const origin = await attributeProcess(event.pid, opts.deps);
		if (stopped) return;
		if (origin.kind === "unknown" && isAppOwnBinary(event.binaryPath, opts.app.execPath)) {
			// Ateam's own Electron helper (e.g. Renderer requesting Microphone for a Lead call).
			return;
		}
		const base = buildBaseNotice(event, origin);
		opts.onPrompt(coalescer.record(base, now()));
	};

	const launch = () => {
		if (stopped || disabled || proc) return;
		clearRespawn();
		const startedAt = now();
		let sawHeaderOrLine = false;
		let stderr = "";
		let buf = "";

		let child: ChildProcess;
		try {
			child = spawnStream();
		} catch (err) {
			disabled = true;
			log(`[tcc-watch] disabled: could not spawn ${TCC_LOG_BIN}: ${String(err)}`);
			return;
		}
		proc = child;

		child.stdout?.on("data", (chunk: Buffer | string) => {
			sawHeaderOrLine = true;
			buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
			if (buf.length > MAX_LINE_BUFFER) {
				// Guard against an unexpectedly huge line without losing future lines.
				buf = buf.slice(-MAX_LINE_BUFFER);
			}
			let nl: number;
			// biome-ignore lint/suspicious/noAssignInExpressions: stream framing
			while ((nl = buf.indexOf("\n")) !== -1) {
				const line = buf.slice(0, nl);
				buf = buf.slice(nl + 1);
				void handleLine(line).catch(() => {});
			}
		});

		child.stderr?.on("data", (chunk: Buffer | string) => {
			if (stderr.length < 2_000) {
				stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
			}
		});

		child.on("error", (err) => {
			if (proc === child) proc = null;
			disabled = true;
			log(`[tcc-watch] disabled: ${err.message}`);
		});

		// Wait for `close` (not `exit`) so stderr/stdout finish draining first.
		child.on("close", (code) => {
			if (proc !== child) return;
			proc = null;
			if (stopped || disabled) return;

			const lifetime = now() - startedAt;
			if (
				!sawHeaderOrLine &&
				(isPermanentLogStreamError(stderr) || (code !== 0 && lifetime < EARLY_EXIT_MS))
			) {
				disabled = true;
				const reason = stderr.trim() || `exit ${code ?? "signal"}`;
				log(`[tcc-watch] disabled (log stream unavailable on this account): ${reason}`);
				return;
			}

			if (lifetime > 60_000) consecutiveFailures = 0;
			else consecutiveFailures += 1;

			if (consecutiveFailures > MAX_CONSECUTIVE_FAILURES) {
				disabled = true;
				log("[tcc-watch] disabled after repeated unexpected log stream exits");
				return;
			}

			const idx = Math.min(Math.max(0, consecutiveFailures - 1), BACKOFF_MS.length - 1);
			const wait = BACKOFF_MS[idx] ?? 30_000;
			respawnTimer = setTimeout(() => {
				respawnTimer = null;
				launch();
			}, wait);
		});
	};

	return {
		start() {
			if (stopped || disabled) return;
			launch();
		},
		restart() {
			if (stopped || disabled) return;
			clearRespawn();
			const old = proc;
			proc = null;
			if (old) {
				try {
					old.kill("SIGTERM");
				} catch {
					/* already gone */
				}
			}
			consecutiveFailures = 0;
			launch();
		},
		stop() {
			stopped = true;
			clearRespawn();
			const old = proc;
			proc = null;
			if (old) {
				try {
					old.kill("SIGTERM");
				} catch {
					/* already gone */
				}
			}
		},
	};
}
