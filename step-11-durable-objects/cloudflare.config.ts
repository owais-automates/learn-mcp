import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Local development and tests connect straight to the step-11-dev branch,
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
		name: "learn-mcp-step-11",
		// Today's date in UTC. A local date ahead of UTC is rejected by cf.
		compatibilityDate: "2026-12-14",
		entrypoint,
		env: {
			// The database created with:
			//   cf d1 create --name learn-mcp-step-11-auth
			AUTH_D1: bindings.d1({ id: "242b5195-9e02-4ffa-b144-35635a04242c" }),
			// The namespace created with:
			//   cf kv namespaces create --title learn-mcp-step-11-settings
			SETTINGS: bindings.kv({ id: "0457d0ad09824758b463c176139671e2" }),
			// Workers AI: embeds passages and questions with bge-m3.
			AI: bindings.ai(),
			// Hyperdrive for the shared database (the step-11 branch), with
			// query caching off so a cached page can never cross companies.
			HYPERDRIVE: bindings.hyperdrive({
				id: "54b836c78bb74b69a73cc9c0f9ef4ff7",
				...(localDatabase ? { dev: { connectionString: localDatabase } } : {}),
			}),
			// Hyperdrive for an enterprise company's own database.
			ENTERPRISE_HYPERDRIVE: bindings.hyperdrive({
				id: "ea00147d9073442aa4815b522bfd3e07",
				...(localEnterpriseDatabase ? { dev: { connectionString: localEnterpriseDatabase } } : {}),
			}),
			// Tests set EMBEDDER=test and get the deterministic embedder.
			...(embedder ? { EMBEDDER: bindings.text(embedder) } : {}),
		},
		// The Durable Object class this Worker serves. The /mcp handler is
		// stateless; this object holds one person's draft and write count.
		// Same-Worker classes are reached through ctx.exports.UserState.
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
		},
	},
});
