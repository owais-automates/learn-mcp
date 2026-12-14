import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-transport";

// The Worker this step deploys. Anything that is not a loopback or
// *.workers.dev origin (a custom domain, for example) falls back to it, so a
// request can never make the server mint tokens for an origin we do not own.
export const DEPLOYED_ORIGIN = "https://learn-mcp-step-11.owais-automates.workers.dev";

export type AuthEnv = {
	AUTH_D1: D1Database;
	BETTER_AUTH_SECRET: string;
};

type Auth = ReturnType<typeof createAuth>;

// Better Auth reads its own base URL from the instance, and `requireMcpAuth`
// signs and checks the resource against it, so each origin gets its own
// instance. A Worker isolate lives for minutes, not for ever. Fresh instances
// per request prevent cross-request promise leaks on Cloudflare Workers.
export function getAuth(env: AuthEnv, requestUrl: string): Auth {
	const origin = resolveOrigin(requestUrl);
	return createAuth(env, origin);
}

/** The origin this request may use. Local dev is allowed; anything else is pinned. */
export function resolveOrigin(requestUrl: string): string {
	let url: URL;
	try {
		url = new URL(requestUrl);
	} catch {
		return DEPLOYED_ORIGIN;
	}
	const loopback =
		url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
	if (loopback) return url.origin;
	if (url.hostname.endsWith(".workers.dev")) return url.origin;
	return DEPLOYED_ORIGIN;
}

function createAuth(env: AuthEnv, origin: string) {
	// The protected resource identifier. `requireMcpAuth` must be given exactly
	// this string, or the audience check in every access token fails.
	const resource = `${origin}/mcp`;

	return betterAuth({
		appName: "Stockroom notes",
		baseURL: origin,
		secret: env.BETTER_AUTH_SECRET,
		// The auth database: D1 holds users, sessions, memberships and OAuth
		// clients. Business data lives in KV (and, from step 5, Neon).
		database: env.AUTH_D1,
		trustedOrigins: [origin],
		emailAndPassword: {
			// Everyone signing in for the first time registers with an email and
			// a password. Real deployments add SSO here; the step 4 README shows
			// the optional `@better-auth/sso` path.
			enabled: true,
			minPasswordLength: 8,
			autoSignIn: true,
		},
		advanced: {
			// The Worker sits behind Cloudflare, so the client IP is in
			// `cf-connecting-ip`, not in X-Forwarded-For.
			ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
		},
		databaseHooks: {
			user: {
				create: {
					// Every user belongs to a company from their first sign-in. A
					// brand-new user has nobody to invite them yet, so they get a
					// personal company and the `admin` role in it.
					after: async (user, ctx) => {
						if (!ctx) return;
						const adapter = ctx.context.adapter;
						const now = new Date();
						const name = `${user.name || user.email.split("@")[0]}'s company`;
						try {
							// The adapter chooses the organization id, so the member row
							// must use the row it returns. Reusing an id we invented
							// would break the foreign key and leave the person with no
							// company.
							const organization = await adapter.create<{ id: string }>({
								model: "organization",
								data: {
									name,
									slug: `company-${crypto.randomUUID().slice(0, 8)}`,
									createdAt: now,
								},
							});
							await adapter.create({
								model: "member",
								data: {
									id: crypto.randomUUID(),
									organizationId: organization.id,
									userId: user.id,
									role: "admin",
									createdAt: now,
								},
							});
							// Sign-up creates the session in the same transaction, before
							// this hook runs, so point that session at the new company
							// now. Without this the first token has no company claim.
							await env.AUTH_D1.prepare(
								'UPDATE session SET "activeOrganizationId" = ? WHERE "userId" = ? AND "activeOrganizationId" IS NULL',
							)
								.bind(organization.id, user.id)
								.run();
						} catch (error) {
							// A failure here must not leave a user who can never sign
							// in usefully; the sign-in still succeeds, and the tenant
							// lookup below reports the missing company clearly.
							console.error("Could not create the personal company", error);
						}
					},
				},
			},
			session: {
				create: {
					// The organization a session acts for is chosen once, at sign-in,
					// and written to the session. The token's company claim comes
					// from this session value, never from a tool argument.
					before: async (session, ctx) => {
						if (!ctx) return;
						const members = await ctx.context.adapter.findMany<{
							organizationId: string;
						}>({
							model: "member",
							where: [{ field: "userId", value: session.userId }],
							limit: 1,
						});
						const activeOrganizationId = members[0]?.organizationId;
						if (!activeOrganizationId) return;
						return { data: { ...session, activeOrganizationId } };
					},
				},
			},
		},
		plugins: [
			// Companies and roles: the `member` and `organization` tables and the
			// `activeOrganizationId` on each session.
			organization(),
			// The jwt plugin makes Better Auth's OAuth provider issue signed JWT
			// access tokens, which `requireMcpAuth` verifies against this
			// instance's keys. The `set-auth-jwt` header is for browser clients
			// reading the session; MCP clients do not need it.
			jwt({ disableSettingJwtHeader: true }),
			// `mcp()` is the whole OAuth 2.1 server: it publishes the discovery
			// documents, binds tokens to the MCP resource, and serves the RFC 9728
			// protected-resource metadata. Because it owns the OAuth provider, we
			// must not add `oauthProvider()` as well.
			mcp({
				resource,
				loginPage: "/sign-in",
				consentPage: "/consent",
				postLogin: {
					// One company per user in this step, so there is nothing to pick.
					page: "/consent",
					shouldRedirect: () => false,
					// Consent is stored per company, and this value becomes the
					// `referenceId` the token claim is built from.
					consentReferenceId: ({ session }) =>
						(session.activeOrganizationId as string | undefined) || undefined,
				},
				// Put the company into the access token. The token is audited to the
				// resource and signed, so a tool can trust these claims after
				// `requireMcpAuth` has verified them.
				customAccessTokenClaims: ({ referenceId }) =>
					referenceId ? { org_id: referenceId } : {},
			}),
			// Client ID Metadata Documents: the 2026-07-28 spec's preferred client
			// registration. Claude and ChatGPT both identify themselves with a URL
			// to their own metadata JSON; this plugin fetches and validates it.
			cimd({
				fetchClientMetadataResource,
				metadataProfile: "mcp-2026-07-28",
			}),
		],
	});
}

export type { Auth };
