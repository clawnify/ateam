// The secrets managers Ateam Go reads for `ateam secret NAME` (src/secrets.ts): a
// credential in, one value out. Each is an entry of facts (what to ask for, where to
// get it) and two calls to its own API, so adding one is adding an entry. Nothing
// here keeps anything: secrets.ts holds the credential behind Face ID. Pure TS, so
// secret-managers.test.ts runs under bun.

/** What the setup page asks for, by field key. */
export type ManagerValues = Record<string, string>;

export interface ManagerField {
	key: string;
	label: string;
	placeholder: string;
	/** Where to find it, in one line under the label. */
	help: string;
	/** Kept in the keychain behind Face ID; the others are plain settings. */
	secret?: boolean;
	/** What it starts as. */
	initial?: string;
}

export interface SecretManager {
	id: string;
	label: string;
	/** What to do at the manager first, in order. */
	steps: readonly string[];
	/** The page with those steps in the manager's own words. */
	guide: { label: string; url: string };
	fields: readonly ManagerField[];
	/** The manager's own site for these values, where its credentials are made. */
	site(values: ManagerValues): string;
	/** Which secrets these values reach, for a line on a card. */
	where(values: ManagerValues): string;
	/** The values as they are kept. Throws what is wrong with them. */
	clean(values: ManagerValues): ManagerValues;
	/** Signs in and counts the secrets there, without asking for a value. */
	check(values: ManagerValues): Promise<number>;
	/** One value. Throws SecretMissing when the manager says there is no such name. */
	read(values: ManagerValues, name: string): Promise<string>;
}

/** The manager answered that it has no secret of that name. */
export class SecretMissing extends Error {}

const TIMEOUT_MS = 15_000;

// ---- Infisical (infisical.com/docs/api-reference) ----
// A machine identity's universal auth: the client ID and secret are exchanged for an
// access token, used once and revoked. Never a personal login, so what the phone can
// read is what that identity was granted. Answers checked against EU Cloud, 2026-12-21.

interface InfisicalAnswer {
	status: number;
	body: Record<string, unknown>;
}

async function infisical(
	host: string,
	path: string,
	init: { method?: string; token?: string; json?: unknown },
): Promise<InfisicalAnswer> {
	const stop = new AbortController();
	const timer = setTimeout(() => stop.abort(), TIMEOUT_MS);
	try {
		const res = await fetch(`${host}${path}`, {
			method: init.method ?? "GET",
			headers: {
				Accept: "application/json",
				// Keeps the answer, a value, off the disk where the app's own guard is missing
				// (modules/expo-no-http-cache). React Native ignores fetch's `cache` option.
				"Cache-Control": "no-store",
				...(init.json ? { "Content-Type": "application/json" } : {}),
				...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
			},
			body: init.json ? JSON.stringify(init.json) : undefined,
			signal: stop.signal,
		});
		const body = (await res.json().catch(() => null)) as unknown;
		return {
			status: res.status,
			body: body && typeof body === "object" ? (body as Record<string, unknown>) : {},
		};
	} catch {
		throw new Error(`Couldn't reach ${host.replace("https://", "")}.`);
	} finally {
		clearTimeout(timer);
	}
}

/** What Infisical said went wrong. */
function refusal({ status, body }: InfisicalAnswer): Error {
	const said = typeof body.message === "string" ? body.message.slice(0, 300) : `error ${status}`;
	return new Error(`Infisical: ${said}`);
}

/** Runs `use` with a fresh access token, revoked afterwards. */
async function signedIn<T>(v: ManagerValues, use: (token: string) => Promise<T>): Promise<T> {
	const host = v.host ?? "";
	const login = await infisical(host, "/api/v1/auth/universal-auth/login", {
		method: "POST",
		json: { clientId: v.clientId, clientSecret: v.clientSecret },
	});
	if (login.status === 401)
		throw new Error(
			"Infisical refused the client ID and secret. The secret may be revoked or expired: create a new one and connect again.",
		);
	const token = login.body.accessToken;
	if (login.status !== 200 || typeof token !== "string") throw refusal(login);
	try {
		return await use(token);
	} finally {
		// Not waited for: at worst it lives as long as the identity's tokens do.
		infisical(host, "/api/v1/auth/token/revoke", {
			method: "POST",
			json: { accessToken: token },
		}).catch(() => {});
	}
}

const query = (params: Record<string, string>) =>
	Object.entries(params)
		.map(([k, value]) => `${k}=${encodeURIComponent(value)}`)
		.join("&");

const place = (v: ManagerValues) => ({
	projectId: v.projectId ?? "",
	environment: v.environment ?? "",
	secretPath: v.path ?? "/",
});

const INFISICAL: SecretManager = {
	id: "infisical",
	label: "Infisical",
	steps: [
		"In Infisical, open Access Control › Machine Identities and create an identity for this phone, or open one you have.",
		"Give it read access to only the folder your boxes may ask from.",
		"Under its Universal Auth, add a client secret for this phone alone, so you can revoke it if you lose the phone.",
	],
	guide: {
		label: "Infisical's guide",
		url: "https://infisical.com/docs/documentation/platform/identities/universal-auth",
	},
	fields: [
		{
			key: "host",
			label: "Address",
			placeholder: "https://app.infisical.com",
			help: "https://app.infisical.com (US), https://eu.infisical.com (EU), or your own server's.",
			initial: "https://app.infisical.com",
		},
		{
			key: "clientId",
			label: "Client ID",
			placeholder: "Paste the client ID",
			help: "Machine Identities › your identity › Universal Auth.",
		},
		{
			key: "clientSecret",
			label: "Client secret",
			placeholder: "Paste the client secret",
			help: "Same place, Add Client Secret. Infisical shows it once.",
			secret: true,
		},
		{
			key: "projectId",
			label: "Project ID",
			placeholder: "Paste the project ID",
			help: "Your project › Settings.",
		},
		{
			key: "environment",
			label: "Environment",
			placeholder: "prod",
			help: "Its slug, like dev or prod: Your project › Settings.",
		},
		{
			key: "path",
			label: "Folder",
			placeholder: "/",
			help: "Only secrets in this folder can be asked for, not its subfolders.",
			initial: "/",
		},
	],
	site: (v) => {
		try {
			return cleanHost(v.host ?? "");
		} catch {
			return "https://app.infisical.com";
		}
	},
	where: (v) => `${v.environment} ${v.path}`,
	clean: (v) => {
		const bare = (key: string) => (v[key] ?? "").replace(/\s+/g, "");
		const out = {
			host: cleanHost(v.host ?? ""),
			clientId: bare("clientId"),
			clientSecret: bare("clientSecret"),
			projectId: bare("projectId"),
			environment: bare("environment"),
			path: `/${(v.path ?? "").trim().replace(/^\/+|\/+$/g, "")}`,
		};
		for (const f of INFISICAL.fields)
			if (!out[f.key as keyof typeof out]) throw new Error(`Fill in ${f.label}.`);
		return out;
	},
	check: (v) =>
		signedIn(v, async (token) => {
			const res = await infisical(
				v.host ?? "",
				`/api/v4/secrets?${query({ ...place(v), viewSecretValue: "false" })}`,
				{ token },
			);
			if (res.status !== 200 || !Array.isArray(res.body.secrets)) throw refusal(res);
			const imports = Array.isArray(res.body.imports) ? res.body.imports : [];
			return imports.reduce(
				(n: number, i: { secrets?: unknown[] }) => n + (i.secrets?.length ?? 0),
				res.body.secrets.length,
			);
		}),
	read: (v, name) =>
		signedIn(v, async (token) => {
			const res = await infisical(
				v.host ?? "",
				`/api/v4/secrets/${encodeURIComponent(name)}?${query(place(v))}`,
				{ token },
			);
			// A wrong folder or project is a 404 too, with another message: only this one
			// means the name isn't there.
			if (res.status === 404 && /^Secret with name\b/.test(String(res.body.message)))
				throw new SecretMissing(`Infisical has no ${name} in ${INFISICAL.where(v)}.`);
			if (res.status === 403)
				throw new Error(
					`This phone's Infisical identity isn't allowed to read ${name} in ${INFISICAL.where(v)}.`,
				);
			const secret = res.body.secret as
				| { secretValue?: unknown; secretValueHidden?: unknown }
				| undefined;
			if (res.status !== 200 || !secret) throw refusal(res);
			// Infisical answers a placeholder in place of a value the identity may not see.
			if (secret.secretValueHidden)
				throw new Error(`This phone's Infisical identity can see ${name} but not its value.`);
			if (typeof secret.secretValue !== "string" || !secret.secretValue)
				throw new Error(`${name} is empty in Infisical.`);
			return secret.secretValue;
		}),
};

/** An https origin, as pasted from a browser or typed without https://. */
function cleanHost(typed: string): string {
	const t = typed.trim();
	const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`;
	const host = /^https:\/\/([a-z0-9.-]+(?::\d+)?)(?:[/?#]|$)/i.exec(url)?.[1];
	if (!host) throw new Error("The address must be https://, like https://app.infisical.com.");
	return `https://${host.toLowerCase()}`;
}

export const SECRET_MANAGERS: readonly SecretManager[] = [INFISICAL];

export const secretManager = (id: string) => SECRET_MANAGERS.find((m) => m.id === id) ?? null;
