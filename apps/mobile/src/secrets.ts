// Secrets kept on this phone for `ateam secret NAME` on your boxes (protocol v49).
// A value lives in the iPhone keychain behind Face ID (expo-secure-store with
// requireAuthentication, this device only: no backup, no other phone), so reading
// it always shows Face ID, which names the box, the task and the secret. Only the
// names are kept in plain storage: the boxes are told which names this phone holds
// (secrets:hold, connection.ts), never a value until you send one.
import { SECRET_NAME, type TaskDTO } from "@ateam/protocol";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { createContext, useEffect, useState } from "react";

const NAMES_KEY = "ateam.secretNames";
const valueKey = (name: string) => `ateam.secret.${name}`;
/** The keychain item's limit, as expo-secure-store documents it. */
export const MAX_SECRET_BYTES = 2048;

const OPTIONS: SecureStore.SecureStoreOptions = {
	requireAuthentication: true,
	keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

let names: string[] | null = null;
const listeners = new Set<(names: string[]) => void>();

async function load(): Promise<string[]> {
	if (names) return names;
	try {
		const raw = JSON.parse((await AsyncStorage.getItem(NAMES_KEY)) ?? "[]") as unknown;
		names = Array.isArray(raw)
			? raw.filter((n): n is string => typeof n === "string" && SECRET_NAME.test(n))
			: [];
	} catch {
		names = [];
	}
	return names;
}

async function store(next: string[]) {
	names = [...next].sort((a, b) => a.localeCompare(b));
	await AsyncStorage.setItem(NAMES_KEY, JSON.stringify(names));
	for (const l of listeners) l(names);
}

/** The names this phone holds. */
export function secretNames(): Promise<string[]> {
	return load();
}

/** Calls `fn` with the names now and whenever they change. */
export function onSecretNames(fn: (names: string[]) => void): () => void {
	listeners.add(fn);
	void load().then((n) => {
		if (listeners.has(fn)) fn(n);
	});
	return () => {
		listeners.delete(fn);
	};
}

export function useSecretNames(): string[] | null {
	const [list, setList] = useState<string[] | null>(names);
	useEffect(() => onSecretNames(setList), []);
	return list;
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

/** Keep `value` as `name`, replacing what was there. Saving asks for nothing;
 *  every read asks for Face ID. */
export async function saveSecret(name: string, value: string): Promise<void> {
	const problem = nameProblem(name);
	if (problem) throw new Error(problem);
	if (!value) throw new Error("Paste the value to keep.");
	if (utf8Length(value) > MAX_SECRET_BYTES)
		throw new Error(`That value is longer than the ${MAX_SECRET_BYTES} bytes the keychain keeps.`);
	if (!SecureStore.canUseBiometricAuthentication())
		throw new Error(
			"Set up Face ID on this iPhone first (Settings → Face ID & Passcode): a secret is kept behind it.",
		);
	// Replacing an item kept behind Face ID would ask for it; a new one doesn't.
	await SecureStore.deleteItemAsync(valueKey(name), OPTIONS);
	await SecureStore.setItemAsync(valueKey(name), value, OPTIONS);
	const now = await load();
	if (!now.includes(name)) await store([...now, name]);
}

export async function deleteSecret(name: string): Promise<void> {
	await SecureStore.deleteItemAsync(valueKey(name), OPTIONS);
	await store((await load()).filter((n) => n !== name));
}

/** Face ID can't run for this app: turned off for it in Settings (a "Don't Allow" on
 *  the first ask, which iOS keeps), not set up, or locked after failed scans (the
 *  passcode unlocks it). iOS doesn't say which here. The card offers Settings. */
export class FaceIdOffError extends Error {}

/** The value, after Face ID shows `prompt`. Throws when it was cancelled or is gone. */
export async function readSecret(name: string, prompt: string): Promise<string> {
	let value: string | null;
	try {
		value = await SecureStore.getItemAsync(valueKey(name), {
			...OPTIONS,
			authenticationPrompt: prompt,
		});
	} catch {
		// iOS shows nothing once Face ID is off for the app, so say where to turn it on.
		if (!SecureStore.canUseBiometricAuthentication())
			throw new FaceIdOffError(
				"Not sent: Ateam Go can't use Face ID. Turn on Face ID for Ateam Go in Settings, or if Face ID is locked, unlock your iPhone with its passcode. Then send it again.",
			);
		throw new Error("Not sent: Face ID didn't confirm it.");
	}
	if (!value)
		throw new Error(
			`${name} can't be read on this phone any more (Face ID changed since it was saved). Save it again in Secrets.`,
		);
	return value;
}

/** Reads `name` with Face ID and sends it to the box that runs `task`, as the
 *  answer to request `requestId` (App.tsx). Null where nothing can send. */
export type SendSecret = (task: TaskDTO, requestId: string, name: string) => Promise<void>;
export const SecretSendContext = createContext<SendSecret | null>(null);
