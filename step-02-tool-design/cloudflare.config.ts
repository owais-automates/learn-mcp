import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-02",
		// Today's date in UTC. A local date ahead of UTC is rejected by cf.
		compatibilityDate: "2026-12-11",
		entrypoint,
		env: {
			// The namespace created with:
			//   cf kv namespaces create --title learn-mcp-step-02-notes
			NOTES: bindings.kv({ id: "9b56e43ae7224ede96855a03bafdfdd6" }),
		},
	},
});
