import type { QuotaPercentMode } from "@ateam/protocol";
import { useEffect, useState } from "react";

export type QuotaToolbarStyle = "rings" | "bar";

export interface QuotaDisplayPrefs {
	toolbarStyle: QuotaToolbarStyle;
	percentMode: QuotaPercentMode;
	hiddenAgents: string[];
}

export const QUOTA_PREFS_KEY = "ateam.quotaPrefs";

export const DEFAULT_QUOTA_PREFS: QuotaDisplayPrefs = {
	toolbarStyle: "rings",
	percentMode: "used",
	hiddenAgents: [],
};

export function parseQuotaPrefs(raw: string | null | undefined): QuotaDisplayPrefs {
	if (!raw) return DEFAULT_QUOTA_PREFS;
	try {
		const parsed = JSON.parse(raw) as Partial<QuotaDisplayPrefs> | null;
		if (!parsed || typeof parsed !== "object") return DEFAULT_QUOTA_PREFS;
		const toolbarStyle: QuotaToolbarStyle = parsed.toolbarStyle === "bar" ? "bar" : "rings";
		const percentMode: QuotaPercentMode = parsed.percentMode === "remaining" ? "remaining" : "used";
		const hiddenAgents = Array.isArray(parsed.hiddenAgents)
			? [...new Set(parsed.hiddenAgents.filter((v): v is string => typeof v === "string"))]
			: [];
		return { toolbarStyle, percentMode, hiddenAgents };
	} catch {
		return DEFAULT_QUOTA_PREFS;
	}
}

export function toggleHiddenAgent(prefs: QuotaDisplayPrefs, agentId: string): QuotaDisplayPrefs {
	const has = prefs.hiddenAgents.includes(agentId);
	return {
		...prefs,
		hiddenAgents: has
			? prefs.hiddenAgents.filter((id) => id !== agentId)
			: [...prefs.hiddenAgents, agentId],
	};
}

const listeners = new Set<(prefs: QuotaDisplayPrefs) => void>();

export function readQuotaPrefs(): QuotaDisplayPrefs {
	if (typeof localStorage === "undefined") return DEFAULT_QUOTA_PREFS;
	return parseQuotaPrefs(localStorage.getItem(QUOTA_PREFS_KEY));
}

export function writeQuotaPrefs(next: QuotaDisplayPrefs): void {
	if (typeof localStorage !== "undefined") {
		try {
			localStorage.setItem(QUOTA_PREFS_KEY, JSON.stringify(next));
		} catch {
			// Ignore storage quota errors in restricted contexts.
		}
	}
	for (const fn of listeners) fn(next);
}

export function useQuotaPrefs(): [
	QuotaDisplayPrefs,
	(updater: QuotaDisplayPrefs | ((prev: QuotaDisplayPrefs) => QuotaDisplayPrefs)) => void,
] {
	const [prefs, setPrefs] = useState<QuotaDisplayPrefs>(readQuotaPrefs);

	useEffect(() => {
		listeners.add(setPrefs);
		const onStorage = (e: StorageEvent) => {
			if (e.key === QUOTA_PREFS_KEY) setPrefs(parseQuotaPrefs(e.newValue));
		};
		window.addEventListener("storage", onStorage);
		return () => {
			listeners.delete(setPrefs);
			window.removeEventListener("storage", onStorage);
		};
	}, []);

	const update = (
		updater: QuotaDisplayPrefs | ((prev: QuotaDisplayPrefs) => QuotaDisplayPrefs),
	) => {
		const current = readQuotaPrefs();
		const next = typeof updater === "function" ? updater(current) : updater;
		writeQuotaPrefs(next);
	};

	return [prefs, update];
}
