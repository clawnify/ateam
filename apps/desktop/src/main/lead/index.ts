// The desktop's Lead chats: the main window's, one coordinator conversation
// over every engine the desktop holds, and one per project window, about that
// project (LeadToolDeps.home). The chat itself is @ateam/server's
// (packages/server/src/lead), which a box's engine also runs for the phone; this
// is the desktop's wiring of it: the aggregate router, files sent on to a box
// (deliver-files.ts), and the renderer's IPC, routed to the chat of the window
// that calls, with the native file picker and image previews.
//
// Settings → Boxes chooses the main Lead and an optional fallback. The fallback
// reports which chat the main window should open. Each machine keeps its own
// transcript and followed tasks. Project windows always use this Mac's chats.
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
	boxSupports,
	type ChatSettings,
	isLeadPair,
	isLeadRole,
	LEAD_CH,
	LEAD_ROLE,
	type LeadAttachResult,
	type LeadCallTurn,
	type LeadEvent,
	type LeadFile,
	type LeadHome,
	type LeadItem,
	type LeadPair,
	type LeadPermissionAnswer,
	type LeadRole,
	type LeadSnapshot,
	leadClient,
	linksClient,
	type RpcClient,
	type TaskDTO,
	withTimeout,
} from "@ateam/protocol";
import {
	type Lead as CoreLead,
	chatPreferences,
	judgeCall,
	LEAD_IDLE_STOP_MS,
	nudgeFor,
	readSettings,
	sharedMainChat,
	startCall,
	startLead as startLeadCore,
	updateSettings,
} from "@ateam/server";
import {
	dialog,
	type IpcMainInvokeEvent,
	ipcMain,
	type NativeImage,
	nativeImage,
	type WebContents,
} from "electron";
import type { Router } from "../backend";
import { deliverFiles } from "../deliver-files";
import { type Host, macLabel } from "../host";
import { type RemoteLead, remoteLead } from "./remote";

export interface LeadDeps {
	router: Router;
	/** The box an entity lives on, or null for this Mac (host.origins). */
	machineOf(id: string): string | null;
	/** userData/lead: the main chat's transcript, session id, MCP config and
	 *  followed tasks. A project's chat keeps its own in projects/<id> below it,
	 *  and works in this folder too, so "Always allow" rules hold in every chat. */
	dir: string;
	/** The project a window is pinned to, or null for the main window. */
	projectOf(sender: WebContents): string | null;
	/** Send to the windows showing this chat: a project's, or null for the main one. */
	sendTo(project: string | null, channel: string, payload: unknown): void;
	/** The boxes, for a main chat that lives on one. */
	boxes: Pick<Host, "boxLink" | "onBoxChange" | "connect">;
	/** The id this Mac's links carry (links.ts macLinkId): what a fallback finds it by. */
	macId?: string;
}

export interface Lead {
	mainChat(alias: string, pairId: unknown, request: unknown): Promise<unknown>;
	onMainChatEvent(
		alias: string,
		pairId: unknown,
		emit: (event: LeadEvent) => void,
	): (() => void) | null;
	role(): Promise<LeadRole | null>;
	/** Feed every engine's taskUpdated here: followed tasks report back. */
	onTaskUpdated(task: TaskDTO): void;
	dispose(): void;
}

/** What the IPC handlers ask of a chat, on this Mac or on a box. */
interface Chat {
	snapshot(tail?: number): LeadSnapshot | Promise<LeadSnapshot>;
	older(
		beforeId: string,
		limit: number,
	): { items: LeadItem[]; more: boolean } | Promise<{ items: LeadItem[]; more: boolean }>;
	send(text: string, paths?: string[], submissionId?: string): void | Promise<void>;
	addPaths(paths: string[]): LeadAttachResult | Promise<LeadAttachResult>;
	attachBytes(name: string, data: Uint8Array): LeadFile | Promise<LeadFile>;
	thumb(path: string): string | null | Promise<string | null>;
	interrupt(): void | Promise<void>;
	reset(): void | Promise<void>;
	permission(id: string, answer: LeadPermissionAnswer): void | Promise<void>;
	setAuto(on: boolean): void | Promise<void>;
	setCall(on: boolean, lease?: string): void | Promise<void>;
	proposal(id: string, outcome: "created" | "dismissed", taskId?: string): Promise<void>;
	reply(taskId: string, text: string): Promise<void>;
	react(id: string, emoji: string): Promise<void>;
	answer(input: {
		taskId: string;
		questionId: string;
		answer: string | string[] | null;
	}): Promise<void>;
}

/** A project id as a folder name (they are UUIDs): nothing that leaves projects/. */
const FOLDER_ID = /^[\w-]+$/;

/** At most 240 px tall, keeping its shape. */
const small = (img: NativeImage) => {
	const { height } = img.getSize();
	return (height > 240 ? img.resize({ height: 240 }) : img).toDataURL();
};

/** A preview of an image file on this Mac. Decoded and scaled keeping its
 *  shape; Quick Look's thumbnail (createThumbnailFromPath) stretches to the box
 *  it is given, so it is only the fallback, for what nativeImage can't decode
 *  (HEIC). */
async function previewOf(source: { path: string } | { bytes: Uint8Array }): Promise<string | null> {
	try {
		const img =
			"path" in source
				? nativeImage.createFromPath(source.path)
				: nativeImage.createFromBuffer(Buffer.from(source.bytes));
		if (!img.isEmpty()) return small(img);
		if (!("path" in source)) return null;
		const ql = await nativeImage.createThumbnailFromPath(source.path, { width: 240, height: 240 });
		return ql.isEmpty() ? null : ql.toDataURL();
	} catch {
		return null;
	}
}

/** This Mac's chat, as the IPC handlers ask for it. */
function localChat(l: CoreLead): Chat {
	return {
		snapshot: (tail) => l.snapshot(tail),
		older: (beforeId, limit) => l.older(beforeId, limit),
		send: (text, paths, id) => l.send(text, paths, id),
		addPaths: (paths) => l.attachments.addPaths(paths),
		attachBytes: (name, data) => l.attachBytes(name, data),
		// Only attachments: the renderer never names a file on this Mac to be read.
		thumb: async (path) => {
			const files = l.attachments.resolve([path]);
			if (typeof files === "string" || !files[0]?.image) return null;
			return previewOf({ path: files[0].path });
		},
		interrupt: () => l.interrupt(),
		reset: () => l.reset(),
		permission: (id, answer) => l.permission(id, answer),
		setAuto: async (on) => {
			await l.setAuto(on);
		},
		setCall: (on) => l.setCall(on),
		proposal: (id, outcome, taskId) => l.proposal(id, outcome, taskId),
		reply: (taskId, text) => l.reply(taskId, text),
		react: (id, emoji) => l.react(id, emoji),
		answer: (input) => l.answer(input),
	};
}

export async function startLead(deps: LeadDeps): Promise<Lead> {
	const projectsDir = join(deps.dir, "projects");
	const preferences = chatPreferences(deps.dir);
	const shared = sharedMainChat();
	const mainEventListeners = new Set<(e: LeadEvent) => void>();
	// Every chat by project ("" = the main one), started once and kept until
	// quit: a project chat's followed tasks keep reporting back with its window
	// closed, and its agent stops itself when idle.
	const starting = new Map<string, Promise<CoreLead>>();
	const ready = new Map<string, CoreLead>();
	const chat = (project: string | null): Promise<CoreLead> => {
		const key = project ?? "";
		if (project && !FOLDER_ID.test(project))
			return Promise.reject(new Error(`No Lead chat for project ${JSON.stringify(project)}.`));
		let p = starting.get(key);
		if (!p) {
			p = startLeadCore({
				place: "mac",
				preferences,
				dir: project ? join(projectsDir, project) : deps.dir,
				handle: async (method, args) => deps.router.handle(method, args),
				machineOf: deps.machineOf,
				deliver: (ownerId, paths) => deliverFiles(deps.router, ownerId, paths),
				// The main chat's events reach the main window only while it shows them.
				emit: (e) => {
					if (!project) {
						shared.changed();
						for (const cb of mainEventListeners) cb(e);
					}
					if (project || !remote) deps.sendTo(project, LEAD_CH.evtEvent, e);
				},
				...(project
					? {
							cwd: deps.dir,
							home: project,
							idleStopMs: LEAD_IDLE_STOP_MS,
							onElsewhere: (line: string) => ready.get("")?.note(line),
						}
					: {}),
			});
			starting.set(key, p);
			p.then(
				(l) => ready.set(key, l),
				// Let the next call try again rather than fail forever.
				() => starting.delete(key),
			);
		}
		return p;
	};

	// The machine currently serving the main window, when it is a box.
	let remote: RemoteLead | null = null;
	const initial = readSettings().settings.client;
	let pair = isLeadPair(initial.leadPair) ? initial.leadPair : null;
	let active: LeadRole["active"] = null;
	let changing = false;
	let offlineControl = false;
	let controlSupported = false;
	let primaryControl = false;
	let held = false;
	let historyVersion: string | undefined;
	let canReadMain = false;
	let relayGrant: {
		id: string;
		primary: object;
		fallback: object;
		allowControl: boolean;
	} | null = null;
	const chatHome = (): LeadHome =>
		remote
			? {
					box: remote.box,
					connected: remote.connected(),
					canReact: remote.canReact(),
					canCall: remote.canCall(),
				}
			: { box: null, connected: true, canReact: true, canCall: true };
	const homeOf = (): LeadHome => {
		const home = chatHome();
		if (!pair) return home;
		return {
			...home,
			role: {
				pair,
				active: offlineControl ? "main" : active,
				...(offlineControl && { offline: true }),
				self: macLabel(),
				...(held && { held: true }),
				...(canReadMain && { relay: true, historyVersion }),
				...((controlSupported || primaryControl) && { control: true }),
			},
			...(active || offlineControl ? {} : { canReact: false, canCall: false }),
		};
	};
	const tellHome = () => deps.sendTo(null, LEAD_CH.evtHome, homeOf());
	const moveTo = (box: string | null) => {
		remote?.dispose();
		remote = null;
		if (box) {
			remote = remoteLead({
				box,
				link: () => deps.boxes.boxLink(box),
				connect: async () => void (await deps.boxes.connect(box, false, { wake: true })),
				emit: (e) => deps.sendTo(null, LEAD_CH.evtEvent, e),
				preview: previewOf,
				previewDir: join(deps.dir, "box-previews"),
			});
			remote.relink();
		}
		tellHome();
	};
	// A pair made while this Mac had another hostname, or before Macs sent their
	// id: its fallback can't find the main and takes the Lead while the Mac is awake.
	// Put this Mac's name and id in it again, under the same pair id, so a hold and
	// the relay key stay (links.ts configureLead). An older fallback goes by the
	// name, which this keeps current; a newer one by the id.
	let healedAt = 0;
	const healPair = async (target: LeadPair, onBox: LeadPair) => {
		if (!target.mac || changing || Date.now() - healedAt < 60_000) return;
		const next: LeadPair = {
			...target,
			main: macLabel(),
			...(deps.macId ? { mainId: deps.macId } : {}),
		};
		const stale = onBox.main !== next.main || onBox.mainId !== next.mainId;
		if (!stale && target.main === next.main && target.mainId === next.mainId) return;
		const link = deps.boxes.boxLink(target.fallback);
		if (!isLeadPair(next) || !link) return;
		healedAt = Date.now();
		changing = true;
		try {
			if (stale)
				await withTimeout(
					link.rpc.call(LEAD_ROLE.configure, [next, target.id]),
					5_000,
					target.fallback,
				);
			if (disposed || pair !== target) return;
			updateSettings({ client: { leadPair: next } });
			pair = next;
			tellHome();
		} catch {
			/* Again in a minute: this Mac may not be linked with the fallback yet. */
		} finally {
			changing = false;
		}
		if (pair === next) void refresh();
	};
	let pending: Promise<void> | null = null;
	let disposed = false;
	const refresh = (): Promise<void> => {
		if (!pair) return Promise.resolve();
		if (pending) return pending;
		const target = pair;
		const link = deps.boxes.boxLink(target.fallback);
		const run = async () => {
			const status = link?.supportsLeadRole
				? await withTimeout(link.rpc.call(LEAD_ROLE.status), 4_000, target.fallback).catch(
						() => undefined,
					)
				: undefined;
			if (disposed || pair !== target || link !== deps.boxes.boxLink(target.fallback)) return;
			const report =
				isLeadRole(status) && status.self === target.fallback && status.pair.id === target.id
					? status
					: null;
			if (report) void healPair(target, report.pair);
			const primary = target.mac ? null : deps.boxes.boxLink(target.main);
			const local =
				!report && primary?.supportsMainChat
					? await withTimeout(primary.rpc.call(LEAD_ROLE.status), 4_000, target.main).catch(
							() => null,
						)
					: null;
			if (
				disposed ||
				pair !== target ||
				link !== deps.boxes.boxLink(target.fallback) ||
				(primary && primary !== deps.boxes.boxLink(target.main))
			)
				return;
			const localReport =
				isLeadRole(local) && local.pair.id === target.id && local.self === target.main
					? local
					: null;
			// The main box can still reach its authority when the desktop cannot.
			const next =
				report?.active ?? (localReport?.active === "main" && !localReport.offline ? "main" : null);
			const canWorkOffline = target.mac && status === undefined;
			const supported = report?.control === true || canWorkOffline;
			const canClaimBox =
				!!localReport?.control && (!localReport.active || localReport.offline === true);
			const offline = target.mac ? canWorkOffline && offlineControl : localReport?.offline === true;
			const readable = target.mac || !!primary || report?.relay === true;
			const changed =
				held !== !!report?.held ||
				canReadMain !== readable ||
				historyVersion !== report?.historyVersion ||
				active !== next ||
				offline !== offlineControl ||
				controlSupported !== supported ||
				primaryControl !== canClaimBox;
			held = !!report?.held;
			canReadMain = readable;
			historyVersion = report?.historyVersion;
			controlSupported = supported;
			primaryControl = canClaimBox;
			offlineControl = offline;
			active = next;
			const box = next === "fallback" ? target.fallback : target.mac ? null : target.main;

			if (box !== (remote?.box ?? null)) moveTo(box);
			else if (changed) tellHome();
			if (
				target.shareHistory &&
				supported &&
				link &&
				primary?.supportsMainChat &&
				(relayGrant?.id !== target.id ||
					relayGrant.primary !== primary ||
					relayGrant.fallback !== link ||
					relayGrant.allowControl !== (target.allowControl === true))
			) {
				try {
					const key = await withTimeout(
						link.rpc.call(LEAD_ROLE.relayKey, [target.id]),
						4_000,
						target.fallback,
					);
					if (disposed || pair !== target || deps.boxes.boxLink(target.main) !== primary) return;
					const allowControl = target.allowControl === true;
					await withTimeout(
						primary.rpc.call(LEAD_ROLE.grantRelay, [target.id, key, allowControl]),
						4_000,
						target.main,
					);
					relayGrant = { id: target.id, primary, fallback: link, allowControl };
				} catch {
					/* Keep the direct chat available and retry on the next role check. */
				}
			}
		};
		const request = run().finally(() => {
			if (pending === request) pending = null;
		});
		pending = request;
		return request;
	};
	const poll = setInterval(() => void refresh(), 5_000);
	poll.unref();
	const offBoxes = deps.boxes.onBoxChange((alias, change) => {
		if (pair?.fallback === alias) {
			pending = null;
			if (change !== "held") active = null;
			void refresh();
			tellHome();
		}
		if (remote?.box !== alias) return;
		if (!pair && change === "forgotten") {
			// Gone from the list: the chat comes back to this Mac.
			updateSettings({ client: { leadBox: null } });
			moveTo(null);
			return;
		}
		remote.relink();
		tellHome();
	});

	const main = await chat(null);
	moveTo(initial.leadBox ?? null);
	await refresh();
	// Chats from earlier runs, so their followed tasks report back before their
	// window is opened again.
	if (existsSync(projectsDir))
		for (const id of readdirSync(projectsDir))
			if (FOLDER_ID.test(id))
				chat(id).catch((err) => console.error(`[ateam] Lead chat for ${id} failed:`, err));
	const callTargets = new Map<number, { box: string | null; end: () => Promise<unknown> | void }>();
	// Track active voice-call holds on the Mac's main Lead per caller (desktop
	// windows and relayed fallback) so one caller hanging up never drops another's guard.
	// Per-holder state is recorded synchronously on arrival so an older heartbeat
	// waiting on refresh() cannot reinstate a holder after a release arrives, while
	// an overlapping heartbeat does not release an active lease.
	const mainCallHolders = new Map<string, number>();
	const releasedMainLeases = new Map<string, number>();
	const mainCallState = new Map<string, { seq: number; on: boolean }>();
	const nextMainCallSeq = (holder: string, on: boolean) => {
		const seq = (mainCallState.get(holder)?.seq ?? 0) + 1;
		mainCallState.delete(holder);
		mainCallState.set(holder, { seq, on });
		if (mainCallState.size > 500) {
			const oldest = mainCallState.keys().next().value;
			if (oldest !== undefined) mainCallState.delete(oldest);
		}
		return seq;
	};
	const setMainCallHolder = (holder: string, on: boolean, seq?: number) => {
		if (seq !== undefined && mainCallState.get(holder)?.seq !== seq) return;
		const now = Date.now();
		for (const [k, exp] of mainCallHolders) if (exp <= now) mainCallHolders.delete(k);
		for (const [k, exp] of releasedMainLeases) if (exp <= now) releasedMainLeases.delete(k);
		const syncMainCall = () => {
			const until = mainCallHolders.size > 0 ? Math.max(...mainCallHolders.values()) : 0;
			main.setCall(until > now, until);
		};
		const isLease = holder.startsWith("call:");
		if (on) {
			if (isLease && releasedMainLeases.has(holder)) {
				syncMainCall();
				return;
			}
			mainCallHolders.set(holder, now + 90_000);
		} else {
			mainCallHolders.delete(holder);
			if (isLease) {
				releasedMainLeases.delete(holder);
				releasedMainLeases.set(holder, now + 90_000);
				if (releasedMainLeases.size > 500) {
					const oldest = releasedMainLeases.keys().next().value;
					if (oldest !== undefined) releasedMainLeases.delete(oldest);
				}
			}
		}
		syncMainCall();
	};
	/** The chat of the window that called. */
	const lead = async (
		e: IpcMainInvokeEvent,
		expected?: string | null,
		read = false,
	): Promise<Chat> => {
		const project = deps.projectOf(e.sender);
		if (project) return localChat(await chat(project));
		const call = callTargets.get(e.sender.id);
		const before = expected === undefined ? (call ? call.box : (remote?.box ?? null)) : expected;
		if (pair) {
			await refresh();
			if (!active && !offlineControl && !read)
				throw new Error("Take control in the Lead chat or reconnect the fallback to send.");
		}
		if (before !== (remote?.box ?? null))
			throw new Error("The active Lead changed. Open its chat and send again.");
		return remote ?? localChat(main);
	};

	// Machine settings deliberately bypass the general Settings sync route.
	const settingsTarget = (machine: unknown) => {
		if (machine === null) return null;
		if (typeof machine !== "string" || !machine) throw new Error("Choose a machine.");
		const link = deps.boxes.boxLink(machine);
		if (!link) throw new Error(`Connect ${machine} in Settings → Boxes first.`);
		if (link.version < 37) throw new Error(`Update ${machine} to configure its Chat agent.`);
		return link.rpc;
	};
	ipcMain.handle(LEAD_CH.settings, async (_e, machine: unknown) => {
		const rpc = settingsTarget(machine);
		return rpc ? rpc.call(LEAD_CH.settings) : preferences.snapshot();
	});
	ipcMain.handle(
		LEAD_CH.updateSettings,
		async (_e, machine: unknown, patch: Partial<ChatSettings>) => {
			const rpc = settingsTarget(machine);
			return rpc ? rpc.call(LEAD_CH.updateSettings, [patch]) : preferences.update(patch);
		},
	);
	ipcMain.handle(LEAD_CH.snapshot, async (e, opts?: { tail?: unknown }) => {
		const tail = opts?.tail;
		return (await lead(e, undefined, true)).snapshot(
			typeof tail === "number" && tail >= 0 ? tail : undefined,
		);
	});
	ipcMain.handle(LEAD_CH.older, async (e, beforeId: string, limit: number) =>
		(await lead(e, undefined, true)).older(
			String(beforeId),
			typeof limit === "number" && limit > 0 ? Math.min(limit, 500) : 100,
		),
	);
	ipcMain.handle(
		LEAD_CH.send,
		async (e, text: string, paths?: string[], expected?: string | null, id?: string) =>
			(await lead(e, expected)).send(text, paths, id),
	);
	// Attach: paths dropped or pasted from Finder, or null for the picker.
	ipcMain.handle(LEAD_CH.attach, async (e, paths: string[] | null, expected?: string | null) => {
		let list = paths;
		if (!list) {
			const res = await dialog.showOpenDialog({
				properties: ["openFile", "multiSelections"],
				title: "Attach files",
			});
			list = res.canceled ? [] : res.filePaths;
		}
		return (await lead(e, expected)).addPaths(list.map(String));
	});
	ipcMain.handle(
		LEAD_CH.attachBytes,
		async (e, name: string, data: Uint8Array, expected?: string | null) =>
			(await lead(e, expected)).attachBytes(String(name), data),
	);
	// A preview for an attached image, as a data: URL (the window's CSP allows no files).
	ipcMain.handle(LEAD_CH.thumb, async (e, path: string) =>
		(await lead(e, undefined, true)).thumb(String(path)),
	);
	ipcMain.handle(LEAD_CH.interrupt, async (e) => (await lead(e)).interrupt());
	ipcMain.handle(LEAD_CH.reset, async (e, expected?: string | null) =>
		(await lead(e, expected)).reset(),
	);
	ipcMain.handle(LEAD_CH.permission, async (e, id: string, answer: LeadPermissionAnswer) =>
		(await lead(e)).permission(String(id), answer),
	);
	ipcMain.handle(LEAD_CH.setAuto, async (e, on: boolean) => (await lead(e)).setAuto(on === true));
	ipcMain.handle(LEAD_CH.callActive, async (e, on: boolean, leaseArg?: unknown) => {
		const window = e.sender.id;
		const lease =
			typeof leaseArg === "string" && leaseArg.trim() ? leaseArg.trim().slice(0, 128) : undefined;
		const holder = lease ? `call:${lease}` : `window:${window}`;
		const seq = nextMainCallSeq(holder, on === true);
		if (!on) {
			const call = callTargets.get(window);
			callTargets.delete(window);
			return call?.end();
		}
		const target = await lead(e);
		if (mainCallState.get(holder)?.seq !== seq) return;
		const isMainLocal = !deps.projectOf(e.sender) && target !== remote;
		const box = target === remote ? (remote?.box ?? null) : null;
		const liveCallRpc = (alias: string): RpcClient | null => {
			const live = deps.boxes.boxLink(alias);
			return live && boxSupports("leadCall", live.version) ? live.rpc : null;
		};
		let acquiredRpc: RpcClient | null = box ? liveCallRpc(box) : null;
		const end = isMainLocal
			? () => setMainCallHolder(holder, false)
			: box
				? () => {
						const rpc = liveCallRpc(box) ?? acquiredRpc;
						return rpc
							? rpc.call(LEAD_CH.callActive, [false, ...(lease ? [lease] : [])])
							: target.setCall(false, lease);
					}
				: () => target.setCall(false, lease);
		callTargets.set(window, { box, end });
		if (isMainLocal) {
			setMainCallHolder(holder, true, seq);
			return;
		}
		await target.setCall(true, lease);
		if (box) acquiredRpc = liveCallRpc(box) ?? acquiredRpc;
		if (mainCallState.get(holder)?.on === false) {
			await Promise.resolve(end()).catch(() => {});
		}
	});
	// The user created a proposal from its dialog, or dismissed it.
	ipcMain.handle(
		LEAD_CH.proposal,
		async (
			e,
			id: string,
			outcome: "created" | "dismissed",
			taskId?: string,
			source?: string | null,
		) => {
			const project = deps.projectOf(e.sender);
			if (project || source === null)
				return (await chat(project)).proposal(String(id), outcome, taskId);
			if (typeof source === "string") {
				const rpc = deps.boxes.boxLink(source)?.rpc;
				if (!rpc) throw new Error(`Reconnect ${source} to update its proposal.`);
				return rpc.call(LEAD_CH.proposal, [id, outcome, taskId]);
			}
			return (await lead(e)).proposal(String(id), outcome, taskId);
		},
	);
	ipcMain.handle(LEAD_CH.reply, async (e, taskId: string, text: string) =>
		(await lead(e)).reply(taskId, text),
	);
	ipcMain.handle(LEAD_CH.react, async (e, id: string, emoji: string) =>
		(await lead(e)).react(String(id), String(emoji)),
	);
	ipcMain.handle(
		LEAD_CH.answer,
		async (e, input: { taskId: string; questionId: string; answer: string | string[] | null }) =>
			(await lead(e)).answer(input),
	);
	// A voice call runs in the window; only its session is opened here, from
	// this Mac's OpenAI key, whichever machine the chat itself lives on.
	ipcMain.handle(LEAD_CH.callStart, async (e, sdp: string, input: LeadCallTurn[]) => {
		await lead(e);
		return startCall(String(sdp), input);
	});
	ipcMain.handle(LEAD_CH.callJudge, (_e, pieces: unknown, context: unknown, opts: unknown) =>
		judgeCall(pieces, context, opts),
	);
	ipcMain.handle(LEAD_CH.callNudge, (_e, task: unknown, reply: unknown) => nudgeFor(task, reply));
	ipcMain.handle(LEAD_CH.home, async (e): Promise<LeadHome> => {
		if (deps.projectOf(e.sender))
			return { box: null, connected: true, canReact: true, canCall: true };
		await refresh();
		return homeOf();
	});
	ipcMain.handle(LEAD_ROLE.mainChat, async (e, id: string, request: unknown) => {
		const current = pair;
		if (deps.projectOf(e.sender) || !current || current.id !== id)
			throw new Error("The Lead pair changed. Reopen the chat.");
		const op = (request as { op?: unknown } | null)?.op;
		if (op !== "snapshot" && op !== "older") throw new Error("Main history is read-only.");
		if (current.mac) return shared.handle(main, request);
		const link = deps.boxes.boxLink(current.main);
		if (link) {
			const client = leadClient(link.rpc);
			return shared.handle(
				{ snapshot: (tail) => client.snapshot({ tail }), older: client.older },
				request,
			);
		}
		const fallback = deps.boxes.boxLink(current.fallback);
		if (!fallback || !current.shareHistory)
			throw new Error("Reconnect the main to read its history.");
		return withTimeout(
			fallback.rpc.call(LEAD_ROLE.mainChat, [
				id,
				{ ...(request as Record<string, unknown>), live: false },
			]),
			15_000,
			current.main,
		);
	});
	ipcMain.handle(LEAD_ROLE.control, async (e, id: string, target: "main" | "fallback") => {
		const current = pair;
		if (deps.projectOf(e.sender) || !current || id !== current.id || changing)
			throw new Error("The Lead pair changed. Reopen the chat.");
		await refresh();
		if (current !== pair) throw new Error("The Lead pair changed.");
		if (target === "main" && !active && current.mac && controlSupported) {
			offlineControl = true;
			tellHome();
			return;
		}
		if (target === "main" && !active && !current.mac && primaryControl) {
			const host = deps.boxes.boxLink(current.main);
			if (!host) throw new Error("Reconnect the main machine to take control.");
			await withTimeout(host.rpc.call(LEAD_ROLE.control, [id, target]), 4_000, current.main);
			await refresh();
			return;
		}
		const link = deps.boxes.boxLink(current.fallback);
		if (!link || !controlSupported)
			throw new Error("Reconnect and update the fallback to switch the Lead.");
		await withTimeout(link.rpc.call(LEAD_ROLE.control, [id, target]), 4_000, current.fallback);
		await refresh();
	});
	// Settings → Boxes moves the main chat. Only to a box that is held now, so
	// its engine's version says it has a Lead at all.
	ipcMain.handle(LEAD_CH.setHome, (_e, box: string | null): LeadHome => {
		if (pair || changing) throw new Error("Remove the fallback before changing the main Lead.");
		const next = typeof box === "string" && box ? box : null;
		if (next) {
			const link = deps.boxes.boxLink(next);
			if (!link) throw new Error(`Connect ${next} first.`);
			if (link.version < 24) throw new Error(`Update ${next} first: its engine has no Lead.`);
		}
		if (next !== (remote?.box ?? null)) {
			updateSettings({ client: { leadBox: next } });
			moveTo(next);
		}
		return homeOf();
	});
	ipcMain.handle(LEAD_CH.setFallback, async (_e, box: string | null): Promise<LeadHome> => {
		if (changing) throw new Error("The Lead settings are being updated.");
		if (box && pair && (box !== pair.fallback || (pair.shareHistory && pair.allowControl)))
			throw new Error("Remove the current fallback before choosing another.");
		const alias = box ?? pair?.fallback;
		if (!alias) return homeOf();
		const link = deps.boxes.boxLink(alias);
		if (link?.supportsLeadRole !== true) throw new Error(`Connect and update ${alias} first.`);
		if (box && link.supportsMainChatControl !== true)
			throw new Error(`Update ${alias} first to enable remote control.`);
		const mainBox = readSettings().settings.client.leadBox ?? null;
		if (box && mainBox) {
			const primary = deps.boxes.boxLink(mainBox);
			if (primary?.supportsLeadRole !== true)
				throw new Error(`Connect and update ${mainBox} first.`);
			if (primary.supportsMainChatControl !== true)
				throw new Error(`Update ${mainBox} first to enable remote control.`);
		}
		const next = box
			? {
					id: pair?.id ?? randomUUID(),
					fallback: box,
					main: mainBox ?? macLabel(),
					mac: !mainBox,
					...(!mainBox && deps.macId ? { mainId: deps.macId } : {}),
					shareHistory: true as const,
					allowControl: true as const,
				}
			: null;
		if (next && !isLeadPair(next))
			throw new Error("Choose a fallback with a different name from the main Lead.");
		changing = true;
		try {
			if (box && mainBox) {
				const primary = deps.boxes.boxLink(mainBox);
				if (
					!primary ||
					!(await withTimeout(linksClient(primary.rpc).list(), 4_000, mainBox)).some(
						(l) => l.name === box && l.state === "connected",
					)
				)
					throw new Error(`Enable cross-box links so ${mainBox} can reach ${box}.`);
			}
			const previous = pair;
			const current = (await withTimeout(
				link.rpc.call(LEAD_ROLE.authority),
				4_000,
				alias,
			)) as LeadRole | null;
			if (next && current && current.pair.id !== pair?.id)
				throw new Error("This box already coordinates another Lead pair.");
			// Record the intent first. A lost acknowledgement must not leave a remote
			// fallback enabled while the desktop silently goes back to a private pick.
			if (next) {
				updateSettings({ client: { leadPair: next } });
				pair = next;
				offlineControl = false;
				active = null;
			}
			if (next || (current && current.pair.id === pair?.id)) {
				try {
					await withTimeout(
						link.rpc.call(LEAD_ROLE.configure, [next, current?.pair.id ?? null]),
						5_000,
						alias,
					);
				} catch (error) {
					const confirmed = (await withTimeout(
						link.rpc.call(LEAD_ROLE.authority),
						4_000,
						alias,
					)) as LeadRole | null;
					if (
						(confirmed?.pair.id ?? null) !== (next?.id ?? null) ||
						confirmed?.pair.shareHistory !== next?.shareHistory ||
						confirmed?.pair.allowControl !== next?.allowControl
					) {
						if (next) {
							pair = previous;
							updateSettings({ client: { leadPair: previous } });
						}
						throw error;
					}
				}
			}
			if (!next) {
				const primary = pair && !pair.mac && deps.boxes.boxLink(pair.main);
				if (primary && primary.supportsMainChat && pair)
					await withTimeout(
						primary.rpc.call(LEAD_ROLE.grantRelay, [pair.id, null]),
						4_000,
						pair.main,
					);
				relayGrant = null;
				updateSettings({ client: { leadPair: null } });
				pair = null;
				offlineControl = false;
				active = null;
				moveTo(mainBox);
			}
			pending = null;
			await refresh();
			return homeOf();
		} finally {
			changing = false;
			tellHome();
		}
	});
	const PERMISSION_ANSWERS = new Set(["allow", "always", "deny"]);
	const str = (v: unknown, what: string): string => {
		if (typeof v !== "string") throw new Error(`${what} must be text.`);
		return v;
	};
	const handleMainRpc = async (alias: string, method: string, args: unknown[]) => {
		const isCall = method === LEAD_CH.callActive;
		const isCallRelease = isCall && args[0] === false;
		const callHolder = isCall
			? (() => {
					const lease =
						typeof args[1] === "string" && args[1].trim() ? args[1].trim().slice(0, 128) : null;
					return lease ? `call:${lease}` : `relay:${alias}`;
				})()
			: null;
		const callSeq = callHolder ? nextMainCallSeq(callHolder, args[0] === true) : undefined;
		if (!isCallRelease) {
			await refresh();
			if (active !== "main") throw new Error("This Mac is not the active Lead.");
		}
		switch (method) {
			case LEAD_CH.send: {
				const paths = Array.isArray(args[1]) ? args[1].map(String) : [];
				return main.send(
					str(args[0] ?? "", "The message"),
					paths,
					args[2] === undefined ? undefined : str(args[2], "The submission ID"),
				);
			}
			case LEAD_CH.interrupt:
				return main.interrupt();
			case LEAD_CH.reset:
				return main.reset();
			case LEAD_CH.reply:
				return main.reply(str(args[0], "The task"), str(args[1], "The reply"));
			case LEAD_CH.react:
				return main.react(str(args[0], "The reply"), str(args[1], "The emoji"));
			case LEAD_CH.answer: {
				const input = (args[0] ?? {}) as Record<string, unknown>;
				const a = input.answer;
				const answer = a == null ? null : Array.isArray(a) ? a.map(String) : str(a, "The answer");
				return main.answer({
					taskId: str(input.taskId, "The task"),
					questionId: str(input.questionId, "The question"),
					answer,
				});
			}
			case LEAD_CH.permission: {
				const answer = str(args[1], "The answer");
				if (!PERMISSION_ANSWERS.has(answer)) throw new Error(`Unknown answer: ${answer}`);
				return main.permission(str(args[0], "The request"), answer as LeadPermissionAnswer);
			}
			case LEAD_CH.callActive:
				setMainCallHolder(callHolder!, args[0] === true, callSeq);
				return;
			case LEAD_CH.callStart:
				return startCall(
					str(args[0], "The connection offer"),
					Array.isArray(args[1]) ? (args[1] as LeadCallTurn[]) : [],
				);
			case LEAD_CH.callJudge:
				return judgeCall(args[0], args[1], args[2]);
			case LEAD_CH.callNudge:
				return nudgeFor(args[0], args[1]);
			case LEAD_CH.attachBytes: {
				const name = str(args[0], "The file name");
				const base64 = str(args[1], "The file");
				if (Math.floor((base64.length * 3) / 4) > 10 * 1024 * 1024 + 2)
					throw new Error(`${name} is over 10 MB, too big to attach.`);
				return main.attachBytes(name, new Uint8Array(Buffer.from(base64, "base64")));
			}
			case LEAD_CH.proposal: {
				const outcome = args[1] === "created" ? "created" : "dismissed";
				const taskId = typeof args[2] === "string" ? args[2] : undefined;
				return main.proposal(str(args[0], "The proposal"), outcome, taskId);
			}
			default:
				throw new Error(`Unknown method: ${method}`);
		}
	};
	return {
		mainChat: async (alias, id, request) => {
			const current = pair;
			if (!current?.mac || !current.shareHistory || current.id !== id || current.fallback !== alias)
				throw new Error("This box is not the configured fallback.");
			return shared.handle(
				{
					snapshot: (tail) => main.snapshot(tail),
					older: (before, limit) => main.older(before, limit),
					...(current.allowControl && {
						rpc: (method, args) => handleMainRpc(alias, method, args),
					}),
				},
				request,
			);
		},
		onMainChatEvent: (alias, id, emit) => {
			const allowed = () => {
				const current = pair;
				return (
					!!current?.mac &&
					!!current.shareHistory &&
					!!current.allowControl &&
					current.id === id &&
					current.fallback === alias
				);
			};
			if (!allowed()) return null;
			const cb = (e: LeadEvent) => {
				if (allowed()) emit(e);
			};
			mainEventListeners.add(cb);
			return () => {
				mainEventListeners.delete(cb);
			};
		},
		role: async () => {
			await refresh();
			return homeOf().role ?? null;
		},
		onTaskUpdated: (task) => {
			for (const l of ready.values()) l.onTaskUpdated(task);
		},
		dispose: () => {
			disposed = true;
			clearInterval(poll);
			offBoxes();
			remote?.dispose();
			for (const l of ready.values()) l.dispose();
		},
	};
}
