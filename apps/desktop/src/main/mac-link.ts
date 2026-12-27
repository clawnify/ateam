// This Mac in its boxes' links (protocol v40). A box can't dial the Mac: it
// sleeps, it has no listener, and a tailnet's rules may let no box reach it. So
// with `client.macLink` on, the Mac offers itself on each connection it holds
// (links:offer) and serves the box back down it (duplex.ts), narrowed to what a
// link may do whatever the box says of itself: read the board and send messages,
// never a terminal, git, or an answer in the user's name. A configured Lead
// fallback can also read the main chat and relay text to it. The other way, this
// Mac's own engine gets the boxes it holds as links (BoxLinks.attach), so agents
// here list and message their tasks.
//
// Only boxes on v40 join, in both directions at once: an older one would take a
// Mac task's message and have no way to answer it.

import {
	CH,
	boxSupports,
	linksClient,
	runsAgent,
	withTimeout,
	type SessionDTO,
	type TaskDTO,
} from "@ateam/protocol";
import {
	type BoxLinks,
	createDispatcher,
	type Engine,
	LinkLimiter,
	readSettings,
	serveRpc,
	updateSettings,
} from "@ateam/server";
import type { MacLinkStatusDTO } from "../shared/host";
import type { BrowserCaller, MacBrowser } from "./mac-browser";
import type { MacSecrets, SecretCaller } from "./mac-secrets";
import type { BoxLink, Host } from "./host";

/** How long a box may take to reach back and take the offer. */
const OFFER_TIMEOUT_MS = 20_000;

/** How often a held box that isn't linked is offered this Mac again. An offer can
 *  fail on a connection that lives on: the box waits 10 s for this Mac to answer,
 *  and one awake for a moment with its lid closed can be slower than that. */
const RECHECK_MS = 5_000;

/** What the Mac's agents are told about a box this Mac isn't holding. */
const BOX_AWAY = "this Mac isn't connected to it right now";

const OLD_BOX = "Update Ateam on it to link it with this Mac.";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface MacLink {
	status(): MacLinkStatusDTO;
	selectBrowser(alias: string, on: boolean): Promise<MacLinkStatusDTO>;
	/** Turn it on or off, on every box held: answers once each has gone one way or the other. */
	set(on: boolean): Promise<MacLinkStatusDTO>;
	/** client.unlinked changed: leave the boxes taken out of Linked, join the rest. */
	refresh(): Promise<MacLinkStatusDTO>;
	/** client.boxSecrets changed: tell each linked box whether this Mac reads secrets now. */
	secretsChanged(): Promise<void>;
	dispose(): void;
}

async function liveTaskName(link: BoxLink, { taskId, terminalId }: BrowserCaller) {
	const [task, sessions] = await withTimeout(
		Promise.all([
			link.rpc.call(CH.tasksGet, [taskId]) as Promise<TaskDTO>,
			link.rpc.call(CH.ptyListForTask, [taskId]) as Promise<SessionDTO[]>,
		]),
		OFFER_TIMEOUT_MS,
		"the task session",
	);
	if (
		task.id !== taskId ||
		!sessions.some((s) => s.taskId === taskId && s.terminalId === terminalId && runsAgent(s))
	)
		throw new Error("This task session has ended.");
	return task.name;
}

/** The name of the task a secret's asker belongs to, as the box's own board has
 *  it: any of the task's terminals, an agent's or a Shell tab's. */
async function secretTaskName(link: BoxLink, { taskId, terminalId }: SecretCaller) {
	const [task, sessions] = await withTimeout(
		Promise.all([
			link.rpc.call(CH.tasksGet, [taskId]) as Promise<TaskDTO | undefined>,
			link.rpc.call(CH.ptyListForTask, [taskId]) as Promise<SessionDTO[] | undefined>,
		]),
		OFFER_TIMEOUT_MS,
		"the task session",
	);
	if (
		task?.id !== taskId ||
		!(sessions ?? []).some((s) => s.taskId === taskId && s.terminalId === terminalId)
	)
		throw new Error("That terminal is not one of this task's.");
	return task.name;
}

/** Whether the box still runs an agent in this task session's terminal. */
async function sessionRuns(link: BoxLink, { taskId, terminalId }: BrowserCaller) {
	const sessions = await withTimeout(
		link.rpc.call(CH.ptyListForTask, [taskId]) as Promise<SessionDTO[] | undefined>,
		OFFER_TIMEOUT_MS,
		"the task session",
	);
	return (sessions ?? []).some(
		(s) => s.taskId === taskId && s.terminalId === terminalId && runsAgent(s),
	);
}

/** `self` is what this Mac is called on the boxes (host.ts macLabel), and the id
 *  a box knows it by whatever it is called (macLinkId). Free of Electron, so a
 *  script can run it against a real box (wiki, testing/box-e2e). */
export function startMacLink(
	host: Pick<Host, "boxLink" | "heldBoxes" | "onBoxChange"> & Partial<Pick<Host, "onLocked">>,
	engine: Engine,
	links: BoxLinks,
	self: string | { name: string; id?: string },
	log: (line: string) => void = () => {},
	browser?: MacBrowser,
	mainChat?: (alias: string, id: unknown, request: unknown) => Promise<unknown>,
	mainChatEvents?: (
		alias: string,
		id: unknown,
		emit: (event: unknown) => void,
	) => Promise<(() => void) | null>,
	secrets?: MacSecrets,
	recheckMs = RECHECK_MS,
): MacLink {
	const { name, id } = typeof self === "string" ? { name: self, id: undefined } : self;
	// Its own dispatcher: a link's calls never share a window's terminal state.
	const dispatcher = createDispatcher(engine);
	const limiter = new LinkLimiter();
	const joined = new Map<string, { link: BoxLink; browserSelected?: boolean; leave(): void }>();
	// Every box attached since this was turned on, held or not, to drop them all.
	const attached = new Set<string>();
	const joining = new Map<string, Promise<void>>();
	let disposed = false;
	const problems = new Map<string, string>();
	// The box (its installation) each alias last linked as. Mac Chrome grants
	// carry over a reconnect only to that same box.
	const identities = new Map<string, string | undefined>();
	const on = () => readSettings().settings.client.macLink;
	/** A box taken out of Linked on the Settings → Boxes map isn't linked with this Mac. */
	const out = (alias: string) => (readSettings().settings.client.unlinked ?? []).includes(alias);

	const leave = (alias: string) => {
		joined.get(alias)?.leave();
		joined.delete(alias);
	};

	// One at a time for a box: a second try would serve the same connection twice.
	const join = (alias: string): Promise<void> => {
		const going = joining.get(alias);
		if (going) return going;
		const run = tryJoin(alias).finally(() => joining.delete(alias));
		joining.set(alias, run);
		return run;
	};

	const tryJoin = async (alias: string): Promise<void> => {
		const link = host.boxLink(alias);
		if (!link || joined.get(alias)?.link === link || !on() || out(alias)) return;
		leave(alias);
		if (!boxSupports("macLink", link.version)) {
			problems.set(alias, OLD_BOX);
			return;
		}
		// Serving first: the box says hello back down the connection before it
		// takes the offer.
		const active = () =>
			on() && host.boxLink(alias) === link && joined.get(alias)?.browserSelected === true;
		const endSession = (event: unknown) => {
			const id = (event as { terminalId?: string })?.terminalId;
			if (id) browser?.sessionEnded(alias, id);
		};
		const exit = link.rpc.on("ptyExit", endSession);
		const quit = link.rpc.on("agentQuit", endSession);
		// Without its onClose: `stop` ends this serving, and a box that keeps refusing
		// would leave one more handler on the connection at every recheck.
		const back = { send: link.back.send, onFrame: link.back.onFrame };
		const stopServing = serveRpc(engine, dispatcher, back, [], {
			peerChat:
				mainChat &&
				(async (id, _key, request) => {
					if (!on() || host.boxLink(alias) !== link) throw new Error("This Mac link ended.");
					return mainChat(alias, id, request);
				}),
			peerChatEvents:
				mainChatEvents &&
				(async (id, _key, emit) => {
					if (!on() || host.boxLink(alias) !== link) return null;
					return mainChatEvents(alias, id, (event) => {
						if (on() && host.boxLink(alias) === link) emit(event);
					});
				}),
			link: {
				name: alias,
				limiter,
				browserCall:
					browser &&
					((identity, body) =>
						browser.call(alias, identity, body, (caller) => liveTaskName(link, caller), active)),
				secretRead:
					secrets &&
					(async (identity, request) => {
						if (!on() || host.boxLink(alias) !== link) throw new Error("This Mac link ended.");
						return secrets.read(alias, identity, request, (caller) => secretTaskName(link, caller));
					}),
			},
		});
		const stop = () => {
			exit();
			quit();
			// Only this connection ended: Mac Chrome grants carry over to the next one.
			browser?.disconnected(alias);
			// A secret's asker is gone with it: nothing is sent down another connection.
			secrets?.disconnected(alias);
			stopServing();
			// serveRpc keeps answering until its connection ends: take the reader away.
			link.back.onFrame(() => {});
		};
		// Released, switched off, or taken out of Linked while the box was answering.
		const gone = () => disposed || host.boxLink(alias) !== link || !on() || out(alias);
		let browserSelected: boolean | undefined;
		const reads = !!secrets?.reads();
		try {
			const offered = (await withTimeout(
				link.rpc.call(CH.linksOffer, [
					{ name, ...(id && { id }), sessionBrowser: !!browser, secrets: reads },
				]),
				OFFER_TIMEOUT_MS,
				"the box",
			)) as { browserSelected?: boolean } | undefined;
			browserSelected = offered?.browserSelected;
		} catch (e) {
			stop();
			if (gone()) return;
			// Said once, not on every recheck.
			if (problems.get(alias) !== message(e))
				log(`[ateam] linking this Mac with ${alias} failed: ${message(e)}`);
			problems.set(alias, message(e));
			return;
		}
		if (gone()) {
			stop();
			return;
		}
		problems.delete(alias);
		// Chrome on this Mac was turned off for the box while it was away, or
		// another box now answers to its name.
		const sameBox =
			!identities.has(alias) || (!!link.identity && identities.get(alias) === link.identity);
		if (browserSelected !== true || !sameBox) browser?.end(alias);
		identities.set(alias, link.identity);
		const detach = links.attach(alias, link.rpc, BOX_AWAY);
		attached.add(alias);
		joined.set(alias, {
			link,
			browserSelected,
			leave: () => {
				stop();
				detach();
			},
		});
		log(`[ateam] this Mac is linked with ${alias}`);
		// The secrets command was set or cleared while this box was answering the offer.
		const readsNow = !!secrets?.reads();
		if (readsNow !== reads)
			void withTimeout(
				link.rpc.call(CH.linksSecrets, [readsNow]),
				OFFER_TIMEOUT_MS,
				"the box",
			).catch(() => {});
		if (browser) void endGone(alias, link);
	};

	// A session that ended while its box was away sent an exit this Mac never heard.
	const endGone = async (alias: string, link: BoxLink) => {
		for (const s of browser?.list() ?? []) {
			if (s.box !== alias) continue;
			const runs = await sessionRuns(link, s).catch(() => true);
			if (!runs && host.boxLink(alias) === link) browser?.sessionEnded(alias, s.terminalId);
		}
	};

	const joinAll = () => Promise.all(host.heldBoxes().map((alias) => join(alias)));

	// Best effort: the box drops the link when the connection ends anyway.
	const withdraw = async (alias: string, j: { link: BoxLink }) => {
		await withTimeout(linksClient(j.link.rpc).withdraw(), OFFER_TIMEOUT_MS, "the box").catch(
			() => {},
		);
		leave(alias);
		browser?.end(alias);
	};

	const leaveAll = async () => {
		await Promise.all([...joined].map(([alias, j]) => withdraw(alias, j)));
		browser?.end();
		for (const alias of attached) links.drop(alias);
		attached.clear();
		problems.clear();
	};

	const refresh = async () => {
		if (!on()) return;
		await Promise.all(
			[...joined].filter(([alias]) => out(alias)).map(([alias, j]) => withdraw(alias, j)),
		);
		for (const alias of [...attached]) {
			if (!out(alias)) continue;
			browser?.end(alias);
			links.drop(alias);
			attached.delete(alias);
			problems.delete(alias);
		}
		await joinAll();
	};

	const status = (): MacLinkStatusDTO => ({
		on: on(),
		name,
		boxes: host.heldBoxes().map((alias) => ({
			alias,
			linked: joined.has(alias),
			browserSelected: joined.get(alias)?.browserSelected,
			...(problems.has(alias) ? { problem: problems.get(alias) } : {}),
		})),
	});

	const offBox = host.onBoxChange((alias, change) => {
		if (change === "held") {
			if (on()) void join(alias);
			return;
		}
		// Its connection is gone: the link stays, out of reach, until it is held again.
		leave(alias);
		problems.delete(alias);
		if (change === "forgotten") {
			browser?.end(alias);
			identities.delete(alias);
			links.drop(alias);
			attached.delete(alias);
		}
	});
	const offLocked = host.onLocked?.((alias) => {
		if (!on()) return;
		// The offer made while the box was open carried no desktop identity.
		leave(alias);
		void join(alias);
	});
	if (on()) void joinAll();
	const recheck = setInterval(() => void joinAll(), recheckMs);
	recheck.unref?.();

	return {
		status,
		async selectBrowser(alias, want) {
			const j = joined.get(alias);
			if (!j || typeof j.browserSelected !== "boolean")
				throw new Error("Update and pair this box first.");
			if (!want) {
				j.browserSelected = false;
				browser?.end(alias);
			}
			const selected = await withTimeout(
				j.link.rpc.call(CH.macBrowserSelect, [want]),
				OFFER_TIMEOUT_MS,
				"the box",
			);
			j.browserSelected = selected === true;
			return status();
		},
		async set(want) {
			updateSettings({ client: { macLink: want } });
			await (want ? joinAll() : leaveAll());
			return status();
		},
		async refresh() {
			await refresh();
			return status();
		},
		async secretsChanged() {
			if (!secrets) return;
			const reads = secrets.reads();
			await Promise.all(
				[...joined.values()].map(({ link }) =>
					// Best effort: an older box takes no secrets from this Mac at all.
					withTimeout(link.rpc.call(CH.linksSecrets, [reads]), OFFER_TIMEOUT_MS, "the box").catch(
						() => {},
					),
				),
			);
		},
		dispose() {
			disposed = true;
			clearInterval(recheck);
			offBox();
			offLocked?.();
			for (const alias of [...joined.keys()]) leave(alias);
		},
	};
}
