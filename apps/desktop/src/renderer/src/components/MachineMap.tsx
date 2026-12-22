import type { BrowserAccess } from "@ateam/protocol";
import { Ellipsis, Globe, Laptop, Monitor, Server } from "lucide-react";
import {
	type ReactNode,
	type PointerEvent as ReactPointerEvent,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import type { CrossBoxStatusDTO, MacLinkStatusDTO } from "../../../shared/host";
import { type BoxRow, engineLabel } from "../boxes-settings";
import { linkProblems, type MapProblem, TAILSCALE_MACHINES } from "../machine-map-problems";
import { type BoxActions, statusLine } from "./BoxPage";
import { Button } from "./ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";

// Settings → Boxes: which machines reach each other, drawn as Dawnguard draws a cloud
// (wiki: machine-map.md). A Boxes frame holds every machine as a square tile, in three
// groups: Leads (the machine the desktop's Lead chat runs on, and its fallback), Workers
// (every other linked machine) and Not linked. Leads see and message the Workers, and
// the Workers reach each other, so no line is drawn between machines: a linked box is in
// cross-box (main/cross-box.ts) and not in client.unlinked, and this Mac is linked when
// its link is on (main/mac-link.ts). Shared browsers are a column of their own, and a
// wire runs from a box to the Chrome (or Chrome and desktop) it uses; no wire, its own.
// Every drag has a menu item that does the same, for the keyboard. A link that fails
// is shown on the machine that can fix it (machine-map-problems.ts), and its "!"
// opens the whole reason with the way to fix it.

const IPC_PREFIX = /^Error invoking remote method '[^']+': (Error: )?/;
const errorText = (e: unknown) =>
	(e instanceof Error ? e.message : String(e)).replace(IPC_PREFIX, "");

/** How often the links are read again: they connect, and boxes wake, on their own. */
const REFRESH_MS = 5_000;
/** Below this width the columns stack and each card says which browser it uses. */
const STACK_BELOW = 560;
// This Mac among the box aliases: an alias has no space. Not a control character, which
// CSS.escape replaces, so the wire to this Mac's Chrome would never find its end.
const MAC = "this mac";

type Use = { host: string | null; access: BrowserAccess };
type Drag =
	| { kind: "card"; member: string; x: number; y: number; dx: number; dy: number; w: number }
	| { kind: "lead"; x: number; y: number }
	| { kind: "wire"; worker: string; x: number; y: number };
type Zone = "leads" | "workers" | "shelf";
type Pending = {
	kind: Drag["kind"];
	member: string;
	x0: number;
	y0: number;
	dx: number;
	dy: number;
	w: number;
};

const ACCESS: Record<BrowserAccess, string> = { browser: "Chrome", computer: "Chrome and desktop" };

type Tone = "on" | "busy" | "off" | "asleep";
const TONE_LABEL: Record<Tone, string> = {
	on: "Connected",
	busy: "Connecting",
	off: "Not connected",
	asleep: "Asleep",
};

export function MachineMap({
	rows,
	actions,
	confirm,
	needsYou,
	onOpenBox,
}: {
	rows: BoxRow[];
	actions: BoxActions;
	confirm: (title: string, body: string) => Promise<boolean>;
	/** Boxes with something for you to do on their page (boxesNeedingYou). */
	needsYou: ReadonlySet<string>;
	onOpenBox: (alias: string) => void;
}) {
	const [cross, setCross] = useState<CrossBoxStatusDTO | null>(null);
	const [mac, setMac] = useState<MacLinkStatusDTO | null>(null);
	const [working, setWorking] = useState<string | null>(null);
	const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
	const [drag, setDrag] = useState<Drag | null>(null);
	const [stacked, setStacked] = useState(false);
	const mapRef = useRef<HTMLDivElement>(null);
	const [wires, setWires] = useState<{ id: string; d: string }[]>([]);
	const pending = useRef<Pending | null>(null);

	const load = useCallback(async () => {
		try {
			const [c, m] = await Promise.all([
				window.ateamHost.crossBoxStatus(),
				window.ateamHost.macLinkStatus(),
			]);
			setCross(c);
			setMac(m);
		} catch (e) {
			setNote({ text: errorText(e), error: true });
		}
	}, []);
	useEffect(() => {
		void load();
		const off = window.ateamHost.onConnectionsChanged(() => void load());
		const timer = setInterval(() => void load(), REFRESH_MS);
		return () => {
			off();
			clearInterval(timer);
		};
	}, [load]);

	// ---------- who is where ----------
	const unlinked = new Set(cross?.unlinked ?? []);
	const crossOn = cross?.on === true;
	const macIn = mac?.on === true;
	const boxIn = (alias: string) => !unlinked.has(alias) && (crossOn || macIn);
	const crossOf = (alias: string) => cross?.boxes.find((b) => b.alias === alias);
	const macOf = (alias: string) => mac?.boxes.find((b) => b.alias === alias);
	const rowOf = (alias: string) => rows.find((r) => r.alias === alias);
	const isIn = (member: string) => (member === MAC ? macIn : boxIn(member));
	const name = (member: string | null) =>
		member === null || member === MAC ? "This Mac" : (rowOf(member)?.title ?? member);
	// The box whose Lead takes the messages while the Lead's machine sleeps (#612).
	const pair = actions.role?.pair ?? null;
	const fallbackOn = pair?.fallback ?? null;
	// The machine that runs the Lead: with a fallback, the pair's main, even while the
	// fallback has the Lead (its card says so); without one, where the chat lives.
	const leadOn = pair ? (pair.mac ? MAC : pair.main) : (actions.leadBox ?? MAC);
	/** A box that could be the fallback: connected, updated, linked with the Lead. */
	const canFallBackTo = (alias: string) => {
		const row = rowOf(alias);
		return (
			alias !== leadOn &&
			row?.state === "connected" &&
			row.supportsLeadRole &&
			boxIn(alias) &&
			(leadOn !== MAC || macIn)
		);
	};
	// Linked with this Mac but not with each other: the old switches allowed it.
	const meshMissing = macIn && !crossOn && rows.some((r) => boxIn(r.alias));

	const browserOf = (alias: string): Use | null => {
		if (macOf(alias)?.browserSelected === true) return { host: null, access: "browser" };
		const l = crossOf(alias)?.links.find((x) => x.browserAccess);
		return l?.browserAccess ? { host: l.name, access: l.browserAccess } : null;
	};
	const browserName = (u: Use) => `${name(u.host)}'s ${ACCESS[u.access]}`;
	// Who can share: this Mac's Chrome while it is linked, and Chrome (with its desktop) on
	// a linked box whose engine shares a browser.
	const hosts: { id: string; host: string | null; offers: BrowserAccess[] }[] = [
		...(macIn ? [{ id: MAC, host: null, offers: ["browser" as const] }] : []),
		...rows
			.filter((r) => boxIn(r.alias) && crossOf(r.alias)?.sharedBrowser)
			.map((r) => ({
				id: r.alias,
				host: r.alias,
				offers: ["browser", "computer"] as BrowserAccess[],
			})),
	];
	const usersOf = (host: string | null, access: BrowserAccess) =>
		rows
			.filter((r) => {
				const u = browserOf(r.alias);
				return u && u.host === host && u.access === access;
			})
			.map((r) => r.title);
	/** Where `worker` could get a browser, for its menu. */
	const choicesFor = (worker: string): Use[] =>
		hosts
			.filter((h) =>
				h.host === null
					? typeof macOf(worker)?.browserSelected === "boolean"
					: h.host !== worker &&
						!!crossOf(worker)?.links.some((l) => l.name === h.host && l.device),
			)
			.flatMap((h) => h.offers.map((access) => ({ host: h.host, access })));

	// ---------- the changes, each asked first ----------
	const run = async (label: string, work: () => Promise<void>) => {
		setWorking(label);
		setNote(null);
		try {
			await work();
		} catch (e) {
			setNote({ text: errorText(e), error: true });
		} finally {
			setWorking(null);
			void load();
		}
	};
	const refuseTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
	const refuse = (text: string) => {
		setNote({ text, error: false });
		clearTimeout(refuseTimer.current);
		refuseTimer.current = setTimeout(
			() => setNote((n) => (n && !n.error && n.text === text ? null : n)),
			6_000,
		);
	};
	const apply = async (member: string | null, linked: boolean) => {
		const { cross: c, mac: m } = await window.ateamHost.linkedSet(member, linked);
		setCross(c);
		setMac(m);
	};

	async function setLinked(member: string, linked: boolean) {
		if (isIn(member) === linked) return;
		const who = name(member);
		if (!linked && pair && (member === fallbackOn || member === leadOn))
			return refuse(
				`${who} ${member === fallbackOn ? "is the Lead's fallback" : "runs the Lead, which has a fallback"}. Remove the fallback first: drag it down to Workers.`,
			);
		const leadHere = leadOn === member;
		const leadNote = leadHere
			? ` The Lead runs on ${who}: until you move it, it sees only ${who}'s tasks.`
			: "";
		if (member === MAC) {
			const ok = linked
				? await confirm(
						"Link this Mac with your boxes?",
						"While Ateam is open, an agent or a Lead on any linked box can list every task on this Mac, in every project, read what its agent last said, and message it. Agents here can do the same with the tasks on those boxes. A box can only read the board and send messages: it can't use this Mac's terminals or git, or answer a question for you.",
					)
				: await confirm(
						"Unlink this Mac?",
						`Agents here stop seeing the tasks on your boxes, and agents and Leads there stop seeing this Mac's.${leadNote}`,
					);
			if (ok)
				await run(linked ? "Linking this Mac…" : "Taking this Mac out…", () => apply(null, linked));
			return;
		}
		const problem = crossOf(member)?.problem;
		if (linked && problem?.startsWith("Update")) return refuse(`${who}: ${problem}`);
		const lost = rows
			.filter((r) => {
				const u = browserOf(r.alias);
				return u && (r.alias === member || u.host === member);
			})
			.map((r) => `${r.title} goes back to its own Chrome.`);
		const ok = linked
			? await confirm(
					`Link ${who}?`,
					`Agents on ${who} see and message the tasks on the Leads and the Workers, and theirs see ${who}'s. It's paired on each box like a device. Sharing a browser or a desktop stays a separate choice.${meshMissing ? " Your other Workers will reach each other too." : ""}`,
				)
			: await confirm(
					`Unlink ${who}?`,
					`Its links to the other machines go, and its pairings on them are revoked.${lost.length ? ` ${lost.join(" ")}` : ""}${leadNote}`,
				);
		if (ok)
			await run(linked ? `Linking ${who}…` : `Taking ${who} out…`, () => apply(member, linked));
	}

	async function borrowBrowser(worker: string, host: string | null, access: BrowserAccess) {
		const who = name(worker);
		const owner = name(host);
		const cur = browserOf(worker);
		if (host === worker) return;
		if (cur && cur.host === host && cur.access === access) return;
		if (!boxIn(worker)) return refuse(`Link ${who} first.`);
		if (host === null) {
			if (typeof macOf(worker)?.browserSelected !== "boolean")
				return refuse(`${who} can't use this Mac's Chrome yet: update and pair it first.`);
		} else if (!crossOf(worker)?.links.some((l) => l.name === host && l.device)) {
			return refuse(`${who} and ${owner} aren't paired yet. Wait for their link to connect.`);
		}
		const body =
			host === null
				? `Agents on ${who} can use the accounts signed in to Chrome on this Mac. This Mac asks before each session.`
				: `${
						access === "computer"
							? `Agents on ${who} can use the signed-in browser and control the whole desktop on ${owner}. A person can take over the desktop.`
							: `Agents on ${who} can use the accounts signed in to Chrome on ${owner}. New tasks use this browser.`
					} While sharing, ${owner} stays awake and may incur charges around the clock.`;
		const switching = cur ? ` It stops using ${browserName(cur)}.` : "";
		if (!(await confirm(`Let ${who} use ${owner}'s ${ACCESS[access]}?`, body + switching))) return;
		await run("Updating browser access…", async () => {
			if (cur) await stopUsing(worker, cur);
			if (host === null) setMac(await window.ateamHost.macBrowserSelect(worker, true));
			else setCross(await window.ateamHost.sharedBrowserSet(worker, host, access));
		});
	}
	async function stopUsing(worker: string, cur: Use) {
		if (cur.host === null) setMac(await window.ateamHost.macBrowserSelect(worker, false));
		else setCross(await window.ateamHost.sharedBrowserSet(worker, cur.host, null));
	}
	const backToOwn = (worker: string) => {
		const cur = browserOf(worker);
		if (cur) void run("Updating browser access…", () => stopUsing(worker, cur));
	};

	function moveLead(member: string) {
		if (member === leadOn) return;
		if (pair)
			return refuse(
				"The Lead has a fallback. Drag the fallback down to Workers, then move the Lead.",
			);
		if (member === MAC) return void actions.moveLead(null);
		const row = rowOf(member);
		if (!row) return;
		if (row.state !== "connected")
			return refuse(`Connect ${row.title} before the Lead can run there.`);
		if (!row.leadReady) return refuse(`Update ${row.title} to run the Lead there.`);
		void actions.moveLead(row);
	}

	async function fallBackTo(member: string) {
		if (member === fallbackOn) return;
		const who = name(member);
		if (member === MAC) return refuse("The fallback runs on a box: drag it onto one.");
		if (member === leadOn) return refuse(`The Lead already runs on ${who}. Pick another box.`);
		const row = rowOf(member);
		if (row?.state !== "connected" || !row.supportsLeadRole)
			return refuse(`Connect and update ${who} before it can be the fallback.`);
		if (!row.supportsMainChatControl)
			return refuse(`Update ${who} first to enable remote control.`);
		if (leadOn !== MAC && !rowOf(leadOn)?.supportsMainChatControl)
			return refuse(`Update ${name(leadOn)} first to enable remote control.`);
		if (!boxIn(member) || (leadOn === MAC && !macIn))
			return refuse(`Link ${who} with ${name(leadOn)} first, so the fallback can reach the Lead.`);
		const ok = await confirm(
			`Use ${who} as the Lead's fallback?`,
			`While ${name(leadOn)} sleeps or can't be reached, the Lead on ${who} takes your messages. While ${name(leadOn)} is awake, ${who} can also relay messages, resets, permission answers, and live chat history from your phone to ${name(leadOn)}.${fallbackOn ? ` It replaces ${name(fallbackOn)} as the fallback.` : ""}`,
		);
		if (!ok) return;
		await run("Setting the fallback…", async () => {
			if (fallbackOn) await window.ateamLead.setFallback(null);
			await window.ateamLead.setFallback(member);
		});
	}
	async function removeFallback() {
		if (!fallbackOn) return;
		const ok = await confirm(
			`Remove ${name(fallbackOn)} as the Lead's fallback?`,
			`While ${name(leadOn)} sleeps, nothing takes the Lead's messages until it wakes.`,
		);
		if (ok)
			await run("Removing the fallback…", () => window.ateamLead.setFallback(null).then(() => {}));
	}

	// The groups inside Boxes: Leads (the Lead's machine and its fallback), Workers (every
	// other linked machine) and Not linked. Leads see and message Workers, and the Workers
	// reach each other.
	const leads = [leadOn, ...(fallbackOn ? [fallbackOn] : [])];
	const zoneOf = (member: string): Zone =>
		leads.includes(member) ? "leads" : isIn(member) ? "workers" : "shelf";
	async function dropCard(member: string, to: Zone) {
		const from = zoneOf(member);
		if (from === to) return;
		const who = name(member);
		if (to === "leads") {
			if (member === MAC) return moveLead(MAC);
			if (from === "shelf")
				return refuse(`Drag ${who} into Workers first to link it, then into Leads.`);
			return fallBackTo(member);
		}
		if (from === "leads") {
			if (member === leadOn)
				return refuse(`${who} runs the Lead. Drag LEAD onto another machine to move it.`);
			if (to === "workers") return removeFallback();
			return refuse(
				`${who} is the Lead's fallback. Drag it to Workers first to remove the fallback.`,
			);
		}
		return setLinked(member, to === "workers");
	}

	// ---------- dragging: a tile between the groups, a wire to a browser, the Lead badge ----------
	const onPointerDown = (e: ReactPointerEvent, kind: Drag["kind"], member: string) => {
		if (e.button !== 0 || working) return;
		e.stopPropagation();
		const card = (e.currentTarget as HTMLElement).closest(".mmap-card") as HTMLElement | null;
		const b = card?.getBoundingClientRect();
		pending.current = {
			kind,
			member,
			x0: e.clientX,
			y0: e.clientY,
			dx: b ? e.clientX - b.left : 0,
			dy: b ? e.clientY - b.top : 0,
			w: b?.width ?? 0,
		};
	};
	// Listeners and the size observer are added once and call the latest handlers, so a
	// drag (a render per pointer move) never re-subscribes them.
	const onMove = useRef<(e: PointerEvent) => void>(() => {});
	const onUp = useRef<(e: PointerEvent) => void>(() => {});
	const draw = useRef<() => void>(() => {});
	onMove.current = (e: PointerEvent) => {
		const p = pending.current;
		if (!p) return;
		if (!drag && Math.hypot(e.clientX - p.x0, e.clientY - p.y0) < 5) return;
		e.preventDefault();
		setDrag(
			p.kind === "card"
				? {
						kind: "card",
						member: p.member,
						x: e.clientX,
						y: e.clientY,
						dx: p.dx,
						dy: p.dy,
						w: p.w,
					}
				: p.kind === "lead"
					? { kind: "lead", x: e.clientX, y: e.clientY }
					: { kind: "wire", worker: p.member, x: e.clientX, y: e.clientY },
		);
	};
	onUp.current = (e: PointerEvent) => {
		const p = pending.current;
		pending.current = null;
		if (!p) return;
		const was = drag;
		setDrag(null);
		if (!was) {
			// A click: a box's card opens its page.
			if (p.kind === "card" && p.member !== MAC) onOpenBox(p.member);
			return;
		}
		const el = document.elementFromPoint(e.clientX, e.clientY);
		if (was.kind === "card") {
			const zone = el?.closest<HTMLElement>("[data-zone]")?.dataset.zone;
			if (zone) void dropCard(was.member, zone as Zone);
		} else if (was.kind === "lead") {
			const target = el?.closest<HTMLElement>("[data-member]")?.dataset.member;
			if (target) moveLead(target);
		} else {
			const offer = el?.closest<HTMLElement>("[data-offer]");
			if (offer) {
				const host = offer.dataset.host === MAC ? null : (offer.dataset.host ?? null);
				void borrowBrowser(was.worker, host, offer.dataset.access as BrowserAccess);
			} else if (browserOf(was.worker)) backToOwn(was.worker);
		}
	};
	useEffect(() => {
		const move = (e: PointerEvent) => onMove.current(e);
		const up = (e: PointerEvent) => onUp.current(e);
		const cancel = (e: KeyboardEvent) => {
			if (e.key === "Escape" && pending.current) {
				pending.current = null;
				setDrag(null);
			}
		};
		window.addEventListener("pointermove", move);
		window.addEventListener("pointerup", up);
		window.addEventListener("keydown", cancel);
		return () => {
			window.removeEventListener("pointermove", move);
			window.removeEventListener("pointerup", up);
			window.removeEventListener("keydown", cancel);
		};
	}, []);

	// ---------- the wires, measured from the dots ----------
	draw.current = () => {
		const map = mapRef.current;
		if (!map) return;
		const r = map.getBoundingClientRect();
		const narrow = r.width < STACK_BELOW;
		setStacked(narrow);
		const at = (el: Element) => {
			const b = el.getBoundingClientRect();
			return { x: b.left + b.width / 2 - r.left, y: b.top + b.height / 2 - r.top };
		};
		const curve = (a: { x: number; y: number }, b: { x: number; y: number }) => {
			const dx = Math.max(34, (b.x - a.x) / 2);
			return `M${a.x + 8},${a.y} C${a.x + 8 + dx},${a.y} ${b.x - 10 - dx},${b.y} ${b.x - 10},${b.y}`;
		};
		const next: { id: string; d: string }[] = [];
		// Stacked, no wire is drawn.
		for (const port of narrow ? [] : map.querySelectorAll<HTMLElement>("[data-port]")) {
			const worker = port.dataset.port ?? "";
			if (drag?.kind === "wire" && drag.worker === worker) continue;
			const u = browserOf(worker);
			if (!u) continue;
			const into = map.querySelector(
				`[data-offer][data-host="${CSS.escape(u.host ?? MAC)}"][data-access="${u.access}"] .mmap-in`,
			);
			if (into) next.push({ id: worker, d: curve(at(port), at(into)) });
		}
		if (!narrow && drag?.kind === "wire") {
			const port = map.querySelector(`[data-port="${CSS.escape(drag.worker)}"]`);
			if (port)
				next.push({
					id: "\0drag",
					d: curve(at(port), { x: drag.x - r.left, y: drag.y - r.top }),
				});
		}
		// This runs after every render: only a real change may set state, or it never ends.
		setWires((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
	};
	// Every render can move a tile, so the wires are measured again after each one.
	useLayoutEffect(() => draw.current());
	const ready = !!cross && !!mac;
	useEffect(() => {
		const map = mapRef.current;
		if (!ready || !map) return;
		const ro = new ResizeObserver(() => draw.current());
		ro.observe(map);
		return () => ro.disconnect();
	}, [ready]);

	if (!cross || !mac) return <div className="gh-access-muted">Loading the map…</div>;

	// ---------- render ----------
	const members = [MAC, ...rows.map((r) => r.alias)];
	const workers = members.filter((m) => zoneOf(m) === "workers");
	const outside = members.filter((m) => zoneOf(m) === "shelf");
	const leadLinked = isIn(leadOn);

	/** The machine icon's colour: connected, connecting (or waking), not connected, asleep. */
	const tone = (alias: string): Tone => {
		const row = rowOf(alias);
		if (actions.busy[alias] || row?.updating) return "busy";
		return row?.state === "connected" ? "on" : row?.state === "asleep" ? "asleep" : "off";
	};

	const links = linkProblems({
		boxes: cross.boxes,
		linked: boxIn,
		up: (alias) => rowOf(alias)?.state === "connected",
		title: name,
	});
	const problemsOf = (alias: string): MapProblem[] => {
		const out: MapProblem[] = [];
		const c = crossOf(alias);
		if (c?.problem) out.push({ text: c.problem });
		const m = macOf(alias);
		// One "update it" is enough for a box too old for either link.
		if (
			macIn &&
			boxIn(alias) &&
			m?.problem &&
			!(c?.problem?.startsWith("Update") && m.problem.startsWith("Update"))
		)
			out.push({ text: m.problem });
		out.push(...(links.get(alias) ?? []));
		return out;
	};

	/** The "!" on a tile: every problem in full, and where to fix it. */
	const badge = (member: string, all: MapProblem[]) => (
		<Popover>
			<PopoverTrigger asChild>
				{/* Tailwind, not index.css: the trigger's data-slot puts it under the slot
				    layer's button reset, which only utilities come after. */}
				<button
					type="button"
					className="grid size-[17px] flex-none cursor-pointer place-items-center rounded-[4px] bg-destructive/18 font-bold text-[11px] text-destructive hover:bg-destructive/30 focus-visible:outline focus-visible:outline-foreground"
					aria-label={`${name(member)}: what's wrong`}
					onPointerDown={(e) => e.stopPropagation()}
				>
					!
				</button>
			</PopoverTrigger>
			<PopoverContent align="end" className="mmap-pop w-[340px] p-3">
				<div className="mmap-pop-title">{name(member)}</div>
				<ul>
					{all.map((p, i) => (
						<li key={`${i}:${p.text}`}>{p.text}</li>
					))}
				</ul>
				<div className="mmap-pop-actions">
					{all.some((p) => p.tailscale) ? (
						<Button
							size="xs"
							variant="outline"
							onClick={() => void window.ateamHost.openConsole(TAILSCALE_MACHINES)}
						>
							Open Tailscale's machines
						</Button>
					) : null}
					{member === MAC ? null : (
						<Button size="xs" variant="outline" onClick={() => onOpenBox(member)}>
							Open its page
						</Button>
					)}
				</div>
			</PopoverContent>
		</Popover>
	);

	const menuFor = (member: string) => {
		const isMac = member === MAC;
		const zone = zoneOf(member);
		const u = isMac ? null : browserOf(member);
		return (
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<button
						type="button"
						className="mmap-more"
						aria-label={`${name(member)} actions`}
						onPointerDown={(e) => e.stopPropagation()}
					>
						<Ellipsis size={14} strokeWidth={1.75} />
					</button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end">
					{zone === "shelf" ? (
						<DropdownMenuItem onSelect={() => void dropCard(member, "workers")}>
							Link it
						</DropdownMenuItem>
					) : null}
					{zone === "workers" ? (
						<>
							{!isMac && canFallBackTo(member) ? (
								<DropdownMenuItem onSelect={() => void fallBackTo(member)}>
									Make it the Lead's fallback
								</DropdownMenuItem>
							) : null}
							<DropdownMenuItem onSelect={() => moveLead(member)}>
								Run the Lead here
							</DropdownMenuItem>
							<DropdownMenuItem onSelect={() => void dropCard(member, "shelf")}>
								Unlink it
							</DropdownMenuItem>
						</>
					) : null}
					{member === fallbackOn ? (
						<DropdownMenuItem onSelect={() => void removeFallback()}>
							Remove as the Lead's fallback
						</DropdownMenuItem>
					) : null}
					{member === leadOn && !isIn(member) ? (
						<DropdownMenuItem onSelect={() => void setLinked(member, true)}>
							Link it
						</DropdownMenuItem>
					) : null}
					{!isMac && isIn(member) ? (
						<>
							<DropdownMenuSeparator />
							{u ? (
								<DropdownMenuItem onSelect={() => backToOwn(member)}>
									Use its own Chrome
								</DropdownMenuItem>
							) : null}
							{choicesFor(member)
								.filter((c) => !(u && c.host === u.host && c.access === u.access))
								.map((c) => (
									<DropdownMenuItem
										key={`${c.host}:${c.access}`}
										onSelect={() => void borrowBrowser(member, c.host, c.access)}
									>
										Use {browserName(c)}
									</DropdownMenuItem>
								))}
						</>
					) : null}
					{!isMac ? (
						<>
							<DropdownMenuSeparator />
							<DropdownMenuItem onSelect={() => onOpenBox(member)}>Open its page</DropdownMenuItem>
						</>
					) : null}
				</DropdownMenuContent>
			</DropdownMenu>
		);
	};

	// A square tile, as Dawnguard draws a node: its icon (coloured by state) and badges on
	// top, its name and one line below. The rest is in the tooltip and on the box's page.
	const tile = (member: string) => {
		const isMac = member === MAC;
		const row = isMac ? null : rowOf(member);
		const linked = isIn(member);
		const asleep = row?.state === "asleep";
		const problems = isMac ? [] : problemsOf(member);
		const failed = !isMac && !actions.busy[member] && !!row?.failure;
		const u = isMac ? null : browserOf(member);
		const lends = rows
			.filter((r) => browserOf(r.alias)?.host === (isMac ? null : member))
			.map((r) => r.title);
		const t: Tone = isMac ? "on" : tone(member);
		const Icon = isMac ? Laptop : Server;
		// A box the Lead pair names that this Mac no longer lists (forgotten, renamed).
		const state = isMac
			? mac.name
			: (actions.busy[member] ?? (row ? statusLine(row, Date.now()) : "Not in this Mac's list"));
		const more = [
			member === leadOn && !linked ? "Not linked: the Lead sees only this machine" : "",
			member === fallbackOn && actions.role?.active === "fallback" ? "Has the Lead now" : "",
			asleep && linked ? "Rejoins when it wakes" : "",
			!isMac && linked && stacked ? `Browser: ${u ? browserName(u) : "its own"}` : "",
			lends.length ? `Lends ${isMac ? "Chrome " : ""}to ${lends.join(", ")}` : "",
			row && !row.updating ? engineLabel(row) : "",
		].filter(Boolean);
		const dragging = drag?.kind === "card" && drag.member === member;
		return (
			<div
				key={member}
				className={`mmap-card${asleep ? " asleep" : ""}${dragging ? " lifted" : ""}`}
				data-member={member}
				title={[name(member), row?.detail ?? "", state, ...problems.map((p) => p.text), ...more]
					.filter(Boolean)
					.join("\n")}
				onPointerDown={(e) => onPointerDown(e, "card", member)}
			>
				<div className="mmap-r1">
					<Icon
						size={18}
						strokeWidth={1.6}
						className={`mmap-state ${t}`}
						aria-label={TONE_LABEL[t]}
					/>
					<span className="mmap-grow" />
					{member === leadOn ? (
						<span
							className="mmap-lead"
							title="Drag onto another machine to move the Lead"
							onPointerDown={(e) => onPointerDown(e, "lead", member)}
						>
							LEAD
						</span>
					) : null}
					{member === fallbackOn ? (
						<span
							className="mmap-fallback"
							title="Takes the Lead's messages while its machine sleeps"
						>
							FALLBACK
						</span>
					) : null}
					{needsYou.has(member) ? (
						<span className="box-card-dot" role="img" aria-label="needs you" />
					) : null}
					{problems.length || failed
						? badge(member, failed ? [{ text: state }, ...problems] : problems)
						: null}
					{menuFor(member)}
				</div>
				<div className="mmap-foot">
					<div className="mmap-name">{name(member)}</div>
					<div className={`mmap-meta${failed ? " mmap-failed" : ""}`}>{state}</div>
					{problems.length ? (
						<div className="mmap-problem">{problems[0]?.short ?? problems[0]?.text}</div>
					) : more.length ? (
						<div className="mmap-meta faint">{more[0]}</div>
					) : null}
				</div>
				{!isMac && linked && !!crossOf(member) && !stacked ? (
					<span
						className={`mmap-port${u ? " on" : ""}`}
						data-port={member}
						title="Drag onto a shared browser"
						onPointerDown={(e) => onPointerDown(e, "wire", member)}
					/>
				) : null}
			</div>
		);
	};

	const over = (zone: Zone) => drag?.kind === "card" && zoneOf(drag.member) !== zone;
	const group = (zone: Zone, label: string, caption: string, body: ReactNode) => (
		<div className={`mmap-zone ${zone}${over(zone) ? " over" : ""}`} data-zone={zone}>
			<div className="mmap-tag">
				<b>{label}</b>
				<span>{caption}</span>
			</div>
			{body}
		</div>
	);

	return (
		<section className="mmap-wrap" aria-label="Which machines reach each other">
			{working ? <div className="gh-access-muted">{working}</div> : null}
			{note ? (
				<output className={note.error ? "gh-access-problem" : "mmap-refuse"}>{note.text}</output>
			) : null}
			<div className="mmap-workspace">
				<div className="mmap-tag">
					<b>Workspace</b>
					<span>your machines and the browsers they share</span>
				</div>
				<div className={`mmap${stacked ? " stacked" : ""}`} ref={mapRef}>
					<svg className="mmap-wires" aria-hidden="true">
						<defs>
							<marker
								id="mmap-arrow"
								viewBox="0 0 8 8"
								refX="7"
								refY="4"
								markerWidth="7"
								markerHeight="7"
								orient="auto"
							>
								<path d="M0,0 L8,4 L0,8 z" className="mmap-arrow" />
							</marker>
						</defs>
						{wires.map((w) => (
							<path
								key={w.id}
								d={w.d}
								className={`mmap-wire${w.id === "\0drag" ? " temp" : ""}`}
								markerEnd={w.id === "\0drag" ? undefined : "url(#mmap-arrow)"}
							/>
						))}
					</svg>
					<div className="mmap-boxes">
						<div className="mmap-tag">
							<b>Boxes</b>
							<span>every machine this Mac knows</span>
						</div>
						{group(
							"leads",
							"Leads",
							"the Lead and its fallback",
							<div className="mmap-tiles">
								{leads.map(tile)}
								{fallbackOn ? null : (
									<div className="mmap-slot">Drop a box here to make it the Lead's fallback</div>
								)}
							</div>,
						)}
						<div className={`mmap-flow${leadLinked ? "" : " off"}`}>
							{leadLinked ? (
								<span>see and message</span>
							) : (
								<span>
									{name(leadOn)} isn't linked yet
									<Button
										size="xs"
										variant="outline"
										disabled={!!working}
										onClick={() => void setLinked(leadOn, true)}
									>
										Link it
									</Button>
								</span>
							)}
						</div>
						{group(
							"workers",
							"Workers",
							"linked · run tasks, reach each other and the Leads",
							<>
								{meshMissing ? (
									<div className="mmap-refuse">
										These boxes reach this Mac but not each other.{" "}
										<Button
											size="xs"
											variant="outline"
											disabled={!!working}
											onClick={() => {
												const first = rows.find((r) => boxIn(r.alias));
												if (first) void run("Linking your boxes…", () => apply(first.alias, true));
											}}
										>
											Let them reach each other
										</Button>
									</div>
								) : null}
								<div className="mmap-tiles">
									{workers.length ? (
										workers.map(tile)
									) : (
										<div className="mmap-empty">Drag a machine here to link it</div>
									)}
								</div>
							</>,
						)}
						{group(
							"shelf",
							"Not linked",
							"drag a tile into Workers to link it",
							<div className="mmap-tiles">
								{outside.length ? (
									outside.map(tile)
								) : (
									<div className="mmap-empty">Every machine is linked</div>
								)}
							</div>,
						)}
					</div>
					<div className="mmap-gutter" />
					<div className="mmap-browsers">
						<div className="mmap-tag">
							<b>Shared browsers</b>
							<span>no wire: its own Chrome</span>
						</div>
						{hosts.length ? (
							hosts.map((h) => (
								<div className="mmap-host" key={h.id}>
									<div className="mmap-hhead">
										{h.host === null ? (
											<Laptop size={14} strokeWidth={1.75} className="mmap-icon" />
										) : (
											<Server size={13} strokeWidth={1.75} className="mmap-icon" />
										)}
										<span className="mmap-name">{name(h.host)}</span>
									</div>
									{h.offers.map((access) => {
										const users = usersOf(h.host, access);
										const hot = drag?.kind === "wire";
										return (
											<div
												key={access}
												className={`mmap-offer${users.length ? " used" : ""}${hot ? " hot" : ""}`}
												data-offer
												data-host={h.host ?? MAC}
												data-access={access}
											>
												<span className="mmap-in" />
												{access === "computer" ? (
													<Monitor size={14} strokeWidth={1.75} className="mmap-icon" />
												) : (
													<Globe size={14} strokeWidth={1.75} className="mmap-icon" />
												)}
												<span className="mmap-offer-text">
													<span>{ACCESS[access]}</span>
													<small>
														{users.length
															? `used by ${users.join(", ")}`
															: h.host === null
																? "signed-in accounts · asks each session"
																: access === "computer"
																	? "agents can drive its screen · stays awake"
																	: "signed-in accounts · stays awake while sharing"}
													</small>
												</span>
											</div>
										);
									})}
								</div>
							))
						) : (
							<div className="mmap-empty">
								No linked machine shares its browser yet. Link this Mac to offer its Chrome.
							</div>
						)}
					</div>
				</div>
			</div>
			{cross.pending > 0 ? (
				<div className="gh-access-muted">
					Waiting for {cross.waiting.join(", ")} to finish removing{" "}
					{cross.pending === 1 ? "1 board link" : `${cross.pending} board links`}.
				</div>
			) : null}
			<div className="mmap-legend">
				<span>
					<span className="mmap-lead static">LEAD</span>
					runs the Lead ·<span className="mmap-fallback static">FALLBACK</span>
					takes over while it sleeps
				</span>
				<span>
					<i className="mmap-lg-wire" />
					uses that browser · no wire: its own
				</span>
				<span className="mmap-lg-tones">
					<Server size={13} strokeWidth={1.75} className="mmap-state on" />
					<Server size={13} strokeWidth={1.75} className="mmap-state busy" />
					<Server size={13} strokeWidth={1.75} className="mmap-state off" />
					<Server size={13} strokeWidth={1.75} className="mmap-state asleep" />
					connected, connecting, not connected, asleep
				</span>
			</div>
			{!cross.on && cross.boxes.some((b) => b.links.length > 0) ? (
				<div className="mmap-refuse">
					Links from before are still on your boxes.
					<Button
						size="xs"
						variant="outline"
						disabled={!!working}
						onClick={() =>
							void run("Taking links down…", async () => {
								setCross(await window.ateamHost.crossBoxSet(false));
							})
						}
					>
						Remove remaining links
					</Button>
				</div>
			) : null}
			{cross.pendingBrowserHosts?.length ? (
				<div className="gh-access-problem">
					Browser access can remain active on {cross.pendingBrowserHosts.join(", ")} until this Mac
					reconnects and confirms revocation.
				</div>
			) : null}
			{drag?.kind === "card" ? (
				<div
					className="mmap-card ghost"
					style={{ left: drag.x - drag.dx, top: drag.y - drag.dy, width: drag.w }}
				>
					<div className="mmap-foot">
						<div className="mmap-name">{name(drag.member)}</div>
					</div>
				</div>
			) : drag?.kind === "lead" ? (
				<span className="mmap-lead ghost" style={{ left: drag.x - 20, top: drag.y - 10 }}>
					LEAD
				</span>
			) : null}
		</section>
	);
}
