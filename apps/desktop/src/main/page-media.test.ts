import { describe, expect, it } from "bun:test";

import { fileResponse, PageFileCache, parseRange } from "./page-media";

const bytes = (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => i % 251));

describe("parseRange", () => {
	it("reads the three forms a player sends", () => {
		expect(parseRange("bytes=0-99", 1000)).toEqual({ start: 0, end: 99 });
		expect(parseRange("bytes=900-", 1000)).toEqual({ start: 900, end: 999 });
		expect(parseRange("bytes=-100", 1000)).toEqual({ start: 900, end: 999 });
	});

	it("clamps an end past the file, and a suffix longer than it", () => {
		expect(parseRange("bytes=500-5000", 1000)).toEqual({ start: 500, end: 999 });
		expect(parseRange("bytes=-5000", 1000)).toEqual({ start: 0, end: 999 });
	});

	it("is unsatisfiable only when it starts past the end", () => {
		expect(parseRange("bytes=1000-", 1000)).toBe("unsatisfiable");
		expect(parseRange("bytes=2000-3000", 1000)).toBe("unsatisfiable");
		expect(parseRange("bytes=-0", 1000)).toBe("unsatisfiable");
	});

	it("ignores what it does not answer, so the whole file comes back", () => {
		expect(parseRange(null, 1000)).toBe("all");
		expect(parseRange("bytes=0-1,5-6", 1000)).toBe("all"); // several ranges
		expect(parseRange("bytes=9-3", 1000)).toBe("all"); // end before start: invalid
		expect(parseRange("items=0-9", 1000)).toBe("all");
		expect(parseRange("bytes=-", 1000)).toBe("all");
		expect(parseRange("bytes=0-9", 0)).toBe("all"); // an empty file has no ranges
	});
});

describe("fileResponse", () => {
	const headers = { "content-type": "video/mp4" };

	it("gives a whole file its length and says it can be ranged", async () => {
		const r = fileResponse(bytes(10), null, headers);
		expect(r.status).toBe(200);
		expect(r.headers.get("content-length")).toBe("10");
		expect(r.headers.get("accept-ranges")).toBe("bytes");
		expect(r.headers.get("content-type")).toBe("video/mp4");
		expect(Buffer.from(await r.arrayBuffer())).toEqual(bytes(10));
	});

	it("answers a range with 206, its own length and where it sits in the file", async () => {
		const r = fileResponse(bytes(1000), "bytes=-100", headers);
		expect(r.status).toBe(206);
		expect(r.headers.get("content-range")).toBe("bytes 900-999/1000");
		expect(r.headers.get("content-length")).toBe("100");
		expect(Buffer.from(await r.arrayBuffer())).toEqual(bytes(1000).subarray(900));
	});

	it("answers a start past the end with 416 and the size", () => {
		const r = fileResponse(bytes(10), "bytes=50-", headers);
		expect(r.status).toBe(416);
		expect(r.headers.get("content-range")).toBe("bytes */10");
	});

	it("keeps the page's security headers on every answer", () => {
		const csp = { "content-security-policy": "sandbox", "x-content-type-options": "nosniff" };
		for (const range of [null, "bytes=0-1", "bytes=99-"]) {
			const r = fileResponse(bytes(10), range, csp);
			expect(r.headers.get("content-security-policy")).toBe("sandbox");
			expect(r.headers.get("x-content-type-options")).toBe("nosniff");
		}
	});
});

describe("PageFileCache", () => {
	const loader = (buf: Buffer | null) => {
		const calls = { n: 0 };
		return {
			calls,
			load: async () => {
				calls.n++;
				return buf;
			},
		};
	};

	it("loads a file once however many ask, before and after it arrives", async () => {
		const cache = new PageFileCache(100);
		const a = loader(bytes(10));
		const [x, y] = await Promise.all([cache.get("k", a.load), cache.get("k", a.load)]);
		expect(x).toBe(y);
		await cache.get("k", a.load);
		expect(a.calls.n).toBe(1);
	});

	it("never keeps a miss, so a file that appears later is found", async () => {
		const cache = new PageFileCache(100);
		const miss = loader(null);
		expect(await cache.get("k", miss.load)).toBeNull();
		expect(await cache.get("k", miss.load)).toBeNull();
		expect(miss.calls.n).toBe(2);
		const later = loader(bytes(5));
		expect(await cache.get("k", later.load)).not.toBeNull();
	});

	it("does not keep what has no key", async () => {
		const cache = new PageFileCache(100);
		const a = loader(bytes(10));
		await cache.get(null, a.load);
		await cache.get(null, a.load);
		expect(a.calls.n).toBe(2);
	});

	it("drops the least recently used file to stay inside its size", async () => {
		const cache = new PageFileCache(25);
		const [a, b, c] = [loader(bytes(10)), loader(bytes(10)), loader(bytes(10))];
		await cache.get("a", a.load);
		await cache.get("b", b.load);
		await cache.get("a", a.load); // a is now the newer one
		await cache.get("c", c.load); // 30 bytes: b goes
		await cache.get("a", a.load);
		await cache.get("c", c.load);
		expect([a.calls.n, c.calls.n]).toEqual([1, 1]);
		await cache.get("b", b.load);
		expect(b.calls.n).toBe(2);
	});

	it("serves but does not keep a file larger than the whole cache", async () => {
		const cache = new PageFileCache(5);
		const big = loader(bytes(10));
		expect(await cache.get("k", big.load)).toHaveLength(10);
		await cache.get("k", big.load);
		expect(big.calls.n).toBe(2);
	});

	it("forgets a page's files on request, and a load that finishes afterwards stays out", async () => {
		const cache = new PageFileCache(100);
		const old = loader(bytes(10));
		await cache.get("t/p/1/a.png", old.load);
		await cache.get("t/q/1/a.png", old.load);
		cache.dropPrefix("t/p/");
		await cache.get("t/p/1/a.png", old.load);
		await cache.get("t/q/1/a.png", old.load);
		expect(old.calls.n).toBe(3); // p loaded again, q still held

		let release: (b: Buffer) => void = () => {};
		const slow = cache.get("t/p/2/b.png", () => new Promise<Buffer>((r) => (release = r)));
		cache.dropPrefix("t/p/");
		release(bytes(10));
		expect(await slow).toHaveLength(10); // the caller still gets it
		const again = loader(bytes(10));
		await cache.get("t/p/2/b.png", again.load);
		expect(again.calls.n).toBe(1); // but it was not kept
	});
});
