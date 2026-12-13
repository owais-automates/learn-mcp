import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Local development and tests connect straight to the step-08-dev branch,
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
		name: "learn-mcp-step-08",
		// Today's date in UTC. A local date ahead of UTC is rejected by cf.
		compatibilityDate: "2026-12-13",
		entrypoint,
		env: {
			// The database created with:
			//   cf d1 create --name learn-mcp-step-08-auth
			AUTH_D1: bindings.d1({ id: "90d7923f-1dce-4ccf-8bfe-9153eaafe513" }),
			// The namespace created with:
			//   cf kv namespaces create --title learn-mcp-step-08-settings
			SETTINGS: bindings.kv({ id: "1f408b8f140b4cb1986ef939874af17e" }),
			// Workers AI: embeds passages and questions with bge-m3.
			AI: bindings.ai(),
			// Hyperdrive for the shared database (the step-08 branch).
			HYPERDRIVE: bindings.hyperdrive({
				id: "946b5840e2554981813c324b0935500b",
				...(localDatabase ? { dev: { connectionString: localDatabase } } : {}),
			}),
			// Hyperdrive for an enterprise company's own database.
			ENTERPRISE_HYPERDRIVE: bindings.hyperdrive({
				id: "4682ed43edce4b34958886fce70dcbcc",
				...(localEnterpriseDatabase ? { dev: { connectionString: localEnterpriseDatabase } } : {}),
			}),
			// Tests set EMBEDDER=test and get the deterministic embedder.
			...(embedder ? { EMBEDDER: bindings.text(embedder) } : {}),
		},
	},
});
