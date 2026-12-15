import type { Client } from "pg";
import { forTenant } from "./db";
import {
	companyDatabase,
	resolveTenant,
	type Tenant,
	type TenantEnvelope,
} from "./tenant";

// ============================================================
// Bulk order imports
//
// The tool (in src/index.ts) reads a CSV, records one import and sends one
// queue message per batch of rows. This module is the other half: the
// consumer that runs later, in the same Worker's queue() handler, and the
// status reader the get_import_status tool uses.
//
// Two rules shape everything here:
//   * A queue delivers at least once, so every write must be safe to repeat.
//     Each CSV row becomes one order with a deterministic order ID, and
//     import_rows records which rows are done, so a retried message skips
//     the work it already did.
//   * The consumer runs long after the request. The company and user come
//     from the message's tenant envelope, set from the verified token when
//     the import started, and membership is re-checked now, so a person who
//     was removed in the meantime cannot have their rows written.
// ============================================================

/** One CSV data row, as read from the file. Validation happens in the consumer. */
export type ImportRow = {
	rowNumber: number;
	customer: string;
	orderedOn: string;
	productId: string;
	quantity: string;
};

/** One queue message: a batch of rows plus the tenant envelope from step 7. */
export type ImportMessage = TenantEnvelope & {
	importId: string;
	rows: ImportRow[];
};

/** The header the CSV must have, in this order. */
export const IMPORT_HEADER = ["customer_email", "ordered_on", "product_id", "quantity"] as const;

/**
 * The CSV travels as text inside the tool call, through the model's context,
 * so it has to stay small. The MCP File Uploads extension (a draft when this
 * step was written) will let the client send the file straight to storage
 * instead; see NOTES.md.
 */
export const MAX_CSV_CHARS = 100_000;
export const MAX_IMPORT_ROWS = 2_000;
export const IMPORT_BATCH_SIZE = 50;

/** The queue names, kept here so the Worker and its tests agree. */
export const IMPORT_QUEUE = "learn-mcp-step-12-order-imports";
export const IMPORT_DEAD_LETTER_QUEUE = "learn-mcp-step-12-order-imports-dlq";

/** Only the bindings background work needs. */
export type ImportBindings = {
	AUTH_D1: D1Database;
	HYPERDRIVE: Hyperdrive;
	ENTERPRISE_HYPERDRIVE: Hyperdrive;
};

// ============================================================
// Reading the CSV
// ============================================================

/**
 * Split and check the CSV's shape, but not its business values.
 *
 * A wrong header, a missing column or a file that is too large is a mistake
 * to fix before anything is queued, so it fails the tool call with a message
 * that says what to change. A row with a wrong date or an unknown product is
 * different: the import can run and report that row as failed, which is the
 * point of the step.
 */
export function parseOrdersCsv(
	text: string,
): { ok: true; rows: ImportRow[] } | { ok: false; message: string } {
	if (text.length > MAX_CSV_CHARS) {
		return {
			ok: false,
			message: `The CSV is ${text.length.toLocaleString()} characters and this tool accepts at most ${MAX_CSV_CHARS.toLocaleString()}. Split it into smaller files and import them one at a time.`,
		};
	}

	const lines = text
		.replace(/^\uFEFF/, "")
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.filter((line) => line.trim() !== "");

	if (lines.length === 0) {
		return { ok: false, message: "The CSV is empty. Send a header row and at least one order row." };
	}

	const header = lines[0].split(",").map((cell) => cell.trim().toLowerCase());
	const expected = [...IMPORT_HEADER];
	if (header.length !== expected.length || header.some((cell, index) => cell !== expected[index])) {
		return {
			ok: false,
			message: `The header must be exactly: ${expected.join(",")}. It was: ${lines[0]}.`,
		};
	}

	const rows: ImportRow[] = [];
	for (let index = 1; index < lines.length; index += 1) {
		const cells = lines[index].split(",").map((cell) => cell.trim());
		if (cells.length !== expected.length) {
			return {
				ok: false,
				message: `Row ${index} has ${cells.length} column(s) but the header has ${expected.length}. Every row needs ${expected.join(",")}.`,
			};
		}
		rows.push({
			rowNumber: index,
			customer: cells[0],
			orderedOn: cells[1],
			productId: cells[2],
			quantity: cells[3],
		});
		if (rows.length > MAX_IMPORT_ROWS) {
			return {
				ok: false,
				message: `The CSV has more than ${MAX_IMPORT_ROWS.toLocaleString()} data rows. Split it into smaller files and import them one at a time.`,
			};
		}
	}

	if (rows.length === 0) {
		return { ok: false, message: "The CSV has a header but no order rows. Add at least one row." };
	}

	return { ok: true, rows };
}

/** Split rows into the batches each queue message carries. */
export function batchRows(rows: ImportRow[]): ImportRow[][] {
	const batches: ImportRow[][] = [];
	for (let start = 0; start < rows.length; start += IMPORT_BATCH_SIZE) {
		batches.push(rows.slice(start, start + IMPORT_BATCH_SIZE));
	}
	return batches;
}

// ============================================================
// The consumer
// ============================================================

/** A value from a decoded JSON message that must be a non-empty string. */
function isText(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

/**
 * Check the shape of a message before touching a database.
 *
 * A malformed message cannot be fixed by retrying it, so the handler logs it
 * and acknowledges it. Everything else (a database that is down, say) is
 * thrown, and the queue retries the message.
 */
export function isImportMessage(value: unknown): value is ImportMessage {
	if (typeof value !== "object" || value === null) return false;
	const message = value as Record<string, unknown>;
	if (
		!isText(message.orgId) ||
		!isText(message.userId) ||
		!isText(message.requestId) ||
		!isText(message.importId) ||
		!Array.isArray(message.rows) ||
		message.rows.length === 0
	) {
		return false;
	}
	return message.rows.every((row) => {
		if (typeof row !== "object" || row === null) return false;
		const entry = row as Record<string, unknown>;
		return (
			typeof entry.rowNumber === "number" &&
			Number.isInteger(entry.rowNumber) &&
			entry.rowNumber > 0 &&
			typeof entry.customer === "string" &&
			typeof entry.orderedOn === "string" &&
			typeof entry.productId === "string" &&
			typeof entry.quantity === "string"
		);
	});
}

/** The order ID a row always gets: import ID plus row number, so a retry is safe. */
export function orderIdFor(importId: string, rowNumber: number): string {
	return `imp-${importId}-${rowNumber}`;
}

/** True when a date string is a real calendar date in YYYY-MM-DD form. */
function isRealDate(value: string): boolean {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
	const date = new Date(`${value}T00:00:00Z`);
	return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** One row's business checks, against the company's own catalog. */
type RowCheck =
	| { ok: true; customerId: string; unitPrice: number }
	| { ok: false; reason: string };

async function checkRow(client: Client, orgId: string, row: ImportRow): Promise<RowCheck> {
	if (!isRealDate(row.orderedOn)) {
		return { ok: false, reason: `The date "${row.orderedOn}" is not a real date in YYYY-MM-DD form.` };
	}

	const quantity = Number(row.quantity);
	if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) {
		return { ok: false, reason: `The quantity "${row.quantity}" must be a whole number from 1 to 1000.` };
	}

	const customer = await client.query<{ customer_id: string }>(
		"SELECT customer_id FROM customers WHERE org_id = $1 AND lower(email) = lower($2) LIMIT 1",
		[orgId, row.customer],
	);
	if (customer.rows.length === 0) {
		return { ok: false, reason: `No customer with the email "${row.customer}" in this company.` };
	}

	const product = await client.query<{ unit_price: number }>(
		"SELECT unit_price::float8 AS unit_price FROM products WHERE org_id = $1 AND product_id = $2",
		[orgId, row.productId],
	);
	if (product.rows.length === 0) {
		return { ok: false, reason: `No product with the ID "${row.productId}" in this company.` };
	}

	return { ok: true, customerId: customer.rows[0].customer_id, unitPrice: product.rows[0].unit_price };
}

/** The database this company's rows live in, read from the shared tenants table. */
async function companyUrl(env: ImportBindings, orgId: string): Promise<string> {
	return forTenant(env.HYPERDRIVE.connectionString, orgId, async (client) => {
		const result = await client.query<{ tier: "shared" | "enterprise" }>(
			"SELECT tier FROM tenants WHERE org_id = $1",
			[orgId],
		);
		return result.rows[0]?.tier === "enterprise"
			? env.ENTERPRISE_HYPERDRIVE.connectionString
			: env.HYPERDRIVE.connectionString;
	});
}

/** Mark an import refused, recording why, wherever the company's data lives. */
export async function markImportRefused(
	env: ImportBindings,
	orgId: string,
	importId: string,
	reason: string,
): Promise<void> {
	const url = await companyUrl(env, orgId);
	await forTenant(url, orgId, async (client) => {
		await client.query(
			`UPDATE imports
			 SET refused_at = COALESCE(refused_at, now()),
			     refused_reason = COALESCE(refused_reason, $3)
			 WHERE org_id = $1 AND import_id = $2`,
			[orgId, importId, reason],
		);
	});
}

/** One import's row, or undefined when it is not this company's. */
async function readImport(
	env: ImportBindings,
	tenant: Tenant,
	importId: string,
): Promise<{ userId: string; refused: boolean } | undefined> {
	return companyData(env, tenant, async (client) => {
		const result = await client.query<{ user_id: string; refused_at: Date | null }>(
			"SELECT user_id, refused_at FROM imports WHERE org_id = $1 AND import_id = $2",
			[tenant.orgId, importId],
		);
		const row = result.rows[0];
		return row ? { userId: row.user_id, refused: row.refused_at !== null } : undefined;
	});
}

async function companyData<T>(
	env: ImportBindings,
	tenant: Tenant,
	work: (client: Client) => Promise<T>,
): Promise<T> {
	return forTenant(companyDatabase(env, tenant), tenant.orgId, work);
}

/**
 * Process one batch message.
 *
 * One transaction covers the whole batch: either every row in it is marked,
 * or none is and the message is retried. Inside, each row is skipped when
 * import_rows already has it, so a repeated delivery does no work twice.
 */
export async function consumeImportMessage(env: ImportBindings, body: unknown): Promise<void> {
	if (!isImportMessage(body)) {
		console.warn("Dropping a malformed import message", { queue: IMPORT_QUEUE });
		return;
	}

	const { orgId, userId, importId, rows, requestId } = body;

	// Membership is read now, not when the import started. A removed person's
	// remaining batches are refused instead of written.
	const tenant = await resolveTenant({
		authDb: env.AUTH_D1,
		sharedDatabaseUrl: env.HYPERDRIVE.connectionString,
		userId,
		orgId,
	});

	if ("error" in tenant) {
		await markImportRefused(
			env,
			orgId,
			importId,
			"The person who started this import is no longer a member of the company, so its remaining rows were not written.",
		);
		console.log("Import refused: the user is no longer a member", { orgId, userId, importId, requestId });
		return;
	}

	const record = await readImport(env, tenant, importId);
	if (!record) {
		// Not this company's import. Drop it rather than write anything.
		console.warn("Dropping an import message for an unknown import", { orgId, importId, requestId });
		return;
	}
	if (record.userId !== userId) {
		// The envelope must match the person who started the import.
		console.warn("Dropping an import message whose user does not own the import", {
			orgId,
			importId,
			requestId,
		});
		return;
	}
	if (record.refused) return;

	await companyData(env, tenant, async (client) => {
		for (const row of rows) {
			const handled = await client.query(
				"SELECT 1 FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_number = $3",
				[orgId, importId, row.rowNumber],
			);
			if (handled.rows.length > 0) continue;

			const check = await checkRow(client, orgId, row);

			if (!check.ok) {
				await client.query(
					`INSERT INTO import_rows (org_id, import_id, row_number, status, reason)
					 VALUES ($1, $2, $3, 'failed', $4)
					 ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
					[orgId, importId, row.rowNumber, check.reason],
				);
				continue;
			}

			// Deterministic ID: a repeated message sees the order it already
			// wrote and inserts nothing. The order and its line are written
			// together in this transaction.
			const orderId = orderIdFor(importId, row.rowNumber);
			await client.query(
				`INSERT INTO orders (org_id, order_id, customer_id, ordered_on)
				 VALUES ($1, $2, $3, $4)
				 ON CONFLICT (org_id, order_id) DO NOTHING`,
				[orgId, orderId, check.customerId, row.orderedOn],
			);
			await client.query(
				`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
				 VALUES ($1, $2, $3, $4, $5)
				 ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
				[orgId, orderId, row.productId, Number(row.quantity), check.unitPrice],
			);
			await client.query(
				`INSERT INTO import_rows (org_id, import_id, row_number, status)
				 VALUES ($1, $2, $3, 'done')
				 ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
				[orgId, importId, row.rowNumber],
			);
		}
	});

	console.log("Import batch done", {
		orgId,
		userId,
		importId,
		rows: rows.length,
		requestId,
	});
}

/**
 * Consume the dead-letter queue.
 *
 * A message lands here after the queue has retried it several times. Waiting
 * forever is not an option: the import would never finish. So every row in
 * the message is marked failed with a plain reason, unless it is already
 * marked, and the import can then report itself finished with those rows
 * called out.
 */
export async function consumeDeadLetter(env: ImportBindings, body: unknown): Promise<void> {
	if (!isImportMessage(body)) {
		console.warn("Dropping a malformed dead-letter message", { queue: IMPORT_DEAD_LETTER_QUEUE });
		return;
	}

	const { orgId, userId, importId, rows, requestId } = body;

	// The dead-letter queue runs after the retries, so the person may have
	// gone since. We still record the rows as failed: the import must end.
	const tenant = await resolveTenant({
		authDb: env.AUTH_D1,
		sharedDatabaseUrl: env.HYPERDRIVE.connectionString,
		userId,
		orgId,
	});

	if ("error" in tenant) {
		await markImportRefused(
			env,
			orgId,
			importId,
			"The person who started this import is no longer a member of the company, so its remaining rows were not written.",
		);
		return;
	}

	const record = await readImport(env, tenant, importId);
	if (!record || record.userId !== userId) return;

	const reason =
		"The queue retried this batch several times and set it aside, so these rows were not imported. Check the server log for the cause, then import them again.";

	await companyData(env, tenant, async (client) => {
		for (const row of rows) {
			await client.query(
				`INSERT INTO import_rows (org_id, import_id, row_number, status, reason)
				 VALUES ($1, $2, $3, 'failed', $4)
				 ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
				[orgId, importId, row.rowNumber, reason],
			);
		}
	});

	console.log("Dead-lettered import batch marked failed", { orgId, userId, importId, rows: rows.length, requestId });
}

// ============================================================
// Reporting status
// ============================================================

export type ImportSummary = {
	importId: string;
	totalRows: number;
	rowsDone: number;
	rowsFailed: number;
	finished: boolean;
	status: "running" | "finished" | "refused";
	createdAt: string;
	refusedReason?: string;
	failureCount: number;
	failures: Array<{ rowNumber: number; reason: string }>;
};

/** How many failure rows to return before summarizing the rest. */
const FAILURES_SHOWN = 5;

/**
 * Read up to ten of this user's imports, newest first, with progress.
 *
 * Counts come from import_rows, not from counters on imports: a counter
 * increased per message would double on a retry, while a row's state can
 * only be written once.
 */
export async function readImportStatuses(
	data: <T>(work: (client: Client) => Promise<T>) => Promise<T>,
	tenant: Pick<Tenant, "orgId" | "userId">,
	importId?: string,
): Promise<ImportSummary[]> {
	return data(async (client) => {
		const imports = await client.query<{
			import_id: string;
			total_rows: number;
			created_at: string;
			refused_at: Date | null;
			refused_reason: string | null;
		}>(
			`SELECT import_id, total_rows, created_at::text AS created_at, refused_at, refused_reason
			 FROM imports
			 WHERE org_id = $1 AND user_id = $2
			   AND ($3::text IS NULL OR import_id = $3)
			 ORDER BY created_at DESC
			 LIMIT 10`,
			[tenant.orgId, tenant.userId, importId ?? null],
		);

		if (imports.rows.length === 0) return [];

		const ids = imports.rows.map((row) => row.import_id);

		const counts = await client.query<{ import_id: string; status: string; n: number }>(
			`SELECT import_id, status, count(*)::int AS n
			 FROM import_rows
			 WHERE org_id = $1 AND import_id = ANY($2::text[])
			 GROUP BY import_id, status`,
			[tenant.orgId, ids],
		);

		const failures = await client.query<{ import_id: string; row_number: number; reason: string }>(
			`SELECT import_id, row_number, reason
			 FROM import_rows
			 WHERE org_id = $1 AND import_id = ANY($2::text[]) AND status = 'failed'
			 ORDER BY import_id, row_number`,
			[tenant.orgId, ids],
		);

		return imports.rows.map((row) => {
			const done = counts.rows.find((count) => count.import_id === row.import_id && count.status === "done")?.n ?? 0;
			const failed =
				counts.rows.find((count) => count.import_id === row.import_id && count.status === "failed")?.n ?? 0;
			const failedRows = failures.rows.filter((failure) => failure.import_id === row.import_id);
			const finished = done + failed >= row.total_rows;

			return {
				importId: row.import_id,
				totalRows: row.total_rows,
				rowsDone: done,
				rowsFailed: failed,
				finished: finished || row.refused_at !== null,
				status: row.refused_at !== null ? "refused" : finished ? "finished" : "running",
				createdAt: row.created_at,
				...(row.refused_reason ? { refusedReason: row.refused_reason } : {}),
				failureCount: failedRows.length,
				failures: failedRows.slice(0, FAILURES_SHOWN).map((failure) => ({
					rowNumber: failure.row_number,
					reason: failure.reason,
				})),
			};
		});
	});
}

/** The one-paragraph text a status tool returns for one import. */
export function importSummaryText(summary: ImportSummary): string {
	const head = `Import ${summary.importId}: ${summary.rowsDone} of ${summary.totalRows} row(s) done, ${summary.rowsFailed} failed.`;

	if (summary.status === "refused") {
		return `${head} It was refused: ${summary.refusedReason ?? "the person who started it may no longer act in this company."}`;
	}

	if (!summary.finished) {
		return `${head} It is still running; ask again in a moment.`;
	}

	if (summary.failureCount === 0) {
		return `${head} It is finished.`;
	}

	const shown = summary.failures
		.map((failure) => `row ${failure.rowNumber}: ${failure.reason}`)
		.join("; ");
	const more =
		summary.failureCount > FAILURES_SHOWN
			? `; and ${summary.failureCount - FAILURES_SHOWN} more failed row(s)`
			: "";
	return `${head} It is finished. Failed rows: ${shown}${more}. Fix those rows and import them again.`;
}
