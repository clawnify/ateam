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

export function BrowserSessionChoice({
	route,
	preferred,
	onSelect,
}: {
	route: NonNullable<SessionDTO["browserRoute"]>;
	preferred: string;
	onSelect: (target: "own" | "preferred") => Promise<void>;
}) {
	const [checking, setChecking] = useState(false);
	const select = async (target: "own" | "preferred") => {
		setChecking(true);
		try {
			await onSelect(target);
		} finally {
			setChecking(false);
		}
	};
	const status = {
		unavailable: "Browser unavailable. Wait and retry in a bit.",
		own: "Using this box’s Chrome",
		"own-unavailable": "This box’s Chrome is unavailable. Check Chrome and TaskWindow on the box.",
		setup: "Check browser sharing and TaskWindow pairing on the preferred host.",
		preferred: "Preferred browser is ready.",
	};
	return (
		<section className="browser-session-choice" aria-label="Browser for this session">
			<output>{checking ? "Checking browser…" : status[route]}</output>
			{route !== "preferred" && (
				<button type="button" disabled={checking} onClick={() => void select("preferred")}>
					Retry {preferred}
				</button>
			)}
			{(route === "unavailable" || route === "setup") && (
				<button type="button" disabled={checking} onClick={() => void select("own")}>
					Use own browser
				</button>
			)}
		</section>
	);
}
