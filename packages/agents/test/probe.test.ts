import { describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultShell, probeAgentBinary } from "../src/registry";

describe("defaultShell", () => {
	it("uses SHELL when set and picks platform defaults otherwise", () => {
		expect(defaultShell({ SHELL: "/bin/fish" }, "linux")).toBe("/bin/fish");
		expect(defaultShell({}, "darwin")).toBe("/bin/zsh");
		expect(defaultShell({}, "linux")).toBe("/bin/bash");
	});
});

describe("probeAgentBinary", () => {
	it("supports non-login -c probes using the supplied env PATH", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ateam-probe-bin-"));
		const bin = join(dir, "my-test-agent");
		const fakeShell = join(dir, "shell.sh");
		writeFileSync(bin, "#!/bin/sh\nexit 0\n");
		chmodSync(bin, 0o755);
		// Fails if called with -lc (simulating a login script that resets PATH),
		// succeeds on plain -c using the inherited env PATH.
		writeFileSync(
			fakeShell,
			`#!/bin/sh
if [ "$1" = "-lc" ]; then
  export PATH="/nonexistent"
fi
shift
exec /bin/sh -c "$1"
`,
		);
		chmodSync(fakeShell, 0o755);
		try {
			expect(await probeAgentBinary("my-test-agent", fakeShell, { env: { PATH: dir } })).toBe(
				"absent",
			);
			expect(
				await probeAgentBinary("my-test-agent", fakeShell, {
					loginShell: false,
					env: { PATH: dir },
				}),
			).toBe("present");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("treats both exit 1 (bash/zsh) and exit 127 (dash /bin/sh) as absent, and other codes as unknown", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ateam-probe-rc-"));
		const makeShell = (name: string, exitCode: number) => {
			const p = join(dir, name);
			writeFileSync(p, `#!/bin/sh\nexit ${exitCode}\n`);
			chmodSync(p, 0o755);
			return p;
		};
		try {
			expect(await probeAgentBinary("missing", makeShell("rc1.sh", 1))).toBe("absent");
			expect(await probeAgentBinary("missing", makeShell("rc127.sh", 127))).toBe("absent");
			expect(await probeAgentBinary("missing", makeShell("rc2.sh", 2))).toBe("unknown");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
