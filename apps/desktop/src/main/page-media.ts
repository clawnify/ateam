// What serving a page's files to Chromium needs beyond the bytes (pages.ts): a
// length and byte ranges, and a small cache so a range-reading player costs the
// engine one fetch, not one per range. Imports nothing from Electron, so bun can
// test it.

/** The bytes a Range header asks of a `size`-byte file. "all" when there is
 *  nothing to honour: no header, a form we don't answer (several ranges), an
 *  invalid one (RFC 9110 14.2 says to ignore it), or an empty file. */
export type ByteRange = { start: number; end: number } | "all" | "unsatisfiable";

export function parseRange(header: string | null, size: number): ByteRange {
	const m = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
	if (!m || size === 0) return "all";
	const [, first = "", last = ""] = m;
	if (!first && !last) return "all";
	if (!first) {
		// The last N bytes (a player reading an MP4's index at the end).
		const n = Number(last);
		return n === 0 ? "unsatisfiable" : { start: Math.max(0, size - n), end: size - 1 };
	}
	const start = Number(first);
	if (last && Number(last) < start) return "all"; // an end before its start is invalid
	if (start >= size) return "unsatisfiable";
	return { start, end: last ? Math.min(Number(last), size - 1) : size - 1 };
}

/** The response for a file: whole, or the part a Range asks for. Without a
 *  length and `Accept-Ranges`, Chromium cannot open an MP4 at all ("Format
 *  error"), and a file with its index at the end (most recordings) needs a
 *  ranged read to find it. */
export function fileResponse(
	body: Buffer,
	rangeHeader: string | null,
	headers: Record<string, string>,
): Response {
	const base = { ...headers, "accept-ranges": "bytes" };
	const range = parseRange(rangeHeader, body.length);
	if (range === "unsatisfiable")
		return new Response(null, {
			status: 416,
			headers: { ...base, "content-range": `bytes */${body.length}` },
		});
	if (range === "all")
		return new Response(body, { headers: { ...base, "content-length": String(body.length) } });
	const part = body.subarray(range.start, range.end + 1);
	return new Response(part, {
		status: 206,
		headers: {
			...base,
			"content-range": `bytes ${range.start}-${range.end}/${body.length}`,
			"content-length": String(part.length),
		},
	});
}

/** Files already fetched, kept up to `maxBytes` (oldest out first). Each file is
 *  loaded once however many ask while it loads, and a miss is never kept. */
export class PageFileCache {
	private readonly entries = new Map<string, Buffer>();
	private readonly loading = new Map<string, Promise<Buffer | null>>();
	private bytes = 0;

	constructor(private readonly maxBytes: number) {}

	/** The file under `key`, from the cache or from `load`. A null key (the
	 *  revision is not known) is never cached. */
	get(key: string | null, load: () => Promise<Buffer | null>): Promise<Buffer | null> {
		if (key === null) return load();
		const hit = this.entries.get(key);
		if (hit) {
			this.entries.delete(key);
			this.entries.set(key, hit);
			return Promise.resolve(hit);
		}
		const pending = this.loading.get(key);
		if (pending) return pending;
		const run: Promise<Buffer | null> = load()
			.then((buf) => {
				// Dropped while loading (its page moved on): the caller still gets it.
				if (buf && this.loading.get(key) === run) this.add(key, buf);
				return buf;
			})
			.finally(() => {
				if (this.loading.get(key) === run) this.loading.delete(key);
			});
		this.loading.set(key, run);
		return run;
	}

	/** Forget everything under a key prefix, loads under way included. */
	dropPrefix(prefix: string): void {
		for (const [key, buf] of this.entries)
			if (key.startsWith(prefix)) {
				this.entries.delete(key);
				this.bytes -= buf.length;
			}
		for (const key of this.loading.keys()) if (key.startsWith(prefix)) this.loading.delete(key);
	}

	private add(key: string, buf: Buffer): void {
		if (buf.length > this.maxBytes) return;
		this.entries.set(key, buf);
		this.bytes += buf.length;
		for (const [oldest, old] of this.entries) {
			if (this.bytes <= this.maxBytes) break;
			this.entries.delete(oldest);
			this.bytes -= old.length;
		}
	}
}
