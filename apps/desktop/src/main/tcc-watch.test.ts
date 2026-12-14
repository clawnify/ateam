import { describe, expect, it } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
	type AppIdentity,
	type AttributionDeps,
	attributeProcess,
	buildBaseNotice,
	type CoalescedNotice,
	createTccCoalescer,
	createTccWatcher,
	describeProgram,
	describeService,
	isAppOwnBinary,
	isPermanentLogStreamError,
	matchesThisApp,
	parseEnvLine,
	parseProcessTable,
	parseTccLogLine,
} from "./tcc-watch";

const REAL_DEC9_MSG =
	"AUTHREQ_PROMPTING: msgID=423.260, service=kTCCServiceSystemPolicyAppData, subject=Sub:{sh.clawnify.ateam}Resp:{TCCDProcess: identifier=sh.clawnify.ateam, pid=13599, auid=501, euid=501, responsible_path=/Applications/Ateam.app/Contents/MacOS/Ateam, binary_path=/Applications/Docker.app/Contents/Resources/bin/docker-credential-desktop},";

const PROD_APP: AppIdentity = {
	execPath: "/Applications/Ateam.app/Contents/MacOS/Ateam",
	bundleId: "sh.clawnify.ateam",
	isPackaged: true,
	selfPid: 1693,
};

const DEV_APP: AppIdentity = {
	execPath: "/Users/me/Codes/ateam/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
	bundleId: "sh.clawnify.ateam",
	isPackaged: false,
	selfPid: 9001,
};

function fakeStreamChild() {
	const emitter = new EventEmitter();
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	let killed = false;
	const child = Object.assign(emitter, {
		stdout,
		stderr,
		kill() {
			killed = true;
			return true;
		},
	}) as unknown as ChildProcess;
	return { child, stdout, stderr, wasKilled: () => killed };
}

describe("parseTccLogLine", () => {
	it("parses a real macOS 26 ndjson AUTHREQ_PROMPTING line", () => {
		const ndjson = JSON.stringify({
			subsystem: "com.apple.TCC",
			category: "access",
			eventMessage: REAL_DEC9_MSG,
		});
		expect(parseTccLogLine(ndjson)).toEqual({
			service: "kTCCServiceSystemPolicyAppData",
			identifier: "sh.clawnify.ateam",
			pid: 13599,
			responsiblePath: "/Applications/Ateam.app/Contents/MacOS/Ateam",
			binaryPath: "/Applications/Docker.app/Contents/Resources/bin/docker-credential-desktop",
		});
	});

	it("preserves spaces in responsible_path and binary_path", () => {
		const msg =
			"AUTHREQ_PROMPTING: msgID=1.2, service=kTCCServiceAppleEvents, subject=Sub:{sh.clawnify.ateam}Resp:{TCCDProcess: identifier=sh.clawnify.ateam, pid=4200, auid=501, euid=501, responsible_path=/Users/me/My Apps/Ateam.app/Contents/MacOS/Ateam, binary_path=/Applications/Google Chrome.app/Contents/MacOS/Google Chrome},";
		expect(parseTccLogLine(msg)).toEqual({
			service: "kTCCServiceAppleEvents",
			identifier: "sh.clawnify.ateam",
			pid: 4200,
			responsiblePath: "/Users/me/My Apps/Ateam.app/Contents/MacOS/Ateam",
			binaryPath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		});
	});

	it("ignores log stream header and non-prompt lines", () => {
		expect(
			parseTccLogLine('Filtering the log data using "subsystem == \\"com.apple.TCC\\""'),
		).toBeNull();
		expect(
			parseTccLogLine(JSON.stringify({ eventMessage: "AUTHREQ_RESULT: authValue=1" })),
		).toBeNull();
		expect(parseTccLogLine("")).toBeNull();
	});

	it("treats <private> binary_path as empty rather than literal text", () => {
		const msg =
			"AUTHREQ_PROMPTING: msgID=1.3, service=kTCCServiceSystemPolicyDocumentsFolder, subject=Sub:{sh.clawnify.ateam}Resp:{TCCDProcess: identifier=sh.clawnify.ateam, pid=555, responsible_path=/Applications/Ateam.app/Contents/MacOS/Ateam, binary_path=<private>},";
		expect(parseTccLogLine(msg)?.binaryPath).toBe("");
	});
});

describe("matchesThisApp and isAppOwnBinary", () => {
	it("matches packaged app by execPath or bundleId, and isolates dev builds by execPath", () => {
		const prodEvt = parseTccLogLine(REAL_DEC9_MSG);
		expect(prodEvt).not.toBeNull();
		if (!prodEvt) return;
		expect(matchesThisApp(prodEvt, PROD_APP)).toBe(true);
		// Dev worktree must not alert on prod Ateam.app prompts.
		expect(matchesThisApp(prodEvt, DEV_APP)).toBe(false);

		const movedProdApp: AppIdentity = {
			...PROD_APP,
			execPath: "/Users/me/Applications/Ateam.app/Contents/MacOS/Ateam",
		};
		expect(matchesThisApp(prodEvt, movedProdApp)).toBe(true);

		const devEvt = {
			...prodEvt,
			responsiblePath: DEV_APP.execPath,
			identifier: "com.github.Electron",
		};
		expect(matchesThisApp(devEvt, DEV_APP)).toBe(true);
		expect(matchesThisApp(devEvt, PROD_APP)).toBe(false);
	});

	it("detects Ateam main binary and bundled Electron helpers", () => {
		expect(isAppOwnBinary(PROD_APP.execPath, PROD_APP.execPath)).toBe(true);
		expect(
			isAppOwnBinary(
				"/Applications/Ateam.app/Contents/Frameworks/Ateam Helper (Renderer).app/Contents/MacOS/Ateam Helper (Renderer)",
				PROD_APP.execPath,
			),
		).toBe(true);
		expect(
			isAppOwnBinary(
				"/Applications/Docker.app/Contents/Resources/bin/docker-credential-desktop",
				PROD_APP.execPath,
			),
		).toBe(false);
	});
});

describe("describeProgram and describeService", () => {
	it("formats app bundle helpers with their parent app name without duplicating", () => {
		expect(
			describeProgram("/Applications/Docker.app/Contents/Resources/bin/docker-credential-desktop"),
		).toBe("docker-credential-desktop (Docker)");
		expect(describeProgram("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")).toBe(
			"Google Chrome",
		);
		expect(describeProgram("/usr/bin/osascript")).toBe("osascript");
		expect(describeProgram("")).toBe("a background command");
	});

	it("maps known TCC services and falls back cleanly for unknown ones", () => {
		expect(describeService("kTCCServiceSystemPolicyAppData")).toBe("data from other apps");
		expect(describeService("kTCCServiceAppleEvents")).toBe("control of another app");
		expect(describeService("kTCCServiceSystemPolicyDocumentsFolder")).toBe("access to Documents");
		expect(describeService("kTCCServiceSpeechRecognition")).toBe("Speech Recognition");
	});
});

describe("ps parsers", () => {
	it("extracts ppid, ATEAM_TERMINAL_ID, and ATEAM_ORIGIN from ps eww output", () => {
		expect(
			parseEnvLine(
				" 2389 /Applications/Docker.app/Contents/Resources/bin/docker-credential-desktop get USER=me ATEAM_TERMINAL_ID=term-abc_123 PATH=/usr/bin",
			),
		).toEqual({ ppid: 2389, terminalId: "term-abc_123", origin: null });

		// ps eww appends env after argv, so the last occurrence wins over decoy argv text.
		expect(
			parseEnvLine(
				" 2389 grep ATEAM_TERMINAL_ID=decoy-in-argv USER=me ATEAM_TERMINAL_ID=real-env-id PATH=/usr/bin",
			),
		).toEqual({ ppid: 2389, terminalId: "real-env-id", origin: null });

		expect(parseEnvLine(" 1693 /bin/zsh -lc exec claude ATEAM_ORIGIN=lead PATH=/usr/bin")).toEqual({
			ppid: 1693,
			terminalId: null,
			origin: "lead",
		});
	});

	it("parses ps -eo pid=,ppid= output", () => {
		const table = parseProcessTable("  100   1\n  200 100\n  300 200\n");
		expect(table.get(100)).toBe(1);
		expect(table.get(200)).toBe(100);
		expect(table.get(300)).toBe(200);
	});
});

describe("attributeProcess", () => {
	const task = {
		taskId: "t-1",
		projectId: "p-1",
		taskName: "demo-shot-lists-one-template-per-run",
		projectName: "clawnify",
	};

	it("prefers kernel ppid parentage over env markers when a live PTY shell matches", async () => {
		const otherTask = {
			taskId: "t-2",
			projectId: "p-1",
			taskName: "other-task",
			projectName: "clawnify",
		};
		let inspectedEnv = false;
		const deps: AttributionDeps = {
			selfPid: 1693,
			inspectEnv: async () => {
				inspectedEnv = true;
				return { ppid: 500, terminalId: "other-term", origin: null };
			},
			readProcessTable: async () =>
				new Map([
					[600, 500],
					[500, 400],
					[400, 1],
				]),
			listPtys: async () => [{ terminalId: "shell-1", pid: 400 }],
			lookupTerminal: (id) => (id === "shell-1" ? task : id === "other-term" ? otherTask : null),
		};
		expect(await attributeProcess(600, deps)).toEqual({ kind: "task", ...task });
		expect(inspectedEnv).toBe(false);
	});

	it("falls back to ATEAM_TERMINAL_ID in env when double-forked or daemon has no PIDs", async () => {
		const deps: AttributionDeps = {
			selfPid: 1693,
			inspectEnv: async () => ({ ppid: 1, terminalId: "term-1", origin: null }),
			readProcessTable: async () => new Map([[13599, 1]]),
			listPtys: async () => [],
			lookupTerminal: (id) => (id === "term-1" ? task : null),
		};
		expect(await attributeProcess(13599, deps)).toEqual({ kind: "task", ...task });
	});

	it("attributes a plain shell tab child via ppid walk against live PTY shell PIDs", async () => {
		const deps: AttributionDeps = {
			selfPid: 1693,
			inspectEnv: async () => ({ ppid: 500, terminalId: null, origin: null }),
			readProcessTable: async () =>
				new Map([
					[600, 500],
					[500, 400],
					[400, 1],
				]),
			listPtys: async () => [{ terminalId: "shell-1", pid: 400 }],
			lookupTerminal: (id) => (id === "shell-1" ? task : null),
		};
		expect(await attributeProcess(600, deps)).toEqual({ kind: "task", ...task });
	});

	it("attributes a Lead child whose leaf binary stripped env by checking the immediate child of main", async () => {
		const deps: AttributionDeps = {
			selfPid: 1693,
			inspectEnv: async (pid) =>
				pid === 2000
					? { ppid: 1693, terminalId: null, origin: "lead" }
					: { ppid: 2001, terminalId: null, origin: null },
			readProcessTable: async () =>
				new Map([
					[2002, 2001],
					[2001, 2000],
					[2000, 1693],
				]),
			listPtys: async () => [],
			lookupTerminal: () => null,
		};
		expect(await attributeProcess(2002, deps)).toEqual({ kind: "lead" });
	});

	it("returns unknown cleanly when the process already exited", async () => {
		const deps: AttributionDeps = {
			selfPid: 1693,
			inspectEnv: async () => null,
			readProcessTable: async () => new Map(),
			listPtys: async () => [],
			lookupTerminal: () => null,
		};
		expect(await attributeProcess(99999, deps)).toEqual({ kind: "unknown" });
	});
});

describe("createTccCoalescer", () => {
	it("coalesces bursts within the window and resets after expiry", () => {
		const evt = parseTccLogLine(REAL_DEC9_MSG);
		expect(evt).not.toBeNull();
		if (!evt) return;
		const base = buildBaseNotice(evt, {
			kind: "task",
			taskId: "t-1",
			projectId: "p-1",
			taskName: "demo-shot-lists",
			projectName: "clawnify",
		});
		const c = createTccCoalescer(60_000);

		const first = c.record(base, 1_000);
		expect(first.isFirstInBurst).toBe(true);
		expect(first.notice.count).toBe(1);
		expect(first.notice.title).toBe("clawnify / demo-shot-lists");
		expect(first.notice.body).toBe(
			"docker-credential-desktop (Docker) asked macOS for data from other apps. Allowing grants this to all tasks in Ateam.",
		);

		const second = c.record(base, 5_000);
		expect(second.isFirstInBurst).toBe(false);
		expect(second.notice.count).toBe(2);
		expect(second.notice.body).toContain("(2x)");

		// After the burst window lapses, start a fresh burst.
		const later = c.record(base, 70_000);
		expect(later.isFirstInBurst).toBe(true);
		expect(later.notice.count).toBe(1);
	});
});

describe("createTccWatcher", () => {
	it("emits attributed notices, ignores Ateam's own helpers, and stops cleanly", async () => {
		const { child, stdout, wasKilled } = fakeStreamChild();
		const emitted: CoalescedNotice[] = [];
		const task = {
			taskId: "t-1",
			projectId: "p-1",
			taskName: "demo-shot-lists",
			projectName: "clawnify",
		};
		const watcher = createTccWatcher({
			app: PROD_APP,
			deps: {
				selfPid: PROD_APP.selfPid,
				inspectEnv: async (pid) =>
					pid === 13599 ? { ppid: 500, terminalId: "term-1", origin: null } : null,
				readProcessTable: async () => new Map(),
				listPtys: async () => [],
				lookupTerminal: (id) => (id === "term-1" ? task : null),
			},
			onPrompt: (r) => emitted.push(r),
			spawnLogStream: () => child,
			log: () => {},
		});

		watcher.start();
		stdout.write('Filtering the log data using "subsystem == \\"com.apple.TCC\\""\n');
		// Ateam's own Renderer helper asking for Microphone: must stay silent.
		const helperMsg =
			"AUTHREQ_PROMPTING: msgID=1.1, service=kTCCServiceMicrophone, subject=Sub:{sh.clawnify.ateam}Resp:{TCCDProcess: identifier=sh.clawnify.ateam, pid=2222, responsible_path=/Applications/Ateam.app/Contents/MacOS/Ateam, binary_path=/Applications/Ateam.app/Contents/Frameworks/Ateam Helper (Renderer).app/Contents/MacOS/Ateam Helper (Renderer)},";
		stdout.write(`${JSON.stringify({ eventMessage: helperMsg })}\n`);
		// Task child triggering Docker credential helper: must emit.
		stdout.write(`${JSON.stringify({ eventMessage: REAL_DEC9_MSG })}\n`);
		// Wait for async attribution to settle.
		await new Promise((r) => setTimeout(r, 20));

		expect(emitted).toHaveLength(1);
		expect(emitted[0].isFirstInBurst).toBe(true);
		expect(emitted[0].notice.taskId).toBe("t-1");
		expect(emitted[0].notice.title).toBe("clawnify / demo-shot-lists");

		watcher.stop();
		expect(wasKilled()).toBe(true);
	});

	it("disables permanently without retrying when log stream fails on a non-admin account", () => {
		let spawns = 0;
		const logs: string[] = [];
		const watcher = createTccWatcher({
			app: PROD_APP,
			deps: {
				selfPid: PROD_APP.selfPid,
				inspectEnv: async () => null,
				readProcessTable: async () => new Map(),
				listPtys: async () => [],
				lookupTerminal: () => null,
			},
			onPrompt: () => {},
			log: (line) => logs.push(line),
			spawnLogStream: () => {
				spawns += 1;
				const { child, stderr } = fakeStreamChild();
				queueMicrotask(() => {
					stderr.write("log: Must be admin to stream logs\n");
					child.emit("close", 77, null);
				});
				return child;
			},
		});

		expect(isPermanentLogStreamError("log: Must be admin to stream logs")).toBe(true);
		expect(isPermanentLogStreamError("log: Unable to connect to logd")).toBe(false);
		watcher.start();
		return new Promise<void>((resolve) => {
			setTimeout(() => {
				watcher.restart();
				expect(spawns).toBe(1);
				expect(logs.some((l) => l.includes("disabled"))).toBe(true);
				resolve();
			}, 30);
		});
	});

	it("does not permanently disable when an established stream closes with transient stderr", async () => {
		let spawns = 0;
		const watcher = createTccWatcher({
			app: PROD_APP,
			deps: {
				selfPid: PROD_APP.selfPid,
				inspectEnv: async () => null,
				readProcessTable: async () => new Map(),
				listPtys: async () => [],
				lookupTerminal: () => null,
			},
			onPrompt: () => {},
			log: () => {},
			spawnLogStream: () => {
				spawns += 1;
				const { child, stdout, stderr } = fakeStreamChild();
				if (spawns === 1) {
					queueMicrotask(() => {
						stdout.write('Filtering the log data using "subsystem == \\"com.apple.TCC\\""\n');
						stderr.write("log: Unable to connect to logd\n");
						child.emit("close", 1, null);
					});
				}
				return child;
			},
		});

		watcher.start();
		await new Promise((r) => setTimeout(r, 30));
		watcher.restart();
		expect(spawns).toBe(2);
		watcher.stop();
	});

	it("does not emit after stop() if attributeProcess finishes late", async () => {
		const { child, stdout } = fakeStreamChild();
		const emitted: CoalescedNotice[] = [];
		let releaseLookup!: () => void;
		const lookupPaused = new Promise<void>((r) => {
			releaseLookup = r;
		});
		const watcher = createTccWatcher({
			app: PROD_APP,
			deps: {
				selfPid: PROD_APP.selfPid,
				inspectEnv: async () => ({ ppid: 1, terminalId: "term-1", origin: null }),
				readProcessTable: async () => {
					await lookupPaused;
					return new Map();
				},
				listPtys: async () => [],
				lookupTerminal: () => ({
					taskId: "t-1",
					projectId: "p-1",
					taskName: "demo",
					projectName: "clawnify",
				}),
			},
			onPrompt: (r) => emitted.push(r),
			spawnLogStream: () => child,
			log: () => {},
		});

		watcher.start();
		stdout.write(`${JSON.stringify({ eventMessage: REAL_DEC9_MSG })}\n`);
		await new Promise((r) => setTimeout(r, 10));
		watcher.stop();
		releaseLookup();
		await new Promise((r) => setTimeout(r, 20));
		expect(emitted).toHaveLength(0);
	});
});
