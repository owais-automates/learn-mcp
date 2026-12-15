import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import {
	batchRows,
	consumeDeadLetter,
	consumeImportMessage,
	IMPORT_BATCH_SIZE,
	type ImportBindings,
	type ImportMessage,
	type ImportRow,
	importSummaryText,
	isImportMessage,
	MAX_IMPORT_ROWS,
	orderIdFor,
	parseOrdersCsv,
	readImportStatuses,
} from "../src/imports";

// The import suite: the CSV checks that fail a call before anything is
// queued, and the consumer that runs afterwards. The consumer tests use the
// step-12 Neon branch through the Hyperdrive binding's local connection
// string (vitest.config.ts reads .dev.vars), as the mcp_connector role.

const ORG_A = "imports-company-a";
const ORG_B = "imports-company-b";
const USER_A = "imports-user-a";
const USER_B = "imports-user-b";
const TIMEOUT = 180_000;

const bindings = env as unknown as ImportBindings;

/** The auth rows a queue message is re-checked against. */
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

async function clearAuth(): Promise<void> {
	await env.AUTH_D1.batch([
		env.AUTH_D1.prepare(`DELETE FROM member WHERE "userId" IN (?, ?)`).bind(USER_A, USER_B),
		env.AUTH_D1.prepare(`DELETE FROM organization WHERE id IN (?, ?)`).bind(ORG_A, ORG_B),
	]);
}

async function addMember(orgId: string, userId: string): Promise<void> {
	await env.AUTH_D1.prepare(`INSERT INTO organization (id, name) VALUES (?, ?)`)
		.bind(orgId, `Imports ${orgId.slice(-1).toUpperCase()}`)
		.run();
	await env.AUTH_D1.prepare(
		`INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES (?, ?, ?, 'admin', ?)`,
	)
		.bind(crypto.randomUUID(), orgId, userId, new Date().toISOString())
		.run();
}

/** The customer and product a good CSV row points at. */
async function addCatalog(orgId: string): Promise<{ email: string; productId: string }> {
	const suffix = orgId.slice(-1);
	const email = `${orgId}@example.com`;
	await forTenant(env.HYPERDRIVE.connectionString, orgId, async (client) => {
		await client.query(
			`INSERT INTO categories (org_id, category_id, name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
			[orgId, `icat-${suffix}`, `Imports Category ${suffix}`],
		);
		await client.query(
			`INSERT INTO customers (org_id, customer_id, name, email, city)
			 VALUES ($1, $2, $3, $4, 'Imports City') ON CONFLICT DO NOTHING`,
			[orgId, `ic-${suffix}`, `Imports Customer ${suffix}`, email],
		);
		await client.query(
			`INSERT INTO products (org_id, product_id, category_id, name, unit_price)
			 VALUES ($1, $2, $3, $4, 25) ON CONFLICT DO NOTHING`,
			[orgId, `ip-${suffix}`, `icat-${suffix}`, `Imports Product ${suffix}`],
		);
	});
	return { email, productId: `ip-${suffix}` };
}

async function recordImport(orgId: string, userId: string, importId: string, totalRows: number): Promise<void> {
	await forTenant(env.HYPERDRIVE.connectionString, orgId, async (client) => {
		await client.query("INSERT INTO imports (org_id, import_id, user_id, total_rows) VALUES ($1, $2, $3, $4)", [
			orgId,
			importId,
			userId,
			totalRows,
		]);
	});
}

async function cleanUp(): Promise<void> {
	for (const orgId of [ORG_A, ORG_B]) {
		await forTenant(env.HYPERDRIVE.connectionString, orgId, async (client) => {
			for (const table of ["import_rows", "imports", "order_items", "orders", "products", "categories", "customers"]) {
				await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]);
			}
		});
	}
}

function message(orgId: string, userId: string, importId: string, rows: ImportRow[]): ImportMessage {
	return { orgId, userId, requestId: `req-${importId}`, importId, rows };
}

function row(rowNumber: number, email: string, productId: string, quantity = "2"): ImportRow {
	return { rowNumber, customer: email, orderedOn: "2026-03-02", productId, quantity };
}

describe("Reading the CSV", () => {
	it("accepts the header and normalises a file saved on Windows", () => {
		const parsed = parseOrdersCsv(
			"\uFEFFcustomer_email,ordered_on,product_id,quantity\r\na@example.com,2026-03-02,p-1,2\r\n\r\n",
		);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.rows).toEqual([
			{ rowNumber: 1, customer: "a@example.com", orderedOn: "2026-03-02", productId: "p-1", quantity: "2" },
		]);
	});

	it("refuses a header it does not recognise, before anything is queued", () => {
		const parsed = parseOrdersCsv("email,date,product,qty\na@example.com,2026-03-02,p-1,2");
		expect(parsed.ok).toBe(false);
		if (parsed.ok) return;
		expect(parsed.message).toContain("customer_email,ordered_on,product_id,quantity");
	});

	it("refuses a row that does not have four cells", () => {
		const parsed = parseOrdersCsv("customer_email,ordered_on,product_id,quantity\na@example.com,2026-03-02,p-1");
		expect(parsed.ok).toBe(false);
		if (parsed.ok) return;
		expect(parsed.message).toContain("Row 1 has 3 column(s)");
	});

	it("refuses an empty file and a header with no rows", () => {
		expect(parseOrdersCsv("").ok).toBe(false);
		expect(parseOrdersCsv("customer_email,ordered_on,product_id,quantity").ok).toBe(false);
	});

	it("refuses a file with more rows than the step allows", () => {
		const lines = ["customer_email,ordered_on,product_id,quantity"];
		for (let index = 0; index < MAX_IMPORT_ROWS + 1; index += 1) {
			lines.push(`a@example.com,2026-03-02,p-1,1`);
		}
		const parsed = parseOrdersCsv(lines.join("\n"));
		expect(parsed.ok).toBe(false);
		if (parsed.ok) return;
		expect(parsed.message).toContain("more than");
	});

	it("splits rows into batches the queue can carry", () => {
		const rows = Array.from({ length: IMPORT_BATCH_SIZE * 2 + 1 }, (_, index) =>
			row(index + 1, "a@example.com", "p-1"),
		);
		const batches = batchRows(rows);
		expect(batches).toHaveLength(3);
		expect(batches[0]).toHaveLength(IMPORT_BATCH_SIZE);
		expect(batches[2]).toHaveLength(1);
		// Every row appears once, in order: no row is dropped or repeated.
		expect(batches.flat().map((entry) => entry.rowNumber)).toEqual(rows.map((entry) => entry.rowNumber));
	});
});

describe("Queue message shape", () => {
	it("rejects a message that is missing its tenant envelope", () => {
		expect(isImportMessage({ importId: "i-1", rows: [row(1, "a@example.com", "p-1")] })).toBe(false);
		expect(
			isImportMessage({ orgId: ORG_A, userId: USER_A, importId: "i-1", rows: [row(1, "a@example.com", "p-1")] }),
		).toBe(false);
	});

	it("rejects an empty batch and a row without a row number", () => {
		expect(isImportMessage({ orgId: ORG_A, userId: USER_A, requestId: "r", importId: "i-1", rows: [] })).toBe(false);
		expect(
			isImportMessage({
				orgId: ORG_A,
				userId: USER_A,
				requestId: "r",
				importId: "i-1",
				rows: [{ customer: "a@example.com", orderedOn: "2026-03-02", productId: "p-1", quantity: "2" }],
			}),
		).toBe(false);
	});

	it("accepts a well-formed batch", () => {
		expect(isImportMessage(message(ORG_A, USER_A, "i-1", [row(1, "a@example.com", "p-1")]))).toBe(true);
	});
});

describe("At-least-once delivery", () => {
	it(
		"writes one order and one progress row when a batch arrives twice",
		{ timeout: TIMEOUT },
		async () => {
			await cleanUp();
			await authTables();
			await clearAuth();
			await addMember(ORG_A, USER_A);
			const catalog = await addCatalog(ORG_A);

			const importId = crypto.randomUUID();
			await recordImport(ORG_A, USER_A, importId, 1);
			const body = message(ORG_A, USER_A, importId, [row(1, catalog.email, catalog.productId)]);

			try {
				// The same message twice, as an at-least-once queue can deliver it.
				await consumeImportMessage(bindings, body);
				await consumeImportMessage(bindings, body);

				const counts = await forTenant(env.HYPERDRIVE.connectionString, ORG_A, async (client) => {
					const orderId = orderIdFor(importId, 1);
					const orders = await client.query("SELECT 1 FROM orders WHERE org_id = $1 AND order_id = $2", [
						ORG_A,
						orderId,
					]);
					const items = await client.query("SELECT 1 FROM order_items WHERE org_id = $1 AND order_id = $2", [
						ORG_A,
						orderId,
					]);
					const progress = await client.query(
						"SELECT status FROM import_rows WHERE org_id = $1 AND import_id = $2",
						[ORG_A, importId],
					);
					return { orders: orders.rows.length, items: items.rows.length, progress: progress.rows };
				});

				expect(counts.orders, "a retried message must not create a second order").toBe(1);
				expect(counts.items, "nor a second order line").toBe(1);
				expect(counts.progress).toEqual([{ status: "done" }]);
			} finally {
				await cleanUp();
				await clearAuth();
			}
		},
	);

	it(
		"reports a wrong row as failed and keeps the good rows in the same batch",
		{ timeout: TIMEOUT },
		async () => {
			await cleanUp();
			await authTables();
			await clearAuth();
			await addMember(ORG_A, USER_A);
			const catalog = await addCatalog(ORG_A);

			const importId = crypto.randomUUID();
			await recordImport(ORG_A, USER_A, importId, 3);

			try {
				await consumeImportMessage(
					bindings,
					message(ORG_A, USER_A, importId, [
						row(1, catalog.email, catalog.productId),
						row(2, "nobody@example.com", catalog.productId),
						row(3, catalog.email, "no-such-product"),
					]),
				);

				const data = <T,>(work: (client: Client) => Promise<T>) =>
					forTenant(env.HYPERDRIVE.connectionString, ORG_A, work);
				const [summary] = await readImportStatuses(data, { orgId: ORG_A, userId: USER_A }, importId);

				expect(summary.rowsDone).toBe(1);
				expect(summary.rowsFailed).toBe(2);
				expect(summary.status).toBe("finished");
				expect(summary.failures.map((failure) => failure.rowNumber)).toEqual([2, 3]);
				expect(importSummaryText(summary)).toContain("row 2");
			} finally {
				await cleanUp();
				await clearAuth();
			}
		},
	);
});

describe("The tenant envelope is re-checked", () => {
	it(
		"refuses the remaining batches when the person was removed mid-import",
		{ timeout: TIMEOUT },
		async () => {
			await cleanUp();
			await authTables();
			await clearAuth();
			await addMember(ORG_A, USER_A);
			const catalog = await addCatalog(ORG_A);

			const importId = crypto.randomUUID();
			await recordImport(ORG_A, USER_A, importId, 1);

			try {
				// The admin removes the member after the import was queued.
				await env.AUTH_D1.prepare(`DELETE FROM member WHERE "userId" = ?`).bind(USER_A).run();

				await consumeImportMessage(bindings, message(ORG_A, USER_A, importId, [row(1, catalog.email, catalog.productId)]));

				const result = await forTenant(env.HYPERDRIVE.connectionString, ORG_A, async (client) => {
					const imports = await client.query<{ refused_at: Date | null; refused_reason: string | null }>(
						"SELECT refused_at, refused_reason FROM imports WHERE org_id = $1 AND import_id = $2",
						[ORG_A, importId],
					);
					const orders = await client.query("SELECT 1 FROM orders WHERE org_id = $1 AND order_id = $2", [
						ORG_A,
						orderIdFor(importId, 1),
					]);
					return { imports: imports.rows, orders: orders.rows.length };
				});

				expect(result.orders, "a removed member's rows must not be written").toBe(0);
				expect(result.imports[0]?.refused_reason).toContain("no longer a member");
			} finally {
				await cleanUp();
				await clearAuth();
			}
		},
	);

	it(
		"marks dead-lettered rows failed so the import can finish",
		{ timeout: TIMEOUT },
		async () => {
			await cleanUp();
			await authTables();
			await clearAuth();
			await addMember(ORG_A, USER_A);
			const catalog = await addCatalog(ORG_A);

			const importId = crypto.randomUUID();
			await recordImport(ORG_A, USER_A, importId, 1);

			try {
				await consumeDeadLetter(bindings, message(ORG_A, USER_A, importId, [row(1, catalog.email, catalog.productId)]));

				const data = <T,>(work: (client: Client) => Promise<T>) =>
					forTenant(env.HYPERDRIVE.connectionString, ORG_A, work);
				const [summary] = await readImportStatuses(data, { orgId: ORG_A, userId: USER_A }, importId);

				expect(summary.status).toBe("finished");
				expect(summary.rowsFailed).toBe(1);
				expect(summary.failures[0]?.reason).toContain("retried");
			} finally {
				await cleanUp();
				await clearAuth();
			}
		},
	);
});

describe("Import status is tenant-scoped", () => {
	it(
		"never shows one company's import to another, even with the ID",
		{ timeout: TIMEOUT },
		async () => {
			await cleanUp();
			await authTables();
			await clearAuth();
			await addMember(ORG_A, USER_A);
			await addMember(ORG_B, USER_B);

			const importId = crypto.randomUUID();
			await recordImport(ORG_B, USER_B, importId, 1);

			try {
				// Company A asks for company B's import by ID.
				const asA = <T,>(work: (client: Client) => Promise<T>) =>
					forTenant(env.HYPERDRIVE.connectionString, ORG_A, work);
				expect(await readImportStatuses(asA, { orgId: ORG_A, userId: USER_A }, importId)).toEqual([]);

				// Company B's own member still sees it.
				const asB = <T,>(work: (client: Client) => Promise<T>) =>
					forTenant(env.HYPERDRIVE.connectionString, ORG_B, work);
				const mine = await readImportStatuses(asB, { orgId: ORG_B, userId: USER_B }, importId);
				expect(mine).toHaveLength(1);
				expect(mine[0].rowsDone).toBe(0);
				expect(mine[0].finished).toBe(false);

				// An import ID planted on another company's row cannot be read
				// with the wrong company set: row-level security returns nothing.
				const planted = await forTenant(env.HYPERDRIVE.connectionString, ORG_A, async (client) => {
					const rows = await client.query("SELECT 1 FROM imports WHERE import_id = $1", [importId]);
					return rows.rows.length;
				});
				expect(planted).toBe(0);
			} finally {
				await cleanUp();
				await clearAuth();
			}
		},
	);
});
