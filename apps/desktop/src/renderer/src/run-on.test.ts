import { beforeEach, expect, test } from "bun:test";
import { defaultRunOn, RUN_ON_KEY, rememberRunOn } from "./run-on";

const store = new Map<string, string>();
globalThis.localStorage = {
	getItem: (k: string) => store.get(k) ?? null,
	setItem: (k: string, v: string) => void store.set(k, v),
	removeItem: (k: string) => void store.delete(k),
	clear: () => store.clear(),
	key: () => null,
	length: 0,
} as Storage;

beforeEach(() => store.clear());

const local = { alias: null, disabled: false };
const hetzner = { alias: "hetzner", disabled: false };
const sprite = { alias: "sprite", disabled: false };

test("a box is the default, ahead of Local", () => {
	expect(defaultRunOn([local, hetzner, sprite], null)).toBe("hetzner");
});

test("the box last picked is the default while it is usable", () => {
	expect(defaultRunOn([local, hetzner, sprite], "sprite")).toBe("sprite");
});

test("a stored Local from before this change is ignored, not honoured", () => {
	expect(defaultRunOn([local, hetzner, sprite], "__local__")).toBe("hetzner");
});

test("a saved box that cannot run this project gives way to the first one that can", () => {
	const noRemote = { alias: "sprite", disabled: true };
	expect(defaultRunOn([local, hetzner, noRemote], "sprite")).toBe("hetzner");
});

test("a saved box that is no longer listed gives way to the first one that can", () => {
	expect(defaultRunOn([local, hetzner], "forgotten")).toBe("hetzner");
});

test("with no box that can run the project, Local is the default", () => {
	expect(defaultRunOn([local, { alias: "hetzner", disabled: true }], "hetzner")).toBeNull();
	expect(defaultRunOn([local], null)).toBeNull();
});

test("with no Local copy and no box, there is nowhere to start", () => {
	expect(defaultRunOn([{ alias: null, disabled: true }], null)).toBeNull();
	expect(defaultRunOn([], null)).toBeNull();
});

test("a project with no copy on this Mac starts on a box", () => {
	expect(defaultRunOn([{ alias: null, disabled: true }, sprite], null)).toBe("sprite");
});

test("a box never connected to is not the default while Local can run the project", () => {
	const unreached = { alias: "old-host", disabled: false, needsSetup: true };
	expect(defaultRunOn([local, unreached], null)).toBeNull();
});

test("a box whose last connect failed is not the default while Local can run the project", () => {
	const failed = { alias: "hetzner", disabled: false, error: "timed out" };
	expect(defaultRunOn([local, failed], null)).toBeNull();
});

test("a ready box ahead of or behind an unreached one is the default", () => {
	const unreached = { alias: "old-host", disabled: false, needsSetup: true };
	expect(defaultRunOn([local, unreached, hetzner], null)).toBe("hetzner");
	expect(defaultRunOn([local, hetzner, unreached], null)).toBe("hetzner");
});

test("a box picked on purpose stays the default even if its last connect failed", () => {
	const failed = { alias: "hetzner", disabled: false, error: "timed out" };
	expect(defaultRunOn([local, failed, sprite], "hetzner")).toBe("hetzner");
});

test("an unreached box is the default only when nothing else can run the project", () => {
	const unreached = { alias: "old-host", disabled: false, needsSetup: true };
	expect(defaultRunOn([{ alias: null, disabled: true }, unreached], null)).toBe("old-host");
});

test("picking a box is remembered", () => {
	rememberRunOn("hetzner");
	expect(store.get(RUN_ON_KEY)).toBe("hetzner");
});

test("picking Local is not remembered and keeps the box before it", () => {
	rememberRunOn("hetzner");
	rememberRunOn(null);
	expect(store.get(RUN_ON_KEY)).toBe("hetzner");
	expect(defaultRunOn([local, hetzner], store.get(RUN_ON_KEY) ?? null)).toBe("hetzner");
});
