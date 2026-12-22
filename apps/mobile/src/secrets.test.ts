import { expect, mock, test } from "bun:test";

// The phone's two stores, in memory.
const plain = new Map<string, string>();
const keychain = new Map<string, string>();
mock.module("@react-native-async-storage/async-storage", () => ({
	default: {
		getItem: async (k: string) => plain.get(k) ?? null,
		setItem: async (k: string, v: string) => void plain.set(k, v),
		removeItem: async (k: string) => void plain.delete(k),
	},
}));
mock.module("expo-secure-store", () => ({
	WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
	canUseBiometricAuthentication: () => true,
	getItemAsync: async (k: string) => keychain.get(k) ?? null,
	setItemAsync: async (k: string, v: string) => void keychain.set(k, v),
	deleteItemAsync: async (k: string) => void keychain.delete(k),
}));

test("disconnecting a secrets manager tells the boxes and drops its credential", async () => {
	plain.set("ateam.secretNames", JSON.stringify(["TEST_SECRET"]));
	plain.set("ateam.secretManager", JSON.stringify({ id: "infisical", values: { path: "/" } }));
	keychain.set("ateam.secretManager.credential", "{}");
	const { disconnectManager, onSecretsHeld } = await import("./secrets");

	const told: [string[], boolean][] = [];
	const stop = onSecretsHeld((names, any) => told.push([names, any]));
	await Bun.sleep(0);
	expect(told).toEqual([[["TEST_SECRET"], true]]);

	await disconnectManager();
	expect(told.at(-1)).toEqual([["TEST_SECRET"], false]);
	expect(plain.has("ateam.secretManager")).toBe(false);
	expect(keychain.has("ateam.secretManager.credential")).toBe(false);
	stop();
});
