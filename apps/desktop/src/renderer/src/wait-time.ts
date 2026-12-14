// The wait dialog's times, all in this Mac's own zone: the quick choices (a
// mail snooze's "later today, tomorrow, next week") and the date and time
// fields they fill. Pure, so the choices are tested against a fixed clock.

const HOUR = 3_600_000;
const QUARTER = 15 * 60_000;
/** The morning a "tomorrow" or "next Monday" reminder rings at. */
const MORNING = 9;

export interface WaitPreset {
	label: string;
	at: number;
}

function morningOf(day: Date): number {
	const d = new Date(day);
	d.setHours(MORNING, 0, 0, 0);
	return d.getTime();
}

/** A few hours from now, tomorrow morning and next Monday morning. On a Sunday
 *  the last two are the same moment, so it is offered once. */
export function waitPresets(now: number): WaitPreset[] {
	const today = new Date(now);
	const tomorrow = new Date(today);
	tomorrow.setDate(today.getDate() + 1);
	const monday = new Date(today);
	monday.setDate(today.getDate() + ((8 - today.getDay()) % 7 || 7));
	const presets = [
		{ label: "In 3 hours", at: Math.ceil((now + 3 * HOUR) / QUARTER) * QUARTER },
		{ label: "Tomorrow", at: morningOf(tomorrow) },
		{ label: "Next Monday", at: morningOf(monday) },
	];
	return presets.filter((p, i) => presets.findIndex((q) => q.at === p.at) === i);
}

/** Where a new wait starts: tomorrow morning. */
export function defaultWaitAt(now: number): number {
	const tomorrow = new Date(now);
	tomorrow.setDate(tomorrow.getDate() + 1);
	return morningOf(tomorrow);
}

const pad = (n: number) => String(n).padStart(2, "0");

/** A moment as the date and time fields' values ("2026-12-10", "09:00"). */
export function toFields(at: number): { date: string; time: string } {
	const d = new Date(at);
	return {
		date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
		time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
	};
}

/** The fields back as a moment, or null while either is incomplete. */
export function fromFields(date: string, time: string): number | null {
	const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
	const tm = /^(\d{2}):(\d{2})$/.exec(time);
	if (!dm || !tm) return null;
	const at = new Date(
		Number(dm[1]),
		Number(dm[2]) - 1,
		Number(dm[3]),
		Number(tm[1]),
		Number(tm[2]),
	).getTime();
	return Number.isFinite(at) ? at : null;
}
