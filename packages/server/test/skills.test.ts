import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { linkSkill, listSkills, parseFrontmatter } from "../src/skills";

let home: string;
let repo: string;

const write = (path: string, text: string) => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
};
const skill = (dir: string, name: string, description = `${name} does a thing`, extra = "") =>
	write(
		join(dir, name, "SKILL.md"),
		`---\nname: ${name}\ndescription: ${description}\n${extra}---\n\nBody of ${name}.\n`,
	);
const names = (xs: { name: string }[]) => xs.map((x) => x.name).sort();

beforeEach(() => {
	home = realpathSync(mkdtempSync(join(tmpdir(), "ateam-skills-home-")));
	repo = realpathSync(mkdtempSync(join(tmpdir(), "ateam-skills-repo-")));
});
afterEach(() => {
	rmSync(home, { recursive: true, force: true });
	rmSync(repo, { recursive: true, force: true });
});

describe("parseFrontmatter", () => {
	test("quoted, folded and plain values", () => {
		const fm = parseFrontmatter(
			'---\nname: wrap\ndescription: "Rule on it: finish now"\nargument-hint: [x]\n---\n# Title\n',
		);
		expect(fm).toMatchObject({
			name: "wrap",
			description: "Rule on it: finish now",
			present: true,
			firstLine: "Title",
		});
		const folded = parseFrontmatter(
			"---\nname: a\ndescription: >\n  one\n  two\nuser-invocable: false\n---\n",
		);
		expect(folded.description).toBe("one two");
		expect(folded.userInvocable).toBe(false);
	});
	test("no frontmatter: the first body line stands in", () => {
		expect(parseFrontmatter("Merge the branch.\n\nSteps:")).toMatchObject({
			present: false,
			firstLine: "Merge the branch.",
		});
	});
});

describe("listSkills: claude", () => {
	test("personal, project, plugin, commands and synced skills, each invoked with /", async () => {
		skill(join(home, ".claude", "skills"), "research-topic");
		skill(join(home, ".claude", "skills"), "hidden", "x", "user-invocable: false\n");
		skill(join(repo, ".claude", "skills"), "project-only");
		write(join(home, ".claude", "commands", "merge.md"), "Merge the current branch via GitHub.\n");
		write(
			join(home, ".claude", "commands", "frontend", "lint.md"),
			"---\ndescription: Lint it\n---\n",
		);
		skill(join(home, ".claude", "skills", "synced", "acct"), "docx");
		const install = join(home, ".claude", "plugins", "cache", "greybeard", "abc");
		skill(join(install, "skills"), "pressure-test");
		write(
			join(home, ".claude", "settings.json"),
			JSON.stringify({ enabledPlugins: { "greybeard@greybeard": true, "off@x": false } }),
		);
		write(
			join(home, ".claude", "plugins", "installed_plugins.json"),
			JSON.stringify({
				version: 2,
				plugins: { "greybeard@greybeard": [{ scope: "user", installPath: install }] },
			}),
		);

		const skills = await listSkills("claude", { cwd: repo, root: repo, home, env: {} });
		expect(names(skills)).toEqual([
			"anthropic-skills:docx",
			"frontend:lint",
			"greybeard:pressure-test",
			"merge",
			"project-only",
			"research-topic",
		]);
		const merge = skills.find((s) => s.name === "merge");
		expect(merge).toMatchObject({
			command: "/merge",
			scope: "command",
			description: "Merge the current branch via GitHub.",
		});
		expect(skills.find((s) => s.name === "greybeard:pressure-test")?.command).toBe(
			"/greybeard:pressure-test",
		);
	});

	test("a personal skill beats a project one and a command of the same name", async () => {
		skill(join(home, ".claude", "skills"), "deploy", "personal");
		skill(join(repo, ".claude", "skills"), "deploy", "project");
		write(join(home, ".claude", "commands", "deploy.md"), "command\n");
		const skills = await listSkills("claude", { cwd: repo, root: repo, home, env: {} });
		expect(skills).toHaveLength(1);
		expect(skills[0]).toMatchObject({ description: "personal", scope: "personal" });
	});

	test("usage from the prompt history ranks skills, counting a plugin skill typed without its namespace", async () => {
		skill(join(home, ".claude", "skills"), "research-topic");
		skill(join(home, ".claude", "skills"), "humanize-writing");
		const install = join(home, "plug");
		skill(join(install, "skills"), "pressure-test");
		write(
			join(home, ".claude", "settings.json"),
			JSON.stringify({ enabledPlugins: { "greybeard@g": true } }),
		);
		write(
			join(home, ".claude", "plugins", "installed_plugins.json"),
			JSON.stringify({ plugins: { "greybeard@g": [{ scope: "user", installPath: install }] } }),
		);
		const now = Date.UTC(2026, 9, 31);
		const day = 86_400_000;
		const lines = [
			{ display: "/research-topic x", timestamp: now - day },
			{ display: "/greybeard:pressure-test", timestamp: now - day },
			{ display: "/pressure-test the plan", timestamp: now - 2 * day },
			{ display: "/pressure-test", timestamp: now - 2 * day },
			{ display: "/research-topic old", timestamp: now - 40 * day },
			{ display: "no command", timestamp: now },
		];
		write(
			join(home, ".claude", "history.jsonl"),
			`${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
		);
		// A distinct home per test keeps the usage cache from leaking across tests.
		const skills = await listSkills("claude", { cwd: repo, root: repo, home, env: {}, now });
		expect(skills.map((s) => [s.name, s.uses])).toEqual([
			["greybeard:pressure-test", 3],
			["research-topic", 1],
			["humanize-writing", 0],
		]);
	});

	test("a session in a subfolder also sees project skills of the folders above it, up to the worktree root", async () => {
		const outer = realpathSync(mkdtempSync(join(tmpdir(), "ateam-skills-outer-")));
		const root = join(outer, "repo");
		skill(join(outer, ".claude", "skills"), "outside-root");
		skill(join(root, ".claude", "skills"), "root-skill");
		skill(join(root, "apps", "web", ".claude", "skills"), "web-skill");
		const skills = await listSkills("claude", {
			cwd: join(root, "apps", "web"),
			root,
			home,
			env: {},
		});
		expect(names(skills)).toEqual(["root-skill", "web-skill"]);
		rmSync(outer, { recursive: true, force: true });
	});
});

describe("listSkills: codex", () => {
	test("reads ~/.agents/skills and repo .agents/skills, needs a description, invokes with $", async () => {
		skill(join(home, ".agents", "skills"), "research-topic");
		write(join(home, ".agents", "skills", "no-desc", "SKILL.md"), "---\nname: no-desc\n---\n");
		write(join(home, ".agents", "skills", "no-fm", "SKILL.md"), "Just a body\n");
		skill(join(repo, ".agents", "skills", "group"), "nested");
		skill(join(home, ".claude", "skills"), "claude-only");
		const skills = await listSkills("codex", { cwd: repo, root: repo, home, env: {} });
		expect(names(skills)).toEqual(["nested", "research-topic"]);
		expect(skills.find((s) => s.name === "research-topic")?.command).toBe("$research-topic");
	});

	test("skills of a plugin enabled in config.toml are namespaced plugin:skill", async () => {
		const cache = join(home, ".codex", "plugins", "cache", "greybeard", "greybeard", "local");
		skill(join(cache, "skills"), "wrap");
		skill(join(home, ".codex", "plugins", "cache", "m", "off", "1", "skills"), "nope");
		write(
			join(home, ".codex", "config.toml"),
			'[plugins."greybeard@greybeard"]\nenabled = true\n\n[plugins."off@m"]\nenabled = false\n\n[tui]\nx = 1\n',
		);
		const skills = await listSkills("codex", { cwd: repo, root: repo, home, env: {} });
		expect(skills.map((s) => s.command)).toEqual(["$greybeard:wrap"]);
	});

	test("one skill reached through two symlinked folders is listed once", async () => {
		skill(join(home, ".claude", "skills"), "boxd-cli");
		mkdirSync(join(home, ".agents"), { recursive: true });
		symlinkSync(join(home, ".claude", "skills"), join(home, ".agents", "skills"));
		mkdirSync(join(home, ".codex", "skills"), { recursive: true });
		symlinkSync(
			join(home, ".claude", "skills", "boxd-cli"),
			join(home, ".codex", "skills", "boxd-cli"),
		);
		const skills = await listSkills("codex", { cwd: repo, root: repo, home, env: {} });
		expect(names(skills)).toEqual(["boxd-cli"]);
	});
});

describe("listSkills: opencode", () => {
	test("reads Claude's and the shared folders plus its own, needs a name, invokes with /", async () => {
		skill(join(home, ".claude", "skills"), "from-claude");
		skill(join(home, ".agents", "skills"), "from-agents");
		skill(join(home, ".config", "opencode", "skills"), "own");
		skill(join(repo, ".opencode", "skill"), "project-own");
		write(join(home, ".claude", "skills", "nameless", "SKILL.md"), "---\ndescription: d\n---\n");
		const skills = await listSkills("opencode", { cwd: repo, root: repo, home, env: {} });
		expect(names(skills)).toEqual([
			"customize-opencode",
			"from-agents",
			"from-claude",
			"own",
			"project-own",
		]);
		expect(skills.every((s) => s.command === `/${s.name}`)).toBe(true);
	});

	test("its switches turn the Claude folders off", async () => {
		skill(join(home, ".claude", "skills"), "from-claude");
		skill(join(home, ".agents", "skills"), "from-agents");
		const skills = await listSkills("opencode", {
			cwd: repo,
			root: repo,
			home,
			env: { OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1" },
		});
		expect(names(skills)).toEqual(["customize-opencode", "from-agents"]);
	});
});

describe("listSkills: antigravity", () => {
	test("lists slash commands from the session's workspace, personal and built-in skill folders", async () => {
		const shared = join(home, ".agents", "skills");
		const gemini = join(home, ".gemini");
		const cli = join(gemini, "antigravity-cli");
		const cwd = join(repo, "packages", "app");
		skill(shared, "shared");
		skill(shared, "review", "Personal review");
		skill(join(repo, ".agents", "skills"), "review", "Project review");
		skill(join(cwd, ".agent", "skills"), "app-only");
		write(
			join(repo, ".gemini", "config.json"),
			JSON.stringify({ personal_customization_dir: "people/{user}" }),
		);
		skill(join(repo, "people", "tester", ".agents", "skills"), "personal-project");
		skill(join(repo, "other", ".agents", "skills"), "sibling");
		skill(join(repo, ".agents", "skills", "group"), "too-deep");
		skill(join(cli, "skills"), "cli-only");
		skill(join(gemini, "skills"), "gemini-shared");
		skill(join(gemini, "config", "skills"), "global");
		skill(join(home, ".claude", "skills"), "claude-only");
		skill(shared, "implicit", "Only the agent can invoke this", "disable-slash-command: true\n");
		skill(shared, "shadowed");
		skill(
			join(repo, ".agents", "skills"),
			"shadowed",
			"Hidden override",
			"disable-slash-command: true # available to the agent only\n",
		);
		skill(join(cli, "builtin", "skills"), "run-workflow");
		skill(join(cli, "builtin", "skills"), "migrate-workflows");
		const skills = await listSkills("antigravity", {
			cwd,
			root: repo,
			home,
			env: { USER: "tester" },
		});
		expect(skills.map((s) => [s.command, s.scope])).toEqual([
			["/app-only", "project"],
			["/cli-only", "personal"],
			["/gemini-shared", "personal"],
			["/global", "personal"],
			["/personal-project", "project"],
			["/review", "project"],
			["/run-workflow", "system"],
			["/shared", "personal"],
		]);
		expect(skills.find((s) => s.name === "review")?.description).toBe("Project review");
	});

	test("enabled plugin skills use their directory namespace; disabled plugins contribute none", async () => {
		const plugins = join(repo, ".agents", "plugins");
		for (const name of ["toolkit", "off", "disabled-by-user"]) {
			write(
				join(plugins, name, "plugin.json"),
				JSON.stringify({ name: "Display name", disabled: true }),
			);
			skill(join(plugins, name, "skills"), "review");
		}
		write(join(plugins, "disabled-by-user", "plugin.json"), "{}");
		skill(join(repo, ".agents", "skills"), "review");
		write(join(repo, ".agents", "skills.json"), JSON.stringify({ exclude: ["review"] }));
		write(
			join(home, ".gemini", "config", "config.json"),
			JSON.stringify({
				plugins: { toolkit: { enabled: true }, "disabled-by-user": { enabled: false } },
			}),
		);
		skill(join(plugins, "not-a-plugin", "skills"), "ignore");
		const skills = await listSkills("antigravity", { cwd: repo, root: repo, home });
		expect(skills.map((s) => [s.command, s.scope])).toEqual([["/toolkit:review", "plugin"]]);
	});

	test("resolves manifest skills, inherited entries and exclusions without following cycles", async () => {
		const manifest = join(repo, ".agents", "skills.json");
		const inherited = join(repo, "team", ".agents", "skills.json");
		write(
			manifest,
			JSON.stringify({
				entries: [{ path: "extras", include_only: ["nested/selected"] }],
				inherits: [{ path: inherited, exclude: ["skip"] }],
				exclude: ["hidden"],
			}),
		);
		write(
			inherited,
			JSON.stringify({ entries: [{ path: "skills" }], inherits: [{ path: manifest }] }),
		);
		skill(join(repo, "extras", "nested"), "selected");
		skill(join(repo, "extras"), "unselected");
		skill(join(repo, ".agents", "skills"), "hidden");
		skill(join(repo, "skills"), "inherited");
		skill(join(repo, "skills"), "skip");
		const skills = await listSkills("antigravity", { cwd: repo, root: repo, home });
		expect(skills.map((s) => s.command)).toEqual(["/inherited", "/selected"]);
	});

	test("a skill added through Ateam is visible under its native slash command", async () => {
		skill(repo, "my-skill");
		await linkSkill(join(repo, "my-skill"), { home });
		expect(
			(await listSkills("antigravity", { cwd: repo, root: repo, home })).map((s) => s.command),
		).toEqual(["/my-skill"]);
	});

	test("manifest selection preserves symlink names and inherited collection-relative names", async () => {
		const file = join(repo, "docs", "review.md");
		write(file, "---\ndescription: Check a change\n---\nReview it.");
		mkdirSync(join(repo, "review"));
		symlinkSync(file, join(repo, "review", "SKILL.md"));
		skill(join(repo, "tools", "nested"), "selected");
		write(
			join(repo, "shared.json"),
			JSON.stringify({
				entries: [{ path: "tools", include_only: ["nested/selected"] }],
			}),
		);
		for (const filter of ["include_only", "exclude"]) {
			write(
				join(repo, ".agents", "skills.json"),
				JSON.stringify({
					entries: [{ path: "review/SKILL.md" }],
					inherits: [{ path: "shared.json", [filter]: ["nested/selected"] }],
				}),
			);
			expect(names(await listSkills("antigravity", { cwd: repo, root: repo, home }))).toEqual(
				filter === "include_only" ? ["review", "selected"] : ["review"],
			);
		}
	});

	test("workspace manifest links resolve within the worktree, including when its root is a symlink", async () => {
		const alias = join(home, "checkout");
		symlinkSync(repo, alias, "dir");
		const config = join(repo, ".agents");
		write(
			join(config, "skills.json"),
			JSON.stringify({
				entries: [{ path: "collection" }],
				inherits: [{ path: ".agents/team.json" }, { path: ".agents/personal.json" }],
			}),
		);
		write(join(repo, "team.json"), JSON.stringify({ entries: [{ path: "team-skills" }] }));
		write(join(home, "personal.json"), JSON.stringify({ entries: [{ path: "unused-skills" }] }));
		symlinkSync(join(repo, "team.json"), join(config, "team.json"));
		symlinkSync(join(home, "personal.json"), join(config, "personal.json"));
		skill(join(repo, "team-skills"), "team");
		skill(join(repo, "unused-skills"), "unused");
		skill(home, "personal");
		const collection = join(repo, "collection");
		mkdirSync(join(collection, "file-link"), { recursive: true });
		symlinkSync(join(home, "personal"), join(collection, "folder-link"), "dir");
		symlinkSync(join(home, "personal", "SKILL.md"), join(collection, "file-link", "SKILL.md"));
		expect(names(await listSkills("antigravity", { cwd: alias, root: alias, home }))).toEqual([
			"team",
		]);
	});

	test("usage from agy's prompt history ranks skills over the last 30 days", async () => {
		skill(join(home, ".agents", "skills"), "merge");
		skill(join(home, ".agents", "skills"), "research-topic");
		const now = Date.UTC(2026, 11, 8);
		const day = 86_400_000;
		const lines = [
			{ display: "/research-topic x", timestamp: now - day, conversationId: "a" },
			{ display: "/research-topic", timestamp: now - 2 * day },
			{ display: "/merge", timestamp: now - day, type: undefined },
			{ display: "/merge old", timestamp: now - 40 * day },
		];
		write(
			join(home, ".gemini", "antigravity-cli", "history.jsonl"),
			`${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
		);
		const skills = await listSkills("antigravity", { cwd: repo, root: repo, home, env: {}, now });
		expect(skills.filter((s) => s.uses).map((s) => [s.name, s.uses])).toEqual([
			["research-topic", 2],
			["merge", 1],
		]);
	});
});

test("a shell or an unknown agent has no skills", async () => {
	skill(join(home, ".claude", "skills"), "x");
	expect(await listSkills("shell", { cwd: repo, root: repo, home, env: {} })).toEqual([]);
	expect(await listSkills("unknown", { cwd: repo, root: repo, home, env: {} })).toEqual([]);
});

describe("linkSkill", () => {
	test("links into ~/.claude/skills and ~/.agents/skills; a dry run writes nothing", async () => {
		skill(repo, "my-skill");
		const source = join(repo, "my-skill");
		const plan = await linkSkill(join(source, "SKILL.md"), { home, dryRun: true });
		expect(plan.name).toBe("my-skill");
		expect(plan.links.map((l) => [l.path, l.status])).toEqual([
			[join(home, ".claude", "skills", "my-skill"), "create"],
			[join(home, ".agents", "skills", "my-skill"), "create"],
		]);
		expect(existsSync(join(home, ".claude"))).toBe(false);

		await linkSkill(source, { home });
		expect(readlinkSync(join(home, ".claude", "skills", "my-skill"))).toBe(source);
		expect(readlinkSync(join(home, ".agents", "skills", "my-skill"))).toBe(source);
		// Linking again is a no-op, not a conflict.
		const again = await linkSkill(source, { home });
		expect(again.links.every((l) => l.status === "exists")).toBe(true);
	});

	test("one link when ~/.agents/skills is the same folder as ~/.claude/skills, and it names the real folder", async () => {
		const dotfiles = join(home, "dotfiles", "claude", "skills");
		mkdirSync(dotfiles, { recursive: true });
		mkdirSync(join(home, ".claude"), { recursive: true });
		symlinkSync(dotfiles, join(home, ".claude", "skills"));
		mkdirSync(join(home, ".agents"), { recursive: true });
		symlinkSync("../.claude/skills", join(home, ".agents", "skills"));
		skill(repo, "my-skill");
		const res = await linkSkill(join(repo, "my-skill"), { home });
		expect(res.links).toEqual([
			{ path: join(home, ".claude", "skills", "my-skill"), realDir: dotfiles, status: "create" },
		]);
		expect(existsSync(join(dotfiles, "my-skill", "SKILL.md"))).toBe(true);
	});

	test("refuses a name another skill holds, and a folder with no SKILL.md", async () => {
		skill(join(home, ".claude", "skills"), "my-skill", "the existing one");
		skill(repo, "my-skill");
		await expect(linkSkill(join(repo, "my-skill"), { home })).rejects.toThrow(/already exists/);
		mkdirSync(join(repo, "empty"));
		await expect(linkSkill(join(repo, "empty"), { home })).rejects.toThrow(/No SKILL.md/);
	});
});

describe("sessionCommands: what was sent in this conversation", () => {
	const claudeLine = (o: Record<string, unknown>) => `${JSON.stringify(o)}\n`;
	const typed = (cmd: string, extra: Record<string, unknown> = {}) =>
		claudeLine({
			type: "user",
			message: {
				role: "user",
				content: `<command-message>${cmd}</command-message>\n<command-name>/${cmd}</command-name>`,
			},
			...extra,
		});

	test("claude: counts typed commands in that session's transcript only, and reads only what was appended", async () => {
		const dir = join(home, ".claude", "projects", "-some-worktree");
		const file = join(dir, "sess-1.jsonl");
		write(join(dir, "other.jsonl"), typed("research-topic"));
		write(
			file,
			typed("greybeard:pressure-test") +
				// The harness's own expansion of it, and a subagent's turn: not the user's.
				typed("greybeard:pressure-test", { isMeta: true }) +
				typed("research-topic", { isSidechain: true }) +
				claudeLine({
					type: "api-request-blob",
					message: { content: "<command-name>/merge</command-name>" },
				}) +
				claudeLine({ type: "user", message: { content: "just a prompt" } }),
		);
		skill(join(home, ".claude", "skills"), "research-topic");
		const install = join(home, "plug");
		skill(join(install, "skills"), "pressure-test");
		write(
			join(home, ".claude", "settings.json"),
			JSON.stringify({ enabledPlugins: { "greybeard@g": true } }),
		);
		write(
			join(home, ".claude", "plugins", "installed_plugins.json"),
			JSON.stringify({ plugins: { "greybeard@g": [{ scope: "user", installPath: install }] } }),
		);
		const ctx = { cwd: repo, root: repo, home, env: {}, sessionId: "sess-1" };
		const first = await listSkills("claude", ctx);
		expect(first.map((s) => [s.name, s.sessionUses])).toEqual([
			["greybeard:pressure-test", 1],
			["research-topic", 0],
		]);

		// The user sends two more, one typed without the plugin's namespace.
		appendFileSync(file, typed("research-topic") + typed("pressure-test"));
		const second = await listSkills("claude", ctx);
		expect(second.map((s) => [s.name, s.sessionUses])).toEqual([
			["greybeard:pressure-test", 2],
			["research-topic", 1],
		]);
	});

	const codexMessage = (text: string) =>
		`${JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } })}\n`;

	test("codex: counts $mentions the user typed, not the instructions Codex injects", async () => {
		const day = join(home, ".codex", "sessions", "2026", "10", "31");
		write(
			join(day, "rollout-2026-10-31T10-00-00-thread-9.jsonl"),
			codexMessage("# AGENTS.md instructions\nuse $research-topic for research") +
				codexMessage('<skill name="research-topic">body mentioning $research-topic</skill>') +
				codexMessage("$research-topic what do people pay for X") +
				codexMessage("then $research-topic again, and ignore $HOME"),
		);
		skill(join(home, ".agents", "skills"), "research-topic");
		const skills = await listSkills("codex", {
			cwd: repo,
			root: repo,
			home,
			env: {},
			sessionId: "thread-9",
		});
		expect(skills.map((s) => [s.name, s.sessionUses])).toEqual([["research-topic", 2]]);
	});

	test("codex: follows the same conversation into new rollout files on toolbar refresh", async () => {
		const codexHome = join(home, ".codex");
		skill(join(codexHome, "plugins/cache/greybeard/greybeard/local/skills"), "pressure-test");
		write(join(codexHome, "config.toml"), '[plugins."greybeard@greybeard"]\nenabled = true\n');
		const command = "$greybeard:pressure-test";
		const sent = codexMessage(command);
		const day = join(codexHome, "sessions/2026/10/31");
		const nextDay = join(codexHome, "sessions/2026/11/01");
		const ctx = { cwd: repo, root: repo, home, env: {}, sessionId: "thread-7" };
		const count = async () =>
			(await listSkills("codex", ctx)).find((s) => s.command === command)?.sessionUses;
		write(join(day, "rollout-2026-10-31T10-00-00-thread-7.jsonl"), sent);
		expect(await count()).toBe(1);

		write(join(day, "rollout-2026-10-31T10-15-00-thread-7_part-2.jsonl"), sent);
		const latest = join(nextDay, "rollout-2026-11-01T09-30-00-thread-7_part-3.jsonl");
		write(latest, sent);
		write(join(nextDay, "rollout-2026-11-01T09-31-00-other_thread-7.jsonl"), sent);
		expect(await count()).toBe(3);
		appendFileSync(latest, sent);
		expect(await Promise.all([count(), count()])).toEqual([4, 4]);
		expect(await count()).toBe(4);
	});

	const agyStep = (o: Record<string, unknown>) => `${JSON.stringify({ step_index: 0, ...o })}\n`;
	const agyPrompt = (text: string, metadata = "") =>
		agyStep({
			source: "USER_EXPLICIT",
			type: "USER_INPUT",
			status: "DONE",
			content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n${metadata}</ADDITIONAL_METADATA>`,
		});

	test("antigravity: counts prompts that open with a slash command, in that conversation's log only", async () => {
		const id = "11111111-2222-4333-8444-555555555555";
		const brain = join(home, ".gemini", "antigravity-cli", "brain");
		const log = join(brain, id, ".system_generated", "logs", "transcript.jsonl");
		write(
			join(
				brain,
				"66666666-7777-4888-8999-000000000000",
				".system_generated",
				"logs",
				"transcript.jsonl",
			),
			agyPrompt("/merge"),
		);
		write(
			log,
			agyPrompt(
				"/greybeard:pressure-test",
				"/greybeard:pressure-test is a [Slash Command]:\n<SKILL>…",
			) +
				agyPrompt("/tmp/ateam-attachments/shot.png what is this?") +
				agyPrompt("please run /merge later") +
				agyStep({ source: "MODEL", type: "PLANNER_RESPONSE", content: "/merge" }),
		);
		skill(join(home, ".agents", "skills"), "merge");
		const install = join(home, ".gemini", "config", "plugins", "greybeard");
		skill(join(install, "skills"), "pressure-test");
		write(join(install, "plugin.json"), JSON.stringify({ name: "greybeard" }));
		const ctx = { cwd: repo, root: repo, home, env: {}, sessionId: id };
		const counts = async () =>
			Object.fromEntries(
				(await listSkills("antigravity", ctx)).map((s) => [s.name, s.sessionUses]),
			);
		expect(await counts()).toMatchObject({ "greybeard:pressure-test": 1, merge: 0 });

		// Sent next, with a long prompt agy cut short at the end.
		appendFileSync(log, agyPrompt(`/merge ${"x".repeat(5000)}`.slice(0, 4000)));
		expect(await counts()).toMatchObject({ "greybeard:pressure-test": 1, merge: 1 });
	});

	test("antigravity: a reported id that is not agy's uuid reads nothing", async () => {
		skill(join(home, ".agents", "skills"), "merge");
		write(
			join(home, ".gemini", "antigravity-cli", "brain", "..", "transcript.jsonl"),
			agyPrompt("/merge"),
		);
		const skills = await listSkills("antigravity", {
			cwd: repo,
			root: repo,
			home,
			env: {},
			sessionId: "../brain/..",
		});
		expect(skills.find((s) => s.name === "merge")?.sessionUses).toBe(0);
	});

	test("no conversation id, or no transcript for it: nothing counted", async () => {
		skill(join(home, ".claude", "skills"), "research-topic");
		const none = await listSkills("claude", { cwd: repo, root: repo, home, env: {} });
		const missing = await listSkills("claude", {
			cwd: repo,
			root: repo,
			home,
			env: {},
			sessionId: "nope",
		});
		expect([none[0]?.sessionUses, missing[0]?.sessionUses]).toEqual([0, 0]);
	});
});
