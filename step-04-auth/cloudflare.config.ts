import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-04",
		// Today's date in UTC. A local date ahead of UTC is rejected by cf.
		compatibilityDate: "2026-12-12",
		entrypoint,
		env: {
			// The namespace created with:
			//   cf kv namespaces create --title learn-mcp-step-04-notes
			NOTES: bindings.kv({ id: "ee11f2b1313048328c03ce1b94b22b28" }),
			// The database created with:
			//   cf d1 create learn-mcp-step-04-auth
			// It holds auth data only; notes stay in KV.
			AUTH_D1: bindings.d1({ id: "2eec1fbd-7ccd-49e8-a25b-7f2d3ed110ef" }),
		},
	},
});
