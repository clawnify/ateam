import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface BrowserGrant {
	host: string;
	device: string;
	// Older development builds recorded only the host alias and paired device.
	issuer?: string;
	worker?: string;
	revoking?: boolean;
}

/** A browser-only revoke must preserve the board link that carries it. */
export class BrowserGrants {
	private readonly path: string;
	constructor(dataDir: string) {
		this.path = join(dataDir, "shared-browser-grants.json");
	}

	list(): BrowserGrant[] {
		try {
			return JSON.parse(readFileSync(this.path, "utf8"));
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw err;
		}
	}

	private write(grants: BrowserGrant[]): void {
		const tmp = `${this.path}.tmp`;
		writeFileSync(tmp, JSON.stringify(grants), { mode: 0o600 });
		renameSync(tmp, this.path);
	}

	set(grant: BrowserGrant, state: "active" | "revoking" | null): void {
		const saved = this.list();
		const prior = saved.find((g) => g.device === grant.device);
		const grants = saved.filter((g) => g.device !== grant.device);
		if (state) grants.push({ ...prior, ...grant, revoking: state === "revoking" || undefined });
		this.write(grants);
	}

	disable(matches: (grant: BrowserGrant) => boolean = () => true): void {
		const grants = this.list();
		let changed = false;
		for (const grant of grants) {
			if (!grant.revoking && matches(grant)) {
				grant.revoking = true;
				changed = true;
			}
		}
		if (changed) this.write(grants);
	}
}
