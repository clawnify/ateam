import { readFileSync, writeFileSync } from "node:fs";

/**
 * Raise this process's OOM priority back to the default 0 if it inherited a lower
 * one, and say whether it did. Linux only: elsewhere there is no such file.
 *
 * The PTY daemon calls it as it starts. Every agent runs as one of its children and
 * inherits its value. On a box, systemd starts the engine at OOMScoreAdjust=-500, so
 * a PTY daemon the engine started (after a reboot, an idle exit or an update) passed
 * -500 down to every agent and to whatever an agent ran. A runaway test then ranked
 * below tailscaled and Chrome, and the kernel and earlyoom would end those first.
 *
 * Raising the value needs no privilege; only going below the floor root set does.
 * A value at or above 0 is left as it is, so a higher one an owner chose stays.
 */
export function resetOomPriority(
	file = "/proc/self/oom_score_adj",
	platform: NodeJS.Platform = process.platform,
): boolean {
	if (platform !== "linux") return false;
	try {
		if (Number.parseInt(readFileSync(file, "utf8"), 10) >= 0) return false;
		writeFileSync(file, "0");
		return true;
	} catch {
		return false;
	}
}
