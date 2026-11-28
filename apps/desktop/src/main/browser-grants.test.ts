import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserGrants } from "./browser-grants";

test("pending revocation keeps the issuer across a restart and a route-only update", () => {
	const dir = mkdtempSync(join(tmpdir(), "ateam-browser-grants-"));
	try {
		const grants = new BrowserGrants(dir);
		const grant = {
			host: "lead",
			worker: "sprite",
			device: "paired-device",
			issuer: "original-install",
		};
		grants.set(grant, "active");
		grants.disable((g) => g.worker === "sprite");
		const again = new BrowserGrants(dir);
		again.set({ host: "renamed-lead", device: grant.device }, "revoking");
		expect(again.list()).toEqual([{ ...grant, host: "renamed-lead", revoking: true }]);
		again.set(grant, null);
		expect(again.list()).toEqual([]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
