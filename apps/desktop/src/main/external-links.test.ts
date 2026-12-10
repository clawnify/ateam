import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { WebContents } from "electron";

import { externalUrl, openLinksExternally } from "./external-links";

function fakeContents(current: string) {
	const contents = new EventEmitter() as EventEmitter & {
		handler?: (d: { url: string }) => { action: string };
	};
	Object.assign(contents, {
		getURL: () => current,
		setWindowOpenHandler(h: (d: { url: string }) => { action: string }) {
			contents.handler = h;
		},
	});
	const opened: string[] = [];
	openLinksExternally(contents as unknown as WebContents, (url) => opened.push(url));
	return { contents, opened };
}

test("only web and mail links leave the app", () => {
	expect(externalUrl("https://github.com/x")).toBe("https://github.com/x");
	expect(externalUrl("mailto:a@b.c")).toBe("mailto:a@b.c");
	expect(externalUrl("file:///etc/passwd")).toBeNull();
	expect(externalUrl("javascript:alert(1)")).toBeNull();
	expect(externalUrl("about:blank")).toBeNull();
	expect(externalUrl("not a url")).toBeNull();
});

test("new windows never open in the app; web links go to the browser", () => {
	const { contents, opened } = fakeContents("file:///app/index.html");
	expect(contents.handler?.({ url: "https://linear.app/t/1" })).toEqual({ action: "deny" });
	expect(contents.handler?.({ url: "about:blank" })).toEqual({ action: "deny" });
	expect(opened).toEqual(["https://linear.app/t/1"]);
});

test("the window navigating off its page opens the browser instead; same-origin reloads stay", () => {
	const { contents, opened } = fakeContents("http://localhost:5173/?projectId=p");
	const navigate = (url: string) => {
		let blocked = false;
		contents.emit("will-navigate", { url, preventDefault: () => (blocked = true) });
		return blocked;
	};
	expect(navigate("http://localhost:5173/")).toBe(false);
	expect(navigate("https://github.com/o/r/issues/1")).toBe(true);
	expect(navigate("file:///tmp/x.html")).toBe(false);
	expect(opened).toEqual(["https://github.com/o/r/issues/1"]);
});

test('the packaged file:// page sends web and mail links out (both read as origin "null")', () => {
	const { contents, opened } = fakeContents("file:///app/index.html");
	const navigate = (url: string) => {
		let blocked = false;
		contents.emit("will-navigate", { url, preventDefault: () => (blocked = true) });
		return blocked;
	};
	expect(navigate("mailto:a@b.c")).toBe(true);
	expect(navigate("https://github.com/o/r")).toBe(true);
	expect(navigate("file:///app/index.html")).toBe(false);
	expect(opened).toEqual(["mailto:a@b.c", "https://github.com/o/r"]);
});
