import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Local development and tests connect straight to the step-09-dev branch,
// as the least-privilege connector role, so row-level security applies
// locally too. The value comes from the environment (vitest.config.ts reads
// .dev.vars); it is never written into this file, which is committed.
const localDatabase = process.env.WORKER_DATABASE_URL ?? process.env.DATABASE_URL;
// The enterprise tier's own database, for testing the dedicated route locally.
const localEnterpriseDatabase = process.env.ENTERPRISE_CONNECTOR_URL ?? localDatabase;
// Tests use the deterministic embedder: no network, no Cloudflare login.
const embedder = process.env.EMBEDDER;

export default defineConfig({
	worker: {
		name: "learn-mcp-step-09",
		// Today's date in UTC. A local date ahead of UTC is rejected by cf.
		compatibilityDate: "2026-12-13",
		entrypoint,
		env: {
			// The database created with:
			//   cf d1 create --name learn-mcp-step-09-auth
			AUTH_D1: bindings.d1({ id: "02838116-c959-4599-9b09-57a0f98afbfa" }),
			// The namespace created with:
			//   cf kv namespaces create --title learn-mcp-step-09-settings
			SETTINGS: bindings.kv({ id: "b8d82d6c0bd443298b52f60718418dcb" }),
			// Workers AI: embeds passages and questions with bge-m3.
			AI: bindings.ai(),
			// Hyperdrive for the shared database (the step-09 branch), with
			// query caching off so a cached page can never cross companies.
			HYPERDRIVE: bindings.hyperdrive({
				id: "9536bd564d11459aacb1b2229e4dafe4",
				...(localDatabase ? { dev: { connectionString: localDatabase } } : {}),
			}),
			// Hyperdrive for an enterprise company's own database.
			ENTERPRISE_HYPERDRIVE: bindings.hyperdrive({
				id: "7a3e554ebda141179dcc20ae158e2664",
				...(localEnterpriseDatabase ? { dev: { connectionString: localEnterpriseDatabase } } : {}),
			}),
			// Tests set EMBEDDER=test and get the deterministic embedder.
			...(embedder ? { EMBEDDER: bindings.text(embedder) } : {}),
		},
	},
});
