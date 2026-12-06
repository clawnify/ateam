import QRCode from "qrcode";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PhonePairing, PhonePairingBox } from "../../../shared/host";
import type { BoxRow } from "../boxes-settings";
import { Button } from "./ui/button";

// Settings → Boxes → Pair a phone: one QR and copyable link that puts chosen boxes
// this Mac holds on Ateam Go. A locked box goes in with a fresh code, an open one
// by its address alone (Host.phonePairing). Opened from a box's own page, only that
// box starts selected; opened from Boxes, every connected box starts selected.

const IPC_PREFIX = /^Error invoking remote method '[^']+': (Error: )?/;
const errorText = (e: unknown) =>
	(e instanceof Error ? e.message : String(e)).replace(IPC_PREFIX, "");

const shownCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

function stateLine(
	box: PhonePairingBox | undefined,
	included: boolean,
	connected: boolean,
): string {
	if (!connected) return "Not connected right now";
	if (!included) return "Not included";
	switch (box?.state) {
		case "locked":
			return "Included, paired with a one-time code";
		case "open":
			return "Included by address (open box, no code needed)";
		case "noPort":
			return "Not reachable from a phone: set up phone access on its page";
		case "failed":
			return "Didn't answer, so it isn't in the link";
		default:
			return "Ready";
	}
}

export function PhonePairingPage({
	rows,
	initialAlias,
	onOpenBox,
}: {
	rows: BoxRow[];
	/** When opened from a single box's page, pre-select only that box. */
	initialAlias?: string;
	onOpenBox: (alias: string) => void;
}) {
	const connectedAliases = useMemo(
		() => rows.filter((r) => r.state === "connected").map((r) => r.alias),
		[rows],
	);
	const [selected, setSelected] = useState<string[]>(() =>
		initialAlias ? [initialAlias] : connectedAliases,
	);
	const [pairing, setPairing] = useState<PhonePairing | null>(null);
	const [qr, setQr] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [copied, setCopied] = useState<"link" | "code" | null>(null);
	const [paired, setPaired] = useState(false);
	const [pairedCount, setPairedCount] = useState(0);
	const [now, setNow] = useState(Date.now());
	// Baseline paired device counts per locked box in the current invite, to detect redemption.
	const baseline = useRef<Map<string, number>>(new Map());
	const requestSeq = useRef(0);

	const selectedKey = useMemo(() => [...selected].sort().join("\0"), [selected]);

	const make = useCallback(async (aliases: string[]) => {
		const seq = ++requestSeq.current;
		// Invalidate the previous invite immediately so an excluded box's QR/link cannot
		// stay visible while the new invite loads or if the request fails.
		setPairing(null);
		setQr(null);
		setPaired(false);
		setPairedCount(0);
		baseline.current = new Map();
		if (aliases.length === 0) {
			setPairing({ link: null, expiresAt: null, boxes: [] });
			setError(null);
			setBusy(false);
			return;
		}
		setBusy(true);
		setError(null);
		try {
			const next = await window.ateamHost.phonePairing(aliases);
			if (seq !== requestSeq.current) return;
			const lockedBoxes = next.boxes.filter((b) => b.state === "locked").map((b) => b.alias);
			const counts = new Map<string, number>();
			// Capture initial device counts BEFORE exposing the QR/link so a quick scan
			// cannot redeem before its baseline is sampled.
			await Promise.all(
				lockedBoxes.map(async (alias) => {
					try {
						const st = await window.ateamHost.pairingStatus(alias);
						counts.set(alias, st.devices.length);
					} catch {
						/* skip boxes whose status can't be polled */
					}
				}),
			);
			if (seq !== requestSeq.current) return;
			baseline.current = counts;
			setPairing(next);
			setNow(Date.now());
		} catch (e) {
			if (seq === requestSeq.current) setError(errorText(e));
		} finally {
			if (seq === requestSeq.current) setBusy(false);
		}
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: selectedKey tracks the exact alias set
	useEffect(() => {
		void make(selected);
	}, [make, selectedKey]);

	useEffect(() => {
		if (!pairing?.link) {
			setQr(null);
			return;
		}
		let live = true;
		void QRCode.toDataURL(pairing.link, { margin: 1, width: 200 }).then(
			(url) => live && setQr(url),
			() => live && setQr(null),
		);
		return () => {
			live = false;
		};
	}, [pairing]);

	// The codes in it run out: say so when they have, rather than show a dead code.
	useEffect(() => {
		if (!pairing?.expiresAt) return;
		const t = setInterval(() => setNow(Date.now()), 5_000);
		return () => clearInterval(t);
	}, [pairing]);
	const expired = pairing?.expiresAt != null && now >= pairing.expiresAt;

	// Watch locked boxes in the active link so the Mac confirms once every tracked box pairs.
	useEffect(() => {
		if (!pairing?.link || expired || paired) return;
		const tracked = pairing.boxes
			.filter((b) => b.state === "locked" && baseline.current.has(b.alias))
			.map((b) => b.alias);
		if (tracked.length === 0) return;
		let cancelled = false;
		const timer = setInterval(() => {
			void Promise.all(
				tracked.map(async (alias) => {
					try {
						const st = await window.ateamHost.pairingStatus(alias);
						const before = baseline.current.get(alias);
						return before !== undefined && st.devices.length > before;
					} catch {
						return false;
					}
				}),
			).then((hits) => {
				if (cancelled) return;
				const done = hits.filter(Boolean).length;
				setPairedCount(done);
				if (done === tracked.length) setPaired(true);
			});
		}, 2500);
		return () => {
			cancelled = true;
			clearInterval(timer);
		};
	}, [pairing, expired, paired]);

	const copyText = (kind: "link" | "code", text: string) => {
		void navigator.clipboard.writeText(text).then(() => {
			setCopied(kind);
			setTimeout(() => setCopied((c) => (c === kind ? null : c)), 2000);
		});
	};

	const toggle = (alias: string) => {
		setSelected((prev) =>
			prev.includes(alias) ? prev.filter((a) => a !== alias) : [...prev, alias],
		);
	};

	const byAlias = new Map(pairing?.boxes.map((b) => [b.alias, b]));
	const selectedSet = new Set(selected);
	const includedBoxes = pairing?.boxes.filter((b) => b.state === "locked" || b.state === "open");
	const trackedLockedCount =
		pairing?.boxes.filter((b) => b.state === "locked" && baseline.current.has(b.alias)).length ?? 0;
	const singleCode =
		includedBoxes?.length === 1 && includedBoxes[0]?.state === "locked"
			? includedBoxes[0].code
			: undefined;

	return (
		<div className="boxes-settings">
			<p className="settings-section-intro">
				Scan this in Ateam Go (or with the iPhone Camera), or copy the pairing link and paste it in
				Ateam Go using Universal Clipboard. Your phone needs Tailscale signed in to the same
				account.
			</p>
			{paired ? (
				<div className="box-pair-done">
					<span>Phone paired.</span>
					<Button size="xs" variant="outline" disabled={busy} onClick={() => void make(selected)}>
						Pair another phone
					</Button>
				</div>
			) : pairing === null ? (
				<div className="gh-access-muted">{busy ? "Making the pairing link…" : null}</div>
			) : pairing.link && !expired ? (
				<div className="box-pair">
					{qr && <img src={qr} alt="Pairing code for Ateam Go" width={200} height={200} />}
					<div className="box-pair-side">
						{singleCode ? <div className="box-pair-code">{shownCode(singleCode)}</div> : null}
						<div className="box-pair-actions">
							<Button
								size="xs"
								variant="outline"
								onClick={() => pairing.link && copyText("link", pairing.link)}
							>
								{copied === "link" ? "Link copied" : "Copy pairing link"}
							</Button>
							{singleCode ? (
								<Button
									size="xs"
									variant="ghost"
									onClick={() => copyText("code", shownCode(singleCode))}
								>
									{copied === "code" ? "Code copied" : "Copy code"}
								</Button>
							) : null}
						</div>
						<div className="gh-access-muted">
							{pairedCount > 0 && trackedLockedCount > 1
								? `${pairedCount} of ${trackedLockedCount} paired…`
								: pairing.expiresAt
									? "One-time codes inside this link work for 10 minutes."
									: "Open boxes only, so this link does not expire."}
						</div>
					</div>
				</div>
			) : (
				<div className="box-lead-row">
					<span className="gh-access-muted">
						{expired
							? "The pairing codes expired."
							: selected.length === 0
								? "Pick at least one box below."
								: rows.length
									? "None of the selected boxes can be reached from a phone yet."
									: "Ateam Go reaches boxes, not this Mac. Add a box first, with phone access."}
					</span>
					{expired ? (
						<Button size="xs" variant="outline" disabled={busy} onClick={() => void make(selected)}>
							Make a new code
						</Button>
					) : null}
				</div>
			)}
			{error && <div className="gh-access-problem">{error}</div>}
			{rows.length > 0 ? (
				<ul className="box-devices">
					{rows.map((row) => {
						const box = byAlias.get(row.alias);
						const connected = row.state === "connected";
						const checked = connected && selectedSet.has(row.alias);
						return (
							<li key={row.alias}>
								<label className="box-pair-check">
									<input
										type="checkbox"
										checked={checked}
										disabled={!connected || busy}
										onChange={() => toggle(row.alias)}
									/>
									<span className="box-device-name">{row.title}</span>
								</label>
								<span className="gh-access-muted" title={box?.error}>
									{stateLine(box, checked, connected)}
								</span>
								{box?.state === "noPort" ? (
									<Button size="xs" variant="ghost" onClick={() => onOpenBox(row.alias)}>
										Open
									</Button>
								) : null}
							</li>
						);
					})}
				</ul>
			) : null}
		</div>
	);
}
