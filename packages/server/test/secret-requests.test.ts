import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	SECRET_PENDING_MS,
	type SecretAsker,
	type SecretEnd,
	SecretHolders,
	SecretRequests,
	type SecretRequestView,
	type SecretSources,
	secretQuestion,
} from "../src/secret-requests";

/**
 * The requests `ateam secret` makes on a box, and the devices that answer them:
 * a linked Mac (asked at once) and paired phones that hold the name (they answer
 * when they are open). The engine's side (the card, the message to the agent) is
 * stood in by `opened` and `closed`.
 */

const agent: SecretAsker = { taskId: "task-1", terminalId: "term-1" };

function setup(
	over: Partial<SecretSources> & { phoneHolds?: boolean; phoneOnline?: boolean } = {},
) {
	let clock = 1_000_000;
	const opened: SecretRequestView[] = [];
	const closed: { r: SecretRequestView; end: SecretEnd }[] = [];
	const phone = { holds: over.phoneHolds ?? false, online: over.phoneOnline ?? false };
	const store = new SecretRequests({
		allowed: () => true,
		mac: () => null,
		phone: () => ({ ...phone }),
		opened: (r) => opened.push(r),
		closed: (r, end) => closed.push({ r, end }),
		now: () => clock,
		runWaitMs: 50,
		...over,
	});
	stores.push(store);
	return { store, opened, closed, phone, tick: (ms: number) => (clock += ms) };
}

const stores: SecretRequests[] = [];
afterEach(() => {
	for (const s of stores.splice(0)) s.dispose();
});

/** A Mac whose prompt the test answers. */
function mac() {
	const prompts: {
		name: string;
		signal: AbortSignal;
		approve: (v: string) => void;
		refuse: (why: string) => void;
	}[] = [];
	const read = (_asker: SecretAsker, name: string, signal: AbortSignal) =>
		new Promise<string>((approve, reject) => {
			prompts.push({ name, signal, approve, refuse: (why) => reject(new Error(why)) });
		});
	return { prompts, read };
}

describe("SecretRequests", () => {
	it("fails at once, saying what is missing, when no device holds the name", async () => {
		const { store, opened } = setup();
		await expect(store.ask(agent, "API_TOKEN")).rejects.toThrow(
			"no device of yours holds API_TOKEN. Save it or connect your secrets manager in Ateam Go",
		);
		expect(opened).toHaveLength(0);
	});

	it("asks nothing of an open box", async () => {
		const { store } = setup({ allowed: () => false, phoneHolds: true });
		await expect(store.ask(agent, "API_TOKEN")).rejects.toThrow("Make this box private");
	});

	it("refuses a name that isn't one", async () => {
		const { store } = setup({ phoneHolds: true });
		await expect(store.ask(agent, "$(whoami)")).rejects.toThrow("is not a secret's name");
	});

	it("waits on the Mac and hands over what it sent, filing then clearing the card", async () => {
		const m = mac();
		const { store, opened, closed } = setup({ mac: () => m.read });
		const run = store.ask(agent, "API_TOKEN");
		await Bun.sleep(5);
		expect(m.prompts.map((p) => p.name)).toEqual(["API_TOKEN"]);
		expect(opened[0]).toMatchObject({ name: "API_TOKEN", from: { mac: true, phone: false } });
		m.prompts[0]?.approve("v1");
		expect(await run).toEqual({ value: "v1" });
		expect(closed.map((c) => c.end)).toEqual([{ how: "sent", delivered: true }]);
		// Taken once: the next run asks again.
		const again = store.ask(agent, "API_TOKEN");
		await Bun.sleep(5);
		expect(m.prompts).toHaveLength(2);
		m.prompts[1]?.approve("v2");
		expect(await again).toEqual({ value: "v2" });
	});

	it("says it waits, at once, when the phone that holds it is away, then hands the value to the next run", async () => {
		const { store, opened, closed } = setup({ phoneHolds: true });
		const started = Date.now();
		const first = await store.ask(agent, "API_TOKEN");
		expect(Date.now() - started).toBeLessThan(40);
		expect(first).toMatchObject({
			waiting: expect.stringContaining("approve API_TOKEN in Ateam Go"),
		});
		const id = opened[0]?.id as string;
		expect(store.pending(id)).toBe(true);
		// The same terminal asking again is the same request, not a second card.
		expect(await store.ask(agent, "API_TOKEN")).toMatchObject({ waiting: expect.any(String) });
		expect(opened).toHaveLength(1);

		store.answer(id, { value: "from-phone" });
		// Nobody was waiting: the engine tells the agent to run it again.
		expect(closed.map((c) => c.end)).toEqual([{ how: "sent", delivered: false }]);
		expect(await store.ask(agent, "API_TOKEN")).toEqual({ value: "from-phone" });
		expect(store.pending(id)).toBe(false);
	});

	it("waits while the phone is open, and the run that waits takes its answer", async () => {
		const { store, opened, closed } = setup({
			phoneHolds: true,
			phoneOnline: true,
			runWaitMs: 5_000,
		});
		const run = store.ask(agent, "API_TOKEN");
		await Bun.sleep(5);
		store.answer(opened[0]?.id, { value: "v" });
		expect(await run).toEqual({ value: "v" });
		expect(closed[0]?.end).toEqual({ how: "sent", delivered: true });
	});

	it("hands the value to one run only when two of the same terminal wait", async () => {
		const { store, opened } = setup({ phoneHolds: true, phoneOnline: true, runWaitMs: 5_000 });
		const first = store.ask(agent, "API_TOKEN");
		const second = store.ask(agent, "API_TOKEN");
		await Bun.sleep(5);
		expect(opened).toHaveLength(1);
		store.answer(opened[0]?.id, { value: "v" });
		const [a, b] = await Promise.allSettled([first, second]);
		expect(a).toEqual({ status: "fulfilled", value: { value: "v" } });
		expect(b.status === "rejected" && String(b.reason)).toContain("taken by another run");
	});

	it("keeps another terminal's request apart", async () => {
		const { store, opened } = setup({ phoneHolds: true });
		await store.ask(agent, "API_TOKEN");
		await store.ask({ taskId: "task-1", terminalId: "term-2" }, "API_TOKEN");
		expect(opened.map((r) => r.asker.terminalId)).toEqual(["term-1", "term-2"]);
		store.answer(opened[1]?.id, { value: "two" });
		expect(await store.ask(agent, "API_TOKEN")).toMatchObject({ waiting: expect.any(String) });
	});

	it("tells the next runs it was declined, for a little while", async () => {
		const { store, opened, closed, tick } = setup({ phoneHolds: true });
		await store.ask(agent, "API_TOKEN");
		store.answer(opened[0]?.id, { decline: true });
		expect(closed[0]?.end).toMatchObject({ how: "declined", delivered: false });
		await expect(store.ask(agent, "API_TOKEN")).rejects.toThrow("Not approved.");
		tick(31_000);
		expect(await store.ask(agent, "API_TOKEN")).toMatchObject({ waiting: expect.any(String) });
		expect(opened).toHaveLength(2);
	});

	it("lets the first device to answer win, and stops asking the other", async () => {
		const m = mac();
		const { store, opened } = setup({ mac: () => m.read, phoneHolds: true });
		const run = store.ask(agent, "API_TOKEN");
		await Bun.sleep(5);
		store.answer(opened[0]?.id, { value: "phone" });
		expect(await run).toEqual({ value: "phone" });
		expect(m.prompts[0]?.signal.aborted).toBe(true);
		m.prompts[0]?.approve("mac");
		expect(() => store.answer(opened[0]?.id, { value: "late" })).toThrow("no longer waiting");
	});

	it("keeps waiting for the phone when the Mac sends nothing", async () => {
		const m = mac();
		const { store, opened, closed } = setup({
			mac: () => m.read,
			phoneHolds: true,
			runWaitMs: 5_000,
		});
		const run = store.ask(agent, "API_TOKEN");
		await Bun.sleep(5);
		m.prompts[0]?.refuse("Not approved on your Mac.");
		expect(await run).toMatchObject({ waiting: expect.stringContaining("in Ateam Go") });
		expect(closed).toHaveLength(0);
		expect(store.pending(opened[0]?.id)).toBe(true);
	});

	it("takes the Mac's refusal as the answer when no phone holds the name", async () => {
		const m = mac();
		const { store, closed } = setup({ mac: () => m.read });
		const run = store.ask(agent, "API_TOKEN");
		await Bun.sleep(5);
		m.prompts[0]?.refuse("Not approved on your Mac.");
		await expect(run).rejects.toThrow("Not approved on your Mac.");
		expect(closed[0]?.end).toMatchObject({ how: "declined", delivered: true });
	});

	it("drops what a terminal asked for, and a value it never took, when it ends", async () => {
		const { store, opened, closed } = setup({ phoneHolds: true });
		await store.ask(agent, "API_TOKEN");
		await store.ask(agent, "OTHER");
		store.answer(opened[1]?.id, { value: "untaken" });
		store.ended("term-1");
		expect(closed.map((c) => c.end.how)).toEqual(["sent", "ended"]);
		expect(store.pending(opened[0]?.id)).toBe(false);
		// A new terminal reusing nothing: a fresh request.
		expect(await store.ask(agent, "OTHER")).toMatchObject({ waiting: expect.any(String) });
	});

	it("lets a request expire after 10 minutes", async () => {
		const { store, opened, closed, tick } = setup({ phoneHolds: true });
		await store.ask(agent, "API_TOKEN");
		tick(SECRET_PENDING_MS + 1);
		await store.ask(agent, "API_TOKEN");
		expect(closed[0]?.end).toEqual({ how: "expired" });
		expect(opened).toHaveLength(2);
		expect(() => store.answer(opened[0]?.id, { value: "late" })).toThrow("no longer waiting");
	});

	it("tells the asker a name the phone's secrets manager doesn't have", async () => {
		const { store, opened, closed } = setup({ phoneHolds: true });
		await store.ask(agent, "API_TOKN");
		store.answer(opened[0]?.id, { missing: true });
		expect(closed[0]?.end).toMatchObject({ how: "declined", delivered: false });
		await expect(store.ask(agent, "API_TOKN")).rejects.toThrow(
			"API_TOKN is not in the secrets manager Ateam Go reads",
		);
	});

	it("still takes the Mac's answer after the phone's manager had no such name", async () => {
		const m = mac();
		const { store, opened, closed } = setup({ mac: () => m.read, phoneHolds: true });
		const sent = store.ask(agent, "API_TOKEN");
		await Bun.sleep(5);
		store.answer(opened[0]?.id, { missing: true });
		expect(closed).toHaveLength(0);
		m.prompts[0]?.approve("mac");
		expect(await sent).toEqual({ value: "mac" });

		// And when the Mac sends nothing either, nobody is left to wait for.
		const refused = store.ask(agent, "OTHER");
		await Bun.sleep(5);
		store.answer(opened[1]?.id, { missing: true });
		m.prompts[1]?.refuse("Not approved on your Mac.");
		await expect(refused).rejects.toThrow("Not approved on your Mac.");
	});

	it("refuses an empty or oversized answer", async () => {
		const { store, opened } = setup({ phoneHolds: true });
		await store.ask(agent, "API_TOKEN");
		const id = opened[0]?.id;
		expect(() => store.answer(id, { value: "" })).toThrow("Invalid secret answer.");
		expect(() => store.answer(id, { value: "x".repeat(65 * 1024) })).toThrow(
			"Invalid secret answer.",
		);
		expect(() => store.answer(id, null)).toThrow("Invalid secret answer.");
		expect(() => store.answer("nope", { value: "v" })).toThrow("no longer waiting");
		expect(store.pending(id)).toBe(true);
	});

	it("files a card naming the asker, the name and the devices", () => {
		const q = secretQuestion(
			{ id: "r1", name: "API_TOKEN", asker: agent, from: { mac: true, phone: true } },
			false,
		);
		expect(q).toMatchObject({
			id: "r1",
			kind: "secret",
			secret: { name: "API_TOKEN" },
			askingTerminalId: "term-1",
			options: ["Decline"],
			allowText: false,
		});
		expect(q.text).toContain("This task's agent asks for API_TOKEN");
		expect(q.text).toContain(
			"Ateam Go (Face ID), or on your Mac (Touch ID) while its prompt is up",
		);
		expect(
			secretQuestion({ id: "r2", name: "X", asker: agent, from: { mac: false, phone: true } }, true)
				.text,
		).toContain("A shell of this task asks for X");
	});
});

describe("SecretHolders", () => {
	let dir = "";
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("knows which paired phone holds a name, and which is connected now", () => {
		dir = mkdtempSync(join(tmpdir(), "holders-"));
		const file = join(dir, "secret-holders.json");
		let paired = new Set(["phone-a", "phone-b"]);
		const holders = new SecretHolders(file, () => paired);
		holders.set("phone-a", "conn-1", ["API_TOKEN", "OTHER"]);
		expect(holders.has("API_TOKEN")).toEqual({ holds: true, online: true });
		expect(holders.has("NOPE")).toEqual({ holds: false, online: false });
		holders.closed("conn-1");
		expect(holders.has("API_TOKEN")).toEqual({ holds: true, online: false });

		// Kept for when the phone is away, names only.
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ "phone-a": ["API_TOKEN", "OTHER"] });
		const later = new SecretHolders(file, () => paired);
		expect(later.has("OTHER").holds).toBe(true);
		// A phone no longer paired holds nothing here.
		paired = new Set(["phone-b"]);
		expect(later.has("OTHER").holds).toBe(false);
	});

	it("asks a phone that reads a secrets manager for any name, until it stops", () => {
		dir = mkdtempSync(join(tmpdir(), "holders-"));
		const file = join(dir, "h.json");
		const holders = new SecretHolders(file, () => new Set(["p"]));
		holders.set("p", "c", ["TYPED"], true);
		expect(holders.has("ANYTHING")).toEqual({ holds: true, online: true });
		// Also after the box restarted, while the phone is away.
		const later = new SecretHolders(file, () => new Set(["p"]));
		expect(later.has("ANYTHING")).toEqual({ holds: true, online: false });
		later.set("p", "c", ["TYPED"]);
		expect(later.has("ANYTHING").holds).toBe(false);
		expect(later.has("TYPED").holds).toBe(true);
		// Only the flag says it, never a name.
		expect(() => later.set("p", "c", ["*"])).toThrow("Invalid secret names.");
	});

	it("refuses names that aren't names", () => {
		dir = mkdtempSync(join(tmpdir(), "holders-"));
		const holders = new SecretHolders(join(dir, "h.json"), () => new Set(["p"]));
		expect(() => holders.set("p", "c", "API_TOKEN")).toThrow("Invalid secret names.");
		expect(() => holders.set("p", "c", ["ok", "$(x)"])).toThrow("Invalid secret names.");
		expect(() => holders.set("p", "c", [1])).toThrow("Invalid secret names.");
	});
});
