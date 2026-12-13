import { beforeEach, expect, test } from "bun:test";
import type { ProjectDTO } from "@ateam/protocol";
import { readActiveProject, resolveActiveProject, saveActiveProject } from "./active-project";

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

function project(
	id: string,
	name: string,
	opts?: { owner?: string | null; repo?: string | null },
): ProjectDTO {
	return {
		id,
		name,
		repoPath: `/r/${id}`,
		defaultBranch: "main",
		githubOwner: opts?.owner ?? null,
		githubName: opts?.repo ?? null,
		worktreesRoot: null,
		color: null,
		lastOpenedAt: 0,
		createdAt: 0,
	};
}

const LOCAL_ALPHA = project("local-alpha", "alpha", { owner: "acme", repo: "alpha" });
const LOCAL_BETA = project("local-beta", "beta", { owner: "acme", repo: "beta" });
const BOX_BETA = project("box-beta", "beta", { owner: "acme", repo: "beta" });
const LOCAL_GAMMA = project("local-gamma", "gamma", { owner: "acme", repo: "gamma" });
const BOX_ONLY = project("box-only", "scratch");

const PROJECTS = [LOCAL_ALPHA, LOCAL_BETA, BOX_BETA, LOCAL_GAMMA, BOX_ONLY];
const ORIGINS = {
	"local-alpha": null,
	"local-beta": null,
	"box-beta": "mybox",
	"local-gamma": null,
	"box-only": "mybox",
};
const LOCAL_ONLY = [LOCAL_ALPHA, LOCAL_BETA, LOCAL_GAMMA];
const LOCAL_ORIGINS = { "local-alpha": null, "local-beta": null, "local-gamma": null };

test("detached window always stays on boundProjectId with no pending selection", () => {
	expect(
		resolveActiveProject({
			boundProjectId: "local-beta",
			current: { id: null, pending: { projectId: "local-alpha", cardKey: "gh:acme/alpha" } },
			currentCardKey: null,
			projects: PROJECTS,
			origins: ORIGINS,
			projectOrder: ["gh:acme/gamma"],
		}),
	).toEqual({ id: "local-beta", pending: null });
});

test("keeps current id when it is still in the reloaded project list", () => {
	expect(
		resolveActiveProject({
			boundProjectId: null,
			current: { id: "box-beta", pending: null },
			currentCardKey: "gh:acme/beta",
			projects: PROJECTS,
			origins: ORIGINS,
			projectOrder: ["gh:acme/gamma"],
		}),
	).toEqual({ id: "box-beta", pending: null });
});

test("keeps the same repo when a box member drops while the local copy remains", () => {
	expect(
		resolveActiveProject({
			boundProjectId: null,
			current: { id: "box-beta", pending: null },
			currentCardKey: "gh:acme/beta",
			projects: LOCAL_ONLY,
			origins: LOCAL_ORIGINS,
			projectOrder: ["gh:acme/gamma", "gh:acme/beta"],
		}),
	).toEqual({ id: "local-beta", pending: null });
});

test("restores the saved active project across reloads instead of projects[0]", () => {
	expect(
		resolveActiveProject({
			boundProjectId: null,
			current: { id: null, pending: { projectId: "local-beta", cardKey: "gh:acme/beta" } },
			currentCardKey: null,
			projects: PROJECTS,
			origins: ORIGINS,
			projectOrder: ["gh:acme/gamma"],
		}),
	).toEqual({ id: "local-beta", pending: null });
});

test("restores the saved repo via cardKey if its box copy is absent at launch", () => {
	expect(
		resolveActiveProject({
			boundProjectId: null,
			current: { id: null, pending: { projectId: "box-beta", cardKey: "gh:acme/beta" } },
			currentCardKey: null,
			projects: LOCAL_ONLY,
			origins: LOCAL_ORIGINS,
			projectOrder: ["gh:acme/gamma"],
		}),
	).toEqual({ id: "local-beta", pending: null });
});

test("holds a missing box-only project in pending and returns to it once its box appears", () => {
	const savedBoxOnly = { projectId: "box-only", cardKey: "engine:mybox:box-only" };

	// Startup before snapshot-less box connects: temporarily displays projectOrder[0], keeps pending.
	const atStartup = resolveActiveProject({
		boundProjectId: null,
		current: { id: null, pending: savedBoxOnly },
		currentCardKey: null,
		projects: LOCAL_ONLY,
		origins: LOCAL_ORIGINS,
		projectOrder: ["gh:acme/gamma", "gh:acme/beta"],
	});
	expect(atStartup).toEqual({ id: "local-gamma", pending: savedBoxOnly });

	// Box connects on the next reload: snaps back to box-only and clears pending.
	expect(
		resolveActiveProject({
			boundProjectId: null,
			current: atStartup,
			currentCardKey: "gh:acme/gamma",
			projects: PROJECTS,
			origins: ORIGINS,
			projectOrder: ["gh:acme/gamma", "gh:acme/beta"],
		}),
	).toEqual({ id: "box-only", pending: null });
});

test("transiently missing active box-only project falls back to projectOrder[0] and recovers when back", () => {
	// Wake timeout drops box-only for one read: shows projectOrder[0] (not projects[0]) and remembers box-only.
	const duringDrop = resolveActiveProject({
		boundProjectId: null,
		current: { id: "box-only", pending: null },
		currentCardKey: "engine:mybox:box-only",
		projects: LOCAL_ONLY,
		origins: LOCAL_ORIGINS,
		projectOrder: ["gh:acme/gamma", "gh:acme/beta"],
	});
	expect(duringDrop).toEqual({
		id: "local-gamma",
		pending: { projectId: "box-only", cardKey: "engine:mybox:box-only" },
	});

	// Box offline stand-in / reconnect arrives next: returns to box-only.
	expect(
		resolveActiveProject({
			boundProjectId: null,
			current: duringDrop,
			currentCardKey: "gh:acme/gamma",
			projects: PROJECTS,
			origins: ORIGINS,
			projectOrder: ["gh:acme/gamma", "gh:acme/beta"],
		}),
	).toEqual({ id: "box-only", pending: null });
});

test("falls back to most recent projectOrder before projects[0], and preserves pending when empty", () => {
	expect(
		resolveActiveProject({
			boundProjectId: null,
			current: { id: null, pending: null },
			currentCardKey: null,
			projects: PROJECTS,
			origins: ORIGINS,
			projectOrder: ["gh:acme/gamma", "gh:acme/beta"],
		}),
	).toEqual({ id: "local-gamma", pending: null });

	expect(
		resolveActiveProject({
			boundProjectId: null,
			current: { id: null, pending: null },
			currentCardKey: null,
			projects: PROJECTS,
			origins: ORIGINS,
			projectOrder: [],
		}),
	).toEqual({ id: "local-alpha", pending: null });

	const pendingBox = { projectId: "box-only", cardKey: "engine:mybox:box-only" };
	expect(
		resolveActiveProject({
			boundProjectId: null,
			current: { id: null, pending: pendingBox },
			currentCardKey: null,
			projects: [],
			origins: {},
			projectOrder: [],
		}),
	).toEqual({ id: null, pending: pendingBox });

	// Active box-only project with no local projects: an empty reload still captures it in pending.
	expect(
		resolveActiveProject({
			boundProjectId: null,
			current: { id: "box-only", pending: null },
			currentCardKey: "engine:mybox:box-only",
			projects: [],
			origins: {},
			projectOrder: [],
		}),
	).toEqual({ id: null, pending: pendingBox });

	// Explicit removal clears current.id before reload, so an empty reload resolves with pending: null.
	expect(
		resolveActiveProject({
			boundProjectId: null,
			current: { id: null, pending: null },
			currentCardKey: null,
			projects: [],
			origins: {},
			projectOrder: [],
		}),
	).toEqual({ id: null, pending: null });
});

test("saved active project survives storage round-trip and ignores corrupt JSON", () => {
	saveActiveProject({ projectId: "local-beta", cardKey: "gh:acme/beta" });
	expect(readActiveProject()).toEqual({ projectId: "local-beta", cardKey: "gh:acme/beta" });

	saveActiveProject(null);
	expect(readActiveProject()).toBeNull();

	store.set("ateam.activeProject", "{bad json");
	expect(readActiveProject()).toBeNull();

	store.set("ateam.activeProject", JSON.stringify({ projectId: 123 }));
	expect(readActiveProject()).toBeNull();
});
