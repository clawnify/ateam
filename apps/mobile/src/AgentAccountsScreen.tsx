import {
	type AccountsSnapshotDTO,
	type AgentAccountDTO,
	type AteamApi,
	accountsForAgent,
	agentDisplayName,
	formatUpdatedAge,
	MANAGED_ACCOUNT_AGENTS,
	type ManagedAccountAgentId,
	quotaForAccount,
	SYSTEM_DEFAULT_ACCOUNT_ID,
} from "@ateam/protocol";
import Feather from "@expo/vector-icons/Feather";
import { useCallback, useEffect, useState } from "react";
import {
	ActivityIndicator,
	Alert,
	Pressable,
	ScrollView,
	StyleSheet,
	Switch,
	Text,
	TextInput,
	View,
} from "react-native";
import { AgentIcon } from "./AgentIcon";
import { NativeTerminal } from "./NativeTerminalScreen";
import { MobileQuotaWindowBar } from "./QuotaWidgets";
import { StripBar } from "./TerminalStrip";
import { C, CONTENT_MAX } from "./theme";

interface LoginTerminalState {
	terminalId: string;
	title: string;
}

/**
 * Per-box coding-agent accounts and live quota manager for Ateam Go
 * (Settings -> Box -> Agents & quotas, or from the Agent Quota sheet).
 */
export function AgentAccountsScreen({
	api,
	boxLabel,
	supported,
	onClose,
	onUpdateBox,
	updating,
}: {
	api: AteamApi;
	boxLabel: string;
	supported: boolean;
	onClose: () => void;
	onUpdateBox: () => void;
	updating: boolean;
}) {
	const [snapshot, setSnapshot] = useState<AccountsSnapshotDTO | null>(null);
	const [loading, setLoading] = useState(true);
	const [refreshing, setRefreshing] = useState(false);
	const [busyId, setBusyId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [addFor, setAddFor] = useState<{
		agentId: ManagedAccountAgentId;
		label: string;
		deviceAuth: boolean;
	} | null>(null);
	const [adding, setAdding] = useState(false);
	const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
	const [loginTerm, setLoginTerm] = useState<LoginTerminalState | null>(null);
	const [now, setNow] = useState(Date.now);

	const load = useCallback(async () => {
		if (!supported || !api.accounts) {
			setLoading(false);
			return;
		}
		setLoading(true);
		try {
			const snap = await api.accounts.list();
			setSnapshot(snap);
			setError(null);
			setNow(Date.now());
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setLoading(false);
		}
	}, [api, supported]);

	useEffect(() => {
		void load();
		if (!supported || !api.accounts) return;
		return api.accounts.onUpdated((next) => {
			setSnapshot(next);
			setNow(Date.now());
			setError(null);
		});
	}, [api, supported, load]);

	const refresh = async () => {
		if (!api.accounts || refreshing) return;
		setRefreshing(true);
		setError(null);
		try {
			const snap = await api.accounts.refreshQuota();
			setSnapshot(snap);
			setNow(Date.now());
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setRefreshing(false);
		}
	};

	const closeLogin = useCallback(() => {
		const active = loginTerm;
		setLoginTerm(null);
		if (!active) return;
		try {
			void Promise.resolve(api.pty.kill(active.terminalId)).catch(() => {});
		} catch {
			// Best-effort cleanup of login PTY.
		}
		if (api.accounts) {
			setRefreshing(true);
			void api.accounts
				.refreshQuota()
				.then((snap) => {
					setSnapshot(snap);
					setNow(Date.now());
				})
				.catch((e) => setError(e instanceof Error ? e.message : String(e)))
				.finally(() => setRefreshing(false));
		}
	}, [api, loginTerm]);

	const openLoginTerminal = useCallback(async () => {
		return loginTerm?.terminalId ?? null;
	}, [loginTerm]);

	const submitAdd = async () => {
		if (!addFor || !api.accounts || adding) return;
		const label = addFor.label.trim();
		if (!label) return;
		setAdding(true);
		setError(null);
		try {
			const res = await api.accounts.add({
				agentId: addFor.agentId,
				label,
				...(addFor.agentId === "codex" && addFor.deviceAuth ? { deviceAuth: true } : {}),
			});
			setAddFor(null);
			setLoginTerm({
				terminalId: res.terminalId,
				title: `Sign in · ${agentDisplayName(addFor.agentId)} (${res.account.label})`,
			});
			void load();
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setAdding(false);
		}
	};

	const relogin = async (acct: AgentAccountDTO) => {
		if (!api.accounts) return;
		setBusyId(acct.id);
		setError(null);
		try {
			const res = await api.accounts.relogin({
				accountId: acct.id,
				...(acct.agentId === "codex" ? { deviceAuth: true } : {}),
			});
			setLoginTerm({
				terminalId: res.terminalId,
				title: `Sign in · ${agentDisplayName(acct.agentId)} (${res.account.label})`,
			});
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusyId(null);
		}
	};

	const setDefault = async (acct: AgentAccountDTO) => {
		if (!api.accounts) return;
		setBusyId(acct.id);
		setError(null);
		try {
			const snap = await api.accounts.setDefault({
				agentId: acct.agentId,
				accountId: acct.id,
			});
			setSnapshot(snap);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusyId(null);
		}
	};

	const saveRename = async () => {
		if (!renaming || !api.accounts) return;
		const label = renaming.value.trim();
		if (!label) return;
		setBusyId(renaming.id);
		setError(null);
		try {
			await api.accounts.rename({ accountId: renaming.id, label });
			setRenaming(null);
			await load();
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusyId(null);
		}
	};

	const executeRemove = async (acct: AgentAccountDTO, force: boolean) => {
		if (!api.accounts) return;
		setBusyId(acct.id);
		setError(null);
		try {
			await api.accounts.remove({ accountId: acct.id, force });
			await load();
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			if (!force && /active session|running|force/i.test(msg)) {
				Alert.alert(`Remove "${acct.label}" anyway?`, `${msg} Remove this profile folder anyway?`, [
					{ text: "Cancel", style: "cancel" },
					{
						text: "Remove anyway",
						style: "destructive",
						onPress: () => void executeRemove(acct, true),
					},
				]);
			} else {
				setError(msg);
			}
		} finally {
			setBusyId(null);
		}
	};

	const confirmRemove = (acct: AgentAccountDTO) => {
		Alert.alert(
			`Remove "${acct.label}"?`,
			`Deletes the isolated ${agentDisplayName(acct.agentId)} credential folder on ${boxLabel}. The default CLI login is untouched.`,
			[
				{ text: "Cancel", style: "cancel" },
				{
					text: "Remove",
					style: "destructive",
					onPress: () => void executeRemove(acct, false),
				},
			],
		);
	};

	if (loginTerm) {
		return (
			<NativeTerminal
				api={api}
				open={openLoginTerminal}
				strip={
					<StripBar
						lead={<Feather name="terminal" size={12} color={C.ink} />}
						title={loginTerm.title}
						expanded
						onToggle={closeLogin}
					/>
				}
				onClose={closeLogin}
				autoFocus
			/>
		);
	}

	const agyQuota = quotaForAccount(snapshot, "antigravity", SYSTEM_DEFAULT_ACCOUNT_ID);
	const agyGroups = new Set((agyQuota?.windows ?? []).map((w) => w.group).filter(Boolean));

	return (
		<View style={styles.root}>
			<View style={styles.header}>
				<Pressable
					style={styles.back}
					onPress={onClose}
					accessibilityRole="button"
					accessibilityLabel="Back"
				>
					<Feather name="chevron-left" size={20} color={C.ink} />
					<Text style={styles.backText}>Back</Text>
				</Pressable>
				<Text style={styles.title} numberOfLines={1}>
					Agents & quotas
				</Text>
				{supported ? (
					<Pressable
						style={styles.refreshBtn}
						onPress={() => void refresh()}
						disabled={refreshing}
						accessibilityRole="button"
						accessibilityLabel="Refresh quotas"
					>
						{refreshing ? (
							<ActivityIndicator size="small" color={C.ink} />
						) : (
							<Feather name="refresh-cw" size={17} color={C.ink} />
						)}
					</Pressable>
				) : (
					<View style={styles.refreshBtn} />
				)}
			</View>

			<ScrollView contentContainerStyle={styles.content}>
				<View style={styles.column}>
					<Text style={styles.intro}>
						Manage Claude Code and Codex accounts on {boxLabel}. Credentials stay on this box.
					</Text>

					{error ? <Text style={styles.error}>{error}</Text> : null}

					{!supported ? (
						<View style={styles.card}>
							<Text style={styles.cardTitle}>Update {boxLabel}</Text>
							<Text style={styles.note}>
								This box runs an older Ateam engine without multi-account profiles or live quota
								bars. Update the box to use this screen.
							</Text>
							<Pressable
								style={[styles.primaryBtn, updating && styles.disabled]}
								disabled={updating}
								onPress={onUpdateBox}
							>
								<Text style={styles.primaryBtnText}>{updating ? "Updating…" : "Update box"}</Text>
							</Pressable>
						</View>
					) : loading && !snapshot ? (
						<View style={styles.center}>
							<ActivityIndicator color={C.ink} />
							<Text style={styles.note}>Loading accounts…</Text>
						</View>
					) : (
						<>
							{MANAGED_ACCOUNT_AGENTS.map((agentId) => {
								const accounts = accountsForAgent(snapshot, agentId);
								const addingHere = addFor?.agentId === agentId;
								return (
									<View key={agentId} style={styles.card}>
										<View style={styles.cardHead}>
											<View style={styles.cardTitleRow}>
												<AgentIcon agentId={agentId} size={16} />
												<Text style={styles.cardTitle}>{agentDisplayName(agentId)}</Text>
											</View>
											<Pressable
												style={styles.smallBtn}
												onPress={() =>
													setAddFor(
														addingHere
															? null
															: {
																	agentId,
																	label: "",
																	deviceAuth: agentId === "codex",
																},
													)
												}
											>
												<Feather name="plus" size={14} color={C.ink} />
												<Text style={styles.smallBtnText}>Add</Text>
											</Pressable>
										</View>

										{addingHere && addFor && (
											<View style={styles.addBox}>
												<TextInput
													style={styles.input}
													placeholder="Account label (e.g. Work, Personal)"
													placeholderTextColor={C.faint}
													value={addFor.label}
													onChangeText={(label) => setAddFor({ ...addFor, label })}
													maxLength={40}
													autoFocus
												/>
												{agentId === "codex" && (
													<View style={styles.switchRow}>
														<Text style={styles.switchLabel}>Device-code sign-in</Text>
														<Switch
															value={addFor.deviceAuth}
															onValueChange={(deviceAuth) => setAddFor({ ...addFor, deviceAuth })}
														/>
													</View>
												)}
												<View style={styles.addActions}>
													<Pressable
														style={styles.ghostBtn}
														disabled={adding}
														onPress={() => setAddFor(null)}
													>
														<Text style={styles.ghostBtnText}>Cancel</Text>
													</Pressable>
													<Pressable
														style={[
															styles.primaryBtn,
															(adding || !addFor.label.trim()) && styles.disabled,
														]}
														disabled={adding || !addFor.label.trim()}
														onPress={() => void submitAdd()}
													>
														<Text style={styles.primaryBtnText}>
															{adding ? "Starting…" : "Create & sign in"}
														</Text>
													</Pressable>
												</View>
											</View>
										)}

										{accounts.map((acct, idx) => {
											const quota = quotaForAccount(snapshot, agentId, acct.id);
											const isBusy = busyId === acct.id;
											const isRenaming = renaming?.id === acct.id;
											const groups = new Set(
												(quota?.windows ?? []).map((w) => w.group).filter(Boolean),
											);
											return (
												<View key={acct.id} style={[styles.acctRow, idx > 0 && styles.divider]}>
													{isRenaming ? (
														<View style={styles.renameRow}>
															<TextInput
																style={[styles.input, { flex: 1 }]}
																value={renaming.value}
																onChangeText={(value) => setRenaming({ id: acct.id, value })}
																maxLength={40}
																autoFocus
															/>
															<Pressable
																style={styles.smallBtn}
																disabled={isBusy || !renaming.value.trim()}
																onPress={() => void saveRename()}
															>
																<Text style={styles.smallBtnText}>Save</Text>
															</Pressable>
															<Pressable style={styles.ghostBtn} onPress={() => setRenaming(null)}>
																<Text style={styles.ghostBtnText}>Cancel</Text>
															</Pressable>
														</View>
													) : (
														<View style={styles.acctHead}>
															<Text style={styles.acctName}>{acct.label}</Text>
															{acct.isDefault && (
																<View style={[styles.badge, styles.badgeBlue]}>
																	<Text style={[styles.badgeText, { color: C.blue }]}>Default</Text>
																</View>
															)}
															{acct.plan && (
																<View style={styles.badge}>
																	<Text style={styles.badgeText}>{acct.plan}</Text>
																</View>
															)}
															{acct.authChecked && (
																<View
																	style={[
																		styles.badge,
																		acct.loggedIn ? styles.badgeGreen : styles.badgeAmber,
																	]}
																>
																	<Text
																		style={[
																			styles.badgeText,
																			{ color: acct.loggedIn ? C.green : C.amber },
																		]}
																	>
																		{acct.loggedIn ? "Signed in" : "Sign in needed"}
																	</Text>
																</View>
															)}
														</View>
													)}

													<Text style={styles.note}>
														{[
															acct.email,
															acct.orgName,
															acct.isSystemDefault ? "System CLI profile" : null,
															quota ? `Updated ${formatUpdatedAge(quota.updatedAt, now)}` : null,
														]
															.filter(Boolean)
															.join(" · ")}
													</Text>

													{quota && quota.windows.length > 0 ? (
														<View style={styles.quotaList}>
															{quota.windows.map((w) => (
																<MobileQuotaWindowBar
																	key={w.id}
																	window={w}
																	showGroup={groups.size > 1}
																	now={now}
																/>
															))}
														</View>
													) : quota?.error ? (
														<Text style={styles.warnText}>{quota.error}</Text>
													) : null}

													<View style={styles.actionRow}>
														{!acct.isDefault && (
															<Pressable
																style={[styles.smallBtn, isBusy && styles.disabled]}
																disabled={isBusy}
																onPress={() => void setDefault(acct)}
															>
																<Text style={styles.smallBtnText}>Make default</Text>
															</Pressable>
														)}
														<Pressable
															style={[styles.smallBtn, isBusy && styles.disabled]}
															disabled={isBusy}
															onPress={() => void relogin(acct)}
														>
															<Text style={styles.smallBtnText}>
																{acct.authChecked && !acct.loggedIn ? "Sign in" : "Re-login"}
															</Text>
														</Pressable>
														{!acct.isSystemDefault && (
															<>
																<Pressable
																	style={[styles.smallBtn, isBusy && styles.disabled]}
																	disabled={isBusy}
																	onPress={() => setRenaming({ id: acct.id, value: acct.label })}
																>
																	<Text style={styles.smallBtnText}>Rename</Text>
																</Pressable>
																<Pressable
																	style={[styles.smallBtn, isBusy && styles.disabled]}
																	disabled={isBusy}
																	onPress={() => confirmRemove(acct)}
																>
																	<Text style={[styles.smallBtnText, { color: C.red }]}>
																		Remove
																	</Text>
																</Pressable>
															</>
														)}
													</View>
												</View>
											);
										})}
									</View>
								);
							})}

							{agyQuota && (
								<View style={styles.card}>
									<View style={styles.cardHead}>
										<View style={styles.cardTitleRow}>
											<AgentIcon agentId="antigravity" size={16} />
											<Text style={styles.cardTitle}>Antigravity</Text>
											<View style={styles.badge}>
												<Text style={styles.badgeText}>Read-only</Text>
											</View>
										</View>
										<Text style={styles.note}>
											Updated {formatUpdatedAge(agyQuota.updatedAt, now)}
										</Text>
									</View>
									<View style={styles.acctRow}>
										{agyQuota.windows.length > 0 ? (
											<View style={styles.quotaList}>
												{agyQuota.windows.map((w) => (
													<MobileQuotaWindowBar
														key={w.id}
														window={w}
														showGroup={agyGroups.size > 1}
														now={now}
													/>
												))}
											</View>
										) : agyQuota.error ? (
											<Text style={styles.warnText}>{agyQuota.error}</Text>
										) : (
											<Text style={styles.note}>No active Antigravity quota windows reported.</Text>
										)}
									</View>
								</View>
							)}
						</>
					)}
				</View>
			</ScrollView>
		</View>
	);
}

const styles = StyleSheet.create({
	root: { flex: 1, backgroundColor: C.bg, paddingTop: 60 },
	header: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
		paddingHorizontal: 16,
		paddingBottom: 12,
		borderBottomWidth: 1,
		borderBottomColor: C.line,
	},
	back: { flexDirection: "row", alignItems: "center", minHeight: 44, minWidth: 64 },
	backText: { color: C.ink, fontSize: 15 },
	title: { color: C.ink, fontSize: 17, fontWeight: "700", flex: 1, textAlign: "center" },
	refreshBtn: {
		minWidth: 64,
		minHeight: 44,
		alignItems: "flex-end",
		justifyContent: "center",
	},
	content: { padding: 18, paddingBottom: 44 },
	column: { width: "100%", maxWidth: CONTENT_MAX, alignSelf: "center", gap: 14 },
	intro: { color: C.muted, fontSize: 13, lineHeight: 19 },
	error: { color: C.red, fontSize: 13, lineHeight: 18 },
	warnText: { color: C.amber, fontSize: 12, lineHeight: 17 },
	note: { color: C.muted, fontSize: 12, lineHeight: 17 },
	center: { alignItems: "center", gap: 10, paddingVertical: 32 },
	card: {
		backgroundColor: C.surface,
		borderWidth: 1,
		borderColor: C.line,
		borderRadius: 12,
		overflow: "hidden",
		gap: 0,
	},
	cardHead: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
		paddingHorizontal: 14,
		paddingVertical: 12,
		borderBottomWidth: 1,
		borderBottomColor: C.line,
	},
	cardTitleRow: { flexDirection: "row", alignItems: "center", gap: 8 },
	cardTitle: { color: C.ink, fontSize: 15, fontWeight: "600" },
	addBox: {
		padding: 14,
		gap: 10,
		backgroundColor: C.bg,
		borderBottomWidth: 1,
		borderBottomColor: C.line,
	},
	input: {
		height: 38,
		paddingHorizontal: 11,
		borderRadius: 8,
		borderWidth: 1,
		borderColor: C.line,
		backgroundColor: C.surface,
		color: C.ink,
		fontSize: 14,
	},
	switchRow: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
	},
	switchLabel: { color: C.muted, fontSize: 13 },
	addActions: { flexDirection: "row", justifyContent: "flex-end", gap: 8 },
	acctRow: { padding: 14, gap: 8 },
	divider: { borderTopWidth: 1, borderTopColor: C.line },
	acctHead: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 },
	acctName: { color: C.ink, fontSize: 15, fontWeight: "600" },
	badge: {
		paddingHorizontal: 7,
		paddingVertical: 2,
		borderRadius: 999,
		backgroundColor: C.sunken,
	},
	badgeBlue: { backgroundColor: "rgba(96, 165, 250, 0.16)" },
	badgeGreen: { backgroundColor: "rgba(74, 222, 128, 0.16)" },
	badgeAmber: { backgroundColor: "rgba(251, 191, 36, 0.16)" },
	badgeText: { color: C.muted, fontSize: 11, fontWeight: "600", textTransform: "capitalize" },
	quotaList: { gap: 10, paddingVertical: 4 },
	actionRow: { flexDirection: "row", flexWrap: "wrap", gap: 8, paddingTop: 2 },
	renameRow: { flexDirection: "row", alignItems: "center", gap: 8 },
	smallBtn: {
		flexDirection: "row",
		alignItems: "center",
		gap: 4,
		paddingHorizontal: 10,
		paddingVertical: 6,
		borderRadius: 7,
		backgroundColor: C.sunken,
		borderWidth: 1,
		borderColor: C.line,
	},
	smallBtnText: { color: C.ink, fontSize: 12, fontWeight: "600" },
	ghostBtn: { paddingHorizontal: 10, paddingVertical: 8, borderRadius: 7 },
	ghostBtnText: { color: C.muted, fontSize: 13, fontWeight: "500" },
	primaryBtn: {
		paddingHorizontal: 14,
		paddingVertical: 9,
		borderRadius: 8,
		backgroundColor: C.ink,
		alignSelf: "flex-start",
	},
	primaryBtnText: { color: C.bg, fontSize: 13, fontWeight: "700" },
	disabled: { opacity: 0.5 },
});
