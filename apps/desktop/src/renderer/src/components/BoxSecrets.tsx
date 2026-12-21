import { useEffect, useId, useState } from "react";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

const errorText = (e: unknown) =>
	(e instanceof Error ? e.message : String(e)).replace(
		/^Error invoking remote method '[^']+': (Error: )?/,
		"",
	);

// Settings → Boxes: how this Mac answers a box's `ateam secret NAME`
// (client.boxSecrets, main/mac-secrets.ts). Read and saved through this Mac's own
// IPC, never through settings, which may follow a selected box.
export function BoxSecrets() {
	const id = useId();
	const [command, setCommand] = useState("");
	const [asksItself, setAsksItself] = useState(false);
	const [saved, setSaved] = useState<string | null>(null);
	const [loaded, setLoaded] = useState(false);
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");
	useEffect(() => {
		let live = true;
		void window.ateamHost
			.boxSecretsGet()
			.then((value) => {
				if (!live) return;
				setCommand(value?.command ?? "");
				setAsksItself(value?.asksItself ?? false);
				setSaved(value?.command ?? null);
				setLoaded(true);
			})
			.catch((e) => {
				if (live) setMessage(errorText(e));
			});
		return () => {
			live = false;
		};
	}, []);
	const save = async () => {
		setBusy(true);
		setMessage("");
		try {
			const next = await window.ateamHost.boxSecretsSet(
				command.trim() ? { command, asksItself } : null,
			);
			setSaved(next?.command ?? null);
			setMessage(
				next
					? next.asksItself
						? "Saved. Each request runs the command, which asks you."
						: "Saved. Each request asks you for Touch ID first."
					: "Turned off. Boxes can't get secrets from this Mac.",
			);
		} catch (e) {
			setMessage(errorText(e));
		} finally {
			setBusy(false);
		}
	};
	return (
		<section className="box-card dotfiles" aria-label="Secrets for boxes">
			<div className="box-card-title">Secrets for boxes</div>
			<p className="gh-access-muted">
				Optional. A command in a box task gets one secret from this Mac with{" "}
				<code>NAME="$(ateam secret NAME)"</code>. Ateam runs the command below with the name added
				at the end and sends what it prints to that box. Every request asks you first.
			</p>
			<label className="dotfiles-field" htmlFor={`${id}-command`}>
				Command on this Mac
				<Input
					id={`${id}-command`}
					value={command}
					disabled={!loaded || busy}
					placeholder="~/bin/read-secret"
					spellCheck={false}
					onChange={(e) => setCommand(e.target.value)}
				/>
			</label>
			<div className="box-proxy-switches">
				<label className="check-row">
					<input
						type="checkbox"
						checked={asksItself}
						disabled={!loaded || busy}
						onChange={(e) => setAsksItself(e.target.checked)}
					/>
					<span className="check-body">
						<span>The command asks me itself</span>
						<span className="gh-access-muted">
							It shows Touch ID or a password prompt on every run, so Ateam doesn't ask too. Leave
							this off otherwise, or a box gets secrets without you.
						</span>
					</span>
				</label>
			</div>
			<div>
				<Button size="xs" variant="outline" disabled={!loaded || busy} onClick={() => void save()}>
					{busy ? "Saving…" : command.trim() ? "Save" : saved ? "Turn off" : "Save"}
				</Button>
			</div>
			{message ? <output className="gh-access-muted">{message}</output> : null}
		</section>
	);
}
