/**
 * Wall-clock times in the user's time zone, for an engine that runs in another
 * one. A box keeps UTC, so "tomorrow" or "15:00" from an agent, read by the
 * box's own clock, lands hours off for the user it reminds. The apps report
 * their zone when they connect (system:hello) and the engine reads such times
 * in it instead (board-mcp.ts parseUntil).
 */

/** Whether `zone` is an IANA time zone this runtime knows, such as
 *  "Europe/Amsterdam". It comes off the wire, so it is checked before use. */
export function isTimeZone(zone: unknown): zone is string {
	if (typeof zone !== "string" || !zone || zone.length > 64) return false;
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: zone });
		return true;
	} catch {
		return false;
	}
}

/** How far `zone`'s clock is ahead of UTC at the instant `at`, in ms. */
function zoneOffset(zone: string, at: number): number {
	const parts: Record<string, string> = {};
	const format = new Intl.DateTimeFormat("en-US", {
		timeZone: zone,
		hourCycle: "h23",
		year: "numeric",
		month: "numeric",
		day: "numeric",
		hour: "numeric",
		minute: "numeric",
		second: "numeric",
	});
	for (const p of format.formatToParts(at)) parts[p.type] = p.value;
	const wall = Date.UTC(
		Number(parts.year),
		Number(parts.month) - 1,
		Number(parts.day),
		Number(parts.hour),
		Number(parts.minute),
		Number(parts.second),
	);
	return wall - Math.floor(at / 1000) * 1000;
}

/**
 * The instant at which `zone`'s clock reads this date and time (month from 0,
 * as in Date). Two passes, so a time on a day the clocks change takes that
 * day's offset. A time the clocks skip lands an hour later, and one they
 * repeat, on its second pass; reminders are set for waking hours, where neither
 * happens.
 */
export function wallTimeIn(
	zone: string,
	year: number,
	month: number,
	day: number,
	hour: number,
	minute: number,
	second = 0,
): number {
	const asUtc = Date.UTC(year, month, day, hour, minute, second);
	return asUtc - zoneOffset(zone, asUtc - zoneOffset(zone, asUtc));
}
