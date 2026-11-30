import { isLeadPair, isLeadRole, LEAD_ROLE, type LeadRole, withTimeout } from "@ateam/protocol";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import type { BoxLink } from "./boxes";
import { type Binding, checking, resolveLeadRole, type Target } from "./lead-role";
import type { Links } from "./links";

const STORAGE = "ateam.sharedLead";

export function useLeadRole(
	link: Links,
	links: Record<string, BoxLink>,
	savedKeys: string[],
	demo: boolean,
): Target | null {
	const [target, setTarget] = useState<Target | null>(checking);
	const binding = useRef<Binding | null>(null);
	const [loaded, setLoaded] = useState(false);
	useEffect(() => {
		void AsyncStorage.getItem(STORAGE)
			.then((raw) => {
				const b = raw && JSON.parse(raw);
				if (b && typeof b.key === "string" && isLeadPair(b.pair)) binding.current = b;
			})
			.catch(() => {})
			.finally(() => setLoaded(true));
	}, []);
	// Re-read on replacement of a connection, not on every progress update.
	const members = JSON.stringify(
		savedKeys.map((key) => [key, links[key]?.state === "live" ? links[key].gen : null]),
	);
	useEffect(() => {
		if (!loaded || demo) return;
		let cancelled = false;
		let busy = false;
		const live = link.liveKeys().flatMap((key) => {
			const c = link.conn(key);
			return c?.info.supportsLeadRole === true ? [{ key, c }] : [];
		});
		const keys = (JSON.parse(members) as [string, number | null][]).map(([key]) => key);
		const remember = (b: Binding | null) => {
			if (binding.current?.key === b?.key && binding.current?.pair.id === b?.pair.id) return;
			binding.current = b;
			void (
				b ? AsyncStorage.setItem(STORAGE, JSON.stringify(b)) : AsyncStorage.removeItem(STORAGE)
			).catch(() => {});
		};
		const reports = new Map<string, LeadRole | null | undefined>();
		const ask = async ({ key, c }: (typeof live)[number]) => {
			const reply = await withTimeout(c.rpc.call(LEAD_ROLE.status), 5_000, "the Lead role").catch(
				() => undefined,
			);
			reports.set(key, reply === null || isLeadRole(reply) ? reply : undefined);
		};
		let discover = true;
		const read = async () => {
			if (busy || cancelled) return;
			busy = true;
			try {
				// Connections identify themselves on discovery. After that one read of
				// the fallback covers every connected box until the pair or fleet changes.
				const authority =
					!discover &&
					live.find(({ key }) => {
						const r = reports.get(key);
						return r && r.self === r.pair.fallback;
					});
				discover = false;
				if (authority) {
					const id = reports.get(authority.key)?.pair.id;
					await ask(authority);
					if (reports.get(authority.key)?.pair.id !== id)
						await Promise.all(live.filter((b) => b !== authority).map(ask));
				} else {
					await Promise.all(live.map(ask));
				}
				const rows = live.map(({ key }) => ({ key, role: reports.get(key) }));
				if (cancelled) return;
				const resolved = resolveLeadRole(rows, keys, binding.current);
				// The main box may learn about a new pair just after our first read.
				// Keep discovering while a reachable chat has yet to identify itself.
				if (
					resolved.target &&
					!resolved.target.key &&
					!rows.some(
						({ role }) =>
							role?.self === role?.pair.fallback && role?.pair.mac && role.active === "main",
					)
				)
					discover = true;
				remember(resolved.binding);
				setTarget(resolved.target);
			} finally {
				busy = false;
			}
		};
		if (!keys.length) return;
		void read();
		if (!live.length)
			return () => {
				cancelled = true;
			};
		const off = live.map(({ c }) =>
			c.rpc.on(LEAD_ROLE.changed, () => {
				discover = true;
				void read();
			}),
		);
		const timer = setInterval(() => void read(), 5_000);
		const foreground = AppState.addEventListener("change", (state) => {
			if (state === "active") void read();
		});
		return () => {
			cancelled = true;
			clearInterval(timer);
			foreground.remove();
			for (const stop of off) stop();
		};
	}, [link, members, loaded, demo]);
	return demo ? null : target;
}
