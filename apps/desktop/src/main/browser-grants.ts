import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface Grant {
	host: string;
	device: string;
	revoking?: boolean;
}

/** Machine-local grants issued or explicitly revoked by this Mac. The pairing ID
 *  ensures a delayed revoke cannot affect a new device paired under the old name. */
export class BrowserGrants {
	private readonly path: string;
	constructor(dataDir: string) {
		this.path = join(dataDir, "shared-browser-grants.json");
	}

	list(): Grant[] {
		try {
			return JSON.parse(readFileSync(this.path, "utf8"));
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw err;
		}
	}

	private write(grants: Grant[]): void {
		const tmp = `${this.path}.tmp`;
		writeFileSync(tmp, JSON.stringify(grants), { mode: 0o600 });
		renameSync(tmp, this.path);
	}

	set(host: string, device: string, state: "active" | "revoking" | null): void {
		const grants = this.list().filter((g) => g.host !== host || g.device !== device);
		if (state) grants.push({ host, device, ...(state === "revoking" && { revoking: true }) });
		this.write(grants);
	}

	disable(): void {
		const grants = this.list().map((g) => ({ ...g, revoking: true }));
		this.write(grants);
	}

	async flush(revoke: (host: string, device: string) => Promise<boolean>): Promise<void> {
		await Promise.all(
			this.list()
				.filter((g) => g.revoking)
				.map(async (grant) => {
					if (await revoke(grant.host, grant.device)) this.set(grant.host, grant.device, null);
				}),
		);
	}
}
