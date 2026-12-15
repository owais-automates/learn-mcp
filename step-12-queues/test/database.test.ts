import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import indexSource from "../src/index.ts?raw";
import { listOrders, salesSummary } from "../src/index";
import { forTenant } from "../src/db";
import { testEmbedder } from "../src/embeddings";

// These tests talk to a real database: the step-12 branch, reached
// through the Hyperdrive binding's local connection string (vitest.config.ts
// reads .dev.vars). In tests that string is the mcp_connector role, the same
// least-privilege role production uses, so row-level security applies.
// Run `npm run db:migrate` first.

const COMPANY_A = "matrix-company-a";
const COMPANY_B = "matrix-company-b";
const TIMEOUT = 180_000;

function connect(): Client {
	const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
	client.on("error", (error) => console.error("Postgres client error", error));
	return client;
}

async function setTenant(client: Client, orgId: string): Promise<void> {
	await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}

/** Every table that holds business rows: it has an org_id column. */
async function businessTables(client: Client): Promise<Array<{ schema: string; table: string }>> {
	const result = await client.query<{ table_schema: string; table_name: string }>(
		`SELECT DISTINCT table_schema, table_name
		 FROM information_schema.columns
		 WHERE column_name = 'org_id' AND table_schema IN ('public', 'staging')
		 ORDER BY table_schema, table_name`,
	);
	return result.rows.map((row) => ({ schema: row.table_schema, table: row.table_name }));
}

async function columnsOf(client: Client, schema: string, table: string): Promise<string[]> {
	const result = await client.query<{ column_name: string }>(
		`SELECT column_name FROM information_schema.columns
		 WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
		[schema, table],
	);
	return result.rows.map((row) => row.column_name);
}

/** Delete every fixture row of `org` from every business table. */
async function cleanupFixtures(client: Client, org: string): Promise<void> {
	await client.query("BEGIN");
	try {
		await setTenant(client, org);
		const tables = await businessTables(client);
		// Children before parents, so foreign keys never block the delete.
		const parentOrder = ["import_rows", "imports", "order_items", "orders", "products", "categories", "customers"];
		const rank = (table: string) => {
			const index = parentOrder.indexOf(table);
			return index === -1 ? 0 : index + 1;
		};
		for (const { schema, table } of tables.sort((a, b) => rank(a.table) - rank(b.table))) {
			await client.query(`DELETE FROM ${schema}.${table} WHERE org_id = $1`, [org]);
		}
		await client.query("COMMIT");
	} catch (error) {
		await client.query("ROLLBACK");
		throw error;
	}
}

/** Insert one consistent set of rows for `org` into every business table. */
async function insertFixtures(client: Client, org: string): Promise<void> {
	// IDs carry the company, so the same table can hold both companies' rows
	// without a primary-key clash - a clash would hide a policy bug.
	const suffix = org.slice(-1);
	const customerId = `mx-c-${suffix}`;
	const categoryId = `mx-cat-${suffix}`;
	const productId = `mx-p-${suffix}`;
	const orderId = `mx-o-${suffix}`;
	const customerName = `Matrix Customer ${org}`;
	const productName = `Matrix Product ${org}`;

	await client.query("BEGIN");
	try {
		await setTenant(client, org);
		await client.query(
			`INSERT INTO customers (org_id, customer_id, name, email, city)
			 VALUES ($1, $2, $3, $4, 'Matrix City')`,
			[org, customerId, customerName, `${org}@example.com`],
		);
		await client.query(
			`INSERT INTO categories (org_id, category_id, name) VALUES ($1, $2, $3)`,
			[org, categoryId, `Matrix Category ${org}`],
		);
		await client.query(
			`INSERT INTO products (org_id, product_id, category_id, name, unit_price)
			 VALUES ($1, $2, $3, $4, 10)`,
			[org, productId, categoryId, productName],
		);
		await client.query(
			`INSERT INTO orders (org_id, order_id, customer_id, ordered_on)
			 VALUES ($1, $2, $3, '2026-01-01')`,
			[org, orderId, customerId],
		);
		await client.query(
			`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
			 VALUES ($1, $2, $3, 2, 10)`,
			[org, orderId, productId],
		);
		await client.query(
			`INSERT INTO staging.flat_sales (org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, category, quantity, unit_price)
			 VALUES ($1, $2, '2026-01-01', $3, $4, 'Matrix City', $5, 'Matrix Category', 1, 10)`,
			[org, orderId, customerName, `${org}@example.com`, productName],
		);
		await client.query(
			`INSERT INTO staging.sales_1nf (org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, category, quantity, unit_price)
			 VALUES ($1, $2, '2026-01-01', $3, $4, 'Matrix City', $5, 'Matrix Category', 1, 10)`,
			[org, orderId, customerName, `${org}@example.com`, productName],
		);
		await client.query(
			`INSERT INTO staging.orders_2nf (org_id, order_id, order_date, customer_name, customer_email, customer_city)
			 VALUES ($1, $2, '2026-01-01', $3, $4, 'Matrix City')`,
			[org, orderId, customerName, `${org}@example.com`],
		);
		await client.query(
			`INSERT INTO staging.lines_2nf (org_id, order_id, product_name, category, quantity, unit_price)
			 VALUES ($1, $2, $3, 'Matrix Category', 1, 10)`,
			[org, orderId, productName],
		);
		await client.query(
			`INSERT INTO tenants (org_id, tier, database) VALUES ($1, 'shared', 'shared') ON CONFLICT DO NOTHING`,
			[org],
		);
		await client.query(
			`INSERT INTO company_settings (org_id) VALUES ($1) ON CONFLICT DO NOTHING`,
			[org],
		);
		await client.query(
			`INSERT INTO company_playbooks (org_id) VALUES ($1) ON CONFLICT DO NOTHING`,
			[org],
		);
		await client.query(
			`INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'mx-doc', 'Matrix Doc') ON CONFLICT DO NOTHING`,
			[org],
		);
		// A 1,024-dimension unit vector: first number 1, the rest 0.
		const embedding = `[1${",0".repeat(1023)}]`;
		await client.query(
			`INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
			 VALUES ($1, 'mx-doc', 1, 'Matrix rule', $2::vector) ON CONFLICT DO NOTHING`,
			[org, embedding],
		);
		// Step 12's tables: an import and one row of its progress. The row
		// comes after its parent, so the foreign key is satisfied.
		await client.query(
			`INSERT INTO imports (org_id, import_id, user_id, total_rows) VALUES ($1, 'mx-import', 'matrix-user', 1)`,
			[org],
		);
		await client.query(
			`INSERT INTO import_rows (org_id, import_id, row_number, status) VALUES ($1, 'mx-import', 1, 'done')`,
			[org],
		);
		await client.query("COMMIT");
	} catch (error) {
		await client.query("ROLLBACK");
		throw error;
	}
}

describe("Row-level security", () => {
	it(
		"is enabled and forced on every business table, with a policy",
		{ timeout: TIMEOUT },
		async () => {
			const client = connect();
			await client.connect();
			try {
				const tables = await businessTables(client);
				expect(tables.length).toBeGreaterThanOrEqual(9);

				for (const { schema, table } of tables) {
					const result = await client.query<{
						rowsecurity: boolean;
						forcerowsecurity: boolean;
						policies: number;
					}>(
						`SELECT c.relrowsecurity AS rowsecurity,
								c.relforcerowsecurity AS forcerowsecurity,
								(SELECT count(*)::int FROM pg_policies p
								 WHERE p.schemaname = $1 AND p.tablename = $2) AS policies
						 FROM pg_class c
						 JOIN pg_namespace n ON n.oid = c.relnamespace
						 WHERE n.nspname = $1 AND c.relname = $2`,
						[schema, table],
					);
					const row = result.rows[0];
					expect(row, `${schema}.${table} should exist`).toBeDefined();
					expect(row.rowsecurity, `${schema}.${table} should enable RLS`).toBe(true);
					expect(row.forcerowsecurity, `${schema}.${table} should force RLS`).toBe(true);
					expect(row.policies, `${schema}.${table} should have a policy`).toBeGreaterThan(0);
				}
			} finally {
				await client.end();
			}
		},
	);

	it(
		"the connector role has no BYPASSRLS, no superuser and no TRUNCATE",
		{ timeout: TIMEOUT },
		async () => {
			const client = connect();
			await client.connect();
			try {
				const role = await client.query<{ rolbypassrls: boolean; rolsuper: boolean }>(
					"SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'mcp_connector'",
				);
				expect(role.rows[0], "the mcp_connector role should exist").toBeDefined();
				expect(role.rows[0].rolbypassrls).toBe(false);
				expect(role.rows[0].rolsuper).toBe(false);

				const truncate = await client.query<{ can_truncate: boolean }>(
					"SELECT has_table_privilege('mcp_connector', 'public.orders', 'TRUNCATE') AS can_truncate",
				);
				expect(truncate.rows[0].can_truncate).toBe(false);
			} finally {
				await client.end();
			}
		},
	);

	it(
		"no SECURITY DEFINER function or non-invoker view exists in the business schemas",
		{ timeout: TIMEOUT },
		async () => {
			const client = connect();
			await client.connect();
			try {
				const functions = await client.query<{ n: number }>(
					`SELECT count(*)::int AS n
					 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
					 WHERE n.nspname IN ('public', 'staging') AND p.prosecdef`,
				);
				expect(functions.rows[0].n).toBe(0);

				const views = await client.query<{ n: number }>(
					`SELECT count(*)::int AS n
					 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
					 WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('v', 'm')
					   AND NOT coalesce(c.reloptions::text[] @> ARRAY['security_invoker=true'], false)`,
				);
				expect(views.rows[0].n).toBe(0);
			} finally {
				await client.end();
			}
		},
	);

	it(
		"fails closed: a query with no company set sees nothing",
		{ timeout: TIMEOUT },
		async () => {
			const client = connect();
			await client.connect();
			try {
				// No set_config here, exactly like a script that forgot it.
				const result = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM orders");
				expect(result.rows[0].n).toBe(0);
			} finally {
				await client.end();
			}
		},
	);

	// The data matrix: act as one company against every table, and try every
	// forbidden path - read, insert, update and delete the other company's
	// rows - while also checking the allowed path still works. A test that
	// only checks one path proves nothing about the others. The table checks
	// run in a transaction that is rolled back; the tool checks read the
	// committed fixtures, which are removed at the end.
	it(
		"the data matrix: one company can never reach another company's rows",
		{ timeout: TIMEOUT },
		async () => {
			const client = connect();
			await client.connect();
			try {
				for (const org of [COMPANY_A, COMPANY_B]) await cleanupFixtures(client, org);
				for (const org of [COMPANY_A, COMPANY_B]) await insertFixtures(client, org);

				// --- the tables ---
				await client.query("BEGIN");
				const tables = await businessTables(client);

				for (const { schema, table } of tables) {
					const columns = await columnsOf(client, schema, table);
					const columnList = columns.map((column) => `"${column}"`).join(", ");
					const copyForOther = columns
						.map((column) => (column === "org_id" ? "$2::text" : `"${column}"`))
						.join(", ");

					for (const [me, other] of [
						[COMPANY_A, COMPANY_B],
						[COMPANY_B, COMPANY_A],
					]) {
						await setTenant(client, me);

						// The allowed path still works.
						const own = await client.query<{ n: number }>(
							`SELECT count(*)::int AS n FROM ${schema}.${table} WHERE org_id = $1`,
							[me],
						);
						expect(
							own.rows[0].n,
							`${me} should see its own rows in ${schema}.${table}`,
						).toBeGreaterThan(0);

						// The forbidden read sees nothing.
						const otherRead = await client.query<{ n: number }>(
							`SELECT count(*)::int AS n FROM ${schema}.${table} WHERE org_id = $1`,
							[other],
						);
						expect(
							otherRead.rows[0].n,
							`${me} must not see ${other} in ${schema}.${table}`,
						).toBe(0);

						// The forbidden insert must be refused by a policy (error 42501).
						// A primary-key or foreign-key error would mean the write was
						// stopped by something else, so it counts as inconclusive.
						await client.query("SAVEPOINT attempt");
						let outcome: "refused" | "allowed" | "inconclusive" = "refused";
						try {
							await client.query(
								`INSERT INTO ${schema}.${table} (${columnList})
								 SELECT ${copyForOther} FROM ${schema}.${table} WHERE org_id = $1 LIMIT 1`,
								[me, other],
							);
							outcome = "allowed";
						} catch (error) {
							if ((error as { code?: string }).code !== "42501") outcome = "inconclusive";
						}
						await client.query("ROLLBACK TO SAVEPOINT attempt");
						expect(
							outcome,
							`${me} must not insert a row for ${other} in ${schema}.${table} (inconclusive means a key, not a policy, refused it)`,
						).not.toBe("allowed");

						// The forbidden update changes nothing.
						const updated = await client.query(
							`UPDATE ${schema}.${table} SET org_id = $2 WHERE org_id = $1`,
							[other, me],
						);
						expect(
							updated.rowCount,
							`${me} must not update ${other}'s rows in ${schema}.${table}`,
						).toBe(0);

						// The forbidden delete removes nothing.
						const deleted = await client.query(
							`DELETE FROM ${schema}.${table} WHERE org_id = $1`,
							[other],
						);
						expect(
							deleted.rowCount,
							`${me} must not delete ${other}'s rows in ${schema}.${table}`,
						).toBe(0);
					}
				}
				// A decisive WITH CHECK probe: a fresh order for the other company,
				// pointing at that company's own customer, so no key can refuse it -
				// only the policy can.
				await setTenant(client, COMPANY_A);
				await client.query("SAVEPOINT probe");
				let probeOutcome: "refused" | "allowed" | "inconclusive" = "refused";
				try {
					await client.query(
						`INSERT INTO orders (org_id, order_id, customer_id, ordered_on)
						 VALUES ($1, 'mx-probe', $2, '2026-02-01')`,
						[COMPANY_B, `mx-c-${COMPANY_B.slice(-1)}`],
					);
					probeOutcome = "allowed";
				} catch (error) {
					if ((error as { code?: string }).code !== "42501") probeOutcome = "inconclusive";
				}
				await client.query("ROLLBACK TO SAVEPOINT probe");
				expect(probeOutcome, "an order for another company must be refused by WITH CHECK").toBe(
					"refused",
				);

				await client.query("ROLLBACK");

				// --- the tool queries ---
				// These call the real tool code with company A's context. A
				// query that forgot forTenant runs with no company set, and
				// row-level security returns nothing: the allowed path fails.
				const ctx = {
					authDb: env.AUTH_D1,
					settingsCache: env.SETTINGS,
					tenant: { orgId: COMPANY_A, userId: "matrix-user", role: "admin" as const, tier: "shared" as const },
					auth: undefined as never,
					embedder: testEmbedder(),
					companyData: <T,>(work: (client: Client) => Promise<T>) =>
						forTenant(env.HYPERDRIVE.connectionString, COMPANY_A, work),
					// These tools only read, so they never reach the Durable Object.
					userState: undefined as never,
					// Nor do they queue anything.
					queue: undefined as never,
				};

				const page = await listOrders(ctx, { limit: 10 });
				expect(page.orders.length, "list_orders should find company A's order").toBeGreaterThan(0);
				expect(
					page.orders.every((order) => order.customer === `Matrix Customer ${COMPANY_A}`),
				).toBe(true);

				const summary = await salesSummary(ctx, "customer");
				expect(
					summary.rows.some((row) => String(row.customer).includes(`Matrix Customer ${COMPANY_A}`)),
					"get_sales_summary should find company A's customer",
				).toBe(true);
				expect(
					summary.rows.every((row) => !String(row.customer).includes(`Matrix Customer ${COMPANY_B}`)),
				).toBe(true);
			} finally {
				for (const org of [COMPANY_A, COMPANY_B]) await cleanupFixtures(client, org).catch(() => {});
				await client.end();
			}
		},
	);
});

// Row-level security hides another company's rows even when a query forgets
// its org_id filter, so the matrix cannot catch a missing filter. This check
// reads the queries themselves instead: every business SELECT must compare
// org_id with a parameter, and every business INSERT must name org_id.
describe("Query check", () => {
	const businessTable =
		/(FROM|JOIN|INTO|UPDATE)\s+(orders|order_items|customers|products|categories|staging\.\w+)/i;

	it("every SQL statement that touches a business table filters by org_id", () => {
		const blocks = indexSource.match(/`[^`]*`/g) ?? [];
		const businessBlocks = blocks.filter((block) => businessTable.test(block));
		expect(businessBlocks.length, "expected to find business SQL in src/index.ts").toBeGreaterThan(0);

		let checked = 0;
		for (const block of businessBlocks) {
			for (const statement of block.split(";")) {
				if (!businessTable.test(statement)) continue;
				checked += 1;

				if (/^\s*INSERT\s+INTO/i.test(statement.trim())) {
					const columns = statement.match(/INSERT\s+INTO\s+[\w."]+\s*\(([^)]*)\)/i)?.[1] ?? "";
					expect(columns, `an insert has no org_id column:\n${statement.trim()}`).toContain("org_id");
				} else {
					expect(
						statement,
						`a business query has no org_id = $n filter:\n${statement.trim()}`,
					).toMatch(/org_id\s*=\s*\$\d+/);
				}
			}
		}
		expect(checked).toBeGreaterThan(0);
	});
});
