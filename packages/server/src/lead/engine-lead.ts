// A box's own Lead (protocol v24), for the phone, and for the desktop when its
// Lead lives on this box (client.leadBox). The phone holds no Mac, so the box's
// engine runs one: the same core (index.ts) over this engine's dispatcher alone,
// served beside the dispatcher on the engine's RPC (LEAD_RPC, LEAD_EVENT). Every
// client talking to it sees the one conversation, live.
//
// It costs nothing until used: the core starts on the first call that does
// something (reading a never-used Lead answers empty), with its MCP listener and
// transcript, and its agent on the first message. The agent is
// stopped again after LEAD_IDLE_STOP_MS without a turn, so a box doesn't carry
// a resident claude for a question asked days ago. A box whose Lead was used
// before starts the core with the engine, so the tasks the user followed from
// the chat keep reporting back while no phone is connected.
//
// The desktop's own engine never serves this: the desktop's Lead on the Mac
// covers every engine it holds, and cli.ts is the only place that adds it.
import { existsSync } from "node:fs";
import {
	activeLead,
	LEAD_CH,
	LEAD_EVENT,
	LEAD_RPC,
	type LeadCallTurn,
	type LeadEvent,
	type LeadSnapshot,
	type TaskDTO,
} from "@ateam/protocol";
import type { Dispatcher } from "../dispatcher";
import type { Engine } from "../engine";
import type { RpcExtension } from "../rpc";
import { judgeCall, nudgeFor, startCall } from "./call";
import { type Lead, type LeadDeps, startLead } from "./index";

/** How long a box's Lead sits idle before its claude is stopped. A message
 *  after that starts it again on the same conversation (a few seconds). */
export const LEAD_IDLE_STOP_MS = 10 * 60 * 1000;

/** The largest file the phone can attach (decoded), the desktop's cap for a box. */
export const MAX_LEAD_ATTACH_BYTES = 10 * 1024 * 1024;

const ANSWERS = new Set(["allow", "always", "deny"]);

export interface EngineLeadOptions {
	role?: () => Promise<import("@ateam/protocol").LeadRole | null>;
	engine: Pick<Engine, "on">;
	dispatcher: Pick<Dispatcher, "handle">;
	/** <data dir>/lead */
	dir: string;
	log?: (line: string) => void;
	/** Tests: how to start `claude`. */
	spawnClaude?: LeadDeps["spawnClaude"];
	preferences?: LeadDeps["preferences"];
	/** Tests: the idle stop (default LEAD_IDLE_STOP_MS). */
	idleStopMs?: number;
	/** The boxes this one links to (cross-box, links.ts): the Lead's board, messages
	 *  and answers reach their tasks too. Absent, it reaches this box alone. */
	reach?: {
		handle(method: string, args: unknown[]): Promise<unknown>;
		/** The linked box a board entity lives on, or null for this box. */
		machineOf(id: string): string | null;
		/** A linked box's task changed, for the Lead to follow it like its own. */
		onTaskUpdated(cb: (task: TaskDTO) => void): () => void;
	};
}

/** What keeps a box awake for its Lead (sleep/control.ts). */
export interface LeadActivity {
	/** Mid-turn, and not waiting on the user's answer to a permission prompt. */
	working: boolean;
	/** When someone last did something in the chat (reading it doesn't count), or null. */
	lastUsedAt: number | null;
}

export function engineLead(
	opts: EngineLeadOptions,
): RpcExtension & { activity(): LeadActivity; dispose(): void } {
	const listeners = new Set<(e: LeadEvent) => void>();
	let started: Promise<Lead> | null = null;
	let current: Lead | null = null;
	let lastUsedAt: number | null = null;
	let stopTasks: (() => void) | null = null;
	let stopRemoteTasks: (() => void) | null = null;

	const lead = (): Promise<Lead> => {
		started ??= startLead({
			place: "box",
			preferences: opts.preferences,
			dir: opts.dir,
			handle: opts.reach
				? (method, args) => opts.reach?.handle(method, args) as Promise<unknown>
				: (method, args) => opts.dispatcher.handle(method, args),
			// This box, or the linked box a task is on.
			machineOf: (id) => opts.reach?.machineOf(id) ?? null,
			// The agents here read the attachments where they are; another box's can't.
			deliver: async (owner, paths) =>
				opts.reach?.machineOf(owner)
					? {
							error:
								"Files can't go to a task on another box yet: attach them in a message from this box's tasks instead.",
						}
					: { paths },
			emit: (e) => {
				for (const l of listeners) l(e);
			},
			...(opts.spawnClaude ? { spawnClaude: opts.spawnClaude } : {}),
			// A resident claude is memory the box's agents need: stop it when idle,
			// and the next message resumes the conversation.
			idleStopMs: opts.idleStopMs ?? LEAD_IDLE_STOP_MS,
		}).then(
			(l) => {
				current = l;
				stopTasks = opts.engine.on("taskUpdated", (task) => l.onTaskUpdated(task));
				stopRemoteTasks = opts.reach?.onTaskUpdated((task) => l.onTaskUpdated(task)) ?? null;
				return l;
			},
			(e) => {
				// Let the next call try again rather than fail forever.
				started = null;
				throw e;
			},
		);
		return started;
	};

	// Used before on this box: follow its tasks from the start.
	if (existsSync(opts.dir))
		void lead().catch((e) => opts.log?.(`[ateam] Lead didn't start: ${(e as Error).message}`));

	const callHolders = new Map<string, number>();
	// Once a per-call lease is released (from either direct or relayed ingress),
	// ignore late in-flight heartbeats for that lease until its 90 s TTL passes.
	const releasedLeases = new Map<string, number>();
	const str = (v: unknown, what: string): string => {
		if (typeof v !== "string") throw new Error(`${what} must be text.`);
		return v;
	};

	return {
		methods: LEAD_RPC,
		subscribe(send) {
			const l = (e: LeadEvent) => send(LEAD_EVENT, e);
			listeners.add(l);
			return () => listeners.delete(l);
		},
		async handle(method, args, callerId) {
			if (method === LEAD_CH.settings) {
				if (!opts.preferences) throw new Error("Chat settings are unavailable.");
				return opts.preferences.snapshot();
			}
			if (method === LEAD_CH.updateSettings) {
				if (!opts.preferences) throw new Error("Chat settings are unavailable.");
				return opts.preferences.update(
					args[0] as Parameters<NonNullable<LeadDeps["preferences"]>["update"]>[0],
				);
			}
			// Reading a Lead that was never used answers empty rather than start it:
			// starting makes its folder, and from then on the engine starts it at
			// boot. The phone reads it on every connect, for the dot on its button.
			if (method === LEAD_CH.snapshot && !started && !existsSync(opts.dir))
				return {
					items: [],
					draft: "",
					busy: false,
					auto: opts.preferences?.get().auto ?? false,
				} satisfies LeadSnapshot;
			// Every call but a snapshot is the user doing something in the chat
			// (the phone reads a snapshot on its own when it opens the chat, and on
			// every connect for the dot on its button).
			const l = await lead();
			if (
				method === LEAD_CH.send ||
				method === LEAD_CH.callStart ||
				method === LEAD_CH.reply ||
				method === LEAD_CH.answer ||
				method === LEAD_CH.permission ||
				method === LEAD_CH.reset ||
				method === LEAD_CH.react
			) {
				const role = await opts.role?.();
				if (
					role &&
					(!role.active ||
						(role.active === "main" && role.pair.mac) ||
						role.self !== activeLead(role))
				)
					throw new Error(
						role.active
							? `The Lead is now on ${activeLead(role)}. Open its chat to send.`
							: "The active Lead is unknown. Reconnect the fallback.",
					);
			}
			if (method !== LEAD_CH.snapshot) lastUsedAt = Date.now();
			switch (method) {
				case LEAD_CH.snapshot: {
					// A phone asks for the tail of a long conversation, not all of it.
					const tail = (args[0] as { tail?: unknown } | undefined)?.tail;
					return l.snapshot(typeof tail === "number" && tail >= 0 ? tail : undefined);
				}
				case LEAD_CH.older: {
					const limit = typeof args[1] === "number" && args[1] > 0 ? Math.min(args[1], 500) : 100;
					return l.older(str(args[0], "The item"), limit);
				}
				case LEAD_CH.send: {
					const paths = Array.isArray(args[1]) ? args[1].map(String) : [];
					return l.send(
						str(args[0] ?? "", "The message"),
						paths,
						args[2] === undefined ? undefined : str(args[2], "The submission ID"),
					);
				}
				case LEAD_CH.interrupt:
					return l.interrupt();
				case LEAD_CH.reset:
					return l.reset();
				case LEAD_CH.reply:
					return l.reply(str(args[0], "The task"), str(args[1], "The reply"));
				// v28: an emoji answer to an agent's reply, drawn on its card.
				case LEAD_CH.react:
					return l.react(str(args[0], "The reply"), str(args[1], "The emoji"));
				case LEAD_CH.answer: {
					const input = (args[0] ?? {}) as Record<string, unknown>;
					const a = input.answer;
					const answer = a == null ? null : Array.isArray(a) ? a.map(String) : str(a, "The answer");
					return l.answer({
						taskId: str(input.taskId, "The task"),
						questionId: str(input.questionId, "The question"),
						answer,
					});
				}
				case LEAD_CH.permission: {
					const answer = str(args[1], "The answer");
					if (!ANSWERS.has(answer)) throw new Error(`Unknown answer: ${answer}`);
					return l.permission(str(args[0], "The request"), answer as "allow" | "always" | "deny");
				}
				case LEAD_CH.setAuto:
					return l.setAuto(args[0] === true);
				// v32: a client (direct or relayed) is on a voice call with this Lead.
				case LEAD_CH.callActive: {
					const now = Date.now();
					for (const [k, exp] of callHolders) if (exp <= now) callHolders.delete(k);
					for (const [k, exp] of releasedLeases) if (exp <= now) releasedLeases.delete(k);
					const lease =
						typeof args[1] === "string" && args[1].trim() ? args[1].trim().slice(0, 128) : null;
					const holder = lease ? `call:${lease}` : "legacy";
					if (args[0] === true) {
						if (lease && releasedLeases.has(holder)) {
							const until = callHolders.size > 0 ? Math.max(...callHolders.values()) : 0;
							return l.setCall(until > now, until);
						}
						callHolders.set(holder, now + 90_000);
					} else {
						callHolders.delete(holder);
						if (lease) {
							releasedLeases.delete(holder);
							releasedLeases.set(holder, now + 90_000);
							if (releasedLeases.size > 500) {
								const oldest = releasedLeases.keys().next().value;
								if (oldest !== undefined) releasedLeases.delete(oldest);
							}
						}
					}
					const until = callHolders.size > 0 ? Math.max(...callHolders.values()) : 0;
					return l.setCall(until > now, until);
				}
				// v33: a client without its own keys (Ateam Go) calls this Lead:
				// the box opens the voice session, judges and words replies.
				case LEAD_CH.callStart:
					return startCall(
						str(args[0], "The connection offer"),
						Array.isArray(args[1]) ? (args[1] as LeadCallTurn[]) : [],
						// Keys reach a box from the Mac that holds it (host.ts pushCredentials).
						"This box has no OpenAI key for calls. Add yours from the box's card in Ateam Go (the key button), or in Ateam on your Mac, Settings → AI.",
					);
				case LEAD_CH.callJudge:
					return judgeCall(args[0], args[1], args[2]);
				case LEAD_CH.callNudge:
					return nudgeFor(args[0], args[1]);
				case LEAD_CH.attachBytes: {
					const name = str(args[0], "The file name");
					const base64 = str(args[1], "The file");
					// base64 is 4 characters for every 3 bytes: refuse before decoding.
					if (Math.floor((base64.length * 3) / 4) > MAX_LEAD_ATTACH_BYTES + 2)
						throw new Error(`${name} is over 10 MB, too big to attach.`);
					return l.attachBytes(name, new Uint8Array(Buffer.from(base64, "base64")));
				}
				case LEAD_CH.proposal: {
					const outcome = args[1] === "created" ? "created" : "dismissed";
					const taskId = typeof args[2] === "string" ? args[2] : undefined;
					return l.proposal(str(args[0], "The proposal"), outcome, taskId);
				}
				default:
					throw new Error(`Unknown method: ${method}`);
			}
		},
		activity: () => ({ working: current?.working() ?? false, lastUsedAt }),
		dispose() {
			stopTasks?.();
			stopRemoteTasks?.();
			void started?.then((l) => l.dispose()).catch(() => {});
		},
	};
}
