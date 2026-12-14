// Tasks and loops a task's agent proposed (the propose_task and propose_loop
// board tools; see proposals.ts in the server), or the Lead did (its own tools
// of the same names, in the Lead chat). The dialog itself is the ordinary New
// task or New loop dialog, filled in: App opens it once per proposal while the
// proposing task, or the Lead chat, is on screen. These are the two pieces
// around it: the strip on the task panel, to open a proposal again after
// clicking away or drop it, and the note the dialog opens with, saying who
// proposed it and why. Auto mode is only ever the agent's suggestion here: an
// agent reads untrusted text (web pages, issues, logs), so it never gets to
// switch off another agent's permission prompts. The dialog's toggle starts off.
import type { TaskDTO, TaskProposalDTO, TerminalProposalDTO } from "@ateam/protocol";
import { Play, Plus, Repeat, SquareTerminal, X, Zap } from "lucide-react";
import { useState } from "react";

const KIND = { task: "Proposed task", loop: "Proposed loop" } as const;

/** The board card's line for a task holding proposals: why it is in Needs You. */
export function proposalLabel(task: TaskDTO): string | null {
	const taskProposals = task.proposals ?? [];
	const terminalProposals = task.terminalProposals ?? [];
	const total = taskProposals.length + terminalProposals.length;
	if (!total) return null;
	const more = total > 1 ? ` (+${total - 1} more)` : "";
	const first = taskProposals[0];
	if (first) {
		return `${first.kind === "loop" ? "Proposes a loop" : "Proposes a task"}: ${first.name}${more}`;
	}
	const term = terminalProposals[0];
	if (!term) return null;
	const label =
		term.name ||
		(term.command.split("\n").find((l) => l.trim()) ?? term.command).trim().slice(0, 48);
	return `Proposes a command: ${label}${more}`;
}

/** One row per pending proposal, above the task's terminal. */
export function ProposalStrip({
	proposals,
	onOpen,
	onDismiss,
	label = "Proposed by this task's agent",
}: {
	proposals: TaskProposalDTO[];
	onOpen: (id: string) => void;
	onDismiss: (id: string) => void;
	label?: string;
}) {
	return (
		<section className="proposals" aria-label={label}>
			{proposals.map((p) => (
				<div className="proposal" key={p.id}>
					{p.kind === "loop" ? (
						<Repeat size={13} className="proposal-icon" />
					) : (
						<Plus size={13} className="proposal-icon" />
					)}
					<button
						type="button"
						className="proposal-open"
						title={p.reason ?? `Open the ${p.kind} the agent proposed`}
						onClick={() => onOpen(p.id)}
					>
						<span className="proposal-kind">{KIND[p.kind]}</span>
						<span className="proposal-name">{p.name}</span>
						{p.reason && <span className="proposal-reason">{p.reason}</span>}
					</button>
					<button type="button" className="navbtn" onClick={() => onOpen(p.id)}>
						Open
					</button>
					<button
						type="button"
						className="iconbtn question-dismiss"
						title="Dismiss: don't create it"
						aria-label={`Dismiss ${p.name}`}
						onClick={() => onDismiss(p.id)}
					>
						<X size={13} />
					</button>
				</div>
			))}
		</section>
	);
}

/** The top of a dialog opened from a proposal: whose it is, why, and a way to say no. */
export function ProposalNote({
	from,
	byLead = false,
	proposal,
	waiting = 0,
	onDismiss,
}: {
	/** The proposing task's name, or with `byLead` the project it is for. */
	from: string;
	byLead?: boolean;
	proposal: TaskProposalDTO;
	/** The task's other proposals. They do not open after this one; the note
	 *  says where they wait (proposal-open.ts, shownWhileOpen). */
	waiting?: number;
	onDismiss: () => void;
}) {
	return (
		<div className="proposal-note">
			<div className="proposal-note-head">
				<span>
					{KIND[proposal.kind]}, {byLead ? "from the Lead, in " : "from the agent in "}
					<strong>{from}</strong>
				</span>
				<button
					type="button"
					className="navbtn"
					title="Don't create it. Closing the dialog keeps it for later."
					onClick={onDismiss}
				>
					Dismiss
				</button>
			</div>
			{proposal.reason && <p className="proposal-reason">{proposal.reason}</p>}
			{proposal.yolo && (
				<p className="proposal-auto">
					<Zap size={12} strokeWidth={1.75} />
					Suggests Auto mode. It stays off until you turn it on below.
				</p>
			)}
			{waiting > 0 && (
				<p className="proposal-more">
					{waiting === 1
						? "1 more proposal from this agent waits above the task's terminal."
						: `${waiting} more proposals from this agent wait above the task's terminal.`}
				</p>
			)}
		</div>
	);
}

/** One inline editable card per pending terminal command proposal, above the terminal. */
export function TerminalProposalStrip({
	proposals,
	shellTabs,
	onRun,
	onDismiss,
}: {
	proposals: TerminalProposalDTO[];
	shellTabs: { terminalId: string; label: string }[];
	onRun: (proposalId: string, command: string, terminalId: string | null) => Promise<void> | void;
	onDismiss: (proposalId: string) => void;
}) {
	return (
		<section className="proposals" aria-label="Terminal commands proposed by this task's agent">
			{proposals.map((p) => (
				<TerminalProposalRow
					key={p.id}
					proposal={p}
					shellTabs={shellTabs}
					onRun={onRun}
					onDismiss={onDismiss}
				/>
			))}
		</section>
	);
}

function TerminalProposalRow({
	proposal,
	shellTabs,
	onRun,
	onDismiss,
}: {
	proposal: TerminalProposalDTO;
	shellTabs: { terminalId: string; label: string }[];
	onRun: (proposalId: string, command: string, terminalId: string | null) => Promise<void> | void;
	onDismiss: (proposalId: string) => void;
}) {
	const [command, setCommand] = useState(proposal.command);
	const [forceNewTab, setForceNewTab] = useState(false);
	const [running, setRunning] = useState(false);

	const liveTarget = proposal.terminalId
		? shellTabs.find((t) => t.terminalId === proposal.terminalId)
		: undefined;
	const reuseTarget = liveTarget && !forceNewTab ? liveTarget : undefined;
	const targetLabel = reuseTarget
		? `In ${reuseTarget.label}`
		: proposal.terminalId && !liveTarget
			? `Tab closed, new tab${proposal.name ? `: ${proposal.name}` : ""}`
			: `New tab${proposal.name ? `: ${proposal.name}` : ""}`;
	const trimmed = command.trim();
	const rows = Math.min(6, Math.max(1, command.split("\n").length));

	const submit = async () => {
		if (!trimmed || running) return;
		setRunning(true);
		try {
			await onRun(proposal.id, trimmed, reuseTarget ? reuseTarget.terminalId : null);
		} finally {
			setRunning(false);
		}
	};

	return (
		<div className="proposal proposal-terminal">
			<div className="proposal-terminal-head">
				<SquareTerminal size={13} className="proposal-icon" />
				<span className="proposal-kind">Proposed command</span>
				<span className="proposal-target">{targetLabel}</span>
				{liveTarget && (
					<button
						type="button"
						className="proposal-switch"
						title={
							forceNewTab
								? `Run inside the existing ${liveTarget.label} tab`
								: "Open a separate new shell tab instead"
						}
						onClick={() => setForceNewTab((v) => !v)}
					>
						{forceNewTab ? `Use ${liveTarget.label}` : "New tab instead"}
					</button>
				)}
				<span className="spacer" />
				<button
					type="button"
					className="navbtn proposal-run-btn"
					disabled={!trimmed || running}
					title="Run command in terminal tab (⌘↩)"
					onClick={() => void submit()}
				>
					<Play size={11} />
					{running ? "Running…" : "Run"}
				</button>
				<button
					type="button"
					className="iconbtn question-dismiss"
					title="Dismiss: don't run it"
					aria-label={`Dismiss command ${proposal.name ?? trimmed.slice(0, 40)}`}
					disabled={running}
					onClick={() => onDismiss(proposal.id)}
				>
					<X size={13} />
				</button>
			</div>
			{proposal.reason && <div className="proposal-terminal-reason">{proposal.reason}</div>}
			<textarea
				className="proposal-terminal-cmd"
				rows={rows}
				value={command}
				spellCheck={false}
				disabled={running}
				aria-label="Command to run"
				onChange={(e) => setCommand(e.target.value)}
				onKeyDown={(e) => {
					if (e.nativeEvent.isComposing) return;
					if (e.key === "Enter") {
						e.preventDefault();
						if ((e.metaKey || e.ctrlKey) && !e.repeat) void submit();
					}
				}}
			/>
		</div>
	);
}
