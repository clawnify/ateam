import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserGrants } from "./browser-grants";

test("turning sharing off revokes reachable hosts and retains offline revocations across app restarts", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ateam-browser-grants-"));
	try {
		const grants = new BrowserGrants(dir);
		grants.set("online", "box-a", "active");
		grants.set("offline", "box-b", "active");
		grants.disable();
		const calls: string[] = [];
		await grants.flush(async (host, id) => {
			calls.push(`${host}/${id}`);
			return host === "online";
		});
		expect(calls).toEqual(["online/box-a", "offline/box-b"]);
		const again = new BrowserGrants(dir);
		expect(again.list()).toEqual([{ host: "offline", device: "box-b", revoking: true }]);
		await again.flush(async (_host, device) => device === "box-b");
		expect(again.list()).toEqual([]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
