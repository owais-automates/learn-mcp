import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Local development and tests connect straight to the step-06-dev branch,
// as the least-privilege connector role, so row-level security applies
// locally too. The value comes from the environment (vitest.config.ts reads
// .dev.vars); it is never written into this file, which is committed.
const localDatabase = process.env.WORKER_DATABASE_URL ?? process.env.DATABASE_URL;

export default defineConfig({
	worker: {
		name: "learn-mcp-step-06",
		// Today's date in UTC. A local date ahead of UTC is rejected by cf.
		compatibilityDate: "2026-12-13",
		entrypoint,
		env: {
			// The database created with:
			//   cf d1 create --name learn-mcp-step-06-auth
			// It holds auth data only. Business data lives in Neon.
			AUTH_D1: bindings.d1({ id: "711d8451-c72b-45d6-b2c4-58419b8440f2" }),
			// The Hyperdrive config in front of the step-06 (production) Neon
			// branch, created with caching disabled:
			//   cf hyperdrive create --body hyperdrive.json
			HYPERDRIVE: bindings.hyperdrive({
				id: "d91659ff55b040398c614201a3e0be25",
				...(localDatabase ? { dev: { connectionString: localDatabase } } : {}),
			}),
		},
	},
});
