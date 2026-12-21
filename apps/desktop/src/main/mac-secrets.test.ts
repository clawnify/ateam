import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoxSecretsSettings } from "@ateam/protocol";
import { MacSecrets, parseBoxSecrets, runSecretCommand } from "./mac-secrets";

const caller = () => ({ taskId: randomUUID(), terminalId: randomUUID() });
const ask = (name = "API_KEY") => ({ id: randomUUID(), name });

function fixture(config: BoxSecretsSettings | null = { command: "read-it", asksItself: false }) {
	const asked: string[] = [];
	const ran: { command: string; name: string; for?: string }[] = [];
	const notices: string[] = [];
	let closed = 0;
	let approve: (reason: string) => Promise<void> = async () => {};
	let run = async (_c: string, name: string, _e: NodeJS.ProcessEnv, _s: AbortSignal) =>
		`value of ${name}`;
	let awake = true;
	const secrets = new MacSecrets({
		settings: () => config,
		available: () => awake,
		approve: (reason) => {
			asked.push(reason);
			return approve(reason);
		},
		notify: ({ box, name }) => {
			notices.push(`${box}:${name}`);
			return () => {
				closed++;
			};
		},
		run: (command, name, env, signal) => {
			ran.push({ command, name, for: env.ATEAM_SECRET_FOR });
			return run(command, name, env, signal);
		},
	});
	return {
		secrets,
		asked,
		ran,
		notices,
		closed: () => closed,
		setApprove: (fn: typeof approve) => {
			approve = fn;
		},
		setRun: (fn: typeof run) => {
			run = fn;
		},
		lock: () => {
			awake = false;
		},
		read: (who = caller(), req: object = ask(), box = "dev-1") =>
			secrets.read(box, who, req, async () => "Fleet audit"),
	};
}

test("asks for Touch ID naming the box, the task and the secret, then sends what the command printed", async () => {
	const f = fixture();
	expect(await f.read(undefined, ask("ADMIN_SECRET"))).toBe("value of ADMIN_SECRET");
	expect(f.asked).toEqual(["send ADMIN_SECRET to dev-1 for “Fleet audit”"]);
	expect(f.ran).toEqual([{ command: "read-it", name: "ADMIN_SECRET", for: "dev-1 · Fleet audit" }]);
	expect(f.notices).toEqual([]);
});

test("a command that asks itself runs without Ateam's prompt, with a notice that closes after", async () => {
	const f = fixture({ command: "read-it", asksItself: true });
	expect(await f.read()).toBe("value of API_KEY");
	expect(f.asked).toEqual([]);
	expect(f.notices).toEqual(["dev-1:API_KEY"]);
	expect(f.closed()).toBe(1);
});

test("a declined prompt sends nothing, and that terminal waits before asking again", async () => {
	const f = fixture();
	f.setApprove(async () => {
		throw new Error("Not approved on your Mac.");
	});
	const who = caller();
	await expect(f.read(who)).rejects.toThrow("Not approved");
	expect(f.ran).toEqual([]);
	f.setApprove(async () => {});
	await expect(f.read(who)).rejects.toThrow("turned down this terminal's last request");
	expect(f.asked).toHaveLength(1);
	// Another terminal is not held back.
	expect(await f.read()).toBe("value of API_KEY");
});

test("refuses bad requests, no command, and a locked Mac, before any prompt", async () => {
	const f = fixture();
	await expect(f.read(undefined, ask("-rf"))).rejects.toThrow("Invalid secret request");
	await expect(f.read(undefined, ask("A B"))).rejects.toThrow("Invalid secret request");
	await expect(f.read({ taskId: "x", terminalId: "y" })).rejects.toThrow("Invalid");
	await expect(f.read(undefined, { name: "A" })).rejects.toThrow("Invalid");
	const off = fixture(null);
	await expect(off.read()).rejects.toThrow("reads no secrets");
	f.lock();
	await expect(f.read()).rejects.toThrow("locked or asleep");
	expect(f.asked).toEqual([]);
});

test("one prompt at a time, in the order they came", async () => {
	const f = fixture();
	const order: string[] = [];
	let release!: () => void;
	f.setApprove(
		(reason) =>
			new Promise<void>((resolve) => {
				order.push(`ask ${reason.split(" ")[1]}`);
				if (reason.includes("FIRST")) release = resolve;
				else resolve();
			}),
	);
	const first = f.read(undefined, ask("FIRST"));
	const second = f.read(undefined, ask("SECOND"));
	await Bun.sleep(5);
	expect(order).toEqual(["ask FIRST"]);
	release();
	expect(await first).toBe("value of FIRST");
	expect(await second).toBe("value of SECOND");
	expect(order).toEqual(["ask FIRST", "ask SECOND"]);
});

test("the box giving up ends a waiting request without a cool-down, and lets the next one through", async () => {
	const f = fixture();
	let release!: () => void;
	f.setApprove(
		(reason) =>
			new Promise<void>((resolve) => {
				if (reason.includes("FIRST")) release = resolve;
				else resolve();
			}),
	);
	const first = f.read(undefined, ask("FIRST"));
	const who = caller();
	const queued = ask("SECOND");
	const second = f.read(who, queued);
	await Bun.sleep(5);
	await f.secrets.read("dev-1", who, { cancel: queued.id }, async () => "");
	await expect(second).rejects.toThrow("stopped waiting");
	release();
	expect(await first).toBe("value of FIRST");
	// No cool-down: it never reached a prompt, and the box ended it.
	expect(await f.read(who)).toBe("value of API_KEY");
});

test("at most two requests wait from one box", async () => {
	const f = fixture();
	let release!: () => void;
	f.setApprove(() => new Promise<void>((resolve) => (release = resolve)));
	const a = f.read();
	const b = f.read();
	await Bun.sleep(5);
	await expect(f.read()).rejects.toThrow("Too many");
	// Another box still may.
	const c = f.secrets.read("dev-2", caller(), ask(), async () => "Other");
	for (const turn of [a, b, c]) {
		await Bun.sleep(5);
		release();
		await turn;
	}
	expect(f.asked).toHaveLength(3);
});

test("a dropped link ends its box's requests and the command they run", async () => {
	const f = fixture();
	let stopped: unknown;
	f.setRun(
		(_c, _n, _e, signal) =>
			new Promise((_, reject) => {
				signal.addEventListener("abort", () => {
					stopped = signal.reason;
					reject(signal.reason);
				});
			}),
	);
	const who = caller();
	const pending = f.read(who);
	await Bun.sleep(5);
	f.secrets.disconnected("dev-1");
	await expect(pending).rejects.toThrow("link with this Mac ended");
	expect(String(stopped)).toContain("link");
	// The user didn't decline: the terminal may ask again at once.
	f.setRun(async () => "again");
	expect(await f.read(who)).toBe("again");
});

test("runSecretCommand passes the name as an argument and trims one newline", async () => {
	const signal = new AbortController().signal;
	expect(await runSecretCommand("printf '%s=v\\n\\n'", "KEY", process.env, signal)).toBe("KEY=v\n");
	// The name is never spliced into the command text.
	const dir = mkdtempSync(join(tmpdir(), "secret-"));
	const marker = join(dir, "ran");
	expect(await runSecretCommand("printf %s", `A$(touch ${marker})`, process.env, signal)).toBe(
		`A$(touch ${marker})`,
	);
	expect(existsSync(marker)).toBe(false);
});

test("runSecretCommand refuses empty output and reports the last error line, redacted", async () => {
	const signal = new AbortController().signal;
	await expect(runSecretCommand("true", "K", process.env, signal)).rejects.toThrow(
		"printed nothing",
	);
	await expect(
		runSecretCommand(
			"sh -c 'echo first >&2; echo \"no access sk-abcdefghijklmnop\" >&2; exit 3' --",
			"K",
			process.env,
			signal,
		),
	).rejects.toThrow("failed (exit 3): no access [redacted]");
});

test("runSecretCommand ends the command and what it started when stopped", async () => {
	const stop = new AbortController();
	const dir = mkdtempSync(join(tmpdir(), "secret-"));
	const marker = join(dir, "late");
	const running = runSecretCommand(
		`sh -c 'sleep 1; touch ${marker}' --`,
		"K",
		process.env,
		stop.signal,
	);
	await Bun.sleep(100);
	stop.abort(new Error("Stopped by test."));
	await expect(running).rejects.toThrow("Stopped by test");
	await Bun.sleep(1200);
	expect(existsSync(marker)).toBe(false);
});

test("parseBoxSecrets keeps one trimmed line, and an empty command turns it off", () => {
	expect(parseBoxSecrets({ command: "  read-it  ", asksItself: true })).toEqual({
		command: "read-it",
		asksItself: true,
	});
	expect(parseBoxSecrets({ command: " ", asksItself: false })).toBeNull();
	expect(parseBoxSecrets(null)).toBeNull();
	expect(() => parseBoxSecrets({ command: "a\nb", asksItself: false })).toThrow("one line");
	expect(() => parseBoxSecrets({ command: "a" })).toThrow("Invalid");
});
