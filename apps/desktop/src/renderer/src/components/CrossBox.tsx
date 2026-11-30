import type { BoxLinkDTO, BrowserAccess } from "@ateam/protocol";
import { useCallback, useEffect, useState } from "react";
import type { CrossBoxStatusDTO, MacLinkStatusDTO } from "../../../shared/host";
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
	canEnable,
	mac,
	setMac,
}: {
	mac: MacLinkStatusDTO | null;
	setMac: (value: MacLinkStatusDTO) => void;
	canEnable: boolean;
	confirm: (title: string, body: string) => Promise<boolean>;
}) {
	const [status, setStatus] = useState<CrossBoxStatusDTO | null>(null);
	const [busy, setBusy] = useState<"linking" | "removing" | "sharing" | null>(null);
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
		return window.ateamHost.onConnectionsChanged(() => void load());
	}, [load]);

	const hasLinks = status?.boxes.some((b) => b.links.length > 0);
	useEffect(() => {
		if (!status?.on && !hasLinks && !status?.pending && !pending) return;
		const timer = setInterval(() => void load(), REFRESH_MS);
		return () => clearInterval(timer);
	}, [load, status?.on, status?.pending, hasLinks, pending]);

	const turn = async (on: boolean) => {
		if (on) {
			const ok = await confirm(
				"Let your boxes reach each other?",
				"Each box this Mac holds gets a link to the others, paired on each one like a device. An agent on any of them can then list the tasks on the others and message them, and a Lead that runs on a box sees them all. Browser and desktop access require a separate grant. Turn this off to take the links down.",
			);
			if (!ok) return;
		}
		setBusy(on ? "linking" : "removing");
		setError(null);
		try {
			setStatus(await window.ateamHost.crossBoxSet(on));
		} catch (e) {
			setError(errorText(e));
		} finally {
			setBusy(null);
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
		setBusy("sharing");
		setError(null);
		try {
			setStatus(await window.ateamHost.sharedBrowserSet(worker, owner, access));
		} catch (e) {
			setError(errorText(e));
		} finally {
			setBusy(null);
		}
	};

	const showLinks = canEnable || status?.on || hasLinks || status?.pending || pending;
	const macHosts = new Map(
		mac?.boxes
			.filter((b) => typeof b.browserSelected === "boolean")
			.map((b) => [b.alias, b.browserSelected]),
	);
	const showBrowser = status && (status.on || macHosts.size > 0);
	const selectMac = async (worker: string, on: boolean) => {
		setBusy("sharing");
		setError(null);
		try {
			setMac(await window.ateamHost.macBrowserSelect(worker, on));
		} catch (e) {
			setError(errorText(e));
		} finally {
			setBusy(null);
		}
	};
	const browserPicker = showBrowser && (
		<>
			<div className={showLinks ? "box-card-label" : "box-card-title"}>Shared browser</div>
			<div className="gh-access-muted">
				Choose where new tasks use Chrome.
				{macHosts.size > 0 && " This Mac asks before each session can use its signed-in accounts."}
				{status.on &&
					" A box hosting Chrome stays awake while sharing. Computer access also lets agents control its desktop."}
			</div>
			{status.boxes
				.filter((box) => box.sharedBrowser || macHosts.has(box.alias))
				.map((box) => {
					const selected = box.links.find((link) => link.browserAccess);
					const hosts = selected
						? [selected]
						: box.links.filter(
								(link) =>
									link.device &&
									status.boxes.some((host) => host.alias === link.name && host.sharedBrowser),
							);
					const macSelected = macHosts.get(box.alias) === true;
					const canPickMac = macHosts.has(box.alias) && !selected;
					if (!hosts.length && !canPickMac) return null;
					const choices = (status.on && !macSelected ? hosts : []).flatMap((host) =>
						(["browser", "computer"] as const).map((access) => ({
							host,
							access,
							value: `${access}:${host.url}`,
						})),
					);
					return (
						<div className="box-lead-row box-browser-row" key={box.alias}>
							<label htmlFor={`browser-${box.alias}`}>Browser for {box.alias}</label>
							<select
								id={`browser-${box.alias}`}
								disabled={!!busy}
								value={
									macSelected ? "mac" : selected ? `${selected.browserAccess}:${selected.url}` : ""
								}
								onChange={(e) => {
									const choice = choices.find((c) => c.value === e.target.value);
									if (e.target.value === "mac" || macSelected)
										void selectMac(box.alias, !macSelected);
									else if (choice) void share(box.alias, choice.host.name, choice.access);
									else if (selected) void share(box.alias, selected.name, null);
								}}
							>
								<option value="">Use own browser</option>
								{canPickMac && <option value="mac">This Mac</option>}
								{choices.map(({ host, access, value }) => (
									<option key={value} value={value}>
										{host.name} · {access === "browser" ? "Browser" : "Browser and computer"}
									</option>
								))}
							</select>
						</div>
					);
				})}
		</>
	);
	if (!showLinks) {
		return browserPicker ? (
			<section className="box-card" aria-label="Shared browser">
				{browserPicker}
				{error && <div className="gh-access-problem">{error}</div>}
			</section>
		) : null;
	}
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
							{busy === "removing"
								? "Taking links down…"
								: busy === "sharing"
									? "Updating browser access…"
									: "Linking…"}
						</span>
					) : status ? (
						<>
							{!status.on && hasLinks ? (
								<Button size="xs" variant="outline" onClick={() => void turn(false)}>
									Remove remaining links
								</Button>
							) : null}
							<Button
								size="xs"
								variant="outline"
								disabled={!canEnable && !status.on}
								onClick={() => void turn(!status.on)}
							>
								{status.on ? "Turn off" : "Turn on"}
							</Button>
						</>
					) : null}
				</div>
			</div>
			{status && status.pending > 0 ? (
				<div className="gh-access-muted">
					Waiting for {status.waiting.join(", ")} to finish removing{" "}
					{status.pending === 1 ? "1 board link" : `${status.pending} board links`}.
				</div>
			) : null}
			{error ? <div className="gh-access-problem">{error}</div> : null}
			{pending && (
				<div className="gh-access-problem">
					Browser access can remain active on {pending} until this Mac reconnects and confirms
					revocation.
				</div>
			)}
			{status && (status.on || hasLinks || showBrowser) ? (
				<div className="box-card-section">
					{(status.on || hasLinks) && (
						<>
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
						</>
					)}
					{browserPicker}
				</div>
			) : null}
		</section>
	);
}
