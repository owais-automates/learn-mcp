import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { listOrders } from "../../src/index";
import { forTenant } from "../../src/db";
import { companyDatabase, resolveTenant, tenantKey, tenantObjectName, userObjectName } from "../../src/tenant";

// The cross-tenant suite: act as one company and try every way across the
// line to another. Every attempt must fail. It runs against the
// step-11-dev database through the Hyperdrive binding's local connection
// string (vitest.config.ts reads .dev.vars) as the mcp_connector role.

const COMPANY_A = "tenancy-company-a";
const COMPANY_B = "tenancy-company-b";
const USER = "tenancy-user";
const TIMEOUT = 180_000;

function connect(): Client {
	const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
	client.on("error", (error) => console.error("Postgres client error", error));
	return client;
}

async function setTenant(client: Client, orgId: string): Promise<void> {
	await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}

/** The auth tables this suite needs, in the local D1 simulation. */
async function authTables(): Promise<void> {
	await env.AUTH_D1.batch([
		env.AUTH_D1.prepare(
			`CREATE TABLE IF NOT EXISTS organization (id TEXT PRIMARY KEY, name TEXT NOT NULL)`,
		),
		env.AUTH_D1.prepare(
			`CREATE TABLE IF NOT EXISTS member (id TEXT PRIMARY KEY, "organizationId" TEXT NOT NULL, "userId" TEXT NOT NULL, role TEXT, "createdAt" DATE)`,
		),
	]);
}

async function clearAuthFixtures(): Promise<void> {
	await env.AUTH_D1.batch([
		env.AUTH_D1.prepare(`DELETE FROM member WHERE "userId" = ?`).bind(USER),
		env.AUTH_D1.prepare(`DELETE FROM organization WHERE id IN (?, ?)`).bind(COMPANY_A, COMPANY_B),
	]);
}

async function insertMember(orgId: string, role: string): Promise<void> {
	await env.AUTH_D1.prepare(
		`INSERT INTO organization (id, name) VALUES (?, ?)`,
	).bind(orgId, `Tenancy ${orgId.slice(-1).toUpperCase()}`).run();
	await env.AUTH_D1.prepare(
		`INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES (?, ?, ?, ?, ?)`,
	).bind(crypto.randomUUID(), orgId, USER, role, new Date().toISOString()).run();
}

/** One consistent set of rows per company; the ids carry the company. */
async function insertFixtures(client: Client, org: string): Promise<void> {
	const suffix = org.slice(-1);
	await setTenant(client, org);
	await client.query(
		`INSERT INTO customers (org_id, customer_id, name, email, city)
		 VALUES ($1, $2, $3, $4, 'Tenancy City') ON CONFLICT DO NOTHING`,
		[org, `tc-${suffix}`, `Tenancy Customer ${suffix.toUpperCase()}`, `${org}@example.com`],
	);
	await client.query(
		`INSERT INTO categories (org_id, category_id, name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
		[org, `tcat-${suffix}`, `Tenancy Category ${suffix}`],
	);
	await client.query(
		`INSERT INTO products (org_id, product_id, category_id, name, unit_price)
		 VALUES ($1, $2, $3, $4, 100) ON CONFLICT DO NOTHING`,
		[org, `tp-${suffix}`, `tcat-${suffix}`, `Tenancy Product ${suffix}`],
	);
	await client.query(
		`INSERT INTO orders (org_id, order_id, customer_id, ordered_on)
		 VALUES ($1, $2, $3, '2026-03-01') ON CONFLICT DO NOTHING`,
		[org, `to-${suffix}`, `tc-${suffix}`],
	);
	await client.query(
		`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
		 VALUES ($1, $2, $3, 1, 100) ON CONFLICT DO NOTHING`,
		[org, `to-${suffix}`, `tp-${suffix}`],
	);
}

describe("Tenant helpers", () => {
	it("put the company in every key and name", () => {
		const a = { orgId: COMPANY_A };
		const b = { orgId: COMPANY_B };

		expect(tenantKey(a, "settings")).toBe(`org:${COMPANY_A}:settings`);
		expect(tenantKey(a, "settings")).not.toBe(tenantKey(b, "settings"));
		expect(tenantObjectName(a)).toBe(`org:${COMPANY_A}`);
		expect(tenantObjectName(a)).not.toBe(tenantObjectName(b));

		// A person's Durable Object carries the company too, so the same user
		// ID in another company never reaches this person's draft.
		expect(userObjectName({ orgId: COMPANY_A, userId: "u-1" })).toBe(`org:${COMPANY_A}:user:u-1`);
		expect(userObjectName({ orgId: COMPANY_A, userId: "u-1" })).not.toBe(
			userObjectName({ orgId: COMPANY_B, userId: "u-1" }),
		);
		expect(tenantObjectName(a, "quota")).toBe(`org:${COMPANY_A}:quota`);
	});

	it("route each tier to its own database, and only there", () => {
		const env = {
			HYPERDRIVE: { connectionString: "shared-db" },
			ENTERPRISE_HYPERDRIVE: { connectionString: "enterprise-db" },
		} as never;

		expect(companyDatabase(env, { tier: "shared" })).toBe("shared-db");
		expect(companyDatabase(env, { tier: "enterprise" })).toBe("enterprise-db");
	});
});

describe("Cross-tenant attempts", () => {
	it(
		"a guessed order ID returns nothing",
		{ timeout: TIMEOUT },
		async () => {
			const client = connect();
			await client.connect();
			try {
				await client.query("BEGIN");
				await insertFixtures(client, COMPANY_A);
				await insertFixtures(client, COMPANY_B);

				await setTenant(client, COMPANY_A);
				const guessed = await client.query(
					"SELECT * FROM orders WHERE order_id = $1",
					[`to-${COMPANY_B.slice(-1)}`],
				);
				expect(guessed.rows.length, "guessing another company's order ID must find nothing").toBe(0);

				await client.query("ROLLBACK");
			} finally {
				await client.end();
			}
		},
	);

	it(
		"a query with its WHERE clause removed still returns only the caller's rows",
		{ timeout: TIMEOUT },
		async () => {
			const client = connect();
			await client.connect();
			try {
				await client.query("BEGIN");
				await insertFixtures(client, COMPANY_A);
				await insertFixtures(client, COMPANY_B);

				await setTenant(client, COMPANY_A);
				// The planted bug: no org filter at all. RLS must still block.
				const rows = await client.query<{ org_id: string }>("SELECT org_id FROM orders");
				expect(rows.rows.length).toBeGreaterThan(0);
				expect(rows.rows.every((row) => row.org_id === COMPANY_A)).toBe(true);

				const customers = await client.query<{ name: string }>("SELECT name FROM customers");
				expect(customers.rows.some((row) => row.name.includes("B"))).toBe(false);

				await client.query("ROLLBACK");
			} finally {
				await client.end();
			}
		},
	);

	it("KV keys are company-scoped, so one company never reads another's cache", async () => {
		const keyA = tenantKey({ orgId: COMPANY_A }, "settings");
		const keyB = tenantKey({ orgId: COMPANY_B }, "settings");

		await env.SETTINGS.put(keyA, JSON.stringify({ currency: "AAA" }));
		try {
			expect(await env.SETTINGS.get(keyB)).toBeNull();
			expect(await env.SETTINGS.get(keyA)).toContain("AAA");
		} finally {
			await env.SETTINGS.delete(keyA);
		}
	});

	it(
		"a tool asked for another company's customer returns no orders",
		{ timeout: TIMEOUT },
		async () => {
			const client = connect();
			await client.connect();
			try {
				await client.query("BEGIN");
				await insertFixtures(client, COMPANY_A);
				await insertFixtures(client, COMPANY_B);
				await client.query("COMMIT");

				const ctx = {
					authDb: env.AUTH_D1,
					settingsCache: env.SETTINGS,
					tenant: { orgId: COMPANY_A, userId: USER, role: "admin" as const, tier: "shared" as const },
					auth: undefined as never,
					companyData: <T,>(work: (client: Client) => Promise<T>) =>
						forTenant(env.HYPERDRIVE.connectionString, COMPANY_A, work),
				};

				// The filter names company B's customer; company A must get nothing.
				const page = await listOrders(ctx as never, { customer: "Tenancy Customer B", limit: 10 });
				expect(page.orders.length).toBe(0);
			} finally {
				await client.query("BEGIN");
				for (const org of [COMPANY_A, COMPANY_B]) {
					await setTenant(client, org);
					for (const table of ["order_items", "orders", "products", "categories", "customers"]) {
						await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [org]);
					}
				}
				await client.query("COMMIT");
				await client.end();
			}
		},
	);

	it("switching to a company you don't belong to is refused", async () => {
		await authTables();
		await clearAuthFixtures();
		try {
			await insertMember(COMPANY_A, "admin");

			const mine = await resolveTenant({
				authDb: env.AUTH_D1,
				sharedDatabaseUrl: env.HYPERDRIVE.connectionString,
				userId: USER,
				orgId: COMPANY_A,
			});
			expect("error" in mine).toBe(false);

			const other = await resolveTenant({
				authDb: env.AUTH_D1,
				sharedDatabaseUrl: env.HYPERDRIVE.connectionString,
				userId: USER,
				orgId: COMPANY_B,
			});
			expect("error" in other, "a company the user is not a member of must be refused").toBe(true);
		} finally {
			await clearAuthFixtures();
		}
	});

	it("access after removal is refused on the next call", async () => {
		await authTables();
		await clearAuthFixtures();
		try {
			await insertMember(COMPANY_A, "admin");
			const before = await resolveTenant({
				authDb: env.AUTH_D1,
				sharedDatabaseUrl: env.HYPERDRIVE.connectionString,
				userId: USER,
				orgId: COMPANY_A,
			});
			expect("error" in before).toBe(false);

			// The admin removes the member; their token is still valid.
			await env.AUTH_D1.prepare(`DELETE FROM member WHERE "userId" = ?`).bind(USER).run();

			const after = await resolveTenant({
				authDb: env.AUTH_D1,
				sharedDatabaseUrl: env.HYPERDRIVE.connectionString,
				userId: USER,
				orgId: COMPANY_A,
			});
			expect("error" in after, "a removed member must be refused even with a valid token").toBe(true);
		} finally {
			await clearAuthFixtures();
		}
	});
});
