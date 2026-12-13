import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Local development and tests connect straight to the step-07-dev branch,
// as the least-privilege connector role, so row-level security applies
// locally too. The value comes from the environment (vitest.config.ts reads
// .dev.vars); it is never written into this file, which is committed.
const localDatabase = process.env.WORKER_DATABASE_URL ?? process.env.DATABASE_URL;
// The enterprise tier's own database, for testing the dedicated route locally.
const localEnterpriseDatabase = process.env.ENTERPRISE_CONNECTOR_URL ?? localDatabase;

export default defineConfig({
	worker: {
		name: "learn-mcp-step-07",
		// Today's date in UTC. A local date ahead of UTC is rejected by cf.
		compatibilityDate: "2026-12-13",
		entrypoint,
		env: {
			// The database created with:
			//   cf d1 create --name learn-mcp-step-07-auth
			// It holds auth data only. Business data lives in Neon.
			AUTH_D1: bindings.d1({ id: "4598797c-a3a0-4fe9-80fd-cd9eb6f81f64" }),
			// The namespace created with:
			//   cf kv namespaces create --title learn-mcp-step-07-settings
			// It caches each company's settings under org:<orgId>:settings.
			SETTINGS: bindings.kv({ id: "9461d6d0921d499a96181178434feea8" }),
			// Hyperdrive for the shared database (the step-07 branch).
			HYPERDRIVE: bindings.hyperdrive({
				id: "cbada8dbab844e1587429d51d9d0d0cb",
				...(localDatabase ? { dev: { connectionString: localDatabase } } : {}),
			}),
			// Hyperdrive for an enterprise company's own database (the
			// step-07-enterprise branch). One config per database.
			ENTERPRISE_HYPERDRIVE: bindings.hyperdrive({
				id: "fe55c738134e44ee8dda276df23d3d56",
				...(localEnterpriseDatabase ? { dev: { connectionString: localEnterpriseDatabase } } : {}),
			}),
		},
	},
});
