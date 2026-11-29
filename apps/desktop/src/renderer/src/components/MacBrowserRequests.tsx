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
}: {
	sessions: MacBrowserSession[];
	loadError: string;
}) {
	const [error, setError] = useState("");
	const decide = async (id: string, allow: boolean) => {
		setError("");
		try {
			await window.ateamHost.macBrowserDecide(id, allow);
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
								{s.task} on {s.box} {s.state === "pending" ? "asks to use" : "can use"} accounts
								signed in to Chrome in its own tabs.
							</p>
							<p>
								Session {s.terminalId.slice(0, 8)} ·{" "}
								{s.state === "allowed" ? "Access ends" : "Request expires"} at{" "}
								{new Date(s.expiresAt).toLocaleTimeString()}
							</p>
						</div>
						<div className="question-options">
							{s.state === "pending" && (
								<button type="button" className="primary" onClick={() => void decide(s.id, true)}>
									Allow for this task session
								</button>
							)}
							<button type="button" onClick={() => void decide(s.id, false)}>
								{s.state === "pending" ? "Decline" : "Stop"}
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
