import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { DatabaseSync } from "node:sqlite";

/**
 * Config used only by `npx auth generate` to print the SQL schema for D1.
 * It cannot import `cloudflare:workers`, so it leaves out the D1 binding and
 * uses placeholder values. Keep its plugin list in step with src/auth.ts.
 */
export const auth = betterAuth({
	appName: "Stockroom notes",
	baseURL: "https://learn-mcp-step-10.example.workers.dev",
	secret: "cli-only-placeholder-secret-0123456789abcdef",
	database: new DatabaseSync(":memory:"),
	emailAndPassword: { enabled: true },
	plugins: [
		organization(),
		jwt({ disableSettingJwtHeader: true }),
		mcp({
			loginPage: "/sign-in",
			consentPage: "/consent",
			resource: "https://learn-mcp-step-10.example.workers.dev/mcp",
		}),
		cimd({
			fetchClientMetadataResource: async () => new Response("", { status: 304 }),
			metadataProfile: "mcp-2026-07-28",
		}),
	],
});
