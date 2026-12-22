// The Infisical connector against a stand-in that answers as Infisical's EU Cloud did
// on 2026-12-21 (statuses and messages copied from it).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SecretMissing, secretManager } from "./secret-managers";

const infisical = secretManager("infisical");
if (!infisical) throw new Error("no infisical");

const VALUES = {
	host: "https://eu.infisical.com",
	clientId: "id",
	clientSecret: "shh",
	projectId: "p 1",
	environment: "prod",
	path: "/ops",
};

const realFetch = globalThis.fetch;
let calls: {
	method: string;
	url: URL;
	auth: string | null;
	cache: string | null;
	body: unknown;
}[] = [];
let read: () => { status: number; body: unknown };
let list: () => { status: number; body: unknown };

beforeEach(() => {
	calls = [];
	read = () => ({ status: 200, body: { secret: { secretValue: "v1", secretValueHidden: false } } });
	list = () => ({ status: 200, body: { secrets: [{}, {}], imports: [{ secrets: [{}] }] } });
	globalThis.fetch = (async (input: string, init: RequestInit) => {
		const url = new URL(input);
		const body = init.body ? JSON.parse(String(init.body)) : undefined;
		calls.push({
			method: init.method ?? "GET",
			url,
			auth: new Headers(init.headers).get("authorization"),
			cache: new Headers(init.headers).get("cache-control"),
			body,
		});
		const answer = (a: { status: number; body: unknown }) => Response.json(a.body, a);
		if (url.pathname === "/api/v1/auth/universal-auth/login")
			return body.clientSecret === "shh"
				? answer({ status: 200, body: { accessToken: "tok" } })
				: answer({ status: 401, body: { message: "Invalid credentials" } });
		if (url.pathname === "/api/v1/auth/token/revoke") return answer({ status: 200, body: {} });
		return answer(url.pathname === "/api/v4/secrets" ? list() : read());
	}) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

const failure = (p: Promise<unknown>) =>
	p.then(
		() => new Error("it didn't fail"),
		(e) => e as Error,
	);

describe("Infisical", () => {
	test("signs in, reads the one value from its folder, and revokes the token", async () => {
		expect(await infisical.read(VALUES, "API_TOKEN")).toBe("v1");
		expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
			"POST /api/v1/auth/universal-auth/login",
			"GET /api/v4/secrets/API_TOKEN",
			"POST /api/v1/auth/token/revoke",
		]);
		expect(calls.every((c) => c.url.origin === "https://eu.infisical.com")).toBe(true);
		expect(calls[1]?.auth).toBe("Bearer tok");
		// Without it iOS writes the value to the app's Cache.db.
		expect(calls.every((c) => c.cache === "no-store")).toBe(true);
		expect(Object.fromEntries(calls[1]?.url.searchParams ?? [])).toEqual({
			projectId: "p 1",
			environment: "prod",
			secretPath: "/ops",
		});
		expect(calls[2]?.body).toEqual({ accessToken: "tok" });
	});

	test("tells a name that isn't there from a folder or project that isn't", async () => {
		read = () => ({ status: 404, body: { message: "Secret with name 'NOPE' not found" } });
		const missing = await failure(infisical.read(VALUES, "NOPE"));
		expect(missing).toBeInstanceOf(SecretMissing);
		expect(missing.message).toBe("Infisical has no NOPE in prod /ops.");
		for (const message of [
			"Folder with path '/ops' in environment with slug 'prod' not found",
			"Project with ID 'p' not found during bot lookup.",
		]) {
			read = () => ({ status: 404, body: { message } });
			const e = await failure(infisical.read(VALUES, "X"));
			expect(e).not.toBeInstanceOf(SecretMissing);
			expect(e.message).toBe(`Infisical: ${message}`);
		}
		// Every token was revoked all the same.
		expect(calls.filter((c) => c.url.pathname.endsWith("/revoke"))).toHaveLength(3);
	});

	test("never sends the placeholder of a hidden value, nor an empty one", async () => {
		read = () => ({
			status: 200,
			body: { secret: { secretValue: "<hidden-by-infisical>", secretValueHidden: true } },
		});
		expect((await failure(infisical.read(VALUES, "X"))).message).toContain("not its value");
		read = () => ({ status: 200, body: { secret: { secretValue: "", secretValueHidden: false } } });
		expect((await failure(infisical.read(VALUES, "X"))).message).toBe("X is empty in Infisical.");
	});

	test("says what to do about a refused credential, a refused folder and no network", async () => {
		const bad = await failure(infisical.read({ ...VALUES, clientSecret: "old" }, "X"));
		expect(bad.message).toContain("create a new one and connect again");
		expect(bad.message).not.toContain("old");
		read = () => ({ status: 403, body: { message: "You are not allowed to describeSecret" } });
		expect((await failure(infisical.read(VALUES, "X"))).message).toContain(
			"isn't allowed to read X",
		);
		globalThis.fetch = (async () => {
			throw new TypeError("Network request failed");
		}) as unknown as typeof fetch;
		expect((await failure(infisical.read(VALUES, "X"))).message).toBe(
			"Couldn't reach eu.infisical.com.",
		);
	});

	test("checks a connection by counting names, imports included, asking for no value", async () => {
		expect(await infisical.check(VALUES)).toBe(3);
		expect(calls[1]?.url.searchParams.get("viewSecretValue")).toBe("false");
		list = () => ({ status: 200, body: { secrets: [] } });
		expect(await infisical.check(VALUES)).toBe(0);
	});

	test("cleans what was pasted, and takes only https", () => {
		const typed = { ...VALUES, clientId: " id\n", path: "ops/", projectId: "p1" };
		const host = (h: string) => infisical.clean({ ...typed, host: h }).host;
		expect(infisical.clean(typed)).toEqual({ ...VALUES, projectId: "p1" });
		expect(infisical.clean({ ...typed, path: "" }).path).toBe("/");
		expect(host("eu.infisical.com")).toBe("https://eu.infisical.com");
		expect(host("https://Vault.example.com:8443/api/")).toBe("https://vault.example.com:8443");
		for (const h of ["http://vault.example.com", "https://a@evil.example", "", "ftp://x"])
			expect(() => host(h)).toThrow("must be https://");
		expect(() => infisical.clean({ ...typed, clientSecret: " " })).toThrow(
			"Fill in Client secret.",
		);
	});
});
