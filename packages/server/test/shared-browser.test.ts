import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createDesktopServer } from "../../desktop-control/src/server";
import { SharedBrowserHost } from "../src/shared-browser";

test("remote computer requests preserve the desktop lease and check consent at dispatch", async () => {
	const token = randomUUID();
	const desktop = createDesktopServer({ token, viewerToken: randomUUID() });
	const server = desktop.server();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;
	const host = new SharedBrowserHost(() => ({ url: `http://127.0.0.1:${port}/mcp`, token }));
	const call = (args: Record<string, string>, allowed = true) =>
		host.call(
			"desktop",
			JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "control", arguments: args },
			}),
			() => allowed,
		);
	try {
		expect(host.lastUse).toBe(0);
		await expect(call({ action: "acquire", label: "worker" }, false)).rejects.toThrow("revoked");
		expect(desktop.control.status()).toBeNull();
		const first = call({ action: "acquire", label: "first" });
		expect(host.working).toBe(true);
		const result = JSON.parse((await first).body).result;
		const lease = JSON.parse(result.content[0].text).lease;
		expect(typeof lease).toBe("string");
		const blocked = await call({ action: "acquire", label: "second" });
		expect(JSON.parse(blocked.body).result.isError).toBe(true);
		await call({ action: "release", lease });
		expect(desktop.control.status()).toBeNull();
		expect(host.working).toBe(false);
		expect(host.lastUse).toBeGreaterThan(0);
	} finally {
		desktop.close();
	}
});
