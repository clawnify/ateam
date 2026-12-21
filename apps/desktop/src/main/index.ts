import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { repo } from "@ateam/db";
import { CH, type TaskDTO } from "@ateam/protocol";
import {
	BoxLinks,
	createEngine,
	type Engine,
	macLinkId,
	readSettings,
	updateSettings,
} from "@ateam/server";
import {
	app,
	BrowserWindow,
	dialog,
	ipcMain,
	Menu,
	Notification,
	powerMonitor,
	shell,
	systemPreferences,
} from "electron";
import { autoUpdater } from "electron-updater";
import { HOST_CH } from "../shared/host";
import { windowBackground } from "../shared/theme";
import { APP_NAME } from "./app-name";
import { startCrossBox } from "./cross-box";
import { openLinksExternally } from "./external-links";
import { createHost, macLabel, registerHostIpc } from "./host";
import { registerIpc } from "./ipc";
import { type Lead, startLead } from "./lead";
import { checkMacBrowser, MacBrowser } from "./mac-browser";
import { startMacLink } from "./mac-link";
import { MacSecrets, parseBoxSecrets } from "./mac-secrets";
import { guardPageFrames } from "./page-navigation";
import { registerPageScheme, servePages } from "./pages";
import { showStartupFailure } from "./startup-failure";
import { registerTaskPins } from "./task-pins";
import { createTccWatcher, inspectProcessEnv, readProcessTable } from "./tcc-watch";
import { registerThemeIpc, savedTheme } from "./theme";
import { createUpdateFlow } from "./update-flow";
import { createWaitNotifier } from "./wait-notify";

// Every live window and the project it's pinned to: null = the main
// multi-project dashboard, a projectId = a detached single-project window.
// Multiplexing projects across windows lets you spread them over macOS Spaces.
const windowProject = new Map<BrowserWindow, string | null>();
let engine: Engine | null = null;

/**
 * Push an event to every live window. The renderers already filter by their own
 * state (tasksByProject, mounted terminalIds), so a detached project window and
 * the dashboard both stay consistent while each keeps only what it cares about.
 */
function broadcast(channel: string, ...args: unknown[]): void {
	for (const w of windowProject.keys()) {
		if (!w.isDestroyed()) w.webContents.send(channel, ...args);
	}
}

const SMOKE = process.env.ATEAM_SMOKE === "1";

// Agents' pages get a scheme of their own; it must be declared before ready.
registerPageScheme();

// Triggers a manual update check (with "you're up to date" feedback). Wired by
// setupAutoUpdate() once auto-update is active; null in dev / unpackaged builds.
let triggerUpdateCheck: (() => void) | null = null;

// "Check for Updates…" menu handler — works even when auto-update is inactive.
function onCheckForUpdates(): void {
	if (triggerUpdateCheck) {
		triggerUpdateCheck();
		return;
	}
	void dialog.showMessageBox({
		type: "info",
		title: "Software Update",
		message: "Updates aren't available in development builds.",
		detail: `You're running Ateam ${app.getVersion()}.`,
		buttons: ["OK"],
	});
}

/**
 * Auto-update from GitHub Releases (electron-updater). What the user sees of it
 * (when it asks, what a download in flight shows) lives in update-flow.ts.
 * Checks at launch and every 4 hours, plus on demand via "Check for Updates…".
 */
function setupAutoUpdate(): void {
	if (!app.isPackaged) return;
	autoUpdater.autoDownload = false;

	const skipFile = join(app.getPath("userData"), "skipped-version.txt");
	const flow = createUpdateFlow({
		updater: autoUpdater,
		ask: (opts) => dialog.showMessageBox(opts),
		// On macOS a window's progress bar is drawn on the Dock icon.
		setProgress: (fraction) => {
			for (const w of BrowserWindow.getAllWindows()) {
				if (!w.isDestroyed()) w.setProgressBar(fraction);
			}
		},
		autoDownload: () => readSettings().settings.client.autoDownloadUpdates,
		currentVersion: app.getVersion(),
		skipped: {
			read: () => {
				try {
					return readFileSync(skipFile, "utf8").trim();
				} catch {
					return "";
				}
			},
			write: (version) => {
				try {
					writeFileSync(skipFile, version, "utf8");
				} catch {
					/* best-effort */
				}
			},
		},
	});
	triggerUpdateCheck = () => flow.check(true);
	flow.check(false);
	setInterval(() => flow.check(false), 4 * 60 * 60 * 1000);
}

/**
 * Build the application menu. macOS gets the standard app menu (named after the
 * product) with a "Check for Updates…" item; the Edit/View/Window menus keep
 * copy/paste, devtools, and window roles that the default menu would otherwise
 * provide (the agent terminals rely on copy/paste).
 */
function buildAppMenu(): void {
	const isMac = process.platform === "darwin";
	const template: Electron.MenuItemConstructorOptions[] = [
		...(isMac
			? [
					{
						label: APP_NAME,
						submenu: [
							{ role: "about" as const },
							{
								label: "Check for Updates…",
								click: () => onCheckForUpdates(),
							},
							{ type: "separator" as const },
							{
								label: "Settings…",
								accelerator: "CmdOrCtrl+,",
								click: () => {
									const w = BrowserWindow.getFocusedWindow();
									if (w && !w.isDestroyed()) w.webContents.send(CH.evtOpenSettings);
								},
							},
							{ type: "separator" as const },
							{ role: "services" as const },
							{ type: "separator" as const },
							{ role: "hide" as const },
							{ role: "hideOthers" as const },
							{ role: "unhide" as const },
							{ type: "separator" as const },
							{ role: "quit" as const },
						],
					} as Electron.MenuItemConstructorOptions,
				]
			: []),
		{
			label: "Edit",
			submenu: [
				{ role: "undo" },
				{ role: "redo" },
				{ type: "separator" },
				{ role: "cut" },
				{ role: "copy" },
				{ role: "paste" },
				{ role: "selectAll" },
			],
		},
		{
			label: "View",
			submenu: [
				{ role: "reload" },
				{ role: "forceReload" },
				{ role: "toggleDevTools" },
				{ type: "separator" },
				{ role: "resetZoom" },
				{ role: "zoomIn" },
				{ role: "zoomOut" },
				{ type: "separator" },
				{ role: "togglefullscreen" },
			],
		},
		{
			label: "Window",
			submenu: [
				{ role: "minimize" },
				{ role: "zoom" },
				...(isMac
					? [{ type: "separator" as const }, { role: "front" as const }]
					: [{ role: "close" as const }]),
			],
		},
		...(isMac
			? []
			: [
					{
						label: "Help",
						submenu: [
							{
								label: "Check for Updates…",
								click: () => onCheckForUpdates(),
							},
						],
					} as Electron.MenuItemConstructorOptions,
				]),
	];
	Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// A detached window is pinned to `projectId`; the dashboard passes undefined.
function createWindow(projectId?: string): BrowserWindow {
	const win = new BrowserWindow({
		width: 1400,
		height: 900,
		minWidth: 900,
		minHeight: 600,
		title: APP_NAME,
		backgroundColor: windowBackground(savedTheme()),
		titleBarStyle: "hiddenInset",
		// Center the 12px macOS traffic lights on the 44px header band (--header-h).
		trafficLightPosition: { x: 14, y: 16 },
		webPreferences: {
			preload: join(__dirname, "../preload/index.js"),
			sandbox: false,
			contextIsolation: true,
		},
	});
	windowProject.set(win, projectId ?? null);
	guardPageFrames(win.webContents);
	openLinksExternally(win.webContents, (url) =>
		shell
			.openExternal(url)
			// Scheme and host only, never the error: a link (and the error naming it) can carry a token.
			.catch(() => {
				const link = new URL(url);
				console.warn("[links] could not open a link:", link.protocol, link.host);
			}),
	);

	// Pin the project by stamping the renderer URL; the preload reads it back via
	// window.boundProjectId(). A hash keeps loadFile working (no querystring file).
	const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
	if (process.env.ELECTRON_RENDERER_URL) {
		void win.loadURL(`${process.env.ELECTRON_RENDERER_URL}${query}`);
	} else {
		void win.loadFile(join(__dirname, "../renderer/index.html"), {
			search: query || undefined,
		});
	}

	win.on("closed", () => {
		windowProject.delete(win);
	});
	return win;
}

// A clicked notification: bring the task's own project window forward when one
// is open, else the dashboard (or open one), and show the task there. The
// dashboard spans every project, so it can show any task.
function openTaskInItsWindow(task: TaskDTO): void {
	const live = [...windowProject].filter(([w]) => !w.isDestroyed());
	const existing =
		live.find(([, pid]) => pid === task.projectId)?.[0] ??
		live.find(([, pid]) => pid === null)?.[0];
	const win = existing ?? createWindow();
	const open = () => win.webContents.send(CH.evtOpenTask, task);
	if (!existing || win.webContents.isLoadingMainFrame()) win.webContents.once("did-finish-load", open);
	else open();
	if (win.isMinimized()) win.restore();
	win.show();
	win.focus();
	app.focus({ steal: true });
}

// Detach a project into its own window, or focus the one already showing it.
function openProjectWindow(projectId: string): void {
	for (const [w, pid] of windowProject) {
		if (pid === projectId && !w.isDestroyed()) {
			if (w.isMinimized()) w.restore();
			w.focus();
			return;
		}
	}
	createWindow(projectId);
}

app
	.whenReady()
	.then(async () => {
		app.setName(APP_NAME);
		registerTaskPins();

		// Show the app icon in the macOS dock during dev (packaged builds use the
		// .icns in build/). Best-effort: the icon lives at build/icon.png.
		if (process.platform === "darwin" && app.dock) {
			for (const p of [
				join(process.cwd(), "build", "icon.png"),
				join(__dirname, "../../build/icon.png"),
			]) {
				try {
					app.dock.setIcon(p);
					break;
				} catch {
					/* try next path */
				}
			}
		}

		// The boxes this Mac's agents reach, once it is linked with them (mac-link.ts):
		// none until then, so nothing changes for its engine.
		let lead: Lead | null = null;
		const macLinks = new BoxLinks({ dataDir: app.getPath("userData"), self: macLabel() });
		engine = await createEngine({
			dataDir: app.getPath("userData"),
			// The detached PTY daemon (out/main/daemon.js) is run via the Electron
			// binary as node (ELECTRON_RUN_AS_NODE) so node-pty's ABI matches.
			daemonPath: join(__dirname, "daemon.js"),
			execPath: process.execPath,
			peerRelay: macLinks,
			leadRole: () => lead?.role() ?? Promise.resolve(null),
		});
		// The local engine is the default backend; the host swaps in a remote one (over
		// SSH) on connect and re-points the IPC bridge + event forwarding at it. Binding
		// the engine's events to every window is the host's job now (see createHost);
		// window management (detaching a project) is desktop-native, passed to registerIpc.
		// Every engine's events pass through here on their way to the windows, so
		// this is where a due wait becomes a macOS notification (wait-notify.ts).
		const notifyWait = createWaitNotifier(openTaskInItsWindow, {
			focusedProject: () => {
				const win = BrowserWindow.getFocusedWindow();
				return win ? (windowProject.get(win) ?? null) : null;
			},
		});
		// Leaving a project window (to another window or app) shows the other
		// projects' banners held while it was in front.
		app.on("browser-window-blur", (_e, win) => {
			if (windowProject.get(win)) notifyWait.release();
		});
		const host = createHost({
			localEngine: engine,
			broadcast: (channel, ...args) => {
				if (channel === CH.evtTaskUpdated) {
					notifyWait.notify(args[0] as TaskDTO);
					lead?.onTaskUpdated(args[0] as TaskDTO);
				}
				broadcast(channel, ...args);
			},
		});
		registerIpc(host.router, {
			openProjectWindow,
			editorUrl: host.editorUrl,
			browserUrl: host.browserUrl,
		});
		registerHostIpc(host);
		// The boxes reaching each other, when the user turns it on (cross-box.ts).
		const crossBox = startCrossBox(host, engine.services.db, engine.services.userDataDir, (line) => console.log(line));
		ipcMain.handle(HOST_CH.crossBoxStatus, () => crossBox.status());
		ipcMain.handle(HOST_CH.sharedBrowserSet, (_e, worker, owner, access) => crossBox.setBrowser(worker, owner, access));
		ipcMain.handle(HOST_CH.sharedBrowserRevoke, (_e, owner, id) => crossBox.revokeBrowser(owner, id));
		ipcMain.handle(HOST_CH.crossBoxSet, (_e, on: unknown) => crossBox.set(on === true));
		// This Mac's tasks and its boxes' reaching each other, when turned on (mac-link.ts).
		let locked = powerMonitor.getSystemIdleState(1) === "locked";
		let sleeping = false;
		const notices = new Map<string, Notification>();
		const macBrowser = new MacBrowser(
			(request) => {
				broadcast(HOST_CH.evtMacBrowserSessions);
				for (const [id, notice] of notices) {
					if (macBrowser.list().some((s) => s.id === id && s.state === "pending")) continue;
					notices.delete(id);
					notice.close();
				}
				if (request && Notification.isSupported()) {
					const notice = new Notification({
						title: `${request.box} requests Mac Chrome`,
						body: `${request.task} could use accounts signed in to Chrome. Review in Needs You.`,
					});
					notice.on("click", () => {
						void host
							.boxLink(request.box)
							?.rpc.call(CH.tasksGet, [request.taskId])
							.then((task) => openTaskInItsWindow(task as TaskDTO))
							.catch(() => {});
					});
					notices.set(request.id, notice);
					notice.on("close", () => {
						notices.delete(request.id);
					});
					notice.show();
				}
			},
			() => !locked && !sleeping && powerMonitor.getSystemIdleState(1) !== "locked",
		);
		// A box's `ateam secret NAME`: Touch ID here, then the command set in
		// Settings → Boxes (mac-secrets.ts).
		const macSecrets = new MacSecrets({
			settings: () => readSettings().settings.client.boxSecrets,
			available: () => !locked && !sleeping && powerMonitor.getSystemIdleState(1) !== "locked",
			// Touch ID, or the login password where Touch ID can't be used (lid closed):
			// Electron asks with kSecAccessControlUserPresence, which takes either.
			approve: async (reason) => {
				await systemPreferences.promptTouchID(reason).catch(() => {
					throw new Error("Not approved on your Mac.");
				});
			},
			notify: ({ box, task, name }) => {
				if (!Notification.isSupported()) return undefined;
				const notice = new Notification({
					title: `${box} asks for ${name}`,
					body: `For “${task}”. Approve on this Mac to send it.`,
				});
				notice.show();
				return () => notice.close();
			},
			log: (line) => console.log(line),
		});
		powerMonitor.on("lock-screen", () => {
			locked = true;
			macBrowser.end();
			macSecrets.end();
		});
		powerMonitor.on("suspend", () => {
			sleeping = true;
			macBrowser.end();
			macSecrets.end();
		});
		powerMonitor.on("unlock-screen", () => {
			locked = false;
		});
		powerMonitor.on("resume", () => {
			sleeping = false;
			host.probeConnections();
		});
		// Which Mac this is to its boxes whatever its hostname, so the Lead's fallback
		// finds it as the main on any network (links.ts macLinkId).
		const macId = macLinkId(repo.getSettings(engine.services.db).installationId);
		const macLink = startMacLink(
			host,
			engine,
			macLinks,
			{ name: macLabel(), id: macId },
			(line) => console.log(line),
			process.platform === "darwin" ? macBrowser : undefined,
			async (alias, id, request) => {
				if (!lead) throw new Error("The main Lead is starting.");
				return lead.mainChat(alias, id, request);
			},
			async (alias, id, emit) => {
				if (!lead) return null;
				return lead.onMainChatEvent(alias, id, emit);
			},
			process.platform === "darwin" ? macSecrets : undefined,
		);
		const boardUrl = new URL(
			process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(join(__dirname, "../renderer/index.html")),
		);
		const fromBoard = (event: Electron.IpcMainInvokeEvent) => {
			const win = BrowserWindow.fromWebContents(event.sender);
			const url = new URL(event.sender.getURL());
			if (
				event.senderFrame !== event.sender.mainFrame ||
				!win ||
				!windowProject.has(win) ||
				url.origin !== boardUrl.origin ||
				url.protocol !== boardUrl.protocol ||
				url.pathname !== boardUrl.pathname
			)
				throw new Error("Review this request in the Ateam window.");
		};
		ipcMain.handle(HOST_CH.macBrowserSelect, async (e, box, on) => {
			fromBoard(e);
			if (typeof on !== "boolean") throw new Error("Invalid browser selection.");
			if (on) await checkMacBrowser();
			return macLink.selectBrowser(box, on);
		});
		ipcMain.handle(HOST_CH.macBrowserSessions, (e) => {
			fromBoard(e);
			return macBrowser.list();
		});
		ipcMain.handle(HOST_CH.macBrowserDecide, (e, id, allow) => {
			fromBoard(e);
			if (typeof allow !== "boolean") throw new Error("Invalid browser decision.");
			macBrowser.decide(id, allow);
		});
		const openLocalTask = async (taskId: string) => {
			const task = (await host.router.handle(CH.tasksGet, [taskId])) as TaskDTO | undefined;
			if (task) openTaskInItsWindow(task);
		};
		ipcMain.handle(HOST_CH.macPermissionOpenTask, async (e, taskId) => {
			fromBoard(e);
			if (typeof taskId !== "string" || !taskId) throw new Error("Invalid task.");
			await openLocalTask(taskId);
		});
		app.on("will-quit", () => {
			macBrowser.end();
			macSecrets.end();
		});
		ipcMain.handle(HOST_CH.macLinkStatus, () => macLink.status());
		ipcMain.handle(HOST_CH.boxSecretsGet, () => readSettings().settings.client.boxSecrets ?? null);
		// The command this Mac runs for a box: only from the Ateam window itself.
		ipcMain.handle(HOST_CH.boxSecretsSet, (e, value: unknown) => {
			fromBoard(e);
			const next = parseBoxSecrets(value);
			updateSettings({ client: { boxSecrets: next } });
			void macLink.secretsChanged();
			return next;
		});
		ipcMain.handle(HOST_CH.macLinkSet, (_e, on: unknown) => macLink.set(on === true));
		// The Settings → Boxes map: one set of linked machines over both switches.
		ipcMain.handle(HOST_CH.linkedSet, async (_e, member: unknown, linked: unknown) => {
			if (member !== null && typeof member !== "string") throw new Error("Invalid machine.");
			const want = linked === true;
			if (member === null) {
				if (want) await crossBox.holdBoxesOut();
				await macLink.set(want);
			} else {
				await crossBox.setLinked(member, want);
				await macLink.refresh();
			}
			return { cross: await crossBox.status(), mac: macLink.status() };
		});
		registerThemeIpc(async () => {
			const [projects, boxes] = await Promise.all([
				host.router.handle(CH.projectsList, []) as Promise<unknown[]>,
				host.list(),
			]);
			return projects.length === 0 && !boxes.some((b) => b.known);
		});
		servePages(host.router);

		if (SMOKE) {
			// Headless boot check: prove the engine inits (db, hook server, notify
			// script) without opening a window or the daemon, then exit cleanly.
			console.log(`ATEAM_READY hookPort=${engine.services.hookPort}`);
			engine.stopHooks();
			app.exit(0);
			return;
		}

		// The Lead chat's agent starts on the first message, not here; this only
		// opens its tool endpoint and IPC. A failure costs the Lead, not the app.
		try {
			const started = await startLead({
				router: host.router,
				machineOf: (id) => host.origins()[id] ?? null,
				dir: join(app.getPath("userData"), "lead"),
				// A project window talks to that project's own chat.
				projectOf: (sender) => {
					const win = BrowserWindow.fromWebContents(sender);
					return win ? (windowProject.get(win) ?? null) : null;
				},
				sendTo: (project, channel, payload) => {
					for (const [w, pid] of windowProject)
						if (pid === project && !w.isDestroyed()) w.webContents.send(channel, payload);
				},
				boxes: host,
				macId,
			});
			lead = started;
			app.on("will-quit", () => started.dispose());
		} catch (err) {
			console.error("[ateam] Lead chat failed to start:", err);
		}

		// Connect to (or launch) the PTY daemon and learn which sessions are still
		// alive from a previous run, so the renderer can re-attach to them.
		try {
			await engine.connectPty();
		} catch (err) {
			console.error("[ateam] PTY daemon connect failed:", err);
		}

		createWindow();
		buildAppMenu();
		// Start the board reconciler (and any other registered loops) once the
		// window exists, so the first pass can push corrections to the renderer.
		engine.startLoops();
		if (process.platform === "darwin") {
			const liveTccNotices = new Set<Notification>();
			const tccWatcher = createTccWatcher({
				app: {
					execPath: process.execPath,
					bundleId: "sh.clawnify.ateam",
					isPackaged: app.isPackaged,
					selfPid: process.pid,
				},
				deps: {
					selfPid: process.pid,
					inspectEnv: inspectProcessEnv,
					readProcessTable,
					listPtys: () =>
						engine?.services.pty.connected() ? engine.services.pty.list() : Promise.resolve([]),
					lookupTerminal: (terminalId) => {
						const db = engine?.services.db;
						if (!db) return null;
						const session = repo.getSessionByTerminal(db, terminalId);
						if (!session) return null;
						const task = repo.getTask(db, session.taskId);
						if (!task) return null;
						const project = repo.getProject(db, task.projectId);
						return {
							taskId: task.id,
							projectId: task.projectId,
							taskName: task.name,
							projectName: project?.name ?? null,
						};
					},
				},
				onPrompt: ({ notice, isFirstInBurst }) => {
					broadcast(HOST_CH.evtMacPermissionPrompt, notice);
					if (!isFirstInBurst || !Notification.isSupported() || BrowserWindow.getFocusedWindow()) {
						return;
					}
					const n = new Notification({ title: notice.title, body: notice.body });
					liveTccNotices.add(n);
					n.on("click", () => {
						liveTccNotices.delete(n);
						if (notice.taskId) {
							void openLocalTask(notice.taskId).catch(() => {});
							return;
						}
						const win = [...windowProject.keys()].find((w) => !w.isDestroyed()) ?? createWindow();
						if (win.isMinimized()) win.restore();
						win.show();
						win.focus();
						app.focus({ steal: true });
					});
					n.on("close", () => liveTccNotices.delete(n));
					n.show();
				},
			});
			tccWatcher.start();
			powerMonitor.on("resume", () => tccWatcher.restart());
			app.on("will-quit", () => {
				tccWatcher.stop();
				for (const n of liveTccNotices) n.close();
				liveTccNotices.clear();
			});
		}
		setupAutoUpdate();
		app.on("activate", () => {
			if (BrowserWindow.getAllWindows().length === 0) createWindow();
		});
	})
	.catch((err) => {
		// A startup failure (e.g. a corrupt database, or schema DDL that throws)
		// would otherwise leave a live process with no window and no feedback —
		// exactly the "click the app, nothing happens" symptom. Unlike a load-time
		// failure this one is usually data-dependent, so no build gate can prevent
		// it; it is the branch that will keep firing, and it gets the same dialog
		// and the same way out as bootstrap.ts's.
		showStartupFailure(err, "startup");
	});

app.on("window-all-closed", () => {
	// Do NOT kill PTYs — the daemon keeps them alive across restarts. engine.stop
	// just disconnects the client and stops hooks/loops; the daemon stays running.
	engine?.stop();
	if (process.platform !== "darwin") app.quit();
});
