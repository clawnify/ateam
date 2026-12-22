// What this phone answers `ateam secret NAME` on your boxes with (protocol v49):
// values typed in here, and one secrets manager it reads (src/secret-managers.ts,
// v50), whose credential is kept the way a value is and whose values never are.
// A value lives in the iPhone keychain behind Face ID (expo-secure-store with
// requireAuthentication, this device only: no backup, no other phone), so reading
// it always shows Face ID, which names the box, the task and the secret. Only the
// names are kept in plain storage: the boxes are told which names this phone holds
// (secrets:hold, connection.ts), never a value until you send one. The manager's
// plain settings (its address, which folder) are in plain storage too.
import { SECRET_NAME, type TaskDTO } from "@ateam/protocol";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { createContext, useEffect, useState } from "react";
import { type ManagerValues, type SecretManager, secretManager } from "./secret-managers";

const NAMES_KEY = "ateam.secretNames";
const MANAGER_KEY = "ateam.secretManager";
/** The manager's secret fields, as JSON. No value's key can be this one. */
const CREDENTIAL_KEY = "ateam.secretManager.credential";
const valueKey = (name: string) => `ateam.secret.${name}`;
/** The keychain item's limit, as expo-secure-store documents it. */
export const MAX_SECRET_BYTES = 2048;

const OPTIONS: SecureStore.SecureStoreOptions = {
	requireAuthentication: true,
	keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

/** The secrets manager this phone reads, without its credential. */
export interface ConnectedManager {
	manager: SecretManager;
	/** Its plain settings; the secret fields are in the keychain. */
	values: ManagerValues;
}

/** What this phone can send. */
export interface Held {
	/** The names of the values kept here. */
	names: string[];
	manager: ConnectedManager | null;
}

let held: Held | null = null;
const listeners = new Set<(held: Held) => void>();

async function stored(key: string): Promise<unknown> {
	try {
		return JSON.parse((await AsyncStorage.getItem(key)) ?? "null");
	} catch {
		return null;
	}
}

async function load(): Promise<Held> {
	if (held) return held;
	const [names, saved] = await Promise.all([stored(NAMES_KEY), stored(MANAGER_KEY)]);
	const { id, values } = (saved ?? {}) as { id?: string; values?: ManagerValues };
	const manager = id && values ? secretManager(id) : null;
	held ??= {
		names: Array.isArray(names)
			? names.filter((n): n is string => typeof n === "string" && SECRET_NAME.test(n))
			: [],
		manager: manager && values ? { manager, values } : null,
	};
	return held;
}

function set(next: Held) {
	held = next;
	for (const l of listeners) l(next);
}

async function store(next: string[]) {
	const names = [...next].sort((a, b) => a.localeCompare(b));
	await AsyncStorage.setItem(NAMES_KEY, JSON.stringify(names));
	set({ ...(await load()), names });
}

/** Whether this phone may have `name`: a value kept here, or a manager to ask. */
export const mayHold = (h: Held | null, name: string) =>
	!!h && (h.names.includes(name) || h.manager !== null);

export function secretsHeld(): Promise<Held> {
	return load();
}

function onHeld(fn: (held: Held) => void): () => void {
	listeners.add(fn);
	void load().then((h) => {
		if (listeners.has(fn)) fn(h);
	});
	return () => {
		listeners.delete(fn);
	};
}

/** What the boxes are told, now and on each change: the names kept here, and with a
 *  manager connected that this phone may be asked any name. Which names the manager
 *  has takes Face ID to know, so that isn't said (connection.ts). */
export function onSecretsHeld(fn: (names: string[], any: boolean) => void): () => void {
	return onHeld((h) => fn(h.names, h.manager !== null));
}

export function useSecretsHeld(): Held | null {
	const [now, setNow] = useState<Held | null>(held);
	useEffect(() => onHeld(setNow), []);
	return now;
}

/** Why `name` can't be saved, or null. */
export function nameProblem(name: string): string | null {
	if (!name) return "Give it a name.";
	if (!SECRET_NAME.test(name))
		return "Use letters, digits, _ . and -, starting with a letter or _ (like API_TOKEN).";
	return null;
}

function utf8Length(s: string): number {
	let n = 0;
	for (const ch of s) {
		const c = ch.codePointAt(0) ?? 0;
		n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
	}
	return n;
}

function needFaceId() {
	if (!SecureStore.canUseBiometricAuthentication())
		throw new Error(
			"Set up Face ID on this iPhone first (Settings → Face ID & Passcode): a secret is kept behind it.",
		);
}

/** Put `value` in the keychain behind Face ID. */
async function keep(key: string, value: string) {
	needFaceId();
	// Replacing an item kept behind Face ID would ask for it; a new one doesn't.
	await SecureStore.deleteItemAsync(key, OPTIONS);
	await SecureStore.setItemAsync(key, value, OPTIONS);
}

/** Face ID can't run for this app: turned off for it in Settings (a "Don't Allow" on
 *  the first ask, which iOS keeps), not set up, or locked after failed scans (the
 *  passcode unlocks it). iOS doesn't say which here. The card offers Settings. */
export class FaceIdOffError extends Error {}

/** What `key` holds, after Face ID shows `prompt`; null when it can't be read any more. */
async function unlock(key: string, prompt: string): Promise<string | null> {
	try {
		return await SecureStore.getItemAsync(key, { ...OPTIONS, authenticationPrompt: prompt });
	} catch {
		// iOS shows nothing once Face ID is off for the app, so say where to turn it on.
		if (!SecureStore.canUseBiometricAuthentication())
			throw new FaceIdOffError(
				"Ateam Go can't use Face ID. Turn on Face ID for Ateam Go in Settings, or if Face ID is locked, unlock your iPhone with its passcode. Then try again.",
			);
		throw new Error("Face ID didn't confirm it.");
	}
}

/** Keep `value` as `name`, replacing what was there. Saving asks for nothing;
 *  every read asks for Face ID. */
export async function saveSecret(name: string, value: string): Promise<void> {
	const problem = nameProblem(name);
	if (problem) throw new Error(problem);
	if (!value) throw new Error("Paste the value to keep.");
	if (utf8Length(value) > MAX_SECRET_BYTES)
		throw new Error(`That value is longer than the ${MAX_SECRET_BYTES} bytes the keychain keeps.`);
	await keep(valueKey(name), value);
	const { names } = await load();
	if (!names.includes(name)) await store([...names, name]);
}

export async function deleteSecret(name: string): Promise<void> {
	await SecureStore.deleteItemAsync(valueKey(name), OPTIONS);
	await store((await load()).names.filter((n) => n !== name));
}

/** The value, after Face ID shows `prompt`: the one kept here, or else the manager's
 *  as it is now. Throws when it was cancelled, is gone, or isn't there (SecretMissing). */
export async function readSecret(name: string, prompt: string): Promise<string> {
	const { names, manager } = await load();
	if (names.includes(name)) {
		const value = await unlock(valueKey(name), prompt);
		if (!value)
			throw new Error(
				`${name} can't be read on this phone any more (Face ID changed since it was saved). Save it again in Secrets.`,
			);
		return value;
	}
	if (!manager) throw new Error(`This phone doesn't keep ${name}.`);
	return manager.manager.read({ ...manager.values, ...(await credential(manager, prompt)) }, name);
}

async function credential({ manager }: ConnectedManager, prompt: string): Promise<ManagerValues> {
	const kept = await unlock(CREDENTIAL_KEY, prompt);
	if (!kept)
		throw new Error(
			`This phone can't read its ${manager.label} credential any more (Face ID changed since it was saved). Connect ${manager.label} again in Secrets.`,
		);
	return JSON.parse(kept) as ManagerValues;
}

/** Each connect and disconnect takes a number, and their writes run one at a time:
 *  the last one asked for wins, also over a connection still being checked. */
let latest = 0;
let writing: Promise<unknown> = Promise.resolve();
function inTurn<T>(write: () => Promise<T>): Promise<T> {
	const run = writing.then(write);
	writing = run.catch(() => {});
	return run;
}

/** Read `manager` from now on, once it accepts `typed`; answers how many secrets it
 *  shows there. Secret fields left empty keep what this phone has, after Face ID. */
export async function connectManager(
	manager: SecretManager,
	typed: ManagerValues,
): Promise<number> {
	needFaceId();
	const mine = ++latest;
	const isSecret = (key: string) => manager.fields.some((f) => f.key === key && f.secret);
	const before = (await load()).manager;
	const filled = Object.fromEntries(Object.entries(typed).filter(([, v]) => v.trim()));
	const reuse =
		before?.manager.id === manager.id && manager.fields.some((f) => f.secret && !filled[f.key]);
	const kept = reuse
		? await credential(before, `Change how this phone reads ${manager.label}`)
		: {};
	const values = manager.clean({ ...kept, ...filled });
	const count = await manager.check(values);
	const part = (secret: boolean) =>
		Object.fromEntries(Object.entries(values).filter(([k]) => isSecret(k) === secret));
	return inTurn(async () => {
		if (mine !== latest) throw new Error(`${manager.label} was changed or disconnected meanwhile.`);
		await keep(CREDENTIAL_KEY, JSON.stringify(part(true)));
		await AsyncStorage.setItem(
			MANAGER_KEY,
			JSON.stringify({ id: manager.id, values: part(false) }),
		);
		set({ ...(await load()), manager: { manager, values: part(false) } });
		return count;
	});
}

export async function disconnectManager(): Promise<void> {
	latest++;
	return inTurn(async () => {
		await SecureStore.deleteItemAsync(CREDENTIAL_KEY, OPTIONS);
		await AsyncStorage.removeItem(MANAGER_KEY);
		set({ ...(await load()), manager: null });
	});
}

/** Reads `name` with Face ID and sends it to the box that runs `task`, as the
 *  answer to request `requestId` (App.tsx). Null where nothing can send. */
export type SendSecret = (task: TaskDTO, requestId: string, name: string) => Promise<void>;
export const SecretSendContext = createContext<SendSecret | null>(null);
