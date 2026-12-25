import {
	type AccountsSnapshotDTO,
	type Alias,
	boxSupports,
	type ManagedAccountAgentId,
	type RefreshQuotaInput,
} from "@ateam/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export const LOCAL_MACHINE_KEY = "local";

export function machineKey(alias: Alias): string {
	return alias ?? LOCAL_MACHINE_KEY;
}

export interface MachineAccountsState {
	/** Keyed by machineKey(alias): "local" for this Mac, or the box's alias. */
	snapshots: Record<string, AccountsSnapshotDTO>;
	/** Keyed by machineKey(alias): whether a quota refresh is in flight. */
	refreshing: Record<string, boolean>;
	/** Keyed by machineKey(alias): last load/refresh error, if any. */
	errors: Record<string, string | null>;
	/** Connected machines that support accounts/quotas (this Mac first, then v51+ boxes). */
	supportedAliases: Alias[];
	snapshotFor: (alias: Alias) => AccountsSnapshotDTO | undefined;
	refresh: (alias: Alias, input?: RefreshQuotaInput) => Promise<void>;
	setDefault: (alias: Alias, agentId: ManagedAccountAgentId, accountId: string) => Promise<void>;
}

/**
 * Tracks multi-account profiles and live quota snapshots across this Mac and
 * every currently connected v51+ box. Never wakes sleeping or offline boxes.
 */
export function useMachineAccounts({
	heldAliases,
	envProtocol,
}: {
	heldAliases: Set<string> | null;
	envProtocol: Record<string, number>;
}): MachineAccountsState {
	const [snapshots, setSnapshots] = useState<Record<string, AccountsSnapshotDTO>>({});
	const [refreshing, setRefreshing] = useState<Record<string, boolean>>({});
	const [errors, setErrors] = useState<Record<string, string | null>>({});
	const loadedKeysRef = useRef<Set<string>>(new Set());
	const reqSeqRef = useRef<Record<string, number>>({});
	const refreshSeqRef = useRef<Record<string, number>>({});
	const setDefaultSeqRef = useRef<Record<string, number>>({});
	const connEpochRef = useRef<Record<string, number>>({});
	const mountedRef = useRef(true);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const supportedAliases = useMemo<Alias[]>(() => {
		const out: Alias[] = [null];
		if (!heldAliases) return out;
		const remote = [...heldAliases]
			.filter((alias) => boxSupports("agentAccounts", envProtocol[alias] ?? 0))
			.sort((a, b) => a.localeCompare(b));
		for (const alias of remote) out.push(alias);
		return out;
	}, [heldAliases, envProtocol]);

	const supportedKeySet = useMemo(
		() => new Set(supportedAliases.map(machineKey)),
		[supportedAliases],
	);
	const supportedKeySetRef = useRef(supportedKeySet);
	supportedKeySetRef.current = supportedKeySet;

	// Load each newly connected supported machine once, and drop snapshots when a
	// remote box disconnects. Per-key epochs + request tokens prevent stale fetches
	// from a dropped connection from clobbering state after a quick reconnect.
	useEffect(() => {
		const tracked = new Set<string>([
			...loadedKeysRef.current,
			...Object.keys(reqSeqRef.current),
			...Object.keys(refreshSeqRef.current),
			...Object.keys(setDefaultSeqRef.current),
			...Object.keys(connEpochRef.current),
		]);
		for (const key of tracked) {
			if (!supportedKeySet.has(key)) {
				loadedKeysRef.current.delete(key);
				connEpochRef.current[key] = (connEpochRef.current[key] ?? 0) + 1;
				reqSeqRef.current[key] = (reqSeqRef.current[key] ?? 0) + 1;
				refreshSeqRef.current[key] = (refreshSeqRef.current[key] ?? 0) + 1;
				setDefaultSeqRef.current[key] = (setDefaultSeqRef.current[key] ?? 0) + 1;
				setRefreshing((prev) => (prev[key] ? { ...prev, [key]: false } : prev));
				setErrors((prev) => (prev[key] ? { ...prev, [key]: null } : prev));
				setSnapshots((prev) => {
					if (!(key in prev)) return prev;
					const next = { ...prev };
					delete next[key];
					return next;
				});
			}
		}

		for (const alias of supportedAliases) {
			const key = machineKey(alias);
			if (loadedKeysRef.current.has(key)) continue;
			loadedKeysRef.current.add(key);
			const epoch = connEpochRef.current[key] ?? 0;
			const seq = (reqSeqRef.current[key] ?? 0) + 1;
			reqSeqRef.current[key] = seq;
			void window.ateamHost.accountsList(alias).then(
				(snap) => {
					if (
						!mountedRef.current ||
						(connEpochRef.current[key] ?? 0) !== epoch ||
						reqSeqRef.current[key] !== seq ||
						!supportedKeySetRef.current.has(key)
					) {
						return;
					}
					if (!snap) {
						loadedKeysRef.current.delete(key);
						return;
					}
					setSnapshots((prev) => ({ ...prev, [key]: snap }));
					setErrors((prev) => ({ ...prev, [key]: null }));
				},
				(err) => {
					if (!mountedRef.current || (connEpochRef.current[key] ?? 0) !== epoch) return;
					if (reqSeqRef.current[key] !== seq) return;
					loadedKeysRef.current.delete(key);
					if (!supportedKeySetRef.current.has(key)) return;
					setErrors((prev) => ({
						...prev,
						[key]: err instanceof Error ? err.message : String(err),
					}));
				},
			);
		}
	}, [supportedAliases, supportedKeySet]);

	// Subscribe to push updates from local and connected boxes (Claude statusLine
	// hook deliveries, periodic Codex/Antigravity polls, account edits).
	useEffect(() => {
		return window.ateamHost.onAccountsChanged(({ alias, snapshot }) => {
			const key = machineKey(alias);
			if (!supportedKeySetRef.current.has(key)) return;
			reqSeqRef.current[key] = (reqSeqRef.current[key] ?? 0) + 1;
			loadedKeysRef.current.add(key);
			setSnapshots((prev) => ({ ...prev, [key]: snapshot }));
			setErrors((prev) => ({ ...prev, [key]: null }));
		});
	}, []);

	const refresh = useCallback(async (alias: Alias, input?: RefreshQuotaInput) => {
		const key = machineKey(alias);
		const epoch = connEpochRef.current[key] ?? 0;
		const seq = (reqSeqRef.current[key] ?? 0) + 1;
		reqSeqRef.current[key] = seq;
		const rseq = (refreshSeqRef.current[key] ?? 0) + 1;
		refreshSeqRef.current[key] = rseq;
		setRefreshing((prev) => ({ ...prev, [key]: true }));
		setErrors((prev) => ({ ...prev, [key]: null }));
		try {
			const snap = await window.ateamHost.accountsRefreshQuota(alias, input);
			if (
				!mountedRef.current ||
				(connEpochRef.current[key] ?? 0) !== epoch ||
				!supportedKeySetRef.current.has(key) ||
				reqSeqRef.current[key] !== seq
			) {
				return;
			}
			loadedKeysRef.current.add(key);
			setSnapshots((prev) => ({ ...prev, [key]: snap }));
		} catch (err) {
			if (
				!mountedRef.current ||
				(connEpochRef.current[key] ?? 0) !== epoch ||
				!supportedKeySetRef.current.has(key) ||
				refreshSeqRef.current[key] !== rseq
			) {
				return;
			}
			setErrors((prev) => ({
				...prev,
				[key]: err instanceof Error ? err.message : String(err),
			}));
		} finally {
			if (
				mountedRef.current &&
				(connEpochRef.current[key] ?? 0) === epoch &&
				refreshSeqRef.current[key] === rseq
			) {
				setRefreshing((prev) => ({ ...prev, [key]: false }));
			}
		}
	}, []);

	const setDefault = useCallback(
		async (alias: Alias, agentId: ManagedAccountAgentId, accountId: string) => {
			const key = machineKey(alias);
			const epoch = connEpochRef.current[key] ?? 0;
			const seq = (reqSeqRef.current[key] ?? 0) + 1;
			reqSeqRef.current[key] = seq;
			const dseq = (setDefaultSeqRef.current[key] ?? 0) + 1;
			setDefaultSeqRef.current[key] = dseq;
			setErrors((prev) => ({ ...prev, [key]: null }));
			try {
				const snap = await window.ateamHost.accountsSetDefault(alias, { agentId, accountId });
				if (
					!mountedRef.current ||
					(connEpochRef.current[key] ?? 0) !== epoch ||
					!supportedKeySetRef.current.has(key) ||
					reqSeqRef.current[key] !== seq
				) {
					return;
				}
				loadedKeysRef.current.add(key);
				setSnapshots((prev) => ({ ...prev, [key]: snap }));
			} catch (err) {
				if (
					!mountedRef.current ||
					(connEpochRef.current[key] ?? 0) !== epoch ||
					!supportedKeySetRef.current.has(key) ||
					setDefaultSeqRef.current[key] !== dseq
				) {
					return;
				}
				setErrors((prev) => ({
					...prev,
					[key]: err instanceof Error ? err.message : String(err),
				}));
			}
		},
		[],
	);

	const snapshotFor = useCallback((alias: Alias) => snapshots[machineKey(alias)], [snapshots]);

	return {
		snapshots,
		refreshing,
		errors,
		supportedAliases,
		snapshotFor,
		refresh,
		setDefault,
	};
}

/** Light clock tick so reset countdowns and "Updated Xm ago" labels stay fresh. */
export function useQuotaClock(intervalMs = 30_000, active = true): number {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		if (!active) return;
		setNow(Date.now());
		const id = window.setInterval(() => setNow(Date.now()), intervalMs);
		return () => window.clearInterval(id);
	}, [intervalMs, active]);
	return now;
}
