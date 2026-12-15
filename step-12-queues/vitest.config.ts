import { existsSync, readFileSync } from "node:fs";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

// Make .dev.vars available to cloudflare.config.ts when the test config is
// built, so the Worker's Hyperdrive binding points at the step-12-dev branch
// during tests. Nothing is printed; the file is git-ignored.
if (existsSync(".dev.vars")) {
	for (const line of readFileSync(".dev.vars", "utf8").split("\n")) {
		const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
		if (match && !process.env[match[1]]) process.env[match[1]] = match[2].trim();
	}
}

// Tests use the deterministic embedder and the local AI simulation: no
// network, no Cloudflare login.
process.env.EMBEDDER = "test";

// The suites that need the step-12 Neon branch. Without a database URL
// in .dev.vars they cannot run, so they are skipped with a loud warning
// rather than failing; every other suite (routing, widgets) still runs. A
// placeholder connection string lets the Worker start: nothing connects to it.
const DATABASE_SUITES = ["test/database.test.ts", "test/imports.test.ts", "test/retrieval.test.ts", "test/tenancy/**"];
const hasDatabase = Boolean(process.env.WORKER_DATABASE_URL || process.env.DATABASE_URL);
if (!hasDatabase) {
	process.env.WORKER_DATABASE_URL = "postgresql://no-database:unset@127.0.0.1:9/unset";
	console.warn(
		`\n⚠ No WORKER_DATABASE_URL or DATABASE_URL in .dev.vars: skipping ${DATABASE_SUITES.join(", ")}.\n  These suites, including the cross-tenant suite, must pass before this step is submitted.\n`,
	);
}

export default defineConfig({
	plugins: [cloudflareTest({ config: true, remoteBindings: false })],
	test: hasDatabase ? {} : { exclude: ["**/node_modules/**", ...DATABASE_SUITES] },
});
