import type { BoxLinkDTO, BrowserAccess } from "@ateam/protocol";
import { useCallback, useEffect, useState } from "react";
import type { CrossBoxStatusDTO } from "../../../shared/host";
import { Button } from "./ui/button";

// Settings → Boxes: whether the boxes reach each other (cross-box, main/cross-box.ts).
// Turned on, each box gets a link to the others, paired on each one like a device,
// that reads the board and sends messages: its agents list and message the tasks
// there, and a Lead on a box sees them all. Below, each box's links as they are.

const IPC_PREFIX = /^Error invoking remote method '[^']+': (Error: )?/;
const errorText = (e: unknown) =>
	(e instanceof Error ? e.message : String(e)).replace(IPC_PREFIX, "");

/** How often the links are read again while they are on: they connect on their own. */
const REFRESH_MS = 5_000;

function linkLine(l: BoxLinkDTO): string {
	switch (l.state) {
		case "connected":
			return l.name;
		case "connecting":
			return `${l.name} (connecting)`;
		case "refused":
			return `${l.name} (refused${l.reason ? `: ${l.reason}` : ""})`;
		default:
			return `${l.name} (can't reach it${l.reason ? `: ${l.reason}` : ""})`;
	}
}

export function CrossBox({
	confirm,
}: {
	confirm: (title: string, body: string) => Promise<boolean>;
}) {
	const [status, setStatus] = useState<CrossBoxStatusDTO | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const pending = status?.pendingBrowserHosts?.join(", ");

	const load = useCallback(async () => {
		try {
			setStatus(await window.ateamHost.crossBoxStatus());
		} catch (e) {
			setError(errorText(e));
		}
	}, []);

	useEffect(() => {
		void load();
		if (!status?.on && !pending) return;
		const timer = setInterval(() => void load(), REFRESH_MS);
		return () => clearInterval(timer);
	}, [load, status?.on, pending]);

	const turn = async (on: boolean) => {
		if (on) {
			const ok = await confirm(
				"Let your boxes reach each other?",
				"Each box this Mac holds gets a link to the others, paired on each one like a device. An agent on any of them can then list the tasks on the others and message them, and a Lead that runs on a box sees them all. Browser and desktop access require a separate grant. Turn this off to take the links down.",
			);
			if (!ok) return;
		}
		setBusy(true);
		setError(null);
		try {
			setStatus(await window.ateamHost.crossBoxSet(on));
		} catch (e) {
			setError(errorText(e));
		} finally {
			setBusy(false);
		}
	};

	const share = async (worker: string, owner: string, access: BrowserAccess | null) => {
		if (
			access &&
			!(await confirm(
				`Share ${owner} with ${worker}?`,
				(access === "computer"
					? `Agents on ${worker} can use the signed-in browser and control the whole desktop on ${owner}. A person can take over the desktop.`
					: `Agents on ${worker} can use the accounts signed in to Chrome on ${owner}. New tasks use this browser.`) +
					` While sharing, ${owner} stays awake and may incur charges around the clock.`,
			))
		)
			return;
		setBusy(true);
		setError(null);
		try {
			setStatus(await window.ateamHost.sharedBrowserSet(worker, owner, access));
		} catch (e) {
			setError(errorText(e));
		} finally {
			setBusy(false);
		}
	};

	return (
		<section className="box-card" aria-label="Boxes reach each other">
			<div className="box-card-head">
				<div className="box-card-text">
					<div className="box-card-title">Boxes reach each other</div>
					<div className="gh-access-muted">
						Agents on one box see and message the tasks on the others, and a Lead on a box sees them
						all. Browser and desktop access can be granted to individual boxes.
					</div>
				</div>
				<div className="box-card-actions">
					{busy ? (
						<span className="gh-access-muted">
							{status?.on ? "Taking links down…" : "Linking…"}
						</span>
					) : status ? (
						<Button size="xs" variant="outline" onClick={() => void turn(!status.on)}>
							{status.on ? "Turn off" : "Turn on"}
						</Button>
					) : null}
				</div>
			</div>
			{error ? <div className="gh-access-problem">{error}</div> : null}
			{pending && (
				<div className="gh-access-problem">
					Browser access can remain active on {pending} until this Mac reconnects and confirms
					revocation.
				</div>
			)}
			{status?.on ? (
				<div className="box-card-section">
					<div className="box-card-label">Links</div>
					<ul className="box-devices">
						{status.boxes.map((b) => (
							<li key={b.alias}>
								<span>{b.alias}</span>
								<span className={b.problem ? "gh-access-problem" : "gh-access-muted"}>
									{b.links.length > 0
										? `reaches ${b.links.map(linkLine).join(", ")}`
										: b.problem
											? ""
											: "no links yet"}
									{b.problem ? `${b.links.length > 0 ? ". " : ""}${b.problem}` : ""}
								</span>
							</li>
						))}
					</ul>
					<div className="box-card-label">Shared browser</div>
					<div className="gh-access-muted">
						Choose which boxes can use the Lead box’s signed-in Chrome for new tasks. The Lead box
						stays awake while sharing. Computer access also lets agents operate its desktop.
					</div>
					{!status.leadBox && (
						<div className="gh-access-muted">Choose a Lead box on its settings page.</div>
					)}
					{status.boxes
						.filter((b) => b.sharedBrowser)
						.map((b) => {
							const route =
								b.links.find((l) => l.browserAccess) ??
								b.links.find((l) => l.device && l.name === status.leadBox);
							if (
								!route ||
								(!route.browserAccess &&
									!status.boxes.some((o) => o.alias === route.name && o.sharedBrowser))
							)
								return null;
							return (
								<div className="box-lead-row" key={b.alias}>
									<label htmlFor={`browser-${b.alias}`}>
										{b.alias} · browser on {route.name}
									</label>
									<select
										id={`browser-${b.alias}`}
										disabled={busy}
										value={route.browserAccess ?? ""}
										onChange={(e) =>
											void share(
												b.alias,
												route.name,
												(e.target.value || null) as BrowserAccess | null,
											)
										}
									>
										<option value="">Use own browser</option>
										<option value="browser">Use shared browser</option>
										<option value="computer">Use shared browser and computer</option>
									</select>
								</div>
							);
						})}
				</div>
			) : null}
		</section>
	);
}
