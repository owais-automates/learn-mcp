import { defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-01",
		// Today's date in UTC. A local date ahead of UTC is rejected by cf.
		compatibilityDate: "2026-12-11",
		entrypoint,
	},
});
