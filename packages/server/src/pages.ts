/**
 * Pages an agent makes for the user (the show_page board tool, and ask_user's
 * `page`): any HTML it likes, a dashboard, a comparison, a report, drawn by the
 * desktop in a sandboxed frame (apps/desktop/src/main/pages.ts) where its
 * scripts run but cannot reach Ateam, the network beyond loading libraries and
 * the page's own files (page-files.ts), or the window around it.
 *
 * Multiple pages per task. The HTML is stored apart from the
 * task (saved_task_pages) and read with tasks:page, so the board's task list, sent
 * to every client on every change, carries only its title.
 */
import { randomUUID } from "node:crypto";
import { type AteamDb, repo, type TaskPage } from "@ateam/db";
import { plainLine } from "@ateam/protocol";
import { copyRoots, type PageFiles } from "./page-files";

/** Room for a self-contained page with its data inlined; libraries load from a CDN. */
export const MAX_PAGE_BYTES = 200_000;
export const MAX_PAGE_TITLE = 80;

export type PageVerdict = { ok: true; title: string; html: string } | { ok: false; reason: string };

export function validatePage(
	raw: { title?: unknown; html?: unknown },
	fallbackTitle: string,
): PageVerdict {
	const html = typeof raw.html === "string" ? raw.html.trim() : "";
	if (!html) return { ok: false, reason: "the page's html is empty" };
	const bytes = Buffer.byteLength(html, "utf8");
	if (bytes > MAX_PAGE_BYTES)
		return {
			ok: false,
			reason: `the page is ${Math.ceil(bytes / 1000)} KB; keep it under ${MAX_PAGE_BYTES / 1000} KB (load libraries from a CDN instead of inlining them, and summarise the data)`,
		};
	const given = typeof raw.title === "string" ? raw.title.trim() : "";
	const title = (given || fallbackTitle).slice(0, MAX_PAGE_TITLE);
	return { ok: true, title, html };
}

/** File the page on its task and return its summary. */
export function savePage(
	db: AteamDb,
	taskId: string,
	title: string,
	html: string,
	now = Date.now(),
	fromQuestion = false,
	pageId?: string,
): TaskPage {
	const page: TaskPage = {
		id: pageId ?? randomUUID(),
		title,
		at: now,
		...(fromQuestion ? { fromQuestion } : {}),
	};
	repo.setTaskPage(db, taskId, page, html);
	return page;
}

/** "3 files (4.1 MB)", for what the agent is told. */
export const filesNote = (count: number, bytes: number) =>
	`${count} file${count === 1 ? "" : "s"} (${(bytes / 1_000_000).toFixed(1)} MB)`;

/** show_page: the page appears on the task's panel and in the Lead chat. */
export async function applyShowPage(
	db: AteamDb,
	req: { taskId: string; title?: unknown; html?: unknown; pageId?: unknown; files?: unknown },
	notify: (taskId: string) => void,
	now = Date.now(),
	/** Where the page's files go; without it, a page can have none. */
	pageFiles?: PageFiles,
): Promise<{ ok: boolean; reason: string }> {
	const task = repo.getTask(db, req.taskId);
	if (!task) return { ok: false, reason: `no task ${req.taskId}` };
	if (req.pageId !== undefined && (typeof req.pageId !== "string" || !req.pageId))
		return { ok: false, reason: "pageId must name an existing artifact on this task" };
	if (req.files != null && !pageFiles)
		return { ok: false, reason: "files: this engine cannot serve files beside a page" };
	const pageId = typeof req.pageId === "string" ? req.pageId : randomUUID();

	const show = async (): Promise<{ ok: boolean; reason: string }> => {
		// Read inside the page's lock: a revision builds on the one before it.
		let previous: ReturnType<typeof repo.getTaskPage> = null;
		if (req.pageId !== undefined) {
			previous = repo.getTaskPage(db, task.id, pageId);
			if (!previous || previous.fromQuestion)
				return {
					ok: false,
					reason: "pageId must name an existing artifact on this task, not a question page",
				};
		}
		if (req.html == null && !previous)
			return {
				ok: false,
				reason:
					"html is required for a new page (leave it out only to keep a page's HTML when revising it with pageId)",
			};
		const verdict = validatePage(
			{ title: req.title, html: req.html ?? previous?.html },
			previous?.title ?? "Page",
		);
		if (!verdict.ok) return verdict;
		const at = previous ? Math.max(now, previous.at + 1) : now;
		const staged = pageFiles
			? await pageFiles.stage(pageId, previous?.at, req.files, at, copyRoots(task.worktreePath))
			: null;
		if (staged && !staged.ok) return staged;
		try {
			savePage(db, task.id, verdict.title, verdict.html, at, false, pageId);
		} catch (e) {
			await staged?.staged.abort();
			throw e;
		}
		await staged?.staged.commit();
		repo.updateTask(db, task.id, { isUnread: true });
		notify(task.id);
		const count = staged?.staged.count ?? 0;
		return {
			ok: true,
			reason: `Shown${count ? ` with ${filesNote(count, staged?.staged.bytes ?? 0)}, copied as they are now` : ""}. Artifact id: ${pageId}. The user sees it on this task's panel in Ateam and in the Lead chat if they follow this task (not on the phone yet). Other artifacts stay saved. To revise this artifact, pass its pageId to show_page${count ? ", with files naming only the paths that changed" : ""}. Do not paste the HTML into your reply; say in a line what it shows.`,
		};
	};
	const result = await (pageFiles ? pageFiles.exclusive(pageId, show) : show());
	// After the page's lock is let go: taking from a page waits on its lock.
	if (pageFiles && result.ok && req.files != null) trimPageFiles(db, pageFiles);
	return result;
}

/** tasks:pageFile: a file a task's page loads, as base64, or null. Only the
 *  page's own task names it, at the revision the page is at now. */
export async function readPageFile(
	db: AteamDb,
	pageFiles: PageFiles,
	taskId: string,
	pageId: string,
	path: string,
): Promise<string | null> {
	const meta = repo.getSavedPageMeta(db, pageId);
	if (!meta || meta.taskId !== taskId) return null;
	const bytes = await pageFiles.read(pageId, meta.page.at, path);
	return bytes ? bytes.toString("base64") : null;
}

/** Drop page files no saved page needs (a deleted task's, an interrupted
 *  show's). In the background: nothing waits on freeing the disk. */
export function sweepPageFiles(db: AteamDb, pageFiles: PageFiles): void {
	pageFiles
		.sweep((pageId) => repo.getSavedPageMeta(db, pageId)?.page.at)
		.catch((e) => console.warn("[pages] sweeping page files failed:", e));
}

/** Keep the pages' files within their budget: the oldest pages lose theirs. In
 *  the background, after a show and when the engine starts. */
export function trimPageFiles(db: AteamDb, pageFiles: PageFiles): void {
	pageFiles
		.trim((pageId) => repo.getSavedPageMeta(db, pageId)?.page.at)
		.catch((e) => console.warn("[pages] trimming page files failed:", e));
}

/** The first line of a question as a page title: markdown marks dropped. */
export function titleFrom(text: string): string {
	const line = text.split("\n").find((l) => l.trim()) ?? "";
	return plainLine(line).slice(0, MAX_PAGE_TITLE) || "Question";
}
