import { describe, expect, it } from "bun:test";
import type { CreateLoopInput, LoopDTO } from "@ateam/protocol";
import { type LoopMoveApi, movedLine, moveLoop } from "./loop-move";

const loop = (over: Partial<LoopDTO>): LoopDTO => ({
	id: "x",
	definitionId: "x",
	title: "Daily digest",
	description: "",
	scope: "global",
	scopeKey: null,
	kind: "user",
	templateId: "agent-session",
	projectId: "p-mac",
	enabled: true,
	cadence: "fixed",
	prompt: "write it",
	agentId: "claude",
	followUp: null,
	yolo: false,
	taskId: null,
	intervalMs: 3_600_000,
	cron: null,
	timeZone: null,
	lastRunAt: null,
	nextRunAt: null,
	lastStatus: null,
	lastSummary: null,
	lastError: null,
	runs: 0,
	...over,
});

const ran = loop({ id: "old", taskId: "t1", runs: 4, lastRunAt: 1 });
const target: CreateLoopInput & { projectId: string } = {
	templateId: "agent-session",
	name: "Daily digest",
	projectId: "p-box",
	intervalMs: 3_600_000,
	config: { prompt: "write it" },
	enabled: true,
};
const labels = { from: "the Mac", to: "box" };
const now = new Date("2026-12-01T16:40:12Z");
const line =
	"Moved from the Mac to box on 2026-12-01 16:40 UTC. Earlier runs' task, branch and worktree stayed on the Mac; this run starts a new branch here.";

/** Two engines' loop rows, with calls that fail for the ids in `unreachable`. */
function engines(boxLoops: LoopDTO[], unreachable: string[] = []) {
	const mac = new Map([[ran.id, ran]]);
	const box = new Map(boxLoops.map((l) => [l.id, l]));
	const calls: string[] = [];
	const configs: Record<string, unknown>[] = [];
	const api: LoopMoveApi = {
		async state(id) {
			calls.push(`state ${id}`);
			if (unreachable.includes(id)) throw new Error('"mac" is asleep or out of reach');
			return "Run 4 published the draft. Next: the index page.";
		},
		async create(input) {
			calls.push(`create ${input.projectId}`);
			configs.push(input.config ?? {});
			const made = loop({ id: "new", title: input.name, projectId: input.projectId ?? null });
			box.set(made.id, made);
			return [...box.values()];
		},
		async remove(id, opts) {
			calls.push(opts?.archiveTask ? `remove ${id} +archive` : `remove ${id}`);
			if (unreachable.includes(id)) throw new Error('"mac" is asleep or out of reach');
			const on = mac.has(id) ? mac : box;
			on.delete(id);
			return [...on.values()];
		},
	};
	return { api, mac, box, calls, configs };
}

describe("moving a loop to another environment", () => {
	it("reads its notes, creates it on the target with them, then takes it off the old one", async () => {
		const e = engines([]);
		await moveLoop(e.api, ran, target, labels, { notes: true, updatedAt: 0, now });
		// The delete archives the task the loop leaves behind.
		expect(e.calls).toEqual(["state old", "create p-box", "remove old +archive"]);
		// The notes as they were, then the line that tells the next run it moved.
		expect(e.configs[0]).toEqual({
			prompt: "write it",
			movedNotes: `Run 4 published the draft. Next: the index page.\n\n${line}\n`,
		});
		expect(movedLine(labels, now)).toBe(line);
		expect([...e.mac.keys()]).toEqual([]);
		expect([...e.box.keys()]).toEqual(["new"]);
	});

	it("moves without its notes when an end is too old to carry them", async () => {
		const e = engines([]);
		await moveLoop(e.api, ran, target, labels, { notes: false, updatedAt: 0 });
		expect(e.calls).toEqual(["create p-box", "remove old +archive"]);
		expect(e.configs[0]).toEqual({ prompt: "write it" });
	});

	it("carries when it was last updated, so the copy keeps its place in the list", async () => {
		const e = engines([]);
		await moveLoop(e.api, ran, target, labels, { notes: false, updatedAt: 1234 });
		expect(e.configs[0]).toEqual({ prompt: "write it", movedUpdatedAt: 1234 });
	});

	it("tells a loop with no notes yet that it moved, in a file of that line alone", async () => {
		const e = engines([]);
		e.api.state = async () => null;
		await moveLoop(e.api, ran, target, labels, { notes: true, updatedAt: 0, now });
		expect(e.configs[0]).toEqual({ prompt: "write it", movedNotes: `${line}\n` });
	});

	it("changes nothing when the old engine can't be read", async () => {
		const e = engines([], ["old"]);
		await expect(
			moveLoop(e.api, ran, target, labels, { notes: true, updatedAt: 0 }),
		).rejects.toThrow("Couldn't read the loop's notes on the Mac, so nothing moved");
		expect(e.calls).toEqual(["state old"]);
		expect([...e.mac.keys()]).toEqual(["old"]);
	});

	it("changes nothing when the target refuses it", async () => {
		const e = engines([]);
		e.api.create = async () => {
			throw new Error('"box" is asleep or out of reach');
		};
		await expect(
			moveLoop(e.api, ran, target, labels, { notes: true, updatedAt: 0 }),
		).rejects.toThrow("asleep");
		expect([...e.mac.keys()]).toEqual(["old"]);
	});

	it("takes the new copy back off when the old engine can't be reached", async () => {
		const e = engines([], ["old"]);
		await expect(
			moveLoop(e.api, ran, target, labels, { notes: false, updatedAt: 0 }),
		).rejects.toThrow("Couldn't take the loop off the Mac, so it stays there");
		expect([...e.mac.keys()]).toEqual(["old"]);
		expect([...e.box.keys()]).toEqual([]);
	});

	it("never deletes a never-run loop of the same name it can't tell from the copy", async () => {
		const twin = loop({ id: "twin", projectId: "p-box" });
		const e = engines([twin], ["old"]);
		await expect(
			moveLoop(e.api, ran, target, labels, { notes: false, updatedAt: 0 }),
		).rejects.toThrow("Delete one of the two, or both will run");
		expect([...e.box.keys()].sort()).toEqual(["new", "twin"]);
	});
});
