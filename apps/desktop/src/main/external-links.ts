import type { WebContents } from "electron";

const EXTERNAL = new Set(["http:", "https:", "mailto:"]);

/** The URL to hand to the user's own browser, or null for anything else. */
export function externalUrl(url: string): string | null {
	try {
		const parsed = new URL(url);
		return EXTERNAL.has(parsed.protocol) ? parsed.toString() : null;
	} catch {
		return null;
	}
}

/** Links leave the app for the user's default browser, where they are signed in
 *  to their services; an Electron window is signed in to nothing. A new window
 *  (target=_blank, window.open, a terminal link) never opens inside the app, and
 *  the window itself never navigates away from the app's own page. */
export function openLinksExternally(contents: WebContents, open: (url: string) => unknown): void {
	contents.setWindowOpenHandler(({ url }) => {
		const target = externalUrl(url);
		if (target) open(target);
		return { action: "deny" };
	});
	contents.on("will-navigate", (e) => {
		let from: string;
		try {
			from = new URL(contents.getURL()).origin;
		} catch {
			from = "";
		}
		const to = externalUrl(e.url);
		if (!to || new URL(to).origin === from) return;
		e.preventDefault();
		open(to);
	});
}
