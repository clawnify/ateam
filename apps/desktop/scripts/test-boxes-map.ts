// Settings → Boxes' map at every width it can have, in the real renderer and CSS: opened
// there, then resized across the width it stacks at. No box is touched.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { createServer } from "vite";

const checks = `(async () => {
	const frame = document.getElementById("map");
	const open = async (width) => {
		frame.width = width;
		const loaded = new Promise((r) => frame.addEventListener("load", r, { once: true }));
		frame.src = "/_boxes-map-fixture.html?" + width;
		await loaded;
		while (!frame.contentWindow.boxesMap) await new Promise((r) => setTimeout(r, 50));
	};
	const failed = [];
	const look = async (how, width) => {
		const m = await frame.contentWindow.boxesMap();
		console.log(how, width, JSON.stringify(m));
		// Side by side, both workers' wires are drawn (to a box's Chrome and this Mac's); stacked, none is.
		if (m.error || m.tiles !== 4 || m.stacked !== m.width < 560 || m.wires !== (m.stacked ? 0 : 2))
			failed.push(how + " " + width);
	};
	for (const width of [390, 600, 670, 680, 690, 700, 1280]) {
		await open(width);
		await look("open", width);
	}
	for (const width of [600, 1280, 690, 680, 390]) {
		frame.width = width;
		await look("resize", width);
	}
	// At the stacking width, a scrollbar that comes and goes with the layout mustn't flip it.
	for (let height = 500; height <= 1500; height += 100) {
		frame.height = height;
		for (const width of [684, 692, 700, 708]) {
			frame.width = width;
			await look("height " + height, width);
		}
	}
	if (failed.length) throw new Error("Wrong map: " + failed.join(", "));
})()`;
const dir = await mkdtemp(join(tmpdir(), "ateam-boxes-map-"));
// Where the screenshot of the last width lands.
const shot = process.env.ATEAM_UI_SHOT ?? join(tmpdir(), "ateam-boxes-map.png");
const repo = resolve(import.meta.dir, "../../..");
const renderer = resolve(import.meta.dir, "../src/renderer");
const server = await createServer({
	configFile: false,
	root: renderer,
	cacheDir: join(dir, "cache"),
	resolve: { alias: { "@": resolve(import.meta.dir, "../src/renderer/src") } },
	plugins: [tailwindcss()],
	esbuild: { jsx: "automatic" },
	server: {
		host: "127.0.0.1",
		port: 0,
		hmr: false,
		watch: { ignored: ["**/profile/**"] },
		fs: { allow: [dir, repo] },
	},
});
try {
	await Bun.write(
		join(renderer, "_boxes-map-fixture.html"),
		`<link rel="stylesheet" href="/src/globals.css"><div id="root"></div><script type="module" src="/@fs/${join(import.meta.dir, "boxes-map.fixture.tsx")}"></script>`,
	);
	await Bun.write(
		join(renderer, "_boxes-map-viewports.html"),
		`<!doctype html><style>body{margin:0;background:#111;display:flex;gap:16px}iframe{border:0}</style><iframe id="map" height="1000"></iframe>`,
	);
	await server.listen();
	const address = server.httpServer!.address() as { port: number };
	await Bun.write(
		join(dir, "main.cjs"),
		`const {app,BrowserWindow}=require('electron');
app.setPath('userData',${JSON.stringify(join(dir, "profile"))});
app.whenReady().then(async()=>{
 const win=new BrowserWindow({show:false,width:1700,height:1020,webPreferences:{offscreen:true,backgroundThrottling:false}});
 win.webContents.on('console-message',(_e,_l,m)=>console.log(m));
 const timer=setTimeout(()=>{console.error('Boxes map test timed out');app.exit(1)},45000);
 try {
  await win.loadURL('http://127.0.0.1:${address.port}/_boxes-map-viewports.html');
  await win.webContents.executeJavaScript(${JSON.stringify(checks)});
  require('fs').writeFileSync(${JSON.stringify(shot)},(await win.webContents.capturePage()).toPNG());
  clearTimeout(timer);app.exit(0);
 } catch(e){console.error(e);app.exit(1)}
});`,
	);
	const env = { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: "1" };
	delete env.ELECTRON_RUN_AS_NODE;
	const child = Bun.spawn([require("electron"), join(dir, "main.cjs")], {
		env,
		stdout: "inherit",
		stderr: "inherit",
	});
	process.exitCode = await child.exited;
} finally {
	await server.close();
	await rm(join(renderer, "_boxes-map-fixture.html"), { force: true });
	await rm(join(renderer, "_boxes-map-viewports.html"), { force: true });
	await rm(dir, { recursive: true, force: true });
}
