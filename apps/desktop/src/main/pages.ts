// Agent pages (the show_page board tool, ask_user's `page`): HTML an agent
// wrote, served to the renderer's sandboxed frames from a scheme of their own.
//
// Not srcdoc: a srcdoc frame inherits the window's Content-Security-Policy
// (script-src 'self'), so the page's scripts would never run. A page served
// here gets its own policy instead, and the frame's sandbox (allow-scripts
// only, no same origin) keeps it away from Ateam: it cannot read the window,
// call window.ateam, submit forms, open popups or navigate anything but
// itself, and page-navigation.ts stops that last one. Its scripts may load libraries
// from https CDNs, and the files its agent attached (show_page's `files`, from
// the engine that owns the task: packages/server/src/page-files.ts) by relative
// URL. It can fetch those and nothing else: every directive that lets it load
// from this scheme names the page's own folder, never the scheme, so a page
// cannot read another page's files (a CSP path checked before the request
// leaves the frame). So a page shows what the agent put in it and nothing more.
//
// The page talks to the window by postMessage only: its height, so the frame
// fits it, and an answer to the question it was drawn with (ateam.answer).
// An answer must come from the user, not from the page answering itself, and
// the page's scripts are the agent's: they can post anything, and they can
// give the frame focus. So the prelude below, which runs before any of them,
// opens a MessageChannel to the window and keeps its end in a closure; the
// window takes the first port a frame sends (the prelude's) and answers only
// from it. ateam.answer sends on it only while the frame has transient user
// activation, which only a real click or key press in the frame gives. Every
// built-in it calls is captured before the page's scripts can replace it.
import { extname } from "node:path";
import { CH, type TaskPageContentDTO } from "@ateam/protocol";
import { protocol } from "electron";
import { PAGE_SCHEME, pageUrl } from "../shared/pages";
import type { Router } from "./backend";
import { fileResponse, PageFileCache } from "./page-media";

/** A page's policy: `own` is its folder (pageUrl), where its files are. */
const pageCsp = (own: string) =>
	[
		"default-src 'none'",
		`script-src 'unsafe-inline' 'unsafe-eval' https: ${own}`,
		`style-src 'unsafe-inline' https: ${own}`,
		`img-src data: blob: https: ${own}`,
		`font-src data: https: ${own}`,
		`media-src data: blob: ${own}`,
		`connect-src ${own}`,
		"worker-src blob:",
	].join("; ");

/** A file is never a document: even opened as one, it runs nothing. */
const FILE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";

const TYPES: Record<string, string> = {
	".apng": "image/apng",
	".avif": "image/avif",
	".bmp": "image/bmp",
	".gif": "image/gif",
	".ico": "image/x-icon",
	".jpeg": "image/jpeg",
	".jpg": "image/jpeg",
	".png": "image/png",
	".svg": "image/svg+xml",
	".webp": "image/webp",
	".mp4": "video/mp4",
	".webm": "video/webm",
	".mov": "video/quicktime",
	".mp3": "audio/mpeg",
	".m4a": "audio/mp4",
	".ogg": "audio/ogg",
	".wav": "audio/wav",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".otf": "font/otf",
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".geojson": "application/geo+json; charset=utf-8",
	".csv": "text/csv; charset=utf-8",
	".tsv": "text/tab-separated-values; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
	".xml": "application/xml; charset=utf-8",
	".html": "text/html; charset=utf-8",
	".pdf": "application/pdf",
	".wasm": "application/wasm",
};

const typeOf = (path: string) => TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";

// Before the agent's own markup, so its styles win and its scripts can call
// ateam.answer from the start.
const PRELUDE = `<!doctype html><meta charset="utf-8">
<style>:root{color-scheme:dark}body{margin:0;padding:12px 14px;font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#e6e6e9;background:transparent}</style>
<script>(()=>{const up=window.parent,apply=Reflect.apply,isArray=Array.isArray,send=MessagePort.prototype.postMessage;
const active=Object.getOwnPropertyDescriptor(UserActivation.prototype,"isActive").get,ua=navigator.userActivation;
const ch=new MessageChannel(),port=ch.port1;up.postMessage({ateamPage:1,type:"port"},"*",[ch.port2]);
window.ateam=Object.freeze({answer:(value)=>{if(typeof value!=="string"&&!isArray(value))return false;if(!apply(active,ua,[]))return false;apply(send,port,[{type:"answer",value}]);return true}});
const size=()=>up.postMessage({ateamPage:1,type:"height",height:Math.ceil(document.documentElement.getBoundingClientRect().height)},"*");
new ResizeObserver(size).observe(document.documentElement);addEventListener("load",size);})();</script>
`;

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const note = (text: string) =>
	`${PRELUDE}<p style="color:#8b8b92;margin:0">${escapeHtml(text)}</p>`;

/** Above a page whose files the engine removed to free disk space: the page's own
 *  markup follows, with its images and data missing. */
const FILES_REMOVED = `<p style="color:#8b8b92;margin:0 0 12px">${escapeHtml(
	"This page's images and data were removed to free disk space. Ask the agent to show it again.",
)}</p>`;

/** Before app ready: the scheme is a secure, standard one, so https libraries
 *  load in it, and fetch() reaches it, so a page can read its own files. */
export function registerPageScheme(): void {
	protocol.registerSchemesAsPrivileged([
		{ scheme: PAGE_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
	]);
}

/** The files read in the last moments, so a player that reads a video in ranges
 *  costs the engine one fetch, and a page that redraws costs it none. 20 MB holds
 *  two of the largest file a page may carry (the engine caps it at 10 MB). */
const FILE_CACHE_BYTES = 20 * 1024 * 1024;

/** A file beside a page, from the engine that owns its task. `at` is the
 *  revision the page was loaded at: a revised page is a new key, never stale bytes. */
async function serveFile(
	router: Router,
	cache: PageFileCache,
	at: number | undefined,
	taskId: string,
	pageId: string,
	path: string,
	range: string | null,
): Promise<Response> {
	const key = at === undefined ? null : `${taskId}/${pageId}/${at}/${path}`;
	const body = await cache.get(key, async () => {
		try {
			const data = (await router.handle(CH.tasksPageFile, [taskId, pageId, path])) as string | null;
			return typeof data === "string" ? Buffer.from(data, "base64") : null;
		} catch {
			// An engine older than page files answers "Unknown method": it has none.
			return null;
		}
	});
	const headers = {
		"content-security-policy": FILE_CSP,
		"x-content-type-options": "nosniff",
		"cache-control": "no-store",
	};
	if (!body)
		return new Response("Not found", {
			status: 404,
			headers: { ...headers, "content-type": "text/plain; charset=utf-8" },
		});
	return fileResponse(body, range, { ...headers, "content-type": typeOf(path) });
}

/** After app ready: serve each page, and the files beside it, from the engine
 *  that owns its task: ateam-page://page/<task>/<page>/ and .../<path>. */
export function servePages(router: Router): void {
	const cache = new PageFileCache(FILE_CACHE_BYTES);
	// The revision each page was last loaded at, which its files are cached under.
	const loadedAt = new Map<string, number>();
	protocol.handle(PAGE_SCHEME, async (req) => {
		let parts: string[];
		try {
			parts = new URL(req.url).pathname.split("/").filter(Boolean).map(decodeURIComponent);
		} catch {
			return new Response("Bad address", { status: 400 });
		}
		const [taskId = "", pageId = "", ...rest] = parts;
		// The engine checks the path again (no dot parts) before it reads a thing.
		if (rest.length)
			return serveFile(
				router,
				cache,
				loadedAt.get(`${taskId}/${pageId}`),
				taskId,
				pageId,
				rest.join("/"),
				req.headers.get("range"),
			);
		let body: string;
		try {
			const page = (await router.handle(CH.tasksPage, [
				taskId,
				pageId,
			])) as TaskPageContentDTO | null;
			if (page && page.id === pageId) {
				// A revised page is loaded again (the panel re-keys on `at`): its old files go.
				if (loadedAt.get(`${taskId}/${pageId}`) !== page.at) {
					cache.dropPrefix(`${taskId}/${pageId}/`);
					loadedAt.set(`${taskId}/${pageId}`, page.at);
				}
				body = PRELUDE + (page.filesRemoved ? FILES_REMOVED : "") + page.html;
			} else body = note("This page is no longer available.");
		} catch (e) {
			body = note(`Could not load this page: ${e instanceof Error ? e.message : String(e)}`);
		}
		return new Response(body, {
			headers: {
				"content-type": "text/html; charset=utf-8",
				"content-security-policy": pageCsp(pageUrl(taskId, pageId)),
				"x-content-type-options": "nosniff",
				"cache-control": "no-store",
			},
		});
	});
}
