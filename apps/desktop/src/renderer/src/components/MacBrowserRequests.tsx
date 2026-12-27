import type { SessionDTO } from "@ateam/protocol";
import { CircleHelp } from "lucide-react";
import { useEffect, useState } from "react";
import type { MacBrowserSession } from "../../../shared/host";

export function useMacBrowserSessions() {
	const [sessions, setSessions] = useState<MacBrowserSession[]>([]);
	const [error, setError] = useState("");
	useEffect(() => {
		let sequence = 0;
		const load = async () => {
			const current = ++sequence;
			try {
				const rows = await window.ateamHost.macBrowserSessions();
				if (current === sequence) {
					setSessions(rows);
					setError("");
				}
			} catch (e) {
				if (current === sequence) {
					setSessions([]);
					setError(String(e));
				}
			}
		};
		const off = window.ateamHost.onMacBrowserSessions(() => void load());
		void load();
		return () => {
			sequence++;
			off();
		};
	}, []);
	return { sessions, error };
}

export function MacBrowserRequests({
	sessions,
	loadError,
	onAllowed,
}: {
	sessions: MacBrowserSession[];
	loadError: string;
	onAllowed: (terminalId: string) => void;
}) {
	const [error, setError] = useState("");
	const decide = async (session: MacBrowserSession, allow: boolean) => {
		setError("");
		try {
			await window.ateamHost.macBrowserDecide(session.id, allow);
			if (allow) onAllowed(session.terminalId);
		} catch (e) {
			setError(String(e));
		}
	};
	return (
		<>
			{sessions.map((s) => (
				<div className="panel-question" key={s.id}>
					<section className="question" aria-label="Mac Chrome access">
						<div className="question-head">
							<CircleHelp size={13} className="question-icon" />
							<span className="question-who">Chrome on this Mac</span>
							<span className="question-kind">permission</span>
						</div>
						<div className="md question-text">
							<p>
								{s.task} on {s.box} asks to use accounts signed in to Chrome in its own tabs.
							</p>
							<p>
								Session {s.terminalId.slice(0, 8)} · Request expires at{" "}
								{new Date(s.expiresAt).toLocaleTimeString()}
							</p>
						</div>
						<div className="question-options">
							<button type="button" className="primary" onClick={() => void decide(s, true)}>
								Allow for this task session
							</button>
							<button type="button" onClick={() => void decide(s, false)}>
								Decline
							</button>
						</div>
					</section>
				</div>
			))}
			{(loadError || error) && (
				<p className="question-error" role="alert">
					{loadError || error}
				</p>
			)}
		</>
	);
}

type BrowserTarget = "own" | "preferred";

/** What a session's browser problem says, by the tab that fixes it. */
function browserProblem(route: SessionDTO["browserRoute"], lead: string, mac: boolean) {
	if (route === "unavailable")
		return mac
			? "Mac Chrome is unavailable: the Mac may be locked or asleep. Click Mac to retry."
			: `The browser on ${lead} is unavailable. Click ${lead} to retry.`;
	if (route === "setup")
		return mac
			? "Check Mac Chrome sharing and TaskWindow pairing on the Mac."
			: `Check browser sharing and TaskWindow pairing on ${lead}.`;
	if (route === "own-unavailable")
		return "This box’s Chrome is unavailable. Check Chrome and TaskWindow on the box, then click Own to retry.";
	return "";
}

/**
 * The browser a box task session drives, as two tabs: Own (the box's Chrome) and
 * the task's preferred browser (Chrome on the Mac, or the one a box shares). Clicking
 * the other tab switches once that browser answers; clicking the selected one while
 * it is unavailable retries it. A live grant on this Mac's Chrome shows its end time
 * and Stop beside the tabs.
 */
export function BrowserTabs({
	route,
	fallback,
	lead,
	mac,
	grant,
	onSelect,
	onStop,
}: {
	route: SessionDTO["browserRoute"];
	/** On Own because the preferred browser was unavailable, not by choice. */
	fallback?: boolean;
	/** The preferred browser's tab: "Mac", or the box that shares its Chrome. */
	lead: string;
	mac: boolean;
	grant?: Pick<MacBrowserSession, "expiresAt">;
	onSelect: (target: BrowserTarget) => Promise<void>;
	onStop: () => void;
}) {
	const [checking, setChecking] = useState<BrowserTarget | null>(null);
	const [error, setError] = useState("");
	// Known only once Own was tried: nothing tells a client whether a box has Chrome.
	const [noOwnBrowser, setNoOwnBrowser] = useState(false);
	const own = route === "own" || route === "own-unavailable";
	// A failed switch's reason holds until the session's browser changes.
	// biome-ignore lint/correctness/useExhaustiveDependencies: route and fallback are the trigger
	useEffect(() => setError(""), [route, fallback]);
	const select = async (target: BrowserTarget) => {
		setChecking(target);
		setError("");
		try {
			await onSelect(target);
		} catch (e) {
			// As App's run(): Electron wraps a main-process error in "Error invoking
			// remote method '<channel>': Error: …", which means nothing to the user.
			const message = (e instanceof Error ? e.message : String(e)).replace(
				/^Error invoking remote method '[^']+': (Error: )?/,
				"",
			);
			if (target === "own" && /install the browser/i.test(message)) {
				setNoOwnBrowser(true);
				setError("No browser on this box.");
			} else setError(message);
		} finally {
			setChecking(null);
		}
	};
	const ownDown = route === "own-unavailable";
	const leadDown = route === "unavailable" || route === "setup" || !!fallback;
	const problem = browserProblem(route, lead, mac);
	const status = checking
		? `Checking ${checking === "own" ? "this box’s Chrome" : mac ? "Mac Chrome" : `the browser on ${lead}`}…`
		: error || problem;
	return (
		<div className="browser-choice">
			<div className="browser-tabs">
				<div role="tablist" aria-label="Browser for this session" className="browser-tabs-track">
					<button
						type="button"
						role="tab"
						className="browser-tab"
						aria-selected={own}
						aria-label={ownDown ? "Own, unavailable" : undefined}
						disabled={!!checking || noOwnBrowser}
						title={noOwnBrowser ? "No browser on this box" : "This box’s own Chrome"}
						onClick={() => {
							if (!own || ownDown) void select("own");
						}}
					>
						Own
						{ownDown && <span className="browser-tab-warn" aria-hidden="true" />}
					</button>
					<button
						type="button"
						role="tab"
						className="browser-tab"
						aria-selected={!own}
						aria-label={leadDown ? `${lead}, unavailable` : undefined}
						disabled={!!checking}
						title={
							fallback
								? `${mac ? "Mac Chrome" : `The browser on ${lead}`} was unavailable, so this session uses the box’s own. It goes back when the agent next opens a tab and ${lead} answers. Click to switch now.`
								: mac
									? "Chrome on the Mac, with its signed-in accounts"
									: `The Chrome ${lead} shares`
						}
						onClick={() => {
							if (own || leadDown) void select("preferred");
						}}
					>
						{lead}
						{grant && !own && (
							<span className="browser-tab-time">
								{new Date(grant.expiresAt).toLocaleTimeString([], {
									hour: "2-digit",
									minute: "2-digit",
								})}
							</span>
						)}
						{leadDown && <span className="browser-tab-warn" aria-hidden="true" />}
					</button>
				</div>
				{grant && (
					<button
						type="button"
						className="browser-tab-stop"
						aria-label="Stop Mac Chrome access for this session"
						title="Stop Mac Chrome access for this session"
						onClick={onStop}
					>
						Stop
					</button>
				)}
			</div>
			{status && (
				<output className={`browser-status${error || problem ? " problem" : ""}`}>{status}</output>
			)}
		</div>
	);
}
