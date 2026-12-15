import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// One oversized CSV is split into small batches, and each batch is one queue
// message, so this is the shape the consumer sees. It matches ImportMessage
// in src/imports.ts.
type ImportMessage = {
	orgId: string;
	userId: string;
	requestId: string;
	importId: string;
	rows: Array<{
		rowNumber: number;
		customer: string;
		orderedOn: string;
		productId: string;
		quantity: string;
	}>;
};

// Local development and tests connect straight to the step-12 Neon branch,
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
		name: "learn-mcp-step-12",
		// Today's date in UTC. A local date ahead of UTC is rejected by cf.
		compatibilityDate: "2026-12-15",
		entrypoint,
		env: {
			// The database created with:
			//   cf d1 create --name learn-mcp-step-12-auth
			AUTH_D1: bindings.d1({ id: "6fbb4115-7b7a-4857-983f-3cdc855ff1b1" }),
			// The namespace created with:
			//   cf kv namespaces create --title learn-mcp-step-12-settings
			SETTINGS: bindings.kv({ id: "879d24b9825248b287e7059196f523f9" }),
			// Workers AI: embeds passages and questions with bge-m3.
			AI: bindings.ai(),
			// The producer binding: the import tool sends batches here with
			// env.ORDER_IMPORTS.send(...) and answers at once.
			ORDER_IMPORTS: bindings.queue<ImportMessage>({ name: "learn-mcp-step-12-order-imports" }),
			// Hyperdrive for the shared database (the step-12 branch), with
			// query caching off so a cached page can never cross companies.
			HYPERDRIVE: bindings.hyperdrive({
				id: "14de42ad5f6247549004fddd5f039825",
				...(localDatabase ? { dev: { connectionString: localDatabase } } : {}),
			}),
			// Hyperdrive for an enterprise company's own database.
			ENTERPRISE_HYPERDRIVE: bindings.hyperdrive({
				id: "36d2a8008ff34ebaa893918cdb4651e2",
				...(localEnterpriseDatabase ? { dev: { connectionString: localEnterpriseDatabase } } : {}),
			}),
			// Tests set EMBEDDER=test and get the deterministic embedder.
			...(embedder ? { EMBEDDER: bindings.text(embedder) } : {}),
		},
		// The queue this Worker consumes. One message is one batch of rows.
		// The dead-letter queue takes messages that keep failing, and a second
		// consumer (same queue() handler, chosen by batch.queue) marks those
		// rows failed so the import still finishes.
		triggers: [
			triggers.queue({
				name: "learn-mcp-step-12-order-imports",
				deadLetterQueue: "learn-mcp-step-12-order-imports-dlq",
				// Small batches keep each database transaction short.
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				// Three tries, a minute apart, then the dead-letter queue.
				maxRetries: 3,
				retryDelay: 60,
			}),
			triggers.queue({
				name: "learn-mcp-step-12-order-imports-dlq",
			}),
		],
		// The Durable Object class this Worker serves. The /mcp handler is
		// stateless; this object holds one person's draft and write count.
		// Same-Worker classes are reached through ctx.exports.UserState.
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
		},
	},
});
