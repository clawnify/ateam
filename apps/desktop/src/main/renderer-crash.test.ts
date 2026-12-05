import { describe, expect, it } from "bun:test";
import { createRendererCrashHandler, MAX_RELOADS, WINDOW_MS } from "./renderer-crash";

function harness() {
	let clock = Date.parse("2026-12-02T15:29:29Z");
	const lines: string[] = [];
	let reloads = 0;
	const onGone = createRendererCrashHandler({
		reload: () => {
			reloads++;
		},
		record: (line) => lines.push(line),
		now: () => clock,
	});
	return {
		onGone,
		lines,
		reloads: () => reloads,
		advance: (ms: number) => {
			clock += ms;
		},
	};
}

const crashed = { reason: "crashed", exitCode: 11 };

describe("renderer crash handler", () => {
	it("reloads a crashed page and records why it died", () => {
		const h = harness();
		h.onGone(crashed);
		expect(h.reloads()).toBe(1);
		expect(h.lines).toEqual([
			"2026-12-02T15:29:29.000Z renderer gone: crashed (exit code 11), reloading",
		]);
	});

	it("leaves a clean exit alone", () => {
		const h = harness();
		h.onGone({ reason: "clean-exit", exitCode: 0 });
		expect(h.reloads()).toBe(0);
		expect(h.lines[0]).toEndWith("renderer gone: clean-exit (exit code 0), not reloading");
	});

	it("stops reloading a page that keeps dying, and starts again once it settles", () => {
		const h = harness();
		for (let i = 0; i < MAX_RELOADS; i++) {
			h.onGone(crashed);
			h.advance(1_000);
		}
		h.onGone({ reason: "launch-failed", exitCode: 1 });
		expect(h.reloads()).toBe(MAX_RELOADS);
		expect(h.lines.at(-1)).toEndWith(
			`not reloading: ${MAX_RELOADS} reloads in the last ${WINDOW_MS / 1000} s`,
		);

		h.advance(WINDOW_MS);
		h.onGone(crashed);
		expect(h.reloads()).toBe(MAX_RELOADS + 1);
		expect(h.lines.at(-1)).toEndWith(", reloading");
	});
});
