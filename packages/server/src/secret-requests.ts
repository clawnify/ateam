// `ateam secret NAME` on a box: one request per terminal and name, answered by a
// device of yours, never by the box itself. Two kinds can answer:
//
// - the linked Mac that reads secrets (links.ts macSecret: Touch ID there, then a
//   command you set), asked as soon as the request is made;
// - a paired phone that holds NAME (Ateam Go: Face ID, then a value you saved, or
//   one it reads from your secrets manager, for which it may be asked any name),
//   which answers whenever it is open, since nothing can wake it.
//
// So a request outlives the run that made it. It is filed on its task as a
// question (kind "secret", Needs You) until it is answered. A run waits a little
// while a device can answer now, then says it is waiting and exits; once the value
// comes, the agent is told to run the command again, and that run takes it. A run
// that stops waiting (Ctrl-C, an agent's command timeout) leaves its request in
// place for the same reason. Values are held in memory only, until the next run
// takes them or they expire.

import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import type { TaskQuestion } from "@ateam/db";
import { SECRET_NAME } from "@ateam/protocol";

/** How long a request waits for a device. */
export const SECRET_PENDING_MS = 10 * 60_000;
/** How long an approved value waits for the asker's next run. */
export const SECRET_SENT_MS = 10 * 60_000;
/** How long a declined request answers the asker's next runs with that. */
export const SECRET_DECLINED_MS = 30_000;
/** How long one run waits while a device could answer now: well under the 2
 *  minutes after which agent harnesses kill a command. */
export const SECRET_RUN_WAIT_MS = 45_000;
export const MAX_SECRET_REQUESTS = 20;
/** Largest value a device may send. */
export const MAX_SECRET_BYTES = 64 * 1024;

export interface SecretAsker {
	taskId: string;
	terminalId: string;
}

/** A request as the rest of the engine sees it: never its value. */
export interface SecretRequestView {
	id: string;
	name: string;
	asker: SecretAsker;
	/** Which of your devices can send it, when it was made. */
	from: { mac: boolean; phone: boolean };
}

export type SecretOutcome = { value: string } | { waiting: string };

/** How a request ended. `delivered`: a run was waiting and took the answer. */
export type SecretEnd =
	| { how: "sent"; delivered: boolean }
	| { how: "declined"; delivered: boolean; reason: string }
	| { how: "expired" | "ended" };

export interface SecretSources {
	/** Whether this box is private (paired with your devices): only then is it sent secrets. */
	allowed(): boolean;
	/** The linked Mac's read, when a Mac that reads secrets is linked. */
	mac(): ((asker: SecretAsker, name: string, signal: AbortSignal) => Promise<string>) | null;
	/** Whether a paired phone holds `name`, and whether one that does is connected now. */
	phone(name: string): { holds: boolean; online: boolean };
	/** A request was made: file it on its task. */
	opened(r: SecretRequestView): void;
	/** It ended: take it off its task, and tell an agent whose run had given up. */
	closed(r: SecretRequestView, end: SecretEnd): void;
	now?: () => number;
	/** Tests shorten SECRET_RUN_WAIT_MS. */
	runWaitMs?: number;
}

interface Request extends SecretRequestView {
	key: string;
	state: "pending" | "sent" | "declined";
	expiresAt: number;
	value?: string;
	reason?: string;
	/** A phone's secrets manager has no such name: only the Mac can still send it. */
	missing?: boolean;
	/** The Mac's prompt while it is up. */
	mac?: AbortController;
	waiters: Set<() => void>;
}

class Settled extends Error {}

/** The one option of a request's card: declines it from any client. */
export const SECRET_DECLINE = "Decline";

/** The card a request is filed as on its task (Needs You). */
export function secretQuestion(r: SecretRequestView, shell: boolean): TaskQuestion {
	const where =
		r.from.phone && r.from.mac
			? "Approve it in Ateam Go (Face ID), or on your Mac (Touch ID) while its prompt is up"
			: r.from.phone
				? "Approve it in Ateam Go with Face ID"
				: "Approve it on your Mac with Touch ID";
	return {
		id: r.id,
		askedAt: Date.now(),
		kind: "secret",
		secret: { name: r.name },
		askingTerminalId: r.asker.terminalId,
		text: `**${shell ? "A shell of this task" : "This task's agent"} asks for ${r.name}**\n\n${where}, and the value goes to that terminal on this box. Decline it if you didn't expect it.`,
		options: [SECRET_DECLINE],
		allowText: false,
	};
}

const view = ({ id, name, asker, from }: Request): SecretRequestView => ({ id, name, asker, from });

export class SecretRequests {
	private readonly byKey = new Map<string, Request>();
	private readonly byId = new Map<string, Request>();
	private readonly sweeper: ReturnType<typeof setInterval>;

	constructor(private readonly sources: SecretSources) {
		this.sweeper = setInterval(() => this.sweep(), 30_000);
		this.sweeper.unref?.();
	}

	private now() {
		return this.sources.now?.() ?? Date.now();
	}

	/** One run of `ateam secret NAME` from `asker`'s terminal. Throws when nothing will come. */
	async ask(asker: SecretAsker, name: string, signal?: AbortSignal): Promise<SecretOutcome> {
		if (!SECRET_NAME.test(name)) throw new Error(`"${name.slice(0, 40)}" is not a secret's name.`);
		this.sweep();
		const key = `${asker.terminalId}\0${name}`;
		let r = this.byKey.get(key);
		if (!r) {
			if (!this.sources.allowed())
				throw new Error(
					"Make this box private (pair it with your devices) before it asks them for secrets.",
				);
			const mac = this.sources.mac();
			const phone = this.sources.phone(name).holds;
			if (!mac && !phone)
				throw new Error(
					`no device of yours holds ${name}. Save it or connect your secrets manager in Ateam Go (Boxes → Secrets on this phone), or link a Mac that reads secrets (Ateam on the Mac: Settings → Boxes → Secrets for boxes).`,
				);
			if (this.byId.size >= MAX_SECRET_REQUESTS)
				throw new Error("Too many secret requests are waiting on this box. Try again later.");
			r = this.create(key, asker, name, { mac: !!mac, phone });
			if (mac) this.askMac(r, mac);
		}
		if (r.state === "pending" && (r.mac || this.sources.phone(name).online))
			await this.waitFor(r, signal);
		return this.take(r);
	}

	private create(
		key: string,
		asker: SecretAsker,
		name: string,
		from: SecretRequestView["from"],
	): Request {
		const r: Request = {
			id: randomUUID(),
			key,
			name,
			asker,
			from,
			state: "pending",
			expiresAt: this.now() + SECRET_PENDING_MS,
			waiters: new Set(),
		};
		this.byKey.set(key, r);
		this.byId.set(r.id, r);
		this.sources.opened(view(r));
		return r;
	}

	private askMac(r: Request, read: NonNullable<ReturnType<SecretSources["mac"]>>) {
		const prompt = new AbortController();
		r.mac = prompt;
		read(r.asker, r.name, prompt.signal).then(
			(value) => {
				if (r.mac === prompt) this.settle(r, { value });
			},
			(e) => {
				if (r.mac !== prompt) return;
				r.mac = undefined;
				// A phone that holds it may still answer; otherwise this is the answer.
				// Not final even when Touch ID was turned down: the Mac reports a cancel, a
				// lock and a lockout alike (promptTouchID documents no reasons), and
				// Decline on the card ends it anyway.
				if (!r.missing && this.sources.phone(r.name).holds) this.wake(r);
				else this.settle(r, { reason: e instanceof Error ? e.message : String(e) });
			},
		);
	}

	private waitFor(r: Request, signal?: AbortSignal) {
		return new Promise<void>((resolve) => {
			const done = () => {
				clearTimeout(timer);
				r.waiters.delete(done);
				signal?.removeEventListener("abort", done);
				resolve();
			};
			const timer = setTimeout(done, this.sources.runWaitMs ?? SECRET_RUN_WAIT_MS);
			r.waiters.add(done);
			signal?.addEventListener("abort", done, { once: true });
			if (signal?.aborted) done();
		});
	}

	private wake(r: Request) {
		for (const w of [...r.waiters]) w();
	}

	private take(r: Request): SecretOutcome {
		// Another run of this terminal took the value, or the request ended, while
		// this one waited.
		if (this.byId.get(r.id) !== r)
			throw new Error(
				`${r.name} was taken by another run in this terminal, or its request ended. Run this again to ask again.`,
			);
		if (r.state === "sent" && r.value !== undefined) {
			const value = r.value;
			this.forget(r);
			return { value };
		}
		if (r.state === "declined") throw new Error(r.reason ?? "Not approved.");
		const where = r.mac ? "on your Mac or in Ateam Go" : "in Ateam Go";
		return {
			waiting: `waiting for you to approve ${r.name} ${where}. This task waits in Needs You; once it is approved, run this again (it waits 10 minutes).`,
		};
	}

	private settle(r: Request, outcome: { value: string } | { reason: string }) {
		if (r.state !== "pending") return;
		const prompt = r.mac;
		r.mac = undefined;
		prompt?.abort(new Settled("Answered on another device."));
		// A run waiting now takes the answer; otherwise the asker is told.
		const delivered = r.waiters.size > 0;
		const now = this.now();
		if ("value" in outcome) {
			r.state = "sent";
			r.value = outcome.value;
			r.expiresAt = now + SECRET_SENT_MS;
			this.sources.closed(view(r), { how: "sent", delivered });
		} else {
			r.state = "declined";
			r.reason = outcome.reason;
			r.expiresAt = now + SECRET_DECLINED_MS;
			this.sources.closed(view(r), { how: "declined", delivered, reason: outcome.reason });
		}
		this.wake(r);
	}

	/** Drop it, without a word to anyone. */
	private forget(r: Request) {
		r.mac?.abort(new Settled("The request ended."));
		r.mac = undefined;
		r.value = undefined;
		this.byKey.delete(r.key);
		this.byId.delete(r.id);
		this.wake(r);
	}

	/** Whether `id` is a request waiting for an answer. */
	pending(id: unknown): boolean {
		return typeof id === "string" && this.byId.get(id)?.state === "pending";
	}

	/** A device's answer: the value, a decline, or (v50) that its secrets manager has
	 *  no such name, which ends the request unless the Mac may still send it. */
	answer(id: unknown, reply: unknown): void {
		const r = typeof id === "string" ? this.byId.get(id) : undefined;
		if (!r || r.state !== "pending" || r.expiresAt <= this.now())
			throw new Error("This request is no longer waiting.");
		const a = reply as { value?: unknown; decline?: unknown; missing?: unknown } | null;
		if (a?.decline === true) {
			this.settle(r, { reason: "Not approved." });
			return;
		}
		if (a?.missing === true) {
			r.missing = true;
			if (!r.mac)
				this.settle(r, {
					reason: `${r.name} is not in the secrets manager Ateam Go reads. Check the name.`,
				});
			return;
		}
		if (typeof a?.value !== "string" || !a.value || Buffer.byteLength(a.value) > MAX_SECRET_BYTES)
			throw new Error("Invalid secret answer.");
		this.settle(r, { value: a.value });
	}

	/** The asker's terminal ended: its requests and values go with it. */
	ended(terminalId: string) {
		for (const r of [...this.byId.values()]) {
			if (r.asker.terminalId !== terminalId) continue;
			const pending = r.state === "pending";
			this.forget(r);
			if (pending) this.sources.closed(view(r), { how: "ended" });
		}
	}

	private sweep() {
		const now = this.now();
		for (const r of [...this.byId.values()]) {
			if (r.expiresAt > now) continue;
			const pending = r.state === "pending";
			this.forget(r);
			if (pending) this.sources.closed(view(r), { how: "expired" });
		}
	}

	dispose() {
		clearInterval(this.sweeper);
		for (const r of [...this.byId.values()]) this.forget(r);
	}
}

/** In a holder's names: it may be asked any name. */
const ANY_NAME = "*";

/**
 * Which secret names each paired phone holds (names only), kept in the box's data
 * folder so a request can be made while the phone is away. A device that is no
 * longer paired is left out. One that reads a secrets manager may be asked any
 * name (v50): it can't list them without Face ID, so it says so instead.
 */
export class SecretHolders {
	/** ANY_NAME among them: any name. No secret can be called that, so a box put back
	 *  on v49 reads the file as before. */
	private held: Record<string, string[]>;
	/** Each connection that said what it holds, and its device. */
	private readonly online = new Map<string, string>();

	constructor(
		private readonly file: string,
		private readonly paired: () => ReadonlySet<string>,
	) {
		try {
			const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
			this.held =
				raw && typeof raw === "object" && !Array.isArray(raw)
					? Object.fromEntries(
							Object.entries(raw).filter(
								(e): e is [string, string[]] =>
									Array.isArray(e[1]) && e[1].every((n) => typeof n === "string"),
							),
						)
					: {};
		} catch {
			this.held = {};
		}
	}

	/** `device` says, on `connection`, that it holds `names`, and with `any` that it
	 *  may be asked every other name too. */
	set(device: string, connection: string, names: unknown, any = false): void {
		if (!Array.isArray(names) || names.length > 500) throw new Error("Invalid secret names.");
		if (names.some((n) => typeof n !== "string" || !SECRET_NAME.test(n)))
			throw new Error("Invalid secret names.");
		this.held[device] = [...new Set(names as string[]), ...(any ? [ANY_NAME] : [])];
		this.online.set(connection, device);
		writeFileSync(this.file, JSON.stringify(this.held), { mode: 0o600 });
	}

	closed(connection: string): void {
		this.online.delete(connection);
	}

	has(name: string): { holds: boolean; online: boolean } {
		const paired = this.paired();
		const holders = new Set(
			Object.entries(this.held)
				.filter(
					([device, names]) =>
						paired.has(device) && (names.includes(name) || names.includes(ANY_NAME)),
				)
				.map(([device]) => device),
		);
		return {
			holds: holders.size > 0,
			online: [...this.online.values()].some((d) => holders.has(d)),
		};
	}
}
