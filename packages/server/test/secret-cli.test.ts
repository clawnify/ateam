import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { peerToken, secretToken, verifyPeerToken, verifySecretToken } from "../src/agent-setup";
import { HookServer } from "../src/hooks/hook-server";
import { runSecret } from "../src/secret-cli";

/**
 * `ateam secret NAME` on a box, end to end on the box's side: the real CLI
 * against the real hook server, with the requests your devices answer
 * (secret-requests.ts) stood in by the relay the engine wires.
 */

const SECRET = "test-secret";
const terminal = randomUUID();
let server: HookServer;
const asked: { terminalId: string; name: string; signal: AbortSignal }[] = [];
type Answer = { value: string } | { waiting: string };
const sent = async (name: string): Promise<Answer> => ({ value: `v-${name}` });
let answer: (name: string, signal: AbortSignal) => Promise<Answer> = sent;

beforeAll(async () => {
	server = new HookServer();
	server.setPeerInbox({
		verify: (terminalId, token) => verifyPeerToken(SECRET, terminalId, token),
		verifySecret: (terminalId, token) => verifySecretToken(SECRET, terminalId, token),
		wait: () => ({ result: new Promise(() => {}), cancel: () => {} }),
		waitUser: () => ({ result: new Promise(() => {}), cancel: () => {} }),
		ackUser: () => false,
	});
	server.setSecretRelay(async (terminalId, name, signal) => {
		asked.push({ terminalId, name, signal });
		return answer(name, signal);
	});
	await server.start();
});

afterAll(() => server.stop());

function run(args: string[], env: NodeJS.ProcessEnv, isTTY = false) {
	let out = "";
	let err = "";
	return runSecret(args, {
		env,
		out: { write: (t: string) => (out += t), isTTY },
		err: { write: (t: string) => (err += t) },
	}).then((code) => ({ code, out, err }));
}

const agentEnv = () => ({
	ATEAM_TERMINAL_ID: terminal,
	ATEAM_TERMINAL_TOKEN: peerToken(SECRET, terminal),
	ATEAM_HOOK_PORT: String(server.port),
});

describe("ateam secret", () => {
	it("prints the value a device sent, for the agent's own terminal", async () => {
		const r = await run(["API_TOKEN"], agentEnv());
		expect(r).toMatchObject({ code: 0, out: "v-API_TOKEN\n" });
		expect(r.err).toContain("asking your devices");
		expect(asked.at(-1)).toMatchObject({ terminalId: terminal, name: "API_TOKEN" });
	});

	it("exits 75 with what it waits for while nobody has approved it yet", async () => {
		answer = async () => ({ waiting: "waiting for you to approve API_TOKEN in Ateam Go." });
		const r = await run(["API_TOKEN"], agentEnv());
		answer = sent;
		expect(r).toMatchObject({ code: 75, out: "" });
		expect(r.err).toContain("API_TOKEN: waiting for you to approve API_TOKEN in Ateam Go.");
	});

	it("works from a Shell tab by its own variables, with a token no other route takes", async () => {
		const shell = randomUUID();
		const r = await run(["QA_LOGIN"], {
			ATEAM_SHELL_ID: shell,
			ATEAM_SHELL_TOKEN: secretToken(SECRET, shell),
			ATEAM_SHELL_PORT: String(server.port),
		});
		expect(r).toMatchObject({ code: 0, out: "v-QA_LOGIN\n" });
		expect(asked.at(-1)?.terminalId).toBe(shell);
		// The peer tools and inboxes check the peer token, which this is not, whatever
		// terminal id it is shown with.
		for (const id of [shell, `secret:${shell}`, `${shell}\0secret`])
			expect(verifyPeerToken(SECRET, id, secretToken(SECRET, shell))).toBe(false);
		// Nor does one terminal's token open another's.
		const other = await run(["QA_LOGIN"], {
			ATEAM_SHELL_ID: randomUUID(),
			ATEAM_SHELL_TOKEN: secretToken(SECRET, shell),
			ATEAM_SHELL_PORT: String(server.port),
		});
		expect(other.code).toBe(1);
	});

	it("refuses a terminal whose token is wrong, before any device is asked", async () => {
		const before = asked.length;
		const r = await run(["API_TOKEN"], { ...agentEnv(), ATEAM_TERMINAL_TOKEN: "wrong" });
		expect(r.code).toBe(1);
		expect(r.err).toContain("can't ask for secrets");
		expect(asked).toHaveLength(before);
	});

	it("says why nothing will come", async () => {
		answer = async () => {
			throw new Error("Not approved on your Mac.");
		};
		const r = await run(["API_TOKEN"], agentEnv());
		answer = sent;
		expect(r).toMatchObject({ code: 1, out: "" });
		expect(r.err).toContain("API_TOKEN: Not approved on your Mac.");
	});

	it("won't print to a screen, and needs an Ateam terminal and one name", async () => {
		expect((await run(["API_TOKEN"], agentEnv(), true)).code).toBe(2);
		expect((await run([], agentEnv())).code).toBe(2);
		expect((await run(["A", "B"], agentEnv())).code).toBe(2);
		expect((await run(["--help"], agentEnv())).code).toBe(2);
		const outside = await run(["API_TOKEN"], {});
		expect(outside.code).toBe(1);
		expect(outside.err).toContain("terminal of an Ateam task");
	});

	// The asker going away (Ctrl-C) reaches the relay as an abort through the
	// response's "close", which Node, where every engine runs, emits on a client
	// abort and Bun's http does not; so it isn't tested here.
});
