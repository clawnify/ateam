import {
	type AccountsSnapshotDTO,
	type AgentAccountDTO,
	type Alias,
	accountsForAgent,
	agentDisplayName,
	boxSupports,
	formatUpdatedAge,
	MANAGED_ACCOUNT_AGENTS,
	type ManagedAccountAgentId,
	quotaForAccount,
	SYSTEM_DEFAULT_ACCOUNT_ID,
} from "@ateam/protocol";
import {
	AlertTriangle,
	Check,
	LogIn,
	Pencil,
	Plus,
	RefreshCw,
	Star,
	Trash2,
	X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { HostStatus } from "../../../shared/host";
import { useQuotaPrefs } from "../lib/quota-prefs";
import { useQuotaClock } from "../lib/use-accounts";
import { AgentIcon } from "./AgentIcon";
import { QuotaWindowBar } from "./AgentQuotaPopover";
import { errorText } from "./BoxPage";
import { TerminalView } from "./Terminal";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";

interface LoginSheetState {
	alias: Alias;
	agentId: ManagedAccountAgentId;
	accountLabel: string;
	terminalId: string;
	loginCommand: string;
	exited: boolean;
}

interface AddFormState {
	agentId: ManagedAccountAgentId;
	label: string;
	deviceAuth: boolean;
}

interface RemoveConfirmState {
	/** Machine the confirmation was opened against, so a disconnect never deletes locally. */
	alias: Alias;
	account: AgentAccountDTO;
	/** Non-null after the engine warns about active sessions and offers force removal. */
	forceReason: string | null;
}

/**
 * Per-machine coding-agent account manager and live quota overview inside
 * `Settings -> Agents`. Accounts stay local to the machine that holds their
 * credentials and are never synced across boxes.
 */
export function AgentAccountsSettings() {
	const [connected, setConnected] = useState<HostStatus[]>([]);
	const [machine, setMachine] = useState<Alias>(null);
	const [snapshot, setSnapshot] = useState<AccountsSnapshotDTO | null>(null);
	const [loading, setLoading] = useState(true);
	const [refreshing, setRefreshing] = useState(false);
	const [busyId, setBusyId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const [addForm, setAddForm] = useState<AddFormState | null>(null);
	const [adding, setAdding] = useState(false);
	const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
	const [removeConfirm, setRemoveConfirm] = useState<RemoveConfirmState | null>(null);
	const [loginSheet, setLoginSheet] = useState<LoginSheetState | null>(null);

	const [prefs] = useQuotaPrefs();
	const now = useQuotaClock(30_000, true);
	const seqRef = useRef(0);
	const refreshSeqRef = useRef(0);
	const machineRef = useRef<Alias>(machine);
	machineRef.current = machine;

	// Clear machine-scoped dialogs, forms, stale snapshots, and transient errors on machine change.
	useEffect(() => {
		++refreshSeqRef.current;
		setSnapshot(null);
		setAddForm(null);
		setRenaming(null);
		setRemoveConfirm(null);
		setError(null);
		setRefreshing(false);
		setBusyId(null);
	}, [machine]);

	// Track connected machines (local Mac + held boxes).
	useEffect(() => {
		let live = true;
		void window.ateamHost.connected().then((list) => {
			if (live) setConnected(list);
		});
		const off = window.ateamHost.onConnectionsChanged((list) => {
			if (!live) return;
			setConnected(list);
		});
		return () => {
			live = false;
			off();
		};
	}, []);

	// If a remote box disconnects while selected, fall back to This Mac.
	useEffect(() => {
		if (machine !== null && connected.length > 0 && !connected.some((c) => c.alias === machine)) {
			setMachine(null);
		}
	}, [machine, connected]);

	const selectedHost = useMemo(
		() => connected.find((c) => c.alias === machine) ?? null,
		[connected, machine],
	);
	const supported =
		machine === null ||
		(selectedHost ? boxSupports("agentAccounts", selectedHost.info.protocolVersion) : true);

	const load = useCallback(async () => {
		if (!supported) {
			++refreshSeqRef.current;
			setSnapshot(null);
			setLoading(false);
			setRefreshing(false);
			setError(null);
			return;
		}
		const seq = ++seqRef.current;
		setLoading(true);
		try {
			const snap = await window.ateamHost.accountsList(machine);
			if (seq === seqRef.current) {
				setSnapshot(snap);
				setError(null);
			}
		} catch (e) {
			if (seq === seqRef.current) {
				setSnapshot(null);
				setError(errorText(e));
			}
		} finally {
			if (seq === seqRef.current) setLoading(false);
		}
	}, [machine, supported]);

	useEffect(() => {
		void load();
		const off = window.ateamHost.onAccountsChanged(({ alias, snapshot: next }) => {
			if (alias === machine) {
				setSnapshot(next);
				setError(null);
			}
		});
		return () => {
			++seqRef.current;
			off();
		};
	}, [load, machine]);

	// Watch exit of the login terminal so we can immediately refresh account auth & quotas.
	useEffect(() => {
		if (!loginSheet) return;
		const target = loginSheet.alias;
		const tid = loginSheet.terminalId;
		return window.ateam.pty.onExit((ev) => {
			if (ev.terminalId !== tid) return;
			setLoginSheet((cur) => (cur && cur.terminalId === tid ? { ...cur, exited: true } : cur));
			const sameMachine = machineRef.current === target;
			const seq = sameMachine ? ++seqRef.current : -1;
			void window.ateamHost.accountsRefreshQuota(target).then(
				(snap) => {
					if (sameMachine && machineRef.current === target && seq === seqRef.current) {
						setSnapshot(snap);
						setLoading(false);
					}
				},
				() => {
					if (sameMachine && machineRef.current === target && seq === seqRef.current) {
						setLoading(false);
					}
				},
			);
		});
	}, [loginSheet]);

	const closeLoginSheet = async () => {
		const sheet = loginSheet;
		setLoginSheet(null);
		if (!sheet) return;
		if (!sheet.exited) {
			try {
				void Promise.resolve(window.ateam.pty.kill(sheet.terminalId)).catch(() => {});
			} catch {
				// Best-effort cleanup of login PTY.
			}
		}
		const target = sheet.alias;
		const sameMachine = machineRef.current === target;
		const seq = sameMachine ? ++seqRef.current : -1;
		const rseq = sameMachine ? ++refreshSeqRef.current : -1;
		if (sameMachine) setRefreshing(true);
		try {
			const snap = await window.ateamHost.accountsRefreshQuota(target);
			if (sameMachine && machineRef.current === target && seq === seqRef.current) {
				setSnapshot(snap);
			}
		} catch (e) {
			if (sameMachine && machineRef.current === target && seq === seqRef.current) {
				setError(errorText(e));
			}
		} finally {
			if (sameMachine && machineRef.current === target) {
				if (rseq === refreshSeqRef.current) setRefreshing(false);
				if (seq === seqRef.current) setLoading(false);
			}
		}
	};

	const refreshAll = async () => {
		if (!supported || refreshing) return;
		const target = machine;
		const seq = ++seqRef.current;
		const rseq = ++refreshSeqRef.current;
		setRefreshing(true);
		setError(null);
		try {
			const snap = await window.ateamHost.accountsRefreshQuota(target);
			if (machineRef.current === target && seq === seqRef.current) setSnapshot(snap);
		} catch (e) {
			if (machineRef.current === target && seq === seqRef.current) setError(errorText(e));
		} finally {
			if (machineRef.current === target) {
				if (rseq === refreshSeqRef.current) setRefreshing(false);
				if (seq === seqRef.current) setLoading(false);
			}
		}
	};

	const submitAdd = async () => {
		if (!addForm || adding) return;
		const label = addForm.label.trim();
		if (!label) return;
		const target = machine;
		const form = addForm;
		setAdding(true);
		setError(null);
		try {
			const res = await window.ateamHost.accountsAdd(target, {
				agentId: form.agentId,
				label,
				...(form.agentId === "codex" && form.deviceAuth ? { deviceAuth: true } : {}),
			});
			if (machineRef.current === target) setAddForm(null);
			setLoginSheet({
				alias: target,
				agentId: form.agentId,
				accountLabel: res.account.label,
				terminalId: res.terminalId,
				loginCommand: res.loginCommand,
				exited: false,
			});
			if (machineRef.current === target) void load();
		} catch (e) {
			if (machineRef.current === target) setError(errorText(e));
		} finally {
			setAdding(false);
		}
	};

	const handleRelogin = async (acct: AgentAccountDTO) => {
		const target = machine;
		setBusyId(acct.id);
		setError(null);
		try {
			const res = await window.ateamHost.accountsRelogin(target, {
				accountId: acct.id,
				...(acct.agentId === "codex" && target !== null ? { deviceAuth: true } : {}),
			});
			setLoginSheet({
				alias: target,
				agentId: acct.agentId,
				accountLabel: res.account.label,
				terminalId: res.terminalId,
				loginCommand: res.loginCommand,
				exited: false,
			});
		} catch (e) {
			if (machineRef.current === target) setError(errorText(e));
		} finally {
			if (machineRef.current === target) setBusyId(null);
		}
	};

	const handleSetDefault = async (acct: AgentAccountDTO) => {
		const target = machine;
		const seq = ++seqRef.current;
		setBusyId(acct.id);
		setError(null);
		try {
			const snap = await window.ateamHost.accountsSetDefault(target, {
				agentId: acct.agentId,
				accountId: acct.id,
			});
			if (machineRef.current === target && seq === seqRef.current) setSnapshot(snap);
		} catch (e) {
			if (machineRef.current === target && seq === seqRef.current) setError(errorText(e));
		} finally {
			if (machineRef.current === target) {
				setBusyId(null);
				if (seq === seqRef.current) setLoading(false);
			}
		}
	};

	const handleSaveRename = async () => {
		if (!renaming) return;
		const next = renaming.value.trim();
		if (!next) return;
		const target = machine;
		const id = renaming.id;
		setBusyId(id);
		setError(null);
		try {
			await window.ateamHost.accountsRename(target, { accountId: id, label: next });
			if (machineRef.current === target) {
				setRenaming(null);
				await load();
			}
		} catch (e) {
			if (machineRef.current === target) setError(errorText(e));
		} finally {
			if (machineRef.current === target) setBusyId(null);
		}
	};

	const executeRemove = async (target: Alias, acct: AgentAccountDTO, force: boolean) => {
		setBusyId(acct.id);
		setError(null);
		try {
			await window.ateamHost.accountsRemove(target, { accountId: acct.id, force });
			if (machineRef.current === target) {
				setRemoveConfirm(null);
				await load();
			}
		} catch (e) {
			const msg = errorText(e);
			if (machineRef.current !== target) return;
			if (!force && /active session|running|force/i.test(msg)) {
				setRemoveConfirm({ alias: target, account: acct, forceReason: msg });
			} else {
				setRemoveConfirm(null);
				setError(msg);
			}
		} finally {
			if (machineRef.current === target) setBusyId(null);
		}
	};

	const remoteBoxes = useMemo(
		() => connected.filter((c): c is HostStatus & { alias: string } => c.alias !== null),
		[connected],
	);

	const agyQuota = quotaForAccount(snapshot, "antigravity", SYSTEM_DEFAULT_ACCOUNT_ID);
	const agyGroups = new Set((agyQuota?.windows ?? []).map((w) => w.group).filter(Boolean));
	const agyAvailable =
		Boolean(selectedHost?.info.agents.includes("antigravity")) || Boolean(agyQuota);

	return (
		<div className="acct-settings" data-setting="agents.accounts">
			<div className="acct-settings-head">
				<div>
					<h4 className="acct-settings-title">Accounts and live quotas</h4>
					<p className="settings-section-intro">
						Sign into multiple Claude Code or Codex accounts per machine and track live quota
						windows. Credentials stay on each machine and are never synced across boxes.
					</p>
				</div>
				<div className="acct-settings-head-controls">
					{remoteBoxes.length > 0 && (
						<select
							aria-label="Accounts machine"
							className="settings-select"
							value={machine ?? ""}
							onChange={(e) => setMachine(e.target.value || null)}
						>
							<option value="">This Mac</option>
							{remoteBoxes.map((b) => (
								<option key={b.alias} value={b.alias}>
									{b.alias}
								</option>
							))}
						</select>
					)}
					{supported && (
						<button
							type="button"
							className="acct-btn"
							disabled={refreshing}
							onClick={() => void refreshAll()}
						>
							<RefreshCw size={13} strokeWidth={1.85} className={refreshing ? "spin" : undefined} />
							<span>{refreshing ? "Refreshing…" : "Refresh quotas"}</span>
						</button>
					)}
				</div>
			</div>

			{error && (
				<div className="settings-warning">
					<AlertTriangle size={14} strokeWidth={1.75} />
					<span>{error}</span>
				</div>
			)}

			{!supported ? (
				<div className="settings-group">
					<div className="settings-row">
						<div className="settings-row-text">
							<div className="settings-row-title">Box update needed</div>
							<div className="settings-row-desc">
								Update Ateam on {machine} to manage coding-agent accounts and live quota bars.
							</div>
						</div>
					</div>
				</div>
			) : loading && !snapshot ? (
				<div className="acct-empty">Loading accounts…</div>
			) : (
				<div className="acct-agent-list">
					{MANAGED_ACCOUNT_AGENTS.map((agentId) => {
						const accounts = accountsForAgent(snapshot, agentId);
						return (
							<div key={agentId} className="acct-agent-card">
								<div className="acct-agent-bar">
									<div className="acct-agent-heading">
										<AgentIcon agentId={agentId} size={16} />
										<span className="acct-agent-title">{agentDisplayName(agentId)}</span>
										<span className="acct-agent-count">
											{accounts.length} {accounts.length === 1 ? "account" : "accounts"}
										</span>
									</div>
									<button
										type="button"
										className="acct-btn"
										onClick={() =>
											setAddForm({
												agentId,
												label: "",
												deviceAuth: agentId === "codex" && machine !== null,
											})
										}
									>
										<Plus size={13} strokeWidth={2} />
										<span>Add account</span>
									</button>
								</div>

								{addForm?.agentId === agentId && (
									<form
										className="acct-add-form"
										onSubmit={(e) => {
											e.preventDefault();
											void submitAdd();
										}}
									>
										<input
											type="text"
											className="acct-input"
											placeholder="Account label (e.g. Work, Personal, Client)"
											value={addForm.label}
											maxLength={40}
											// biome-ignore lint/a11y/noAutofocus: newly opened inline add form
											autoFocus
											onChange={(e) => setAddForm({ ...addForm, label: e.target.value })}
										/>
										{agentId === "codex" && (
											<label className="acct-check">
												<input
													type="checkbox"
													checked={addForm.deviceAuth}
													onChange={(e) => setAddForm({ ...addForm, deviceAuth: e.target.checked })}
												/>
												<span>Use device-code login (headless / remote box)</span>
											</label>
										)}
										<div className="acct-add-actions">
											<button
												type="button"
												className="acct-btn ghost"
												disabled={adding}
												onClick={() => setAddForm(null)}
											>
												Cancel
											</button>
											<button
												type="submit"
												className="acct-btn primary"
												disabled={adding || !addForm.label.trim()}
											>
												{adding ? "Starting sign-in…" : "Create and sign in"}
											</button>
										</div>
									</form>
								)}

								<div className="acct-rows">
									{accounts.map((acct) => {
										const quota = quotaForAccount(snapshot, agentId, acct.id);
										const isBusy = busyId === acct.id;
										const isRenaming = renaming?.id === acct.id;
										const groups = new Set(
											(quota?.windows ?? []).map((w) => w.group).filter(Boolean),
										);
										return (
											<div key={acct.id} className="acct-row">
												<div className="acct-row-top">
													<div className="acct-row-id">
														{isRenaming ? (
															<form
																className="acct-rename-form"
																onSubmit={(e) => {
																	e.preventDefault();
																	void handleSaveRename();
																}}
															>
																<input
																	type="text"
																	className="acct-input compact"
																	value={renaming.value}
																	maxLength={40}
																	// biome-ignore lint/a11y/noAutofocus: focused inline rename field
																	autoFocus
																	onChange={(e) =>
																		setRenaming({ id: acct.id, value: e.target.value })
																	}
																/>
																<button
																	type="submit"
																	className="iconbtn"
																	aria-label="Save name"
																	disabled={isBusy || !renaming.value.trim()}
																>
																	<Check size={13} />
																</button>
																<button
																	type="button"
																	className="iconbtn"
																	aria-label="Cancel rename"
																	onClick={() => setRenaming(null)}
																>
																	<X size={13} />
																</button>
															</form>
														) : (
															<div className="acct-name-line">
																<span className="acct-label">{acct.label}</span>
																{acct.isDefault && (
																	<span className="acct-badge default">Default</span>
																)}
																{acct.plan && <span className="acct-badge">{acct.plan}</span>}
																{acct.authChecked && (
																	<span className={`acct-badge ${acct.loggedIn ? "ok" : "warn"}`}>
																		{acct.loggedIn ? "Signed in" : "Sign in needed"}
																	</span>
																)}
															</div>
														)}
														<div className="acct-subline">
															{[
																acct.email,
																acct.orgName,
																acct.isSystemDefault ? "System CLI profile" : null,
																quota ? `Updated ${formatUpdatedAge(quota.updatedAt, now)}` : null,
															]
																.filter(Boolean)
																.join(" · ")}
														</div>
													</div>

													<div className="acct-row-actions">
														{!acct.isDefault && (
															<button
																type="button"
																className="acct-btn ghost"
																disabled={isBusy}
																title="Make default account for new sessions"
																onClick={() => void handleSetDefault(acct)}
															>
																<Star size={12} strokeWidth={1.85} />
																<span>Default</span>
															</button>
														)}
														<button
															type="button"
															className="acct-btn ghost"
															disabled={isBusy}
															title="Sign in or refresh CLI session"
															onClick={() => void handleRelogin(acct)}
														>
															<LogIn size={12} strokeWidth={1.85} />
															<span>
																{acct.authChecked && !acct.loggedIn ? "Sign in" : "Re-login"}
															</span>
														</button>
														{!acct.isSystemDefault && (
															<>
																<button
																	type="button"
																	className="iconbtn"
																	disabled={isBusy}
																	title="Rename account"
																	aria-label={`Rename ${acct.label}`}
																	onClick={() => setRenaming({ id: acct.id, value: acct.label })}
																>
																	<Pencil size={13} strokeWidth={1.75} />
																</button>
																<button
																	type="button"
																	className="iconbtn acct-danger-btn"
																	disabled={isBusy}
																	title="Remove account"
																	aria-label={`Remove ${acct.label}`}
																	onClick={() =>
																		setRemoveConfirm({
																			alias: machine,
																			account: acct,
																			forceReason: null,
																		})
																	}
																>
																	<Trash2 size={13} strokeWidth={1.75} />
																</button>
															</>
														)}
													</div>
												</div>

												{quota && quota.windows.length > 0 ? (
													<div className="acct-quotas">
														{quota.windows.map((w) => (
															<QuotaWindowBar
																key={w.id}
																window={w}
																percentMode={prefs.percentMode}
																showGroup={groups.size > 1}
																now={now}
															/>
														))}
													</div>
												) : quota?.error ? (
													<div className="quota-agent-note warn">{quota.error}</div>
												) : agentId === "claude" ? (
													<div className="quota-agent-note">
														Live usage arrives automatically from Claude Code turns via the
														statusLine hook.
													</div>
												) : null}
											</div>
										);
									})}
								</div>
							</div>
						);
					})}

					{agyAvailable && (
						<div className="acct-agent-card">
							<div className="acct-agent-bar">
								<div className="acct-agent-heading">
									<AgentIcon agentId="antigravity" size={16} />
									<span className="acct-agent-title">Antigravity</span>
									<span className="acct-badge">Read-only</span>
								</div>
								<span className="acct-subline">
									{agyQuota
										? `Updated ${formatUpdatedAge(agyQuota.updatedAt, now)}`
										: "Managed via agy auth"}
								</span>
							</div>
							<div className="acct-rows">
								<div className="acct-row">
									{agyQuota && agyQuota.windows.length > 0 ? (
										<div className="acct-quotas">
											{agyQuota.windows.map((w) => (
												<QuotaWindowBar
													key={w.id}
													window={w}
													percentMode={prefs.percentMode}
													showGroup={agyGroups.size > 1}
													now={now}
												/>
											))}
										</div>
									) : agyQuota?.error ? (
										<div className="quota-agent-note warn">{agyQuota.error}</div>
									) : (
										<div className="quota-agent-note">
											No Antigravity usage reading yet. Click Refresh quotas to query `agy usage`.
										</div>
									)}
								</div>
							</div>
						</div>
					)}
				</div>
			)}

			{removeConfirm && (
				<Dialog
					open
					onOpenChange={(open) => {
						if (!open) setRemoveConfirm(null);
					}}
				>
					<DialogContent className="sm:max-w-[440px]">
						<DialogTitle>Remove “{removeConfirm.account.label}”?</DialogTitle>
						<DialogDescription>
							{removeConfirm.forceReason
								? `${removeConfirm.forceReason} Remove this profile directory anyway?`
								: `This deletes the isolated ${agentDisplayName(removeConfirm.account.agentId)} credential folder for "${removeConfirm.account.label}" on ${removeConfirm.alias ?? "this Mac"}. Your system default CLI login is not touched.`}
						</DialogDescription>
						<div className="flex justify-end gap-2 pt-2">
							<Button
								variant="ghost"
								size="sm"
								disabled={busyId === removeConfirm.account.id}
								onClick={() => setRemoveConfirm(null)}
							>
								Cancel
							</Button>
							<Button
								variant="destructive"
								size="sm"
								disabled={busyId === removeConfirm.account.id}
								onClick={() =>
									void executeRemove(
										removeConfirm.alias,
										removeConfirm.account,
										Boolean(removeConfirm.forceReason),
									)
								}
							>
								{removeConfirm.forceReason ? "Remove anyway" : "Remove account"}
							</Button>
						</div>
					</DialogContent>
				</Dialog>
			)}

			{loginSheet && (
				<Dialog
					open
					onOpenChange={(open) => {
						if (!open) void closeLoginSheet();
					}}
				>
					<DialogContent className="acct-login-dialog sm:max-w-[680px]">
						<DialogTitle className="flex items-center gap-2 text-sm font-medium">
							<AgentIcon agentId={loginSheet.agentId} size={15} />
							<span>
								Sign in to {agentDisplayName(loginSheet.agentId)} · {loginSheet.accountLabel}
							</span>
						</DialogTitle>
						<DialogDescription className="text-xs">
							{loginSheet.exited
								? "Sign-in finished. Click Done to refresh account status and live quotas."
								: `Complete the sign-in flow below (${loginSheet.loginCommand}), then click Done.`}
						</DialogDescription>
						<div className="acct-login-term">
							<TerminalView terminalId={loginSheet.terminalId} autoFocus />
						</div>
						<div className="flex justify-end gap-2">
							<Button size="sm" onClick={() => void closeLoginSheet()}>
								Done
							</Button>
						</div>
					</DialogContent>
				</Dialog>
			)}
		</div>
	);
}
