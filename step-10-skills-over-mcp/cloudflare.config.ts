import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Local development and tests connect straight to the step-10-dev branch,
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
		name: "learn-mcp-step-10",
		// Today's date in UTC. A local date ahead of UTC is rejected by cf.
		compatibilityDate: "2026-12-13",
		entrypoint,
		env: {
			// The database created with:
			//   cf d1 create --name learn-mcp-step-10-auth
			AUTH_D1: bindings.d1({ id: "299a4af8-dd6f-4b41-9725-93b27bb6c462" }),
			// The namespace created with:
			//   cf kv namespaces create --title learn-mcp-step-10-settings
			SETTINGS: bindings.kv({ id: "da1949f54ed54f47bee7f2135dc5b6e4" }),
			// Workers AI: embeds passages and questions with bge-m3.
			AI: bindings.ai(),
			// Hyperdrive for the shared database (the step-10 branch), with
			// query caching off so a cached page can never cross companies.
			HYPERDRIVE: bindings.hyperdrive({
				id: "9c070ad0dca84038b7e376248d9d1aa3",
				...(localDatabase ? { dev: { connectionString: localDatabase } } : {}),
			}),
			// Hyperdrive for an enterprise company's own database.
			ENTERPRISE_HYPERDRIVE: bindings.hyperdrive({
				id: "9c4f98c12fe549dcb41e4651eb808bdb",
				...(localEnterpriseDatabase ? { dev: { connectionString: localEnterpriseDatabase } } : {}),
			}),
			// Tests set EMBEDDER=test and get the deterministic embedder.
			...(embedder ? { EMBEDDER: bindings.text(embedder) } : {}),
		},
	},
});
