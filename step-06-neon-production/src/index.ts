import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { getAuth, resolveOrigin } from "./auth";
import { forTenant } from "./db";
import { consentPage, displayHost, signInPage, signedOAuthQuery } from "./pages";

// ============================================================
// Bindings
//
// `AUTH_D1` holds auth data only: users, sessions, memberships and OAuth
// clients. Business data (sales) lives in Neon Postgres, reached through
// the `HYPERDRIVE` binding, which pools connections and holds the database
// credentials. `BETTER_AUTH_SECRET` signs the tokens; it is a Worker
// secret, never a file in the repo.
// ============================================================

export type Bindings = {
	AUTH_D1: D1Database;
	HYPERDRIVE: Hyperdrive;
	BETTER_AUTH_SECRET: string;
};

// ============================================================
// Who is calling
//
// A tenant is resolved once per request from the verified token, then used by
// every tool. No tool takes a company or user ID as an argument.
// ============================================================

type Tenant = {
	orgId: string;
	userId: string;
	role: "member" | "admin";
};

type ToolContext = {
	authDb: D1Database;
	databaseUrl: string;
	tenant: Tenant;
};

// ============================================================
// Sales tool schemas
// ============================================================

/** One result row: column name to value. */
const Row = z
	.record(z.string(), z.union([z.string(), z.number(), z.null()]))
	.describe("One result row: column name to value.");

const TableDescription = z.object({
	schema: z.string().describe("The Postgres schema, 'public' or 'staging'."),
	table: z.string().describe("The table name."),
	columns: z
		.array(
			z.object({
				name: z.string(),
				type: z.string().describe("The Postgres data type."),
				nullable: z.boolean(),
			}),
		)
		.describe("The columns, in the order the table stores them."),
	primaryKey: z.string().nullable().describe("The primary key definition, or null."),
	foreignKeys: z
		.array(z.string())
		.describe("Foreign key definitions: which columns point at which table."),
});

const DescribeSchemaOutput = z.object({
	tables: z.array(TableDescription),
	summary: z.string().describe("A short text overview of the design."),
});

const BusinessQuestion = z.enum([
	"monthly_revenue",
	"top_products",
	"best_customers",
	"revenue_by_category",
	"average_order_value",
	"orders_per_customer",
	"sales_by_city",
	"monthly_order_count",
	"repeat_customers",
	"product_units_sold",
]);

export const AnswerBusinessQuestionInput = z.object({
	question: BusinessQuestion.describe(
		"Which fixed question to answer: monthly_revenue, top_products, best_customers, revenue_by_category, average_order_value, orders_per_customer, sales_by_city, monthly_order_count, repeat_customers or product_units_sold.",
	),
});

const AnswerBusinessQuestionOutput = z.object({
	question: z.string(),
	columns: z.array(z.string()),
	rows: z.array(Row),
	rowCount: z.number().int(),
	summary: z.string(),
});

export const CompareDesignsInput = z.object({
	question: z
		.enum(["revenue_by_product", "revenue_by_customer", "customer_cities"])
		.describe(
			"Which question to run against both designs: revenue_by_product, revenue_by_customer or customer_cities.",
		),
});

const CompareDesignsOutput = z.object({
	question: z.string(),
	flat: z.array(Row).describe("The result from the flat spreadsheet table."),
	normalized: z.array(Row).describe("The result from the normalized tables."),
	differences: z.array(
		z.object({
			key: z.string().describe("The customer or product the difference is about."),
			flat: z.string().describe("What the flat table says."),
			normalized: z.string().describe("What the normalized tables say."),
			note: z.string().describe("Why they differ, and which one is trustworthy."),
		}),
	),
	summary: z.string(),
});

const ListOrdersInput = z.object({
	from: z
		.string()
		.regex(/^\d{4}-\d{2}-\d{2}$/)
		.optional()
		.describe("Only orders on or after this date, as YYYY-MM-DD."),
	to: z
		.string()
		.regex(/^\d{4}-\d{2}-\d{2}$/)
		.optional()
		.describe("Only orders on or before this date, as YYYY-MM-DD."),
	customer: z
		.string()
		.trim()
		.min(1)
		.max(80)
		.optional()
		.describe("Only orders whose customer's name contains this text (case-insensitive)."),
	product: z
		.string()
		.trim()
		.min(1)
		.max(80)
		.optional()
		.describe("Only orders that include a product whose name contains this text."),
	limit: z
		.number()
		.int()
		.min(1)
		.max(50)
		.default(10)
		.describe("How many orders to return, from 1 to 50. Defaults to 10."),
	cursor: z
		.string()
		.min(1)
		.max(256)
		.optional()
		.describe(
			"The cursor from a previous list_orders result, to fetch the next page. Leave it out for the first page.",
		),
});

const ListOrdersOutput = z.object({
	orders: z.array(
		z.object({
			orderId: z.string(),
			orderedOn: z.string().describe("The order date, YYYY-MM-DD."),
			customer: z.string(),
			total: z.number().describe("What the order is worth: quantity x unit price per line."),
			lines: z.number().int().describe("How many order lines it has."),
		}),
	),
	count: z.number().int(),
	nextCursor: z.string().optional().describe("Present when more orders exist. Pass it back as cursor."),
	summary: z.string(),
});

const SalesSummaryInput = z.object({
	by: z
		.enum(["month", "product", "customer"])
		.describe("How to group the totals: by month, by product or by customer."),
});

const SalesSummaryOutput = z.object({
	by: z.string(),
	columns: z.array(z.string()),
	rows: z.array(Row),
	summary: z.string(),
});

const CreateOrderInput = z.object({
	customer_id: z
		.string()
		.trim()
		.min(1)
		.max(64)
		.describe("The customer's ID, as returned by get_sales_summary grouped by customer."),
	ordered_on: z
		.string()
		.regex(/^\d{4}-\d{2}-\d{2}$/)
		.optional()
		.describe("The order date as YYYY-MM-DD. Defaults to today."),
	items: z
		.array(
			z.object({
				product_id: z
					.string()
					.trim()
					.min(1)
					.max(64)
					.describe("The product's ID, as returned by get_sales_summary grouped by product."),
				quantity: z.number().int().min(1).max(1000).describe("How many units, 1 to 1000."),
			}),
		)
		.min(1)
		.max(20)
		.describe("The order lines. Each product appears at most once."),
});

const CreateOrderOutput = z.object({
	orderId: z.string(),
	orderedOn: z.string(),
	customer: z.string(),
	total: z.number(),
	lines: z.array(
		z.object({
			productId: z.string(),
			product: z.string(),
			quantity: z.number().int(),
			unitPrice: z.number().describe("The catalog price at the time of sale, copied on purpose."),
		}),
	),
});

const CompanyMembersOutput = z.object({
	companyId: z.string().describe("The company's organization ID."),
	members: z
		.array(
			z.object({
				userId: z.string().describe("The member's user ID."),
				email: z.string().describe("The member's email address."),
				role: z.enum(["member", "admin"]).describe("The member's role in the company."),
			}),
		)
		.describe("Everyone in the company, oldest membership first."),
});

/**
 * A recoverable tool error.
 *
 * The text tells the model what went wrong and what to do next. Throwing
 * instead would hand the model a stack trace and no way forward.
 */
function errorResult(message: string) {
	return {
		isError: true,
		content: [{ type: "text" as const, text: message }],
	};
}

// ============================================================
// The fixed business questions
//
// Every question is SQL we wrote and reviewed, with $1 for the company.
// The model picks a name; it never writes SQL. That is the safety story
// of these tools: no question can read another company's rows, and no
// question can change anything.
// ============================================================

const QUESTIONS: Record<z.infer<typeof BusinessQuestion>, { title: string; sql: string }> = {
	monthly_revenue: {
		title: "Revenue by month",
		sql: `SELECT to_char(o.ordered_on, 'YYYY-MM') AS month,
				SUM(oi.quantity * oi.unit_price)::float8 AS revenue
			FROM orders AS o
			JOIN order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE o.org_id = $1
			GROUP BY month
			ORDER BY month`,
	},
	top_products: {
		title: "Top products by revenue",
		sql: `SELECT p.name AS product,
				SUM(oi.quantity * oi.unit_price)::float8 AS revenue
			FROM order_items AS oi
			JOIN products AS p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
			WHERE oi.org_id = $1
			GROUP BY p.name
			ORDER BY revenue DESC
			LIMIT 5`,
	},
	best_customers: {
		title: "Best customers by spend",
		sql: `SELECT c.name AS customer,
				SUM(oi.quantity * oi.unit_price)::float8 AS revenue
			FROM orders AS o
			JOIN customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
			JOIN order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE o.org_id = $1
			GROUP BY c.name
			ORDER BY revenue DESC
			LIMIT 5`,
	},
	revenue_by_category: {
		title: "Revenue by category",
		sql: `SELECT cat.name AS category,
				SUM(oi.quantity * oi.unit_price)::float8 AS revenue
			FROM order_items AS oi
			JOIN products AS p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
			JOIN categories AS cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id
			WHERE oi.org_id = $1
			GROUP BY cat.name
			ORDER BY revenue DESC`,
	},
	average_order_value: {
		title: "Average order value",
		sql: `SELECT ROUND(AVG(total), 2)::float8 AS average_order_value
			FROM (
				SELECT o.order_id, SUM(oi.quantity * oi.unit_price) AS total
				FROM orders AS o
				JOIN order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
				WHERE o.org_id = $1
				GROUP BY o.order_id
			) AS totals`,
	},
	orders_per_customer: {
		title: "Orders per customer",
		sql: `SELECT c.name AS customer, COUNT(*)::int AS orders
			FROM orders AS o
			JOIN customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
			WHERE o.org_id = $1
			GROUP BY c.name
			ORDER BY orders DESC, customer`,
	},
	sales_by_city: {
		title: "Revenue by customer city",
		sql: `SELECT c.city AS city,
				SUM(oi.quantity * oi.unit_price)::float8 AS revenue
			FROM orders AS o
			JOIN customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
			JOIN order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE o.org_id = $1
			GROUP BY c.city
			ORDER BY revenue DESC`,
	},
	monthly_order_count: {
		title: "Orders per month",
		sql: `SELECT to_char(ordered_on, 'YYYY-MM') AS month, COUNT(*)::int AS orders
			FROM orders
			WHERE org_id = $1
			GROUP BY month
			ORDER BY month`,
	},
	repeat_customers: {
		title: "Customers with more than one order",
		sql: `SELECT c.name AS customer, COUNT(*)::int AS orders
			FROM orders AS o
			JOIN customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
			WHERE o.org_id = $1
			GROUP BY c.name
			HAVING COUNT(*) > 1
			ORDER BY orders DESC, customer`,
	},
	product_units_sold: {
		title: "Units sold per product",
		sql: `SELECT p.name AS product, SUM(oi.quantity)::int AS units
			FROM order_items AS oi
			JOIN products AS p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
			WHERE oi.org_id = $1
			GROUP BY p.name
			ORDER BY units DESC`,
	},
};

// ============================================================
// Comparing the flat design with the normalized one
// ============================================================

type CompareQuestion = z.infer<typeof CompareDesignsInput>["question"];

const COMPARISONS: Record<
	CompareQuestion,
	{ flat: string; normalized: string; note: (key: string) => string }
> = {
	revenue_by_product: {
		flat: `SELECT product_name AS key, SUM(quantity * unit_price)::float8 AS value
			FROM staging.flat_sales WHERE org_id = $1 GROUP BY product_name ORDER BY product_name`,
		normalized: `SELECT p.name AS key, SUM(oi.quantity * oi.unit_price)::float8 AS value
			FROM order_items AS oi
			JOIN products AS p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
			WHERE oi.org_id = $1 GROUP BY p.name ORDER BY p.name`,
		note: (key) =>
			`"${key}" is not one product: the flat cell merged several products under one name, so its revenue can never be split, renamed or joined to a catalog.`,
	},
	revenue_by_customer: {
		flat: `SELECT customer_name AS key, SUM(quantity * unit_price)::float8 AS value
			FROM staging.flat_sales WHERE org_id = $1 GROUP BY customer_name ORDER BY customer_name`,
		normalized: `SELECT c.name AS key, SUM(oi.quantity * oi.unit_price)::float8 AS value
			FROM orders AS o
			JOIN customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
			JOIN order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE o.org_id = $1 GROUP BY c.name ORDER BY c.name`,
		note: () =>
			"The flat table repeats the customer on every row: a rename has to touch every copy, and one missed row splits the customer in two.",
	},
	customer_cities: {
		flat: `SELECT customer_name AS key, string_agg(DISTINCT customer_city, ', ') AS value
			FROM staging.flat_sales WHERE org_id = $1 GROUP BY customer_name ORDER BY customer_name`,
		normalized: `SELECT name AS key, city AS value
			FROM customers WHERE org_id = $1 ORDER BY name`,
		note: () =>
			"The flat table stores the city on every order line, so one customer can show two cities. The normalized table stores the city once, on the customer.",
	},
};

/** A readable message from anything that was thrown. */
function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** All rows as a small pipe-separated table the model can read. */
function rowsText(rows: z.infer<typeof Row>[]): string {
	if (rows.length === 0) return "no rows";
	const columns = Object.keys(rows[0]);
	const lines = [columns.join(" | ")];
	for (const row of rows) {
		lines.push(columns.map((column) => String(row[column] ?? "")).join(" | "));
	}
	return lines.join("\n");
}

/** Run one parameterized query inside the tenant's transaction. */
async function rowsFor(
	ctx: ToolContext,
	sql: string,
	params: unknown[],
): Promise<z.infer<typeof Row>[]> {
	return forTenant(ctx.databaseUrl, ctx.tenant.orgId, async (client) => {
		const result = await client.query(sql, params);
		return result.rows as z.infer<typeof Row>[];
	});
}

/**
 * Describe the design: tables, columns, keys and links.
 *
 * Deliberately no sample rows and no indexes. The model needs the shape of
 * the design to explain it, and every extra row spends context that the
 * next question needs.
 */
async function describeSchema(ctx: ToolContext): Promise<z.infer<typeof DescribeSchemaOutput>> {
	return forTenant(ctx.databaseUrl, ctx.tenant.orgId, async (client) => {
		const columns = await client.query<{
			table_schema: string;
			table_name: string;
			column_name: string;
			data_type: string;
			is_nullable: string;
		}>(`SELECT table_schema, table_name, column_name, data_type, is_nullable
			FROM information_schema.columns
			WHERE table_schema IN ('public', 'staging') AND table_name <> 'schema_migrations'
			ORDER BY table_schema, table_name, ordinal_position`);

		const constraints = await client.query<{
			table_schema: string;
			table_name: string;
			kind: string;
			definition: string;
		}>(`SELECT ns.nspname AS table_schema,
				rel.relname AS table_name,
				CASE con.contype WHEN 'p' THEN 'primary key' ELSE 'foreign key' END AS kind,
				pg_get_constraintdef(con.oid) AS definition
			FROM pg_constraint AS con
			JOIN pg_class AS rel ON rel.oid = con.conrelid
			JOIN pg_namespace AS ns ON ns.oid = rel.relnamespace
			WHERE con.contype IN ('p', 'f')
				AND ns.nspname IN ('public', 'staging')
				AND rel.relname <> 'schema_migrations'
			ORDER BY ns.nspname, rel.relname, con.contype DESC`);

		const tables = new Map<string, z.infer<typeof TableDescription>>();
		for (const row of columns.rows) {
			const key = `${row.table_schema}.${row.table_name}`;
			const table = tables.get(key) ?? {
				schema: row.table_schema,
				table: row.table_name,
				columns: [],
				primaryKey: null,
				foreignKeys: [],
			};
			table.columns.push({
				name: row.column_name,
				type: row.data_type,
				nullable: row.is_nullable === "YES",
			});
			tables.set(key, table);
		}

		for (const row of constraints.rows) {
			const table = tables.get(`${row.table_schema}.${row.table_name}`);
			if (!table) continue;
			if (row.kind === "primary key") table.primaryKey = row.definition;
			else table.foreignKeys.push(row.definition);
		}

		const list = [...tables.values()];
		const summary = `The design has ${list.length} table(s): ${list
			.map((table) => `${table.schema}.${table.table}`)
			.join(", ")}. staging.flat_sales is the original spreadsheet; the public tables are the normalized design, and every row is owned by org_id.`;

		return { tables: list, summary };
	});
}

/** Run one question against both designs and list where they disagree. */
async function compareDesigns(
	ctx: ToolContext,
	question: CompareQuestion,
): Promise<z.infer<typeof CompareDesignsOutput>> {
	const comparison = COMPARISONS[question];

	return forTenant(ctx.databaseUrl, ctx.tenant.orgId, async (client) => {
		const flat = (await client.query(comparison.flat, [ctx.tenant.orgId])).rows as z.infer<
			typeof Row
		>[];
		const normalized = (await client.query(comparison.normalized, [ctx.tenant.orgId]))
			.rows as z.infer<typeof Row>[];

		const toMap = (rows: z.infer<typeof Row>[]) =>
			new Map(rows.map((row) => [String(row.key), String(row.value)]));
		const flatMap = toMap(flat);
		const normalizedMap = toMap(normalized);

		const keys = [...new Set([...flatMap.keys(), ...normalizedMap.keys()])].sort();
		const differences = keys
			.filter((key) => (flatMap.get(key) ?? "(missing)") !== (normalizedMap.get(key) ?? "(missing)"))
			.map((key) => ({
				key,
				flat: flatMap.get(key) ?? "(missing)",
				normalized: normalizedMap.get(key) ?? "(missing)",
				note: comparison.note(key),
			}));

		const summary =
			differences.length === 0
				? `The flat table and the normalized design agree on all ${keys.length} key(s) for ${question}. They will not agree for long: the flat design has no constraints to stop a contradiction.`
				: `${differences.length} difference(s) out of ${keys.length} key(s) for ${question}: ${differences
						.map((difference) => `${difference.key} (flat: ${difference.flat}, normalized: ${difference.normalized})`)
						.join("; ")}`;

		return { question, flat, normalized, differences, summary };
	});
}

// ============================================================
// Paged reads and a transactional write
// ============================================================

/** A keyset cursor: the last order's date and ID, so the next page starts after it. */
function encodeCursor(order: { orderedOn: string; orderId: string }): string {
	return `${order.orderedOn}|${order.orderId}`;
}

function decodeCursor(cursor: string | undefined): { date: string; id: string } | undefined {
	if (!cursor) return undefined;
	const [date, id] = cursor.split("|");
	return date && id ? { date, id } : undefined;
}

/** One page of orders, newest first, with filters and a keyset cursor. */
export async function listOrders(
	ctx: ToolContext,
	input: z.infer<typeof ListOrdersInput>,
): Promise<z.infer<typeof ListOrdersOutput>> {
	const after = decodeCursor(input.cursor);
	const limit = input.limit;

	const rows = await forTenant(ctx.databaseUrl, ctx.tenant.orgId, async (client) => {
		const result = await client.query(
			`SELECT o.order_id AS "orderId",
					o.ordered_on::text AS "orderedOn",
					c.name AS customer,
					SUM(oi.quantity * oi.unit_price)::float8 AS total,
					COUNT(*)::int AS lines
			 FROM orders AS o
			 JOIN customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
			 JOIN order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			 WHERE o.org_id = $1
			   AND ($2::date IS NULL OR o.ordered_on >= $2::date)
			   AND ($3::date IS NULL OR o.ordered_on <= $3::date)
			   AND ($4::text IS NULL OR c.name ILIKE '%' || $4::text || '%')
			   AND ($5::text IS NULL OR EXISTS (
					SELECT 1
					FROM order_items AS x
					JOIN products AS p ON p.org_id = x.org_id AND p.product_id = x.product_id
					WHERE x.org_id = o.org_id AND x.order_id = o.order_id
					  AND p.name ILIKE '%' || $5::text || '%'))
			   AND ($6::date IS NULL OR (o.ordered_on, o.order_id) < ($6::date, $7::text))
			 GROUP BY o.order_id, o.ordered_on, c.name
			 ORDER BY o.ordered_on DESC, o.order_id DESC
			 LIMIT $8::int`,
			[
				ctx.tenant.orgId,
				input.from ?? null,
				input.to ?? null,
				input.customer ?? null,
				input.product ?? null,
				after?.date ?? null,
				after?.id ?? null,
				// One extra row tells us whether another page exists.
				limit + 1,
			],
		);
		return result.rows as Array<{
			orderId: string;
			orderedOn: string;
			customer: string;
			total: number;
			lines: number;
		}>;
	});

	const hasMore = rows.length > limit;
	const orders = rows.slice(0, limit);
	const nextCursor = hasMore && orders.length > 0 ? encodeCursor(orders[orders.length - 1]) : undefined;

	const summary =
		orders.length === 0
			? "No orders match those filters."
			: `${orders.length} order(s), newest first, from ${orders[0].orderedOn} (${
					orders[0].customer
				}) to ${orders[orders.length - 1].orderedOn}: ${orders
					.map((order) => `${order.orderId} ${order.customer} ${order.total}`)
					.join(", ")}${nextCursor ? '. More orders exist; call list_orders again with the cursor.' : ""}`;

	return { orders, count: orders.length, ...(nextCursor ? { nextCursor } : {}), summary };
}

/** Totals by month, product or customer. The month query is the step 5 question; the others add the IDs create_order needs. */
export async function salesSummary(
	ctx: ToolContext,
	by: z.infer<typeof SalesSummaryInput>["by"],
): Promise<z.infer<typeof SalesSummaryOutput>> {
	const definition =
		by === "month"
			? QUESTIONS.monthly_revenue
			: by === "product"
				? {
						title: "Sales by product",
						sql: `SELECT p.product_id, p.name AS product,
								SUM(oi.quantity * oi.unit_price)::float8 AS revenue
							FROM order_items AS oi
							JOIN products AS p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
							WHERE oi.org_id = $1
							GROUP BY p.product_id, p.name
							ORDER BY revenue DESC
							LIMIT 10`,
					}
				: {
						title: "Sales by customer",
						sql: `SELECT c.customer_id, c.name AS customer,
								SUM(oi.quantity * oi.unit_price)::float8 AS revenue
							FROM orders AS o
							JOIN customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
							JOIN order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
							WHERE o.org_id = $1
							GROUP BY c.customer_id, c.name
							ORDER BY revenue DESC
							LIMIT 10`,
					};

	const rows = await rowsFor(ctx, definition.sql, [ctx.tenant.orgId]);
	const columns = rows.length > 0 ? Object.keys(rows[0]) : [];

	return {
		by,
		columns,
		rows,
		summary:
			rows.length === 0
				? `${definition.title}: no rows. This company has no sales data yet.`
				: `${definition.title} (${rows.length} row(s)):\n${rowsText(rows)}`,
	};
}

/**
 * Create an order and its lines in one transaction.
 *
 * The customer and every product are checked inside the same transaction
 * that writes, so nothing can change between the check and the insert. The
 * product's current catalog price is copied into the line's unit_price on
 * purpose (step 5): a later price change must not rewrite this sale.
 */
async function createOrder(
	ctx: ToolContext,
	input: z.infer<typeof CreateOrderInput>,
): Promise<
	{ ok: true; order: z.infer<typeof CreateOrderOutput> } | { ok: false; message: string }
> {
	const productIds = input.items.map((item) => item.product_id);
	if (new Set(productIds).size !== productIds.length) {
		return { ok: false, message: "Each product may appear only once in an order." };
	}

	return forTenant(ctx.databaseUrl, ctx.tenant.orgId, async (client) => {
		const customer = await client.query<{ name: string }>(
			"SELECT name FROM customers WHERE org_id = $1 AND customer_id = $2",
			[ctx.tenant.orgId, input.customer_id],
		);
		if (customer.rows.length === 0) {
			// The same message whether the customer does not exist or belongs
			// to another company: a different one would reveal that it exists.
			return {
				ok: false,
				message: `No customer has the ID "${input.customer_id}". Call get_sales_summary grouped by customer to see the IDs that exist.`,
			};
		}

		const products = await client.query<{ product_id: string; name: string; unit_price: number }>(
			"SELECT product_id, name, unit_price::float8 AS unit_price FROM products WHERE org_id = $1 AND product_id = ANY($2::text[])",
			[ctx.tenant.orgId, productIds],
		);
		const catalog = new Map(products.rows.map((row) => [row.product_id, row]));
		const missing = productIds.filter((id) => !catalog.has(id));
		if (missing.length > 0) {
			return {
				ok: false,
				message: `No product has the ID(s) ${missing.join(", ")}. Call get_sales_summary grouped by product to see the IDs that exist.`,
			};
		}

		const orderedOn = input.ordered_on ?? new Date().toISOString().slice(0, 10);
		const orderId = `o-${crypto.randomUUID()}`;

		await client.query(
			"INSERT INTO orders (org_id, order_id, customer_id, ordered_on) VALUES ($1, $2, $3, $4)",
			[ctx.tenant.orgId, orderId, input.customer_id, orderedOn],
		);

		const lines: z.infer<typeof CreateOrderOutput>["lines"] = [];
		for (const item of input.items) {
			const product = catalog.get(item.product_id);
			if (!product) continue; // unreachable: checked above
			await client.query(
				"INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4, $5)",
				[ctx.tenant.orgId, orderId, item.product_id, item.quantity, product.unit_price],
			);
			lines.push({
				productId: item.product_id,
				product: product.name,
				quantity: item.quantity,
				unitPrice: product.unit_price,
			});
		}

		return {
			ok: true,
			order: {
				orderId,
				orderedOn,
				customer: customer.rows[0].name,
				total: lines.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0),
				lines,
			},
		};
	});
}

// ============================================================
// The MCP server, built fresh for each request with its tenant
// ============================================================

function createServer(ctx: ToolContext) {
	const server = new McpServer({
		name: "learn-mcp-step-06",
		version: "1.0.0",
	});

	server.registerTool(
		"describe_schema",
		{
			description:
				"Describe the sales database design: every table with its columns, primary key and foreign keys. Use this when the user asks how the data is organized, what tables exist, or why the design is normalized. It returns the shape of the design, not rows of data.",
			inputSchema: z.object({}),
			outputSchema: DescribeSchemaOutput,
			annotations: { readOnlyHint: true },
		},
		async () => {
			try {
				return {
					content: [{ type: "text", text: (await describeSchema(ctx)).summary }],
					structuredContent: await describeSchema(ctx),
				};
			} catch (error) {
				return errorResult(
					`The database could not be read: ${message(error)}. Check that DATABASE_URL is set and the migrations have run.`,
				);
			}
		},
	);

	server.registerTool(
		"answer_business_question",
		{
			description:
				"Answer a sales question for the signed-in user's company by running one fixed, reviewed query. Pick the question by name: monthly_revenue (revenue per month), top_products (best products by revenue), best_customers (top customers by spend), revenue_by_category, average_order_value, orders_per_customer, sales_by_city, monthly_order_count, repeat_customers (customers with more than one order) or product_units_sold. It never runs SQL the model writes. If a question returns no rows, the company has no sales data yet.",
			inputSchema: AnswerBusinessQuestionInput,
			outputSchema: AnswerBusinessQuestionOutput,
			annotations: { readOnlyHint: true },
		},
		async ({ question }) => {
			const definition = QUESTIONS[question];

			try {
				const rows = await rowsFor(ctx, definition.sql, [ctx.tenant.orgId]);
				const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
				const summary =
					rows.length === 0
						? `${definition.title}: no rows. This company has no sales data yet.`
						: `${definition.title} (${rows.length} row(s)):\n${rowsText(rows)}`;

				return {
					content: [{ type: "text", text: summary }],
					structuredContent: { question, columns, rows, rowCount: rows.length, summary },
				};
			} catch (error) {
				return errorResult(
					`That question could not be answered because the database is unavailable: ${message(error)}.`,
				);
			}
		},
	);

	server.registerTool(
		"compare_designs",
		{
			description:
				"Run the same question against the flat spreadsheet (staging.flat_sales) and the normalized tables, and report where the two designs disagree. Use this when the user asks why normalization matters or what goes wrong with a spreadsheet. Pick revenue_by_product, revenue_by_customer or customer_cities. The normalized answer is the trustworthy one.",
			inputSchema: CompareDesignsInput,
			outputSchema: CompareDesignsOutput,
			annotations: { readOnlyHint: true },
		},
		async ({ question }) => {
			try {
				const result = await compareDesigns(ctx, question);
				return {
					content: [{ type: "text", text: result.summary }],
					structuredContent: result,
				};
			} catch (error) {
				return errorResult(
					`The comparison could not run because the database is unavailable: ${message(error)}.`,
				);
			}
		},
	);

	server.registerTool(
		"list_orders",
		{
			description:
				"List the signed-in user's company's orders, newest first, with filters (a date range, a customer name, a product name) and cursor pagination. Each order carries its customer, total value and line count. Use this when the user wants to see, search or page through orders; use get_sales_summary when they want totals instead.",
			inputSchema: ListOrdersInput,
			outputSchema: ListOrdersOutput,
			annotations: { readOnlyHint: true },
		},
		async (input) => {
			try {
				const result = await listOrders(ctx, input);
				return {
					content: [{ type: "text", text: result.summary }],
					structuredContent: result,
				};
			} catch (error) {
				return errorResult(
					`Orders could not be read because the database is unavailable: ${message(error)}.`,
				);
			}
		},
	);

	server.registerTool(
		"get_sales_summary",
		{
			description:
				"Give the signed-in user's company's sales totals, grouped by month, by product or by customer. It also returns the customer and product IDs that create_order needs. Use this for 'how much did we sell', 'top products' or 'best customers'; use list_orders to see individual orders.",
			inputSchema: SalesSummaryInput,
			outputSchema: SalesSummaryOutput,
			annotations: { readOnlyHint: true },
		},
		async ({ by }) => {
			try {
				const result = await salesSummary(ctx, by);
				return {
					content: [{ type: "text", text: result.summary }],
					structuredContent: result,
				};
			} catch (error) {
				return errorResult(
					`The summary could not be read because the database is unavailable: ${message(error)}.`,
				);
			}
		},
	);

	server.registerTool(
		"create_order",
		{
			title: "Create an order",
			description:
				"Create a sales order for the signed-in user's company: one customer and one or more product lines, written together in one transaction so all of it is saved or none of it. Get the customer and product IDs from get_sales_summary first. The line price is copied from the catalog at the time of sale. Use this only when the user explicitly asks to record an order.",
			inputSchema: CreateOrderInput,
			outputSchema: CreateOrderOutput,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
		},
		async (input) => {
			try {
				const result = await createOrder(ctx, input);
				if (!result.ok) {
					return errorResult(result.message);
				}
				const { order } = result;
				return {
					content: [
						{
							type: "text",
							text: `Created order ${order.orderId} for ${order.customer} on ${order.orderedOn}: ${order.lines
								.map((line) => `${line.quantity} x ${line.product} at ${line.unitPrice}`)
								.join(", ")}. Total: ${order.total}.`,
						},
					],
					structuredContent: order,
				};
			} catch (error) {
				return errorResult(
					`The order could not be created: ${message(error)}. Nothing was saved.`,
				);
			}
		},
	);

	server.registerTool(
		"list_company_members",
		{
			title: "List company members",
			description:
				"List everyone in the signed-in user's company with their role. Use this when an admin asks who else is in the company or who has which role. It is admin-only: a member who calls it receives an error.",
			inputSchema: z.object({}),
			outputSchema: CompanyMembersOutput,
			annotations: { readOnlyHint: true },
		},
		async () => {
			// The token's role may be minutes old. Re-read the membership now,
			// right before the action, so a demotion takes effect immediately.
			const role = await currentRole(ctx.authDb, ctx.tenant.orgId, ctx.tenant.userId);

			if (role !== "admin") {
				return errorResult(
					"403 Forbidden: only a company admin can list company members. Ask an admin to do it, or to make you an admin.",
				);
			}

			const { results } = await ctx.authDb
				.prepare(
					`SELECT member."userId" AS userId, "user".email AS email, member.role AS role
					 FROM member
					 JOIN "user" ON "user".id = member."userId"
					 WHERE member."organizationId" = ?
					 ORDER BY member."createdAt" ASC`,
				)
				.bind(ctx.tenant.orgId)
				.all<{ userId: string; email: string | null; role: string }>();

			const members = results.map((row) => ({
				userId: row.userId,
				email: row.email ?? "(no email)",
				role: row.role === "admin" ? ("admin" as const) : ("member" as const),
			}));

			return {
				content: [
					{
						type: "text",
						text:
							members.length === 0
								? "This company has no members recorded."
								: `Company members:\n${members
										.map((member) => `- ${member.email} (${member.role})`)
										.join("\n")}`,
					},
				],
				structuredContent: { companyId: ctx.tenant.orgId, members },
			};
		},
	);

	return server;
}

// ============================================================
// Tenant lookup
// ============================================================

/**
 * The caller's current role in the company, read from D1 now.
 *
 * Returning null means the person is no longer a member: removed, or never in
 * this company. A token keeps its claims until it expires, so this lookup is
 * what makes a removal take effect on the next call.
 */
async function currentRole(
	db: D1Database,
	orgId: string,
	userId: string,
): Promise<"member" | "admin" | null> {
	const row = await db
		.prepare('SELECT role FROM member WHERE "organizationId" = ? AND "userId" = ? LIMIT 1')
		.bind(orgId, userId)
		.first<{ role: string }>();

	if (!row) return null;
	return row.role === "admin" ? "admin" : "member";
}

function jsonRpcError(status: number, message: string): Response {
	return new Response(
		JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }),
		{ status, headers: { "content-type": "application/json" } },
	);
}

/** True when Better Auth rejected the call because no session was sent. */
function isUnauthorized(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"statusCode" in error &&
		(error as { statusCode?: unknown }).statusCode === 401
	);
}

// ============================================================
// Routing
// ============================================================

async function handleMcpRequest(
	request: Request,
	bindings: Bindings,
	origin: string,
): Promise<Response> {
	const auth = getAuth(bindings, request.url);

	return requireMcpAuth(
		auth,
		async (verifiedRequest, claims) => {
			const userId = typeof claims.sub === "string" ? claims.sub : undefined;
			let orgId = typeof claims.org_id === "string" ? claims.org_id : undefined;

			if (!userId) {
				return jsonRpcError(403, "This token does not identify a person. Reconnect the app.");
			}

			if (!orgId) {
				// A token minted for a session that had no active company (for
				// example a session from before the person's company existed). The
				// lookup is still keyed by the verified user id, never by tool
				// input, and the person's first company is the one they own.
				const membership = await bindings.AUTH_D1.prepare(
					'SELECT "organizationId" AS organizationId FROM member WHERE "userId" = ? ORDER BY "createdAt" ASC LIMIT 1',
				)
					.bind(userId)
					.first<{ organizationId: string }>();
				orgId = membership?.organizationId;
			}

			if (!orgId) {
				// Reconnecting fixes it, and the message says so rather than
				// failing silently.
				return jsonRpcError(
					403,
					"This token has no company. Remove the connector and add it again to sign in afresh.",
				);
			}

			const role = await currentRole(bindings.AUTH_D1, orgId, userId);
			if (!role) {
				return jsonRpcError(
					403,
					"You are not a member of this company any more. Ask an admin to add you, then reconnect.",
				);
			}

			// A fresh handler per request carries the tenant into every tool. It
			// holds no state, so nothing leaks from one request to the next.
			const handler = createMcpHandler(() =>
				createServer({ authDb: bindings.AUTH_D1, databaseUrl: bindings.HYPERDRIVE.connectionString, tenant: { orgId, userId, role } }),
			);

			return handler.fetch(verifiedRequest);
		},
		// Exactly the resource string given to `mcp()` in src/auth.ts. A different
		// value fails every audience check.
		{ resource: `${origin}/mcp` },
	)(request);
}

export default {
	async fetch(request: Request, env: Bindings): Promise<Response> {
		const url = new URL(request.url);
		const origin = resolveOrigin(request.url);
		const auth = getAuth(env, request.url);

		// Better Auth serves every endpoint under /api/auth, and the MCP plugin
		// publishes the OAuth discovery documents at /.well-known/*.
		if (url.pathname.startsWith("/api/auth") || url.pathname.startsWith("/.well-known/")) {
			return auth.handler(request);
		}

		if (url.pathname === "/mcp") {
			return handleMcpRequest(request, env, origin);
		}

		if (url.pathname === "/sign-in" && request.method === "GET") {
			return signInPage({ oauthQuery: signedOAuthQuery(request) });
		}

		if (url.pathname === "/consent") {
			if (request.method === "GET") {
				const oauthQuery = signedOAuthQuery(request);
				const params = new URLSearchParams(oauthQuery);
				const clientId = params.get("client_id") ?? "";
				const scopes = (params.get("scope") ?? "").split(/\s+/).filter(Boolean);

				let clientName: string | undefined;
				try {
					const client = await auth.api.getOAuthClientPublic({
						query: { client_id: clientId },
						headers: request.headers,
					});
					clientName = client.client_name ?? undefined;
				} catch {
					// An unknown or disabled client is shown as a plain request;
					// Better Auth refuses it when the person tries to continue.
					clientName = undefined;
				}

				return consentPage({
					oauthQuery,
					clientName,
					clientIdHost: displayHost(clientId),
					redirectHost: displayHost(params.get("redirect_uri") ?? undefined),
					scopes,
				});
			}

			if (request.method === "POST") {
				const form = await request.formData();
				const oauthQuery = String(form.get("oauth_query") ?? "");
				const accept = form.get("accept") === "true";
				const scopes = new URLSearchParams(oauthQuery)
					.get("scope")
					?.split(/\s+/)
					.filter(Boolean) ?? [];

				if (!oauthQuery) {
					return new Response("Missing oauth_query.", { status: 400 });
				}

				try {
					// `auth.handler` answers this endpoint with JSON, telling a
					// client-side helper where to go. A plain form post has no such
					// helper, so we make the call here and send the browser on
					// ourselves. Without this, clicking Allow looks like nothing
					// happens.
					const result = await auth.api.oauth2Consent({
						body: { accept, oauth_query: oauthQuery },
						headers: request.headers,
					});
					return new Response(null, {
						status: 303,
						headers: { location: result.url, "cache-control": "no-store" },
					});
				} catch (error) {
					console.error("Consent could not be completed", error);
					// No session cookie (an old tab, or a browser that dropped the
					// cookie): send the person through sign-in again with the same
					// signed request, rather than failing here.
					if (isUnauthorized(error)) {
						return new Response(null, {
							status: 303,
							headers: { location: `/sign-in?${oauthQuery}`, "cache-control": "no-store" },
						});
					}
					const message = error instanceof Error ? error.message : String(error);
					return consentPage({
						oauthQuery,
						scopes,
						error: `That approval could not be completed (${message}). Go back to the app and try connecting again.`,
					});
				}
			}
		}

		if (url.pathname === "/") {
			return new Response(
				[
					"Stockroom sales MCP server",
					"",
					`Connect an MCP client to ${origin}/mcp`,
					`Sign in at ${origin}/sign-in`,
				].join("\n"),
				{ headers: { "content-type": "text/plain; charset=utf-8" } },
			);
		}

		return new Response("Not found", { status: 404 });
	},
} satisfies ExportedHandler<Bindings>;
