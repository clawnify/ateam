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

test("detached window always stays on boundProjectId", () => {
	expect(
		resolveActiveProject({
			boundProjectId: "local-beta",
			currentId: null,
			currentCardKey: null,
			saved: { projectId: "local-alpha", cardKey: "gh:acme/alpha" },
			projects: PROJECTS,
			origins: ORIGINS,
			projectOrder: ["gh:acme/gamma"],
		}),
	).toBe("local-beta");
});

test("keeps currentId when it is still in the reloaded project list", () => {
	expect(
		resolveActiveProject({
			boundProjectId: null,
			currentId: "box-beta",
			currentCardKey: "gh:acme/beta",
			saved: null,
			projects: PROJECTS,
			origins: ORIGINS,
			projectOrder: ["gh:acme/gamma"],
		}),
	).toBe("box-beta");
});

test("keeps the same repo when a box member drops while the local copy remains", () => {
	const withoutBox = [LOCAL_ALPHA, LOCAL_BETA, LOCAL_GAMMA];
	expect(
		resolveActiveProject({
			boundProjectId: null,
			currentId: "box-beta",
			currentCardKey: "gh:acme/beta",
			saved: { projectId: "box-beta", cardKey: "gh:acme/beta" },
			projects: withoutBox,
			origins: { "local-alpha": null, "local-beta": null, "local-gamma": null },
			projectOrder: ["gh:acme/gamma", "gh:acme/beta"],
		}),
	).toBe("local-beta");
});

test("restores the saved active project across reloads instead of projects[0]", () => {
	expect(
		resolveActiveProject({
			boundProjectId: null,
			currentId: null,
			currentCardKey: null,
			saved: { projectId: "local-beta", cardKey: "gh:acme/beta" },
			projects: PROJECTS,
			origins: ORIGINS,
			projectOrder: ["gh:acme/gamma"],
		}),
	).toBe("local-beta");
});

test("restores the saved repo via cardKey if its box copy is absent at launch", () => {
	expect(
		resolveActiveProject({
			boundProjectId: null,
			currentId: null,
			currentCardKey: null,
			saved: { projectId: "box-beta", cardKey: "gh:acme/beta" },
			projects: [LOCAL_ALPHA, LOCAL_BETA, LOCAL_GAMMA],
			origins: { "local-alpha": null, "local-beta": null, "local-gamma": null },
			projectOrder: ["gh:acme/gamma"],
		}),
	).toBe("local-beta");
});

test("falls back to most recent projectOrder before projects[0] when nothing is saved or current vanished", () => {
	// Initial launch with no saved activeProject yet, but with projectOrder history.
	expect(
		resolveActiveProject({
			boundProjectId: null,
			currentId: null,
			currentCardKey: null,
			saved: null,
			projects: PROJECTS,
			origins: ORIGINS,
			projectOrder: ["gh:acme/gamma", "gh:acme/beta"],
		}),
	).toBe("local-gamma");

	// Active box-only project vanished (e.g. box forgotten): falls back to projectOrder[0], not projects[0].
	expect(
		resolveActiveProject({
			boundProjectId: null,
			currentId: "box-only",
			currentCardKey: "engine:mybox:box-only",
			saved: { projectId: "box-only", cardKey: "engine:mybox:box-only" },
			projects: [LOCAL_ALPHA, LOCAL_BETA, LOCAL_GAMMA],
			origins: { "local-alpha": null, "local-beta": null, "local-gamma": null },
			projectOrder: ["gh:acme/gamma", "gh:acme/beta"],
		}),
	).toBe("local-gamma");
});

test("falls back to projects[0] when there is no saved project or projectOrder, and null when empty", () => {
	expect(
		resolveActiveProject({
			boundProjectId: null,
			currentId: null,
			currentCardKey: null,
			saved: null,
			projects: PROJECTS,
			origins: ORIGINS,
			projectOrder: [],
		}),
	).toBe("local-alpha");

	expect(
		resolveActiveProject({
			boundProjectId: null,
			currentId: "local-beta",
			currentCardKey: "gh:acme/beta",
			saved: null,
			projects: [],
			origins: {},
			projectOrder: ["gh:acme/gamma"],
		}),
	).toBeNull();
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
