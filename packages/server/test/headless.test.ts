import { afterAll, beforeAll, expect, it } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Run under Node, as the engine is: an error event nobody listens for ends a
// Node process, while Bun, which runs these tests, lets it pass.
let dir: string;
beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "ateam-headless-test-"));
	const built = await Bun.build({
		entrypoints: [join(import.meta.dir, "../src/headless.ts")],
		target: "node",
		format: "esm",
	});
	writeFileSync(join(dir, "headless.mjs"), await (built.outputs[0] as Blob).text());
	writeFileSync(
		join(dir, "ask.mjs"),
		`import { askAgent } from "./headless.mjs";
		// Longer than a pipe holds: the write is under way when the shell exits.
		const answer = await askAgent("claude", "x".repeat(4_000_000), 20_000);
		console.log(JSON.stringify(answer));`,
	);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("gives no answer, and no crash, when the CLI is not installed", () => {
	const node = execFileSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).trim();
	const r = spawnSync(node, [join(dir, "ask.mjs")], {
		encoding: "utf8",
		// Neither PATH nor a profile in this home leads to a `claude`. Node's own
		// folder stays out: npm installs the CLI right next to it.
		env: { HOME: dir, SHELL: "/bin/sh", PATH: "/usr/bin:/bin" },
	});
	expect(r.stderr).toBe("");
	expect(r.stdout.trim()).toBe('""');
});
