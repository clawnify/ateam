import { PROTOCOL_VERSION } from "@ateam/protocol";
import { createRoot } from "react-dom/client";
import { BoxesSettings } from "../src/renderer/src/components/BoxesSettings";
import type { AteamHost } from "../src/shared/host";

// Settings → Boxes with a Mac Lead, its fallback, and two workers: one uses
// the fallback's Chrome, the other this Mac's.
const boxes = ["fallback-box:8787", "worker-box:8787", "mac-chrome-box:8787"];
const off = () => () => {};
window.ateamHost = {
	list: async () =>
		boxes.map((alias) => ({
			alias,
			transport: "ws",
			known: true,
			serverVersion: String(PROTOCOL_VERSION),
			engineRelease: "1.0.0",
			lastSeen: Date.now(),
		})),
	connected: async () =>
		boxes.map((alias) => ({
			alias,
			info: {
				protocolVersion: PROTOCOL_VERSION,
				release: "1.0.0",
				agents: [],
				supportsLeadRole: true,
				supportsMainChatControl: true,
			},
		})),
	failures: async () => ({}),
	canUpdateBoxes: async () => true,
	appRelease: async () => "1.0.0",
	boxGithub: async () => ({}),
	onConnectionsChanged: off,
	onGithubChanged: off,
	crossBoxStatus: async () => ({
		pending: 0,
		waiting: [],
		on: true,
		unlinked: [],
		boxes: [
			{ alias: boxes[0], sharedBrowser: true, links: [] },
			{
				alias: boxes[1],
				links: [{ name: boxes[0], state: "connected", device: "d", browserAccess: "browser" }],
			},
			{ alias: boxes[2], links: [] },
		],
	}),
	macLinkStatus: async () => ({
		on: true,
		name: "Fixture-Mac",
		boxes: boxes.map((alias) => ({ alias, linked: true, browserSelected: alias === boxes[2] })),
	}),
	boxSecretsGet: async () => null,
} as unknown as AteamHost;
Object.assign(window, {
	ateam: { settings: { get: async () => ({ settings: { engine: {} } }) } },
	ateamLead: {
		onHome: off,
		home: async () => ({
			box: null,
			connected: true,
			canReact: true,
			canCall: true,
			role: {
				pair: { id: "p", main: "Fixture-Mac", mac: true, mainId: "m", fallback: boxes[0] },
				active: "main",
				self: "Fixture-Mac",
			},
		}),
	},
});

const errors: string[] = [];
window.addEventListener("error", (e) => errors.push(e.message));
createRoot(document.getElementById("root") as HTMLElement).render(
	<div className="settings" style={{ height: "100vh" }}>
		<div className="settings-body">
			<section className="settings-section wide">
				<BoxesSettings title="Boxes" />
			</section>
		</div>
	</div>,
);

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
Object.assign(window, {
	// The map as it stands: null once React has taken the page down.
	boxesMap: async () => {
		await delay(250);
		const map = document.querySelector(".mmap");
		return {
			width: map && Math.round(map.getBoundingClientRect().width),
			stacked: map?.classList.contains("stacked") ?? null,
			tiles: document.querySelectorAll(".mmap-card").length,
			wires: document.querySelectorAll(".mmap-wire").length,
			error: errors[0] ?? null,
		};
	},
});
