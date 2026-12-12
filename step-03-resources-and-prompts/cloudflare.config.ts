import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-03",
		// Today's date in UTC. A local date ahead of UTC is rejected by cf.
		compatibilityDate: "2026-12-12",
		entrypoint,
		env: {
			// The namespace created with:
			//   cf kv namespaces create --title learn-mcp-step-03-notes
			NOTES: bindings.kv({ id: "a8d7e4d2c18b41c4a5d426db8dd175f8" }),
		},
	},
});
