import { MAX_WAIT_MS, waitDateText } from "@ateam/protocol";
import { useRef, useState } from "react";
import { defaultWaitAt, fromFields, toFields, waitPresets } from "../wait-time";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";

/**
 * Park a task on someone, or move a wait's date: what it waits for, and the
 * date and time to be reminded, with a mail snooze's quick choices. Opened
 * from a task's menus; the agent's own path is the `set_waiting` board tool.
 */
export function WaitDialog({
	taskName,
	reason: initialReason,
	until,
	onSave,
	onClose,
}: {
	taskName: string;
	/** The current wait's reason, when moving its date. */
	reason?: string;
	/** The current wait's date while it is still ahead; otherwise tomorrow morning. */
	until?: number;
	onSave: (reason: string, until: number) => void;
	onClose: () => void;
}) {
	const [now] = useState(Date.now);
	// Bumped to recheck the time when a save finds it has passed since the
	// dialog last drew.
	const [, recheck] = useState(0);
	const dateField = useRef<HTMLInputElement>(null);
	const [reason, setReason] = useState(initialReason ?? "");
	const [fields, setFields] = useState(() =>
		toFields(until != null && until > now ? until : defaultWaitAt(now)),
	);
	const at = fromFields(fields.date, fields.time);
	const problem =
		at == null
			? "Pick a date and a time."
			: at <= Date.now()
				? "That time has already passed."
				: at > Date.now() + MAX_WAIT_MS
					? "Pick a date within a year."
					: null;
	const save = () => {
		if (!reason.trim() || at == null || problem) return;
		if (at <= Date.now()) {
			recheck((n) => n + 1);
			return;
		}
		onSave(reason.trim(), at);
	};
	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent
				className="flex flex-col gap-3 p-5 sm:max-w-[420px]"
				aria-describedby={undefined}
				// Moving a date opens on the date: the reason is already right, and a
				// key typed into it selected would replace it.
				onOpenAutoFocus={(e) => {
					if (!initialReason) return;
					e.preventDefault();
					dateField.current?.focus();
				}}
				onKeyDown={(e) => {
					// From a field only: Enter on a quick choice picks it, and Enter that
					// ends an input method's composition is not a save.
					if (
						e.key === "Enter" &&
						!e.nativeEvent.isComposing &&
						e.target instanceof HTMLInputElement
					)
						save();
				}}
			>
				<DialogTitle className="pr-8 text-sm font-medium">
					{initialReason ? "Change the date" : "Wait on someone"}
				</DialogTitle>
				<p className="m-0 text-xs text-muted-foreground">
					"{taskName}" moves to To check at the top of the list then, and you get a notification.
				</p>
				<label htmlFor="wait-reason" className="flex flex-col gap-1 text-xs">
					Waiting for what?
					<Input
						id="wait-reason"
						value={reason}
						placeholder="A review, an approval, tonight's run"
						onChange={(e) => setReason(e.target.value)}
					/>
				</label>
				<div className="flex flex-wrap gap-1.5">
					{waitPresets(now).map((p) => (
						<Button
							key={p.label}
							size="sm"
							variant="outline"
							title={waitDateText(p.at)}
							onClick={() => setFields(toFields(p.at))}
						>
							{p.label}
						</Button>
					))}
				</div>
				<div className="flex gap-2">
					<Input
						ref={dateField}
						type="date"
						aria-label="Date"
						value={fields.date}
						style={{ colorScheme: "var(--scheme)" }}
						onChange={(e) => setFields({ ...fields, date: e.target.value })}
					/>
					<Input
						type="time"
						aria-label="Time"
						className="w-40 shrink-0"
						value={fields.time}
						style={{ colorScheme: "var(--scheme)" }}
						onChange={(e) => setFields({ ...fields, time: e.target.value })}
					/>
				</div>
				<output className="text-xs text-muted-foreground">
					{problem ?? `Reminds you ${waitDateText(at as number)}.`}
				</output>
				<div className="flex justify-end gap-2">
					<Button size="sm" variant="ghost" onClick={onClose}>
						Cancel
					</Button>
					<Button size="sm" disabled={!reason.trim() || problem != null} onClick={save}>
						{initialReason ? "Save" : "Wait"}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
