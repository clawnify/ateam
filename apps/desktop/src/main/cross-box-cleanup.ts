import type { AteamDb } from "@ateam/db";
import type { BoxLinkDTO } from "@ateam/protocol";
import { sql } from "drizzle-orm";

export interface BoardLinkRemoval {
	key: string;
	source: string;
	source_id: string | null;
	target: string;
	device: string | null;
	issuer: string | null;
	source_done: number;
	target_done: number;
}

/** A paired v30 link already has a unique grant ID. v42 also identifies open
 * links. An unpaired legacy link has no durable identity across reconnects. */
export function linkKey(link: BoxLinkDTO): string | null {
	return link.device ? `device/${link.device}` : link.id ? `link/${link.id}` : null;
}

export class CrossBoxCleanup {
	constructor(private readonly db: AteamDb) {}

	observe(source: string, identity: string | undefined, links: BoxLinkDTO[]): void {
		this.db.transaction((tx) => {
			for (const link of links) {
				const key = linkKey(link);
				if (!key) continue;
				tx.run(sql`INSERT INTO board_link_cleanup (key, source, source_id, target, device)
					VALUES (${key}, ${source}, ${identity ?? null}, ${link.name}, ${link.device})
					ON CONFLICT(key) DO UPDATE SET source = excluded.source, source_id = coalesce(excluded.source_id, source_id),
						target = excluded.target
					WHERE removing = 0 AND (source != excluded.source OR target != excluded.target
						OR (excluded.source_id IS NOT NULL AND source_id IS NOT excluded.source_id))`);
			}
		});
	}

	disable(): void {
		this.db.run(
			sql`UPDATE board_link_cleanup SET removing = 1, target_done = (device IS NULL) WHERE removing = 0`,
		);
	}

	/** The source confirmed which links it replaced while provisioning. */
	replaced(before: BoxLinkDTO[], after: BoxLinkDTO[]): void {
		const kept = new Set(after.map(linkKey));
		this.db.transaction((tx) => {
			for (const link of before) {
				const key = linkKey(link);
				if (key && !kept.has(key))
					tx.run(sql`UPDATE board_link_cleanup SET removing = 1, source_done = 1,
						target_done = (target_done OR device IS NULL) WHERE key = ${key}`);
			}
		});
	}

	pending(): BoardLinkRemoval[] {
		return this.db.all<BoardLinkRemoval>(sql`SELECT * FROM board_link_cleanup WHERE removing = 1`);
	}

	sourceDone(rows: BoardLinkRemoval[]): void {
		this.db.transaction((tx) => {
			for (const row of rows)
				tx.run(sql`UPDATE board_link_cleanup SET source_done = 1 WHERE key = ${row.key}`);
		});
	}

	issuer(key: string, identity: string): void {
		this.db.run(sql`UPDATE board_link_cleanup SET issuer = ${identity} WHERE key = ${key}`);
	}

	targetDone(row: BoardLinkRemoval): void {
		this.db.run(sql`UPDATE board_link_cleanup SET target_done = 1 WHERE key = ${row.key}`);
	}

	prune(): void {
		this.db.run(
			sql`DELETE FROM board_link_cleanup WHERE removing = 1 AND source_done AND target_done`,
		);
	}
}
