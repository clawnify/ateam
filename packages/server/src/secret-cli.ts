// `ateam secret NAME` on a box: one secret from a device of yours, for the one
// command that uses it:
//
//   API_TOKEN="$(ateam secret API_TOKEN)"
//
// Your Mac (Touch ID, then a command you set there) or Ateam Go (Face ID, then a
// value you saved on the phone) sends it; the box only names the secret and keeps
// nothing (secret-requests.ts). Every request asks you again. Only from a terminal
// of an Ateam task, so your devices can say which task is asking: an agent's
// (ATEAM_TERMINAL_*) or a Shell tab's (ATEAM_SHELL_*, sessions.ts).
//
// Exit codes: 0 the value on stdout; 75 asked, not approved yet (run it again once
// it is); 2 wrong use; 1 it won't come (the reason on stderr).

/** A little longer than one run waits on the box (SECRET_RUN_WAIT_MS). */
const WAIT_MS = 60_000;
/** EX_TEMPFAIL: asked, not answered yet. */
export const SECRET_WAITING_EXIT = 75;

export interface SecretCliIo {
	env: NodeJS.ProcessEnv;
	out: { write(text: string): unknown; isTTY?: boolean };
	err: { write(text: string): unknown };
	fetch?: typeof fetch;
}

function session(env: NodeJS.ProcessEnv) {
	if (env.ATEAM_TERMINAL_ID && env.ATEAM_TERMINAL_TOKEN && env.ATEAM_HOOK_PORT)
		return {
			id: env.ATEAM_TERMINAL_ID,
			token: env.ATEAM_TERMINAL_TOKEN,
			port: env.ATEAM_HOOK_PORT,
		};
	if (env.ATEAM_SHELL_ID && env.ATEAM_SHELL_TOKEN && env.ATEAM_SHELL_PORT)
		return { id: env.ATEAM_SHELL_ID, token: env.ATEAM_SHELL_TOKEN, port: env.ATEAM_SHELL_PORT };
	return null;
}

/** Resolves to the exit code. */
export async function runSecret(args: string[], io: SecretCliIo): Promise<number> {
	const say = (line: string) => io.err.write(`[ateam] ${line}\n`);
	const name = args[0];
	if (args.length !== 1 || !name || name.startsWith("-")) {
		say('usage: NAME="$(ateam secret NAME)"');
		return 2;
	}
	// Shown on a screen, a value is one copy away from a chat. A pipe or $( ) is
	// fine; agents must still capture it, never print it.
	if (io.out.isTTY) {
		say(`capture it instead of printing it: ${name}="$(ateam secret ${name})"`);
		return 2;
	}
	const at = session(io.env);
	if (!at || !/^\d+$/.test(at.port)) {
		say(
			"run this in a terminal of an Ateam task on this box, so your Mac can say which task asks. (A Shell tab opened before the box was updated can't: open a new one.)",
		);
		return 1;
	}
	say(`${name}: asking your devices…`);
	try {
		const res = await (io.fetch ?? fetch)(`http://127.0.0.1:${at.port}/secret/${at.id}`, {
			method: "POST",
			headers: { authorization: `Bearer ${at.token}`, "content-type": "application/json" },
			body: JSON.stringify({ name }),
			signal: AbortSignal.timeout(WAIT_MS),
		});
		const reply = (await res.json().catch(() => null)) as {
			value?: unknown;
			waiting?: unknown;
			error?: unknown;
		} | null;
		if (res.status === 200 && typeof reply?.value === "string" && reply.value) {
			io.out.write(`${reply.value}\n`);
			return 0;
		}
		if (res.status === 202 && typeof reply?.waiting === "string") {
			say(`${name}: ${reply.waiting}`);
			return SECRET_WAITING_EXIT;
		}
		say(
			`${name}: ${typeof reply?.error === "string" ? reply.error : `the box answered ${res.status}`}`,
		);
	} catch (e) {
		say(`${name}: ${e instanceof Error ? e.message : String(e)}`);
	}
	return 1;
}
