import { existsSync, readFileSync } from "node:fs";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

// Make .dev.vars available to cloudflare.config.ts when the test config is
// built, so the Worker's Hyperdrive binding points at the step-08-dev branch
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

export default defineConfig({
	plugins: [cloudflareTest({ config: true, remoteBindings: false })],
});
