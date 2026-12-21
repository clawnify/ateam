// A box's `ateam secret NAME`, answered on this Mac (protocol v49). The box only
// names the secret. This Mac runs the command the user set (client.boxSecrets),
// with the name as its last argument, and sends back what it prints, after Touch
// ID that names the box, the task and the secret, unless the user said the
// command asks on every run itself (a keychain reader that asks for Touch ID
// does). One request at a time, so one prompt is on screen; each asks anew, and
// nothing is kept here. A terminal whose request you turned down waits a little
// before it may ask again, so a loop on a box can't keep a prompt on your screen.
//
// The value is the point of the request, so it is sent; it is never logged.

import { spawn } from "node:child_process";
import { homedir } from "node:os";
import type { BoxSecretsSettings } from "@ateam/protocol";
import { childShellEnv, redactSecrets, SECRET_NAME } from "@ateam/server";

export interface SecretCaller {
	taskId: string;
	terminalId: string;
}

/** How long a request may wait on this Mac: its turn, the prompt and the command. */
export const SECRET_WAIT_MS = 120_000;
/** Requests that may wait their turn at once, over every box, and from one box. */
const MAX_WAITING = 8;
const MAX_WAITING_PER_BOX = 2;
/** After a prompt that sent nothing, how long that terminal waits to ask again. */
export const TURNED_DOWN_MS = 30_000;
const MAX_VALUE_BYTES = 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface SecretRequestView {
	box: string;
	task: string;
	name: string;
}

export interface MacSecretsDeps {
	settings: () => BoxSecretsSettings | null | undefined;
	/** Unlocked and awake: someone could be at the Mac to approve. */
	available: () => boolean;
	/** Touch ID with this reason ("<app> is trying to <reason>"); rejects when declined. */
	approve: (reason: string) => Promise<void>;
	/** Shown when the command asks itself, so its dialog has a context. Returns a close. */
	notify?: (request: SecretRequestView) => (() => void) | undefined;
	run?: typeof runSecretCommand;
	log?: (line: string) => void;
}

const clean = (text: string, max: number) =>
	text
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.trim()
		.slice(0, max);

/** client.boxSecrets as the Settings page sends it: null, or a command and its flag. */
export function parseBoxSecrets(value: unknown): BoxSecretsSettings | null {
	if (value === null) return null;
	const v = value as Partial<BoxSecretsSettings> | null;
	if (typeof v?.command !== "string" || typeof v.asksItself !== "boolean")
		throw new Error("Invalid secrets setting.");
	const command = v.command.trim();
	if (!command) return null;
	if (command.length > 1000 || /[\0\n\r]/.test(command))
		throw new Error("Give the command on one line.");
	return { command, asksItself: v.asksItself };
}

/** The request ended for a reason that isn't your answer: no cool-down follows. */
class Ended extends Error {}

function untilAborted(signal: AbortSignal): Promise<never> {
	return new Promise((_, reject) => {
		const stop = () => reject(signal.reason);
		if (signal.aborted) stop();
		else signal.addEventListener("abort", stop, { once: true });
	});
}

/**
 * `/bin/sh -c '<command> "$1"' NAME`: the user's command line as written, the
 * name passed as an argument and never spliced into the text. Its own process
 * group, so ending it ends what it started (a Touch ID helper). Resolves to its
 * output less one final newline.
 */
export function runSecretCommand(
	command: string,
	name: string,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal,
): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn("/bin/sh", ["-c", `${command} "$1"`, "ateam-secret", name], {
			cwd: homedir(),
			env,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const out: Buffer[] = [];
		let size = 0;
		let err = "";
		let failure: Error | null = null;
		const end = (why: Error) => {
			failure ??= why;
			try {
				if (child.pid) process.kill(-child.pid, "SIGTERM");
			} catch {
				/* already gone */
			}
		};
		const onAbort = () =>
			end(signal.reason instanceof Error ? signal.reason : new Error("Stopped."));
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
		child.stdout.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_VALUE_BYTES) end(new Error("The command printed more than 64 KB."));
			else out.push(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			err = (err + chunk.toString("utf8")).slice(-4096);
		});
		child.on("error", (e) => end(e));
		child.on("close", (code) => {
			signal.removeEventListener("abort", onAbort);
			if (failure) return reject(failure);
			if (code !== 0) {
				const last = err.trim().split("\n").at(-1) ?? "";
				return reject(
					new Error(
						`The command on the Mac failed (exit ${code})${last ? `: ${clean(redactSecrets(last), 300)}` : "."}`,
					),
				);
			}
			const value = Buffer.concat(out)
				.toString("utf8")
				.replace(/\r?\n$/, "");
			if (!value) return reject(new Error("The command on the Mac printed nothing."));
			resolve(value);
		});
	});
}

export class MacSecrets {
	/** Resolves when every request ahead of the next one has finished. */
	private tail: Promise<void> = Promise.resolve();
	private readonly inFlight = new Map<string, { box: string; cancel: AbortController }>();
	/** Until when a terminal (box and terminal id) may not ask again. */
	private readonly turnedDown = new Map<string, number>();

	constructor(private readonly deps: MacSecretsDeps) {}

	/** Whether a command is set: only then does this Mac offer boxes to read secrets. */
	reads(): boolean {
		return !!this.deps.settings()?.command.trim();
	}

	/** The box's connection ended: its requests end, and their commands with them. */
	disconnected(box: string) {
		for (const r of this.inFlight.values()) {
			if (r.box === box) r.cancel.abort(new Ended("The box's link with this Mac ended."));
		}
	}

	/** Locked, asleep or quitting: nobody is there to approve. */
	end() {
		for (const r of this.inFlight.values())
			r.cancel.abort(new Ended("Your Mac locked or went to sleep."));
	}

	/**
	 * secrets:macRead from `box`. `verify` asks the box for the caller's task and
	 * resolves to its name, or throws if that session isn't one of the task's.
	 */
	async read(
		box: string,
		who: unknown,
		request: unknown,
		verify: (caller: SecretCaller) => Promise<string>,
	): Promise<string | undefined> {
		const caller = who as Partial<SecretCaller> | null;
		const req = request as { id?: unknown; name?: unknown; cancel?: unknown } | null;
		if (typeof req?.cancel === "string") {
			this.inFlight
				.get(JSON.stringify([box, req.cancel]))
				?.cancel.abort(new Ended("The box stopped waiting."));
			return;
		}
		if (
			typeof caller?.taskId !== "string" ||
			!UUID.test(caller.taskId) ||
			typeof caller.terminalId !== "string" ||
			!UUID.test(caller.terminalId) ||
			typeof req?.id !== "string" ||
			!UUID.test(req.id) ||
			typeof req.name !== "string" ||
			!SECRET_NAME.test(req.name)
		)
			throw new Error("Invalid secret request.");
		const name = req.name;
		if (!this.deps.settings()?.command.trim())
			throw new Error(
				"Your Mac reads no secrets for boxes. Set a command in Ateam on the Mac: Settings → Boxes → Secrets for boxes.",
			);
		if (!this.deps.available())
			throw new Error("Your Mac is locked or asleep, so nobody can approve it.");
		const key = JSON.stringify([box, req.id]);
		const asker = JSON.stringify([box, caller.terminalId]);
		const now = Date.now();
		for (const [k, until] of this.turnedDown) if (until <= now) this.turnedDown.delete(k);
		const until = this.turnedDown.get(asker);
		if (until)
			throw new Error(
				`Your Mac turned down this terminal's last request. Ask again in ${Math.ceil((until - now) / 1000)} s.`,
			);
		if (this.inFlight.has(key)) throw new Error("This secret request is already waiting.");
		if (
			this.inFlight.size >= MAX_WAITING ||
			[...this.inFlight.values()].filter((r) => r.box === box).length >= MAX_WAITING_PER_BOX
		)
			throw new Error("Too many secret requests are waiting on your Mac. Try again in a minute.");
		// One controller for every way it ends: the box gave up, the link or the
		// Mac's lock ended it, or nobody approved in time.
		const cancel = new AbortController();
		const signal = cancel.signal;
		const timer = setTimeout(
			() =>
				cancel.abort(
					new Error(`Nobody approved it on your Mac within ${SECRET_WAIT_MS / 60_000} minutes.`),
				),
			SECRET_WAIT_MS,
		);
		this.inFlight.set(key, { box, cancel });
		let task = "";
		const asked = { prompted: false };
		try {
			const session = { taskId: caller.taskId, terminalId: caller.terminalId };
			task = clean(await Promise.race([verify(session), untilAborted(signal)]), 80);
			const value = await this.exclusive(signal, () => this.answer(box, task, name, signal, asked));
			this.deps.log?.(`[ateam] sent ${name} to ${box} for "${task}"`);
			return value;
		} catch (e) {
			// You saw a prompt and nothing was sent: declined, ignored, or the command
			// refused. Not when the box, its link or the Mac's lock ended it.
			if (asked.prompted && !(e instanceof Ended))
				this.turnedDown.set(asker, Date.now() + TURNED_DOWN_MS);
			const why = e instanceof Error ? e.message : String(e);
			this.deps.log?.(
				`[ateam] did not send ${name} to ${box}${task ? ` for "${task}"` : ""}: ${why}`,
			);
			throw e instanceof Error ? e : new Error(why);
		} finally {
			clearTimeout(timer);
			this.inFlight.delete(key);
		}
	}

	private async answer(
		box: string,
		task: string,
		name: string,
		signal: AbortSignal,
		asked: { prompted: boolean },
	) {
		// Read again: it may have been changed or cleared while this waited its turn.
		const config = this.deps.settings();
		if (!config?.command.trim()) throw new Error("Your Mac no longer reads secrets for boxes.");
		if (!this.deps.available())
			throw new Error("Your Mac is locked or asleep, so nobody can approve it.");
		let close: (() => void) | undefined;
		asked.prompted = true;
		try {
			if (config.asksItself) close = this.deps.notify?.({ box, task, name });
			else
				await Promise.race([
					this.deps.approve(`send ${name} to ${box} for “${task}”`),
					untilAborted(signal),
				]);
			signal.throwIfAborted();
			if (!this.deps.available()) throw new Error("Your Mac locked before the command ran.");
			const env = childShellEnv(process.env, { ATEAM_SECRET_FOR: `${box} · ${task}` });
			return await (this.deps.run ?? runSecretCommand)(config.command.trim(), name, env, signal);
		} finally {
			close?.();
		}
	}

	/** One at a time, in the order they came. Giving up while waiting frees the
	 *  place without letting the next one past a request still running. */
	private async exclusive<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
		const before = this.tail;
		let release!: () => void;
		const mine = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.tail = before.then(() => mine);
		try {
			await Promise.race([before, untilAborted(signal)]);
			return await fn();
		} finally {
			release();
		}
	}
}
