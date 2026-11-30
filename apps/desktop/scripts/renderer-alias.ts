import { join } from "node:path";
import type { BunPlugin } from "bun";

export const rendererAlias: BunPlugin = {
	name: "renderer-alias",
	setup(builder) {
		builder.onResolve({ filter: /^@\// }, ({ path }) => ({
			path: Bun.resolveSync(
				join(import.meta.dir, "../src/renderer/src", path.slice(2)),
				import.meta.dir,
			),
		}));
	},
};
