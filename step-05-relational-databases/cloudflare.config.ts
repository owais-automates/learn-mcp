import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-05",
		// Today's date in UTC. A local date ahead of UTC is rejected by cf.
		compatibilityDate: "2026-12-13",
		entrypoint,
		env: {
			// The database created with:
			//   cf d1 create --name learn-mcp-step-05-auth
			// It holds auth data only. Business data (sales) lives in Neon,
			// reached through the DATABASE_URL secret.
			AUTH_D1: bindings.d1({ id: "f82c07cd-9dda-4e11-bb7c-000227af1a0b" }),
		},
	},
});
