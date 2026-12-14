import type { Client } from "pg";
import { forTenant } from "./db";

/**
 * A tenant is one customer company, resolved once per request from the
 * verified token. No tool ever builds one from its own input.
 */
export type Tenant = {
	orgId: string;
	userId: string;
	role: "member" | "admin";
	tier: "shared" | "enterprise";
};

/**
 * What background work carries: queue messages, Workflow params, tasks and
 * events. The handler re-checks it before acting (later steps use it).
 */
export type TenantEnvelope = {
	orgId: string;
	userId: string;
	requestId: string;
};

/** A KV key that can never collide with another company's: org:<orgId>:<parts>. */
export function tenantKey(tenant: Pick<Tenant, "orgId">, ...parts: string[]): string {
	return ["org", tenant.orgId, ...parts].join(":");
}

/**
 * A Durable Object name from the verified company, never from tool input.
 * With no parts it names one object per company (`org:<orgId>`); with parts
 * it names a smaller piece of it (`org:<orgId>:user:<userId>`).
 */
export function tenantObjectName(tenant: Pick<Tenant, "orgId">, ...parts: string[]): string {
	return ["org", tenant.orgId, ...parts].join(":");
}

/**
 * The signed-in person's own object. Two people with the same user ID in
 * different companies get different names, so they never share storage.
 */
export function userObjectName(tenant: Pick<Tenant, "orgId" | "userId">): string {
	return tenantObjectName(tenant, "user", tenant.userId);
}

export type TenantBindings = {
	HYPERDRIVE: Hyperdrive;
	ENTERPRISE_HYPERDRIVE: Hyperdrive;
};

/**
 * The tenant router: the one place that turns a company into a database
 * connection. Shared-tier companies use the shared Hyperdrive config;
 * enterprise companies use their own. Tool code never calls this, so no
 * tool knows which tier it is serving.
 */
export function companyDatabase(env: TenantBindings, tenant: Pick<Tenant, "tier">): string {
	return tenant.tier === "enterprise"
		? env.ENTERPRISE_HYPERDRIVE.connectionString
		: env.HYPERDRIVE.connectionString;
}

/**
 * The data layer every tool uses: route to the company's database, set the
 * company for one transaction, run the work. The tool sees a client, not a
 * tier.
 */
export async function forCompany<T>(
	env: TenantBindings,
	tenant: Tenant,
	work: (client: Client) => Promise<T>,
): Promise<T> {
	return forTenant(companyDatabase(env, tenant), tenant.orgId, work);
}

/**
 * Resolve the tenant from a verified token: membership and role from D1 (now,
 * not from the token), tier from the shared database.
 *
 * A removed member or a closed company fails here on the next call, even
 * while their token is still valid.
 */
export async function resolveTenant(options: {
	authDb: D1Database;
	sharedDatabaseUrl: string;
	userId: string;
	orgId: string;
}): Promise<Tenant | { error: string }> {
	const { authDb, sharedDatabaseUrl, userId, orgId } = options;

	// Membership decides which company a call may touch; the role decides
	// what it may do there. Both are read fresh on every request.
	const member = await authDb
		.prepare('SELECT role FROM member WHERE "organizationId" = ? AND "userId" = ? LIMIT 1')
		.bind(orgId, userId)
		.first<{ role: string }>();

	if (!member) {
		return {
			error:
				"You are not a member of this company any more. Reconnect the app and choose a company you belong to.",
		};
	}

	// The tier is routing information, keyed by the verified company. A
	// company with no row is on the shared plan.
	const tier = await forTenant(sharedDatabaseUrl, orgId, async (client) => {
		const result = await client.query<{ tier: "shared" | "enterprise" }>(
			"SELECT tier FROM tenants WHERE org_id = $1",
			[orgId],
		);
		return result.rows[0]?.tier ?? "shared";
	});

	return {
		orgId,
		userId,
		role: member.role === "admin" ? "admin" : "member",
		tier,
	};
}
