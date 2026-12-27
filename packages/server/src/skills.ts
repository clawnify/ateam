// The skills an agent session can invoke, read from the folders that agent
// itself reads. Ateam keeps no skill store of its own: a second list would go
// stale against the agents' folders, and "which skills does this agent see?" is
// exactly the question people say they can no longer answer. Engine-side on
// purpose, like session search: a task on a box lists the box's skills.
//
// Each agent's discovery rule is replicated from its own source at the versions
// this was written against (Claude Code 2.1.316 docs, codex rust-v0.165.0
// `ext/skills/src/host_roots.rs` + `loader/`, opencode v1.18.34
// `src/skill/index.ts`, Antigravity CLI 1.5.20's slash menu). Claude Code
// has no command that lists skills; doing discovery on disk keeps one code
// path with one table to update when an agent moves a folder.
//
// Linking (`linkSkill`) writes one symlink per agent folder. A symlink rather
// than a copy, so an edit at the source reaches the agents without a sync step:
// the "single source of truth" every skill manager converged on.
import { existsSync } from "node:fs";
import {
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	readlink,
	realpath,
	stat,
	symlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SkillDTO, SkillLinkResult, SkillScope } from "@ateam/protocol";

/** Where to look. `cwd` is the session's directory, `root` its worktree root. */
export interface SkillContext {
	cwd: string;
	root: string;
	home?: string;
	env?: NodeJS.ProcessEnv;
	now?: number;
	/** The terminal's own agent conversation, to count what was sent in it. */
	sessionId?: string | null;
}

/** What a SKILL.md (or a Claude command file) says about itself. */
interface Frontmatter {
	name?: string;
	description?: string;
	userInvocable?: boolean;
	slashDisabled?: boolean;
	/** Whether the file opened with a `---` block at all (Codex requires one). */
	present: boolean;
	/** First non-empty body line: Claude's description for a file without one. */
	firstLine: string;
}

/**
 * Just enough YAML for the fields every agent reads: `key: value`, quoted
 * values, and `>` / `|` block scalars. Malformed input yields what parsed, as
 * Claude Code does (it loads the body with empty metadata rather than failing).
 */
export function parseFrontmatter(text: string): Frontmatter {
	const lines = text.replace(/^﻿/, "").split(/\r?\n/);
	const out: Frontmatter = { present: false, firstLine: "" };
	let i = 0;
	const fields: Record<string, string> = {};
	if (lines[0]?.trim() === "---") {
		const end = lines.findIndex((l, n) => n > 0 && l.trim() === "---");
		if (end > 0) {
			out.present = true;
			for (i = 1; i < end; i++) {
				const m = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(lines[i] ?? "");
				if (!m) continue;
				const key = m[1] as string;
				let value = (m[2] ?? "").trim();
				if (value === ">" || value === "|" || /^[>|][+-]?$/.test(value)) {
					const folded = value.startsWith(">");
					const block: string[] = [];
					while (i + 1 < end && /^(\s+|$)/.test(lines[i + 1] ?? ""))
						block.push((lines[++i] ?? "").trim());
					value = block.join(folded ? " " : "\n").trim();
				} else if (/^".*"$/.test(value)) {
					try {
						value = JSON.parse(value) as string;
					} catch {
						value = value.slice(1, -1);
					}
				} else if (/^'.*'$/.test(value)) {
					value = value.slice(1, -1).replace(/''/g, "'");
				} else if (!value.startsWith('"') && !value.startsWith("'")) {
					value = value.replace(/[ \t]+#.*$/, "");
				}
				fields[key] = value;
			}
			i = end + 1;
		} else {
			i = 0;
		}
	}
	for (; i < lines.length; i++) {
		const l = (lines[i] ?? "").trim();
		if (l) {
			out.firstLine = l.replace(/^#+\s*/, "");
			break;
		}
	}
	if (fields.name) out.name = fields.name;
	if (fields.description) out.description = fields.description;
	if (fields["user-invocable"] === "false") out.userInvocable = false;
	if (fields["disable-slash-command"] === "true") out.slashDisabled = true;
	return out;
}

async function readText(path: string): Promise<string | null> {
	try {
		return await readFile(path, "utf8");
	} catch {
		return null;
	}
}

async function isDir(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isDirectory();
	} catch {
		return false;
	}
}

async function entries(dir: string): Promise<string[]> {
	try {
		return await readdir(dir);
	} catch {
		return [];
	}
}

/** `<dir>/<name>/SKILL.md`, one level deep: Claude Code's layout. */
async function oneLevel(dir: string): Promise<string[]> {
	const out: string[] = [];
	for (const name of (await entries(dir)).sort()) {
		const file = join(dir, name, "SKILL.md");
		if (existsSync(file)) out.push(file);
	}
	return out;
}

/**
 * Every SKILL.md under `dir`, following symlinks, to `maxDepth` folders down.
 * A folder holding a SKILL.md is a skill and is not searched further (its own
 * scripts or node_modules are not more skills). Visited real paths guard
 * against symlink loops.
 */
async function recursive(
	dir: string,
	opts: { maxDepth: number; hidden: boolean },
	seen = new Set<string>(),
	depth = 0,
): Promise<string[]> {
	let real: string;
	try {
		real = await realpath(dir);
	} catch {
		return [];
	}
	if (seen.has(real)) return [];
	seen.add(real);
	const file = join(dir, "SKILL.md");
	if (existsSync(file)) return [file];
	if (depth >= opts.maxDepth) return [];
	const out: string[] = [];
	for (const name of (await entries(dir)).sort()) {
		if (name === "node_modules" || name === ".git") continue;
		if (!opts.hidden && name.startsWith(".")) continue;
		const child = join(dir, name);
		if (await isDir(child)) out.push(...(await recursive(child, opts, seen, depth + 1)));
	}
	return out;
}

/** Claude command files: `<dir>/**.md`, where `a/b.md` is `/a:b`. */
async function commandFiles(dir: string): Promise<{ file: string; name: string }[]> {
	const out: { file: string; name: string }[] = [];
	const walk = async (d: string, depth: number) => {
		for (const name of (await entries(d)).sort()) {
			const p = join(d, name);
			if (name.endsWith(".md") && !(await isDir(p))) {
				out.push({ file: p, name: relative(dir, p).slice(0, -3).split(sep).join(":") });
			} else if (depth < 3 && !name.startsWith(".") && (await isDir(p))) {
				await walk(p, depth + 1);
			}
		}
	};
	await walk(dir, 0);
	return out;
}

/** The session's folder and each parent up to the worktree root, nearest first. */
function upToRoot(cwd: string, root: string): string[] {
	const out: string[] = [];
	let d = resolve(cwd);
	const r = resolve(root);
	if (d !== r && !d.startsWith(r + sep)) return [r];
	for (;;) {
		out.push(d);
		if (d === r) break;
		const up = dirname(d);
		if (up === d) break;
		d = up;
	}
	return out;
}

interface Found {
	name: string;
	description: string;
	scope: SkillScope;
	path: string;
	slashDisabled?: boolean;
}

/** Read one SKILL.md into a candidate, applying the agent's validity rule. */
async function candidate(
	file: string,
	scope: SkillScope,
	rule: "claude" | "codex" | "opencode" | "antigravity",
	prefix = "",
	readPath = file,
): Promise<Found | null> {
	const text = await readText(readPath);
	if (text === null) return null;
	const fm = parseFrontmatter(text);
	if (rule === "codex" && (!fm.present || !fm.description)) return null;
	if (rule === "opencode" && !fm.name) return null;
	if (rule === "claude" && fm.userInvocable === false) return null;
	if (rule === "antigravity" && !fm.present) return null;
	const dirName = basename(dirname(file));
	const name = fm.name || dirName;
	if (!/^[\w.:-]+$/.test(name)) return null;
	return {
		name: prefix + name,
		description: fm.description ?? (rule === "claude" ? fm.firstLine : ""),
		scope,
		path: file,
		slashDisabled: rule === "antigravity" && fm.slashDisabled,
	};
}

async function claudeSkills(
	ctx: Required<Omit<SkillContext, "now" | "sessionId">>,
): Promise<Found[]> {
	const { home, cwd, root, env } = ctx;
	const claude = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
	const dirs = upToRoot(cwd, root);
	const out: Found[] = [];
	const add = (f: Found | null) => f && out.push(f);

	// Personal skills, then project skills: a personal skill wins a name clash.
	for (const f of await oneLevel(join(claude, "skills"))) {
		if (basename(dirname(f)) === "synced") continue;
		add(await candidate(f, "personal", "claude"));
	}
	for (const d of dirs)
		for (const f of await oneLevel(join(d, ".claude", "skills")))
			add(await candidate(f, "project", "claude"));

	// Enabled plugins, namespaced `plugin:skill`. A project-scoped install for this
	// worktree wins over the user-scoped one, the way Claude resolves them.
	const enabled = new Set<string>();
	for (const file of [join(claude, "settings.json"), join(root, ".claude", "settings.json")]) {
		try {
			const s = JSON.parse((await readText(file)) ?? "{}") as {
				enabledPlugins?: Record<string, boolean>;
			};
			for (const [k, on] of Object.entries(s.enabledPlugins ?? {})) {
				if (on) enabled.add(k);
				else enabled.delete(k);
			}
		} catch {
			/* a broken settings file enables nothing */
		}
	}
	type Install = { scope?: string; projectPath?: string; installPath?: string };
	let installed: Record<string, Install[]> = {};
	try {
		const raw = JSON.parse(
			(await readText(join(claude, "plugins", "installed_plugins.json"))) ?? "{}",
		) as {
			plugins?: Record<string, Install[]>;
		};
		installed = raw.plugins ?? {};
	} catch {
		/* no plugins */
	}
	for (const key of [...enabled].sort()) {
		const list = installed[key] ?? [];
		const pick =
			list.find(
				(e) => e.scope !== "user" && e.projectPath && dirs.includes(resolve(e.projectPath)),
			) ?? list.find((e) => e.scope === "user");
		if (!pick?.installPath) continue;
		const plugin = key.split("@")[0] as string;
		for (const f of await oneLevel(join(pick.installPath, "skills"))) {
			add(await candidate(f, "plugin", "claude", `${plugin}:`));
		}
		for (const c of await commandFiles(join(pick.installPath, "commands"))) {
			const fm = parseFrontmatter((await readText(c.file)) ?? "");
			if (fm.userInvocable === false) continue;
			out.push({
				name: `${plugin}:${c.name}`,
				description: fm.description ?? fm.firstLine,
				scope: "plugin",
				path: c.file,
			});
		}
	}

	// Legacy command files: a skill of the same name beats them.
	for (const base of [claude, ...dirs.map((d) => join(d, ".claude"))]) {
		for (const c of await commandFiles(join(base, "commands"))) {
			const fm = parseFrontmatter((await readText(c.file)) ?? "");
			if (fm.userInvocable === false) continue;
			out.push({
				name: c.name,
				description: fm.description ?? fm.firstLine,
				scope: "command",
				path: c.file,
			});
		}
	}

	// Skills synced from claude.ai, under their own namespace.
	for (const account of await entries(join(claude, "skills", "synced"))) {
		for (const f of await oneLevel(join(claude, "skills", "synced", account))) {
			add(await candidate(f, "personal", "claude", "anthropic-skills:"));
		}
	}
	return out;
}

async function codexSkills(
	ctx: Required<Omit<SkillContext, "now" | "sessionId">>,
): Promise<Found[]> {
	const { home, cwd, root, env } = ctx;
	const codexHome = env.CODEX_HOME || join(home, ".codex");
	// Repo roots run from the project root down to the session's folder.
	const repoDirs = upToRoot(cwd, root).reverse();
	const roots: [string, SkillScope][] = [
		...repoDirs.flatMap((d): [string, SkillScope][] => [
			[join(d, ".codex", "skills"), "project"],
			[join(d, ".agents", "skills"), "project"],
		]),
		[join(codexHome, "skills"), "personal"],
		[join(home, ".agents", "skills"), "personal"],
		[join(codexHome, "skills", ".system"), "system"],
		["/etc/codex/skills", "system"],
	];
	// Plugins enabled in config.toml (`[plugins."greybeard@greybeard"]`), installed
	// under plugins/cache/<marketplace>/<plugin>/<version>; the newest version
	// folder is the installed one. Their skills are `plugin:skill`, like Claude's.
	const plugins: [string, string][] = [];
	const toml = (await readText(join(codexHome, "config.toml"))) ?? "";
	for (const m of toml.matchAll(/^\[plugins\."([^"]+)"\]\s*\n((?:(?!\[).*\n?)*)/gm)) {
		if (/^\s*enabled\s*=\s*false/m.test(m[2] ?? "")) continue;
		const [plugin, market] = (m[1] as string).split("@");
		if (!plugin || !market) continue;
		const base = join(codexHome, "plugins", "cache", market, plugin);
		let newest: [string, number] | null = null;
		for (const v of await entries(base)) {
			const st = await stat(join(base, v)).catch(() => null);
			if (st?.isDirectory() && (!newest || st.mtimeMs > newest[1]))
				newest = [join(base, v), st.mtimeMs];
		}
		if (newest) plugins.push([plugin, newest[0]]);
	}

	const out: Found[] = [];
	const seenFiles = new Set<string>();
	for (const [plugin, dir] of plugins) {
		for (const f of await oneLevel(join(dir, "skills"))) {
			const c = await candidate(f, "plugin", "codex", `${plugin}:`);
			if (c) out.push(c);
		}
	}
	for (const [dir, scope] of roots) {
		for (const f of await recursive(dir, { maxDepth: 6, hidden: false })) {
			// Codex dedupes by the canonical SKILL.md path, so one skill reached
			// through two symlinked folders is one skill.
			const real = await realpath(f).catch(() => f);
			if (seenFiles.has(real)) continue;
			seenFiles.add(real);
			const c = await candidate(f, scope, "codex");
			if (c) out.push(c);
		}
	}
	return out;
}

async function opencodeSkills(
	ctx: Required<Omit<SkillContext, "now" | "sessionId">>,
): Promise<Found[]> {
	const { home, cwd, root, env } = ctx;
	const dirs = upToRoot(cwd, root);
	const external = !env.OPENCODE_DISABLE_EXTERNAL_SKILLS;
	const claudeOn =
		external && !env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS && !env.OPENCODE_DISABLE_CLAUDE_CODE;
	const configDir = env.XDG_CONFIG_HOME
		? join(env.XDG_CONFIG_HOME, "opencode")
		: join(home, ".config", "opencode");
	const roots: [string, SkillScope, boolean][] = [];
	if (claudeOn) roots.push([join(home, ".claude", "skills"), "personal", true]);
	if (external) roots.push([join(home, ".agents", "skills"), "personal", true]);
	for (const d of dirs) {
		if (claudeOn) roots.push([join(d, ".claude", "skills"), "project", true]);
		if (external) roots.push([join(d, ".agents", "skills"), "project", true]);
	}
	for (const sub of ["skill", "skills"]) roots.push([join(configDir, sub), "personal", false]);
	for (const d of dirs)
		for (const sub of ["skill", "skills"])
			roots.push([join(d, ".opencode", sub), "project", false]);
	const out: Found[] = [];
	for (const [dir, scope, hidden] of roots) {
		for (const f of await recursive(dir, { maxDepth: 6, hidden })) {
			const c = await candidate(f, scope, "opencode");
			if (c) out.push(c);
		}
	}
	// Bundled in the binary; a skill on disk with its name replaces it.
	out.push({
		name: "customize-opencode",
		description: "Use ONLY when the user is editing or creating opencode's own configuration.",
		scope: "system",
		path: "<built-in>",
	});
	return out;
}

/** agy extracts skills for several products together. Only these bundled skills
 * have entries in the CLI 1.5.20 prompt's slash menu. */
const agyBuiltinCommands = new Set([
	"agy-customizations",
	"antigravity-guide",
	"run-workflow",
	"swarm",
]);

async function readConfig<T>(file: string): Promise<T | null> {
	try {
		if (!(await stat(file)).isFile()) return null;
		const config = JSON.parse(await readFile(file, "utf8"));
		return config && typeof config === "object" && !Array.isArray(config) ? config : null;
	} catch {
		return null;
	}
}

type DiscoveryEntry = { path: string; include_only?: string[]; exclude?: string[] };
type DiscoveryManifest = {
	entries?: DiscoveryEntry[];
	inherits?: DiscoveryEntry[];
	exclude?: string[];
};
type DiscoveryDirs = { dirs: Map<string, Set<string>>; excluded: string[] };
const agyPluginManifests = [
	"plugin.json",
	".antigravity-plugin/plugin.json",
	".gemini-plugin/plugin.json",
];

async function agyCanonicalPath(path: string, workspace?: string): Promise<string | null> {
	const target = await realpath(path).catch(() => null);
	if (!target || !workspace) return target;
	const root = await realpath(workspace).catch(() => null);
	if (!root) return null;
	const rel = relative(root, target);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? target : null;
}

/** Resolve the skill and plugin directories an Antigravity discovery manifest names. */
async function agyDeclaredDirs(
	file: string,
	base: string,
	workspace?: string,
	seen = new Map<string, DiscoveryDirs>(),
): Promise<DiscoveryDirs> {
	const canonical = await agyCanonicalPath(file, workspace);
	if (!canonical) return { dirs: new Map(), excluded: [] };
	const cached = seen.get(canonical);
	if (cached) return cached;
	// Break inheritance cycles and evaluate a shared manifest only once per walk.
	seen.set(canonical, { dirs: new Map(), excluded: [] });
	const manifest = (await readConfig<DiscoveryManifest>(canonical)) ?? {};
	const excluded = Array.isArray(manifest.exclude) ? manifest.exclude : [];
	// Inherited selectors can use a collection-relative name like "db/review".
	const dirs = new Map<string, Set<string>>();
	const add = (entry: DiscoveryEntry, dir: string, name: string) => {
		const keys = [basename(dir), name];
		if (Array.isArray(entry.include_only) && !keys.some((k) => entry.include_only?.includes(k)))
			return;
		if (
			keys.some(
				(k) => (Array.isArray(entry.exclude) && entry.exclude.includes(k)) || excluded.includes(k),
			)
		)
			return;
		const names = dirs.get(dir) ?? new Set<string>();
		names.add(name);
		dirs.set(dir, names);
	};
	const resolveEntry = async (path: string) => {
		const local = resolve(base, path);
		if (!workspace) return local;
		const dir = existsSync(local) ? local : resolve(workspace, path);
		// The declared path supplies the item's name even when its target has a different one.
		return (await agyCanonicalPath(dir, workspace)) ? dir : null;
	};
	for (const entry of Array.isArray(manifest.entries) ? manifest.entries : []) {
		if (typeof entry?.path !== "string" || !entry.path) continue;
		const path = await resolveEntry(entry.path);
		if (!path) continue;
		// A manifest may name one item or a collection of immediate children.
		const dir = basename(path) === "SKILL.md" ? dirname(path) : path;
		if (
			existsSync(join(dir, "SKILL.md")) ||
			agyPluginManifests.some((f) => existsSync(join(dir, f)))
		) {
			add(entry, dir, basename(dir));
			continue;
		}
		const names = Array.isArray(entry.include_only) ? entry.include_only : await entries(dir);
		for (const name of names) {
			if (typeof name !== "string") continue;
			const child = resolve(dir, name);
			if (!child.startsWith(dir + sep)) continue;
			add(entry, child, name);
		}
	}
	for (const entry of Array.isArray(manifest.inherits) ? manifest.inherits : []) {
		if (typeof entry?.path !== "string" || !entry.path) continue;
		const path = await resolveEntry(entry.path);
		if (!path) continue;
		const inherited = await agyDeclaredDirs(path, base, workspace, seen);
		for (const [dir, names] of inherited.dirs) for (const name of names) add(entry, dir, name);
	}
	const result = { dirs, excluded };
	seen.set(canonical, result);
	return result;
}

async function agyDirs(dir: string, kind: "skills" | "plugins", base: string, workspace?: string) {
	const defaults = await agyCanonicalPath(join(dir, kind), workspace);
	const declared = await agyDeclaredDirs(join(dir, `${kind}.json`), base, workspace);
	return {
		dirs: [
			...(defaults ? (await entries(defaults)).sort().map((name) => join(defaults, name)) : []),
			...declared.dirs.keys(),
		],
		excluded: declared.excluded,
	};
}

async function antigravitySkills(
	ctx: Required<Omit<SkillContext, "now" | "sessionId">>,
): Promise<Found[]> {
	const { home, cwd, root, env } = ctx;
	const gemini = join(home, ".gemini");
	const cli = join(gemini, "antigravity-cli");
	const config = join(gemini, "config");
	const settings = await readConfig<{ plugins: Record<string, { enabled?: boolean }> }>(
		join(config, "config.json"),
	);
	const priority: Found[] = [];
	const regular: Found[] = [];
	const add = async (
		out: Found[],
		file: string,
		scope: SkillScope,
		prefix = "",
		workspace?: string,
	) => {
		const target = await agyCanonicalPath(file, workspace);
		if (!target || !(await stat(target).catch(() => null))?.isFile()) return;
		const f = await candidate(file, scope, "antigravity", prefix, target);
		if (f && (scope !== "system" || agyBuiltinCommands.has(f.name))) out.push(f);
	};
	// The CLI-specific personal folders win even over workspace overrides.
	for (const dir of [cli, gemini])
		for (const file of await oneLevel(join(dir, "skills"))) await add(priority, file, "personal");

	const repoConfigFile = await agyCanonicalPath(join(root, ".gemini", "config.json"), root);
	const repoConfig = repoConfigFile
		? await readConfig<{ personal_customization_dir?: string }>(repoConfigFile)
		: null;
	const personal = repoConfig?.personal_customization_dir;
	const projectDirs = upToRoot(cwd, root).map((dir) => ({ dir, base: dir }));
	if (typeof personal === "string" && personal) {
		const user = env.USER || env.USERNAME || basename(home);
		const dir = resolve(root, personal.replaceAll("{user}", user));
		if (dir.startsWith(root + sep)) projectDirs.unshift({ dir, base: root });
	}
	const roots = projectDirs.flatMap(({ dir, base }) =>
		[".agent", ".agents", "_agent", "_agents"].map((sub) => ({
			dir: join(dir, sub),
			base,
			scope: "project" as SkillScope,
		})),
	);
	roots.push({ dir: config, base: config, scope: "personal" });
	const skillExcludes = new Set<string>();
	const pluginExcludes = new Set<string>();
	const plugins: { path: string; workspace?: string }[] = [];
	for (const { dir, base, scope } of roots) {
		const workspace = scope === "project" ? root : undefined;
		const declared = await agyDirs(dir, "skills", base, workspace);
		for (const name of declared.excluded) skillExcludes.add(name);
		for (const path of declared.dirs)
			await add(regular, join(path, "SKILL.md"), scope, "", workspace);
		const declaredPlugins = await agyDirs(dir, "plugins", base, workspace);
		for (const name of declaredPlugins.excluded) pluginExcludes.add(name);
		for (const path of declaredPlugins.dirs) plugins.push({ path, workspace });
	}
	for (const file of await oneLevel(join(home, ".agents", "skills")))
		await add(regular, file, "personal");
	for (const file of await oneLevel(join(cli, "builtin", "skills")))
		await add(regular, file, "system");
	for (const base of [cli, gemini, join(cli, "builtin")]) {
		const dir = join(base, "plugins");
		for (const name of await entries(dir)) plugins.push({ path: join(dir, name) });
	}
	const seenPlugins = new Set<string>();
	const pluginSkills: Found[] = [];
	for (const { path, workspace } of plugins) {
		const name = basename(path);
		if (!/^[\w.-]+$/.test(name) || seenPlugins.has(name) || pluginExcludes.has(name)) continue;
		const pluginDir = await agyCanonicalPath(path, workspace);
		if (!pluginDir) continue;
		const manifest = agyPluginManifests
			.map((file) => join(pluginDir, file))
			.find((file) => existsSync(file));
		if (!manifest) continue;
		const target = await agyCanonicalPath(manifest, workspace);
		if (!target) continue;
		const plugin = await readConfig<{ disabled: boolean }>(target);
		if (!plugin) continue;
		seenPlugins.add(name);
		if (!(settings?.plugins?.[name]?.enabled ?? !plugin.disabled)) continue;
		const declared = await agyDirs(pluginDir, "skills", pluginDir, pluginDir);
		for (const dir of declared.dirs)
			if (!declared.excluded.includes(basename(dir)))
				await add(pluginSkills, join(dir, "SKILL.md"), "plugin", `${name}:`, pluginDir);
	}
	return [
		...priority,
		...regular.filter((f) => !skillExcludes.has(basename(dirname(f.path)))),
		...pluginSkills,
	];
}

// ---- usage: what the user actually types, from the agent's own prompt history ----

const USAGE_DAYS = 30;
const USAGE_TTL_MS = 5 * 60_000;
const usageCache = new Map<string, { at: number; counts: Map<string, number> }>();

/**
 * How often each `/name` (or Codex `$name`) was typed in the last 30 days,
 * from the prompt history the agent keeps for its own ↑ recall: small files,
 * unlike the transcripts (gigabytes a month). OpenCode's history has no
 * timestamps, so all of it counts.
 */
export async function typedCommands(
	agentId: string,
	home: string,
	env: NodeJS.ProcessEnv,
	now = Date.now(),
): Promise<Map<string, number>> {
	const key = `${agentId}:${home}`;
	const hit = usageCache.get(key);
	if (hit && now - hit.at < USAGE_TTL_MS) return hit.counts;
	const cutoff = now - USAGE_DAYS * 86_400_000;
	const counts = new Map<string, number>();
	const bump = (name: string) => counts.set(name, (counts.get(name) ?? 0) + 1);
	const each = async (file: string, fn: (e: Record<string, unknown>) => void) => {
		const text = await readText(file);
		if (!text) return;
		for (const line of text.split("\n")) {
			if (!line) continue;
			try {
				fn(JSON.parse(line) as Record<string, unknown>);
			} catch {
				/* a torn last line */
			}
		}
	};
	const slash = /^\/([\w.:-]+)/;
	if (agentId === "claude" || agentId === "antigravity") {
		// agy's history has Claude's shape: { display, timestamp (ms), ... }.
		const file =
			agentId === "claude"
				? join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "history.jsonl")
				: join(home, ".gemini", "antigravity-cli", "history.jsonl");
		await each(file, (e) => {
			if (typeof e.timestamp !== "number" || e.timestamp < cutoff) return;
			const m = slash.exec(String(e.display ?? "").trim());
			if (m) bump(m[1] as string);
		});
	} else if (agentId === "codex") {
		await each(join(env.CODEX_HOME || join(home, ".codex"), "history.jsonl"), (e) => {
			if (typeof e.ts !== "number" || e.ts * 1000 < cutoff) return;
			for (const m of String(e.text ?? "").matchAll(/\$([A-Za-z0-9_:-]+)/g)) bump(m[1] as string);
		});
	} else if (agentId === "opencode") {
		const state = env.XDG_STATE_HOME || join(home, ".local", "state");
		await each(join(state, "opencode", "prompt-history.jsonl"), (e) => {
			const m = slash.exec(String(e.input ?? "").trim());
			if (m) bump(m[1] as string);
		});
	}
	usageCache.set(key, { at: now, counts });
	return counts;
}

// ---- this session: what was sent in the terminal's own conversation ----

const claudeTranscriptPaths = new Map<string, string>();
const codexRolloutName = /^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-([^_]+)(?:_([^_]+))?\.jsonl$/;

async function findTranscripts(
	agentId: string,
	sessionId: string,
	home: string,
	env: NodeJS.ProcessEnv,
): Promise<string[]> {
	if (agentId === "claude") {
		const root = join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects");
		const key = join(root, sessionId);
		const known = claudeTranscriptPaths.get(key);
		if (known && existsSync(known)) return [known];
		for (const dir of await entries(root)) {
			const p = join(root, dir, `${sessionId}.jsonl`);
			if (existsSync(p)) {
				claudeTranscriptPaths.set(key, p);
				return [p];
			}
		}
	}
	if (agentId === "antigravity") {
		// The id agy's hooks report; its conversation log sits under brain/<id>.
		if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return [];
		const brain = join(home, ".gemini", "antigravity-cli", "brain");
		const p = join(brain, sessionId, ".system_generated", "logs", "transcript.jsonl");
		return existsSync(p) ? [p] : [];
	}
	if (agentId !== "codex") return [];

	// Codex can continue a conversation in rollout-<time>-<id>_<part>.jsonl.
	// Recheck the names on refresh: another part can appear while the toolbar
	// is open. Once the original's day is covered there are no earlier parts.
	const root = join(env.CODEX_HOME || join(home, ".codex"), "sessions");
	const desc = async (d: string) => (await entries(d)).sort().reverse();
	const paths: string[] = [];
	for (const y of await desc(root)) {
		for (const m of await desc(join(root, y))) {
			for (const d of await desc(join(root, y, m))) {
				const day = join(root, y, m, d);
				let foundOriginal = false;
				for (const file of await entries(day)) {
					const match = codexRolloutName.exec(file);
					if (match?.[1] !== sessionId) continue;
					paths.push(join(day, file));
					if (!match[2]) foundOriginal = true;
				}
				if (foundOriginal) return paths;
			}
		}
	}
	return paths;
}

/** Commands counted so far per transcript, and how far it has been read. */
const sessionTallies = new Map<
	string,
	{ size: number; rest: string; counts: Map<string, number> }
>();

/**
 * The commands the user sent in one transcript line. Claude Code writes each
 * typed slash command or skill as a user message holding
 * `<command-name>/name</command-name>`; Codex keeps the typed text, `$name`
 * mentions and all, as a user message after the instructions it injects
 * itself (AGENTS.md, environment context, skill bodies, all opening with `<`
 * or a heading), which are skipped. Antigravity logs each prompt as a
 * USER_INPUT step, `<USER_REQUEST>\n/name args\n</USER_REQUEST>` followed by
 * its own metadata; a long one is cut at the end, never the start.
 */
function commandsInLine(agentId: string, line: string): string[] {
	if (agentId === "antigravity") {
		if (!line.includes('"type":"USER_INPUT"')) return [];
		try {
			const e = JSON.parse(line) as { type?: string; content?: unknown };
			if (e.type !== "USER_INPUT" || typeof e.content !== "string") return [];
			// A pasted path (/tmp/shot.png) is not a command.
			const m = /^(?:<USER_REQUEST>\n)?\s*\/([\w.:-]+)(?=\s|$)/.exec(e.content);
			return m ? [m[1] as string] : [];
		} catch {
			return [];
		}
	}
	if (agentId === "claude") {
		if (!line.includes("<command-name>") || !line.includes('"type":"user"')) return [];
		try {
			const e = JSON.parse(line) as {
				type?: string;
				isMeta?: boolean;
				isSidechain?: boolean;
				message?: { content?: unknown };
			};
			if (e.type !== "user" || e.isMeta || e.isSidechain) return [];
			const c = e.message?.content;
			const text = typeof c === "string" ? c : JSON.stringify(c ?? "");
			return [...text.matchAll(/<command-name>\/([\w.:-]+)<\/command-name>/g)].map(
				(m) => m[1] as string,
			);
		} catch {
			return [];
		}
	}
	if (agentId === "codex") {
		if (!line.includes('"role":"user"') || !line.includes("$")) return [];
		try {
			const e = JSON.parse(line) as { payload?: { role?: string; content?: { text?: string }[] } };
			if (e.payload?.role !== "user") return [];
			const text = (e.payload.content ?? []).map((c) => c?.text ?? "").join("");
			if (/^\s*(<|# AGENTS\.md)/.test(text)) return [];
			return [...text.matchAll(/(?:^|\s)\$([A-Za-z0-9_:-]+)/g)].map((m) => m[1] as string);
		} catch {
			return [];
		}
	}
	return [];
}

/**
 * How many times each command was sent in this conversation. Transcripts only
 * grow, so each call reads just the bytes added since the last one (a long
 * session's file runs to tens of MB); a file that shrank is counted afresh.
 */
export async function sessionCommands(
	agentId: string,
	sessionId: string,
	opts: { home?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<Map<string, number>> {
	const paths = await findTranscripts(
		agentId,
		sessionId,
		opts.home ?? homedir(),
		opts.env ?? process.env,
	);
	const counts = new Map<string, number>();
	for (const path of paths) {
		const tally = await transcriptCommands(agentId, path);
		for (const [name, n] of tally) counts.set(name, (counts.get(name) ?? 0) + n);
	}
	return counts;
}

async function transcriptCommands(agentId: string, path: string): Promise<Map<string, number>> {
	const size = (await stat(path).catch(() => null))?.size ?? 0;
	if (!size) {
		sessionTallies.delete(path);
		return new Map();
	}
	const cached = sessionTallies.get(path);
	if (cached?.size === size) return cached.counts;
	const previous = cached && cached.size < size ? cached : undefined;
	const offset = previous?.size ?? 0;
	// Menu and toolbar refreshes can overlap. Each builds its own snapshot.
	const counts = new Map(previous?.counts);
	const fh = await open(path, "r");
	try {
		const buf = Buffer.alloc(size - offset);
		const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
		const lines = ((previous?.rest ?? "") + buf.toString("utf8", 0, bytesRead)).split("\n");
		const rest = lines.pop() ?? "";
		for (const line of lines) {
			for (const name of commandsInLine(agentId, line))
				counts.set(name, (counts.get(name) ?? 0) + 1);
		}
		sessionTallies.set(path, { size: offset + bytesRead, rest, counts });
	} finally {
		await fh.close();
	}
	return counts;
}

const discovery = new Map([
	["claude", claudeSkills],
	["codex", codexSkills],
	["opencode", opencodeSkills],
	["antigravity", antigravitySkills],
]);

/**
 * The skills the given agent would offer in a session at `ctx.cwd`, one entry
 * per name (the first by that agent's precedence), most typed first, then by
 * name. Unknown agents and shells have none.
 */
export async function listSkills(agentId: string, ctx: SkillContext): Promise<SkillDTO[]> {
	const discover = discovery.get(agentId);
	if (!discover) return [];
	const full = {
		cwd: ctx.cwd,
		root: ctx.root,
		home: ctx.home ?? homedir(),
		env: ctx.env ?? process.env,
	};
	const found = await discover(full);
	const prefix = agentId === "codex" ? "$" : "/";
	const byName = new Map<string, Found>();
	for (const f of found) if (!byName.has(f.name)) byName.set(f.name, f);

	const typed = await typedCommands(agentId, full.home, full.env, ctx.now);
	const sent = ctx.sessionId
		? await sessionCommands(agentId, ctx.sessionId, full)
		: new Map<string, number>();
	// Claude also runs a plugin skill typed without its namespace when no other
	// skill claims the bare name, and people do type it that way.
	const bare = new Map<string, number>();
	for (const name of byName.keys()) {
		const short = name.includes(":") ? name.slice(name.lastIndexOf(":") + 1) : name;
		bare.set(short, (bare.get(short) ?? 0) + 1);
	}
	const countOf = (counts: Map<string, number>, name: string) => {
		const short = name.slice(name.lastIndexOf(":") + 1);
		const viaBare =
			name !== short && !byName.has(short) && bare.get(short) === 1 ? (counts.get(short) ?? 0) : 0;
		return (counts.get(name) ?? 0) + viaBare;
	};
	const skills: SkillDTO[] = [...byName.values()]
		.filter((f) => !f.slashDisabled)
		.map((f) => ({
			name: f.name,
			command: `${prefix}${f.name}`,
			description: f.description.length > 300 ? `${f.description.slice(0, 297)}…` : f.description,
			scope: f.scope,
			path: f.path,
			uses: countOf(typed, f.name),
			sessionUses: countOf(sent, f.name),
		}));
	return skills.sort((a, b) => b.uses - a.uses || a.name.localeCompare(b.name));
}

// ---- linking a skill into the agents' folders ----

/** Claude reads ~/.claude/skills; Antigravity, Codex, OpenCode and Cursor read ~/.agents/skills. */
const LINK_DIRS = [
	[".claude", "skills"],
	[".agents", "skills"],
] as const;

/**
 * Link the skill at `source` (its folder, or its SKILL.md) into every agent's
 * personal skills folder as a symlink. Folders that are the same place on disk
 * (here ~/.agents/skills is often a link to ~/.claude/skills) get one link.
 * Refuses rather than replaces when the name is already taken by a different
 * skill. `dryRun` reports the plan, including where each link really lands, so
 * the user can see it before anything is written.
 */
export async function linkSkill(
	source: string,
	opts: { home?: string; dryRun?: boolean } = {},
): Promise<SkillLinkResult> {
	const home = opts.home ?? homedir();
	let dir = resolve(source);
	if (basename(dir) === "SKILL.md") dir = dirname(dir);
	const file = join(dir, "SKILL.md");
	const text = await readText(file);
	if (text === null)
		throw new Error(`No SKILL.md in ${dir}. Pick the folder that holds the skill's SKILL.md.`);
	const fm = parseFrontmatter(text);
	const name = fm.name || basename(dir);
	if (!/^[\w.-]+$/.test(name))
		throw new Error(`"${name}" can't be a skill folder name (letters, digits, . _ - only).`);
	const realSource = await realpath(dir);

	const links: SkillLinkResult["links"] = [];
	const seen = new Set<string>();
	for (const parts of LINK_DIRS) {
		const parent = join(home, ...parts);
		const realParent = await realpath(parent).catch(() => parent);
		if (seen.has(realParent)) continue;
		seen.add(realParent);
		const path = join(parent, name);
		let status: "create" | "exists" = "create";
		const st = await lstat(path).catch(() => null);
		if (st) {
			const target = await realpath(path).catch(() => null);
			if (target !== realSource) {
				const where = st.isSymbolicLink() ? ` (a link to ${await readlink(path)})` : "";
				throw new Error(
					`A skill named "${name}" already exists at ${path}${where}. Rename or remove it first.`,
				);
			}
			status = "exists";
		}
		links.push({ path, realDir: realParent, status });
	}
	if (!opts.dryRun) {
		for (const l of links) {
			if (l.status === "exists") continue;
			await mkdir(dirname(l.path), { recursive: true });
			await symlink(realSource, l.path, "dir");
		}
	}
	return { name, source: realSource, description: fm.description ?? "", links };
}
