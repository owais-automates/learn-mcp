import { requireMcpAuth } from "@better-auth/mcp";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { exports } from "cloudflare:workers";
import type { Client } from "pg";
import { z } from "zod";
import { getAuth, resolveOrigin } from "./auth";
import { type Embedder, embedderFor } from "./embeddings";
import { consentPage, displayHost, invitationPage, invitationResultPage, signInPage, signedOAuthQuery } from "./pages";
import { findProducts, searchPolicy, SIMILARITY_THRESHOLD, upsertPolicyDocument } from "./retrieval";
import {
	companySkills,
	UpdateCompanyPlaybookInput,
	UpdateCompanyPlaybookOutput,
	writeCompanyPlaybook,
} from "./skills";
import { forCompany, resolveTenant, type Tenant, tenantKey, userObjectName } from "./tenant";
import {
	batchRows,
	consumeDeadLetter,
	consumeImportMessage,
	IMPORT_DEAD_LETTER_QUEUE,
	type ImportMessage,
	importSummaryText,
	MAX_CSV_CHARS,
	parseOrdersCsv,
	readImportStatuses,
} from "./imports";
import { type DraftView, type UserState } from "./user-state";
import { registerWidgetResources, WIDGETS } from "./widgets";

// The Durable Object class must be exported from the entrypoint module so
// Cloudflare can serve it; cloudflare.config.ts lists it under exports.
export { UserState } from "./user-state";

// ============================================================
// Bindings
//
// `AUTH_D1` holds auth data only: users, sessions, memberships and OAuth
// clients. Business data lives in Neon Postgres: the shared database
// through `HYPERDRIVE`, and an enterprise company's own database through
// `ENTERPRISE_HYPERDRIVE`. `SETTINGS` caches per-company settings.
// `BETTER_AUTH_SECRET` signs the tokens; it is a Worker secret.
// ============================================================

export type Bindings = {
	AUTH_D1: D1Database;
	SETTINGS: KVNamespace;
	HYPERDRIVE: Hyperdrive;
	ENTERPRISE_HYPERDRIVE: Hyperdrive;
	AI: Ai;
	EMBEDDER?: string;
	BETTER_AUTH_SECRET: string;
	/** The producer binding for bulk imports; the same Worker consumes it. */
	ORDER_IMPORTS: Queue<ImportMessage>;
};

// ============================================================
// Who is calling
//
// The tenant is resolved once per request (src/tenant.ts) from the verified
// token, then used by every tool. No tool takes a company or user ID as an
// argument, and no tool knows which database tier serves it.
// ============================================================

export type ToolContext = {
	authDb: D1Database;
	settingsCache: KVNamespace;
	tenant: Tenant;
	auth: ReturnType<typeof getAuth>;
	embedder: Embedder;
	/** The one data layer: routes to this company's database and sets the company for one transaction. */
	companyData: <T>(work: (client: Client) => Promise<T>) => Promise<T>;
	/** This person's Durable Object: their draft order and their write count. */
	userState: DurableObjectStub<UserState>;
	/** The import queue: the tool sends batches here and answers at once. */
	queue: Queue<ImportMessage>;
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

const DraftLineOutput = z.object({
	productId: z.string(),
	quantity: z.number().int(),
});

const DraftViewOutput = z.object({
	draft: z
		.object({
			customerId: z.string().nullable().describe("The draft's customer, or null before one is chosen."),
			orderedOn: z.string().nullable(),
			lines: z.array(DraftLineOutput),
			updatedAt: z.string(),
		})
		.nullable()
		.describe("The draft, or null when there is none."),
	lineCount: z.number().int(),
	totalQuantity: z.number().int(),
	expiresAt: z.string().nullable().describe("When an untended draft is cleared, or null."),
	summary: z.string(),
});

const AddToDraftInput = z.object({
	product_id: z
		.string()
		.trim()
		.min(1)
		.max(64)
		.describe("The product's ID, as returned by get_sales_summary grouped by product."),
	quantity: z.number().int().min(1).max(1000).describe("How many units to add, 1 to 1000."),
	customer_id: z
		.string()
		.trim()
		.min(1)
		.max(64)
		.optional()
		.describe("The customer's ID. Give it when known; the draft needs one before it can be submitted."),
	ordered_on: z
		.string()
		.regex(/^\d{4}-\d{2}-\d{2}$/)
		.optional()
		.describe("The order date as YYYY-MM-DD, when the user names one."),
});

const OrderFormOutput = z.object({
	customers: z
		.array(z.object({ customerId: z.string(), name: z.string() }))
		.describe("The company's customers, by name, at most 100."),
	products: z
		.array(z.object({ productId: z.string(), name: z.string(), unitPrice: z.number() }))
		.describe("The company's products with their current catalog price, at most 100."),
	today: z.string().describe("Today's date, YYYY-MM-DD: the default order date."),
	summary: z.string(),
});

/** The most customers or products the order form lists: enough for a picker, small enough for the chat. */
const ORDER_FORM_LIMIT = 100;

// ============================================================
// Company tools
// ============================================================

const CompanySettings = z.object({
	currency: z.string().describe("ISO currency code, such as PKR."),
	fiscalYearStart: z.string().describe("Fiscal year start as MM-DD."),
	salesThreshold: z.number().describe("The sales amount that triggers a review."),
});

const GetCompanySettingsOutput = CompanySettings.extend({
	cached: z.boolean().describe("True when the answer came from the KV cache."),
});

const UpdateCompanySettingsInput = z
	.object({
		currency: z
			.string()
			.regex(/^[A-Z]{3}$/)
			.optional()
			.describe("ISO currency code, three capital letters, such as PKR."),
		fiscalYearStart: z
			.string()
			.regex(/^(0[1-9]|1[0-2])-([0-2][0-9]|3[01])$/)
			.optional()
			.describe("Fiscal year start as MM-DD, such as 07-01."),
		salesThreshold: z
			.number()
			.min(0)
			.max(1_000_000_000_000)
			.optional()
			.describe("The sales amount that triggers a review, 0 or more."),
	})
	.refine((value) => Object.values(value).some((field) => field !== undefined), {
		message: "Give at least one field to change.",
	});

const UpdateCompanySettingsOutput = CompanySettings.extend({
	cacheCleared: z.boolean().describe("Always true: the cached copy was removed."),
});

const ListMyCompaniesOutput = z.object({
	companies: z.array(
		z.object({
			orgId: z.string(),
			name: z.string(),
			role: z.string(),
		}),
	),
	note: z.string().describe("How to work in another company."),
});

const InviteMemberInput = z.object({
	email: z.string().email().describe("The colleague's email address."),
	role: z.enum(["member", "admin"]).default("member").describe("The role they get when they accept."),
});

const InviteMemberOutput = z.object({
	invitationId: z.string(),
	email: z.string(),
	role: z.string(),
	expiresAt: z.string(),
	acceptPath: z.string().describe("The page where the invitee accepts, once signed in."),
});

const RemoveMemberInput = z.object({
	email: z.string().email().describe("The member's email address."),
});

const RemoveMemberOutput = z.object({
	email: z.string(),
	removed: z.boolean(),
});

// ============================================================
// Bulk imports
// ============================================================

const BulkImportOrdersInput = z.object({
	csv: z
		.string()
		.min(1)
		.max(MAX_CSV_CHARS)
		.describe(
			"The CSV text. The first line must be exactly: customer_email,ordered_on,product_id,quantity. Each later line is one order: the customer's email, the date as YYYY-MM-DD, a product ID from this company and a whole-number quantity from 1 to 1000. Values must not contain commas or quotes. At most 2000 rows and 100000 characters.",
		),
});

const BulkImportOrdersOutput = z.object({
	importId: z.string().describe("The import's ID; pass it to get_import_status."),
	totalRows: z.number().int().describe("How many rows were queued."),
	batchesQueued: z.number().int().describe("How many queue messages carry the rows."),
	summary: z.string(),
});

const ImportStatusSummary = z.object({
	importId: z.string(),
	totalRows: z.number().int(),
	rowsDone: z.number().int(),
	rowsFailed: z.number().int(),
	finished: z.boolean().describe("True when every row is done, failed or the import was refused."),
	status: z.enum(["running", "finished", "refused"]),
	createdAt: z.string(),
	refusedReason: z.string().optional(),
	failureCount: z.number().int(),
	failures: z
		.array(z.object({ rowNumber: z.number().int(), reason: z.string() }))
		.describe("The first few failed rows, with the reason each one failed."),
});

const ImportStatusInput = z.object({
	import_id: z
		.string()
		.trim()
		.min(1)
		.max(100)
		.optional()
		.describe("The import ID returned by bulk_import_orders. Leave it out to list your ten most recent imports."),
});

const ImportStatusOutput = z.object({
	imports: z.array(ImportStatusSummary),
	summary: z.string(),
});

// ============================================================
// Search by meaning
// ============================================================

const PolicyPassageResult = z.object({
	documentId: z.string().describe("The policy document the passage came from, for the citation."),
	line: z.number().int().describe("The rule number in that document, for the citation."),
	content: z.string().describe("The rule's text."),
	similarity: z.number().describe("How close in meaning to the question, 0 to 1; higher is closer."),
});

const SearchSalesPolicyInput = z.object({
	question: z
		.string()
		.trim()
		.min(3)
		.max(500)
		.describe("The user's question, in their own words, such as 'can I discount a bulk order?'."),
});

const SearchSalesPolicyOutput = z.object({
	question: z.string(),
	passages: z.array(PolicyPassageResult),
	abstained: z.boolean().describe("True when nothing was close enough: the policies don't cover it."),
	message: z.string().optional().describe("What to tell the user when the search abstained."),
});

const FindProductsInput = z.object({
	query: z
		.string()
		.trim()
		.min(2)
		.max(200)
		.describe(
			"What the user is looking for, in their own words, such as 'something for keeping vaccines cold'.",
		),
});

const FindProductsOutput = z.object({
	query: z.string(),
	products: z.array(
		z.object({
			productId: z.string(),
			name: z.string(),
			description: z.string(),
			similarity: z.number().describe("How close in meaning to the query, 0 to 1."),
		}),
	),
});

const AddPolicyDocumentInput = z.object({
	documentId: z
		.string()
		.trim()
		.regex(/^[a-z0-9][a-z0-9._-]{1,63}$/i)
		.describe(
			"A short stable ID for the document, such as 'discounts'. A later call with the same ID replaces it.",
		),
	title: z.string().trim().min(3).max(120).describe("A human title, such as 'Discount policy'."),
	content: z
		.string()
		.min(10)
		.max(20_000)
		.describe("The document text: each rule starts with '1.', '2.' and so on, on its own line."),
});

const AddPolicyDocumentOutput = z.object({
	documentId: z.string(),
	title: z.string(),
	passages: z.number().int().describe("How many rules were stored."),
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
// Drafts and write limits
//
// The draft and the write count live in the person's UserState Durable
// Object (src/user-state.ts), not in this stateless handler and not in the
// business database. This request reached the object named from the verified
// token, so it can only ever be this person's.
// ============================================================

/**
 * Take one write slot, or return the error to show the model.
 *
 * The message names the limit, says when it frees up and says that retrying
 * sooner will not work, because the model otherwise retries in a loop.
 */
async function checkWriteLimit(ctx: ToolContext): Promise<ReturnType<typeof errorResult> | null> {
	const decision = await ctx.userState.takeWriteSlot();
	if (decision.allowed) return null;

	return errorResult(
		`RATE_LIMITED: this account allows ${decision.limit} write calls a minute and they are used up. ` +
			`Try again in about ${decision.retryAfterSeconds} seconds; retrying sooner will not work. ` +
			"Reading data still works, so you can keep answering questions meanwhile.",
	);
}

/** The text summary a draft tool returns. */
function draftText(view: DraftView, lead: string): string {
	if (!view.draft) {
		return `${lead}: the draft is empty. Add products with add_to_draft.`;
	}
	const lines = view.draft.lines
		.map((line) => `${line.quantity} x ${line.productId}`)
		.join(", ");
	const customer = view.draft.customerId ?? "no customer yet";
	return `${lead}: ${view.lineCount} line(s), ${view.totalQuantity} unit(s) - ${lines}. Customer: ${customer}.`;
}

/** The draft view plus its summary, ready for a tool result. */
function draftOutput(view: DraftView, lead: string) {
	return { ...view, summary: draftText(view, lead) };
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
	return ctx.companyData(async (client) => {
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
	return ctx.companyData(async (client) => {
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

	return ctx.companyData(async (client) => {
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

	const rows = await ctx.companyData(async (client) => {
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
 * Read one saved order with its lines, or null when this company has none
 * with that ID. Used by the idempotent path in createOrder.
 */
async function readOrder(
	client: Client,
	orgId: string,
	orderId: string,
): Promise<z.infer<typeof CreateOrderOutput> | null> {
	const result = await client.query<{
		ordered_on: string;
		customer: string;
		product_id: string;
		product: string;
		quantity: number;
		unit_price: number;
	}>(
		`SELECT o.ordered_on::text AS ordered_on, c.name AS customer,
		        oi.product_id, p.name AS product, oi.quantity, oi.unit_price::float8 AS unit_price
		 FROM orders o
		 JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
		 JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		 JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
		 WHERE o.org_id = $1 AND o.order_id = $2
		 ORDER BY oi.product_id`,
		[orgId, orderId],
	);

	const first = result.rows[0];
	if (!first) return null;

	const lines = result.rows.map((row) => ({
		productId: row.product_id,
		product: row.product,
		quantity: row.quantity,
		unitPrice: row.unit_price,
	}));

	return {
		orderId,
		orderedOn: first.ordered_on,
		customer: first.customer,
		total: lines.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0),
		lines,
	};
}

/**
 * Create an order and its lines in one transaction.
 *
 * The customer and every product are checked inside the same transaction
 * that writes, so nothing can change between the check and the insert. The
 * product's current catalog price is copied into the line's unit_price on
 * purpose (step 5): a later price change must not rewrite this sale.
 *
 * `orderId` lets submit_draft pass an ID derived from the draft, so a retry
 * after a network error finds the order it already wrote instead of making
 * a second one.
 */
async function createOrder(
	ctx: ToolContext,
	input: z.infer<typeof CreateOrderInput>,
	options: { orderId?: string } = {},
): Promise<
	{ ok: true; order: z.infer<typeof CreateOrderOutput> } | { ok: false; message: string }
> {
	const productIds = input.items.map((item) => item.product_id);
	if (new Set(productIds).size !== productIds.length) {
		return { ok: false, message: "Each product may appear only once in an order." };
	}

	return ctx.companyData(async (client) => {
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
		const orderId = options.orderId ?? `o-${crypto.randomUUID()}`;

		// Idempotent for a caller-supplied ID: a retried submit sees the order
		// it already saved and reports that instead of inserting a second one.
		const existing = await readOrder(client, ctx.tenant.orgId, orderId);
		if (existing) return { ok: true, order: existing };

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

/**
 * What the order form needs: this company's customers and products.
 *
 * Both queries filter by the company from the tenant context (never from
 * input), inside the company's transaction, so row-level security applies
 * as well. Names and prices only: the form needs nothing else.
 */
async function orderFormData(ctx: ToolContext): Promise<z.infer<typeof OrderFormOutput>> {
	const { customers, products } = await ctx.companyData(async (client) => {
		const customerRows = await client.query<{ customerId: string; name: string }>(
			`SELECT customer_id AS "customerId", name FROM customers WHERE org_id = $1 ORDER BY name LIMIT $2`,
			[ctx.tenant.orgId, ORDER_FORM_LIMIT],
		);
		const productRows = await client.query<{ productId: string; name: string; unitPrice: number }>(
			`SELECT product_id AS "productId", name, unit_price::float8 AS "unitPrice" FROM products WHERE org_id = $1 ORDER BY name LIMIT $2`,
			[ctx.tenant.orgId, ORDER_FORM_LIMIT],
		);
		return { customers: customerRows.rows, products: productRows.rows };
	});

	return {
		customers,
		products,
		today: new Date().toISOString().slice(0, 10),
		summary: `Opened the order form with ${customers.length} customer(s) and ${products.length} product(s). The user fills it in and presses Create order; nothing is saved until then.`,
	};
}

// ============================================================
// Company settings, members and switching
// ============================================================

/**
 * Read one company's settings, cached under a company-scoped key.
 *
 * The key starts with the company (org:<orgId>:settings), so two companies
 * can never share an entry - the bug where every company sees the first
 * company's settings.
 */
async function readCompanySettings(
	ctx: ToolContext,
): Promise<{ settings: z.infer<typeof CompanySettings>; cached: boolean }> {
	const key = tenantKey(ctx.tenant, "settings");

	const cached = await ctx.settingsCache.get(key, "json");
	if (cached) {
		return { settings: CompanySettings.parse(cached), cached: true };
	}

	const settings = await ctx.companyData(async (client) => {
		const result = await client.query<z.infer<typeof CompanySettings>>(
			`SELECT currency,
					fiscal_year_start AS "fiscalYearStart",
					sales_threshold::float8 AS "salesThreshold"
			 FROM company_settings
			 WHERE org_id = $1`,
			[ctx.tenant.orgId],
		);
		return result.rows[0] ?? { currency: "PKR", fiscalYearStart: "07-01", salesThreshold: 0 };
	});

	await ctx.settingsCache.put(key, JSON.stringify(settings), { expirationTtl: 3600 });
	return { settings, cached: false };
}

/** Write settings and clear the cached copy, so the next read is fresh. */
async function writeCompanySettings(
	ctx: ToolContext,
	input: z.infer<typeof UpdateCompanySettingsInput>,
): Promise<z.infer<typeof UpdateCompanySettingsOutput>> {
	const settings = await ctx.companyData(async (client) => {
		const result = await client.query<z.infer<typeof CompanySettings>>(
			`INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_at)
			 VALUES ($1, COALESCE($2, 'PKR'), COALESCE($3, '07-01'), COALESCE($4, 0), now())
			 ON CONFLICT (org_id) DO UPDATE SET
				currency = COALESCE($2, company_settings.currency),
				fiscal_year_start = COALESCE($3, company_settings.fiscal_year_start),
				sales_threshold = COALESCE($4, company_settings.sales_threshold),
				updated_at = now()
			 RETURNING currency,
				fiscal_year_start AS "fiscalYearStart",
				sales_threshold::float8 AS "salesThreshold"`,
			[
				ctx.tenant.orgId,
				input.currency ?? null,
				input.fiscalYearStart ?? null,
				input.salesThreshold ?? null,
			],
		);
		return result.rows[0];
	});

	await ctx.settingsCache.delete(tenantKey(ctx.tenant, "settings"));
	return { ...settings, cacheCleared: true };
}

/**
 * Create an invitation row through Better Auth's adapter.
 *
 * The organization plugin's endpoints expect a signed-in browser session,
 * not the connector's OAuth token, so a tool cannot call them. The adapter
 * is the same store the plugin reads, and the caller's admin role is checked
 * by the tool itself, in the tenant context.
 */
async function inviteMember(
	ctx: ToolContext,
	input: z.infer<typeof InviteMemberInput>,
): Promise<{ ok: true; invitation: z.infer<typeof InviteMemberOutput> } | { ok: false; message: string }> {
	const email = input.email.toLowerCase();

	const existing = await ctx.authDb
		.prepare(
			`SELECT 1 AS found
			 FROM member AS m JOIN "user" AS u ON u.id = m."userId"
			 WHERE m."organizationId" = ? AND lower(u.email) = ? LIMIT 1`,
		)
		.bind(ctx.tenant.orgId, email)
		.first();

	if (existing) {
		return { ok: false, message: `${input.email} is already a member of this company.` };
	}

	const authContext = await ctx.auth.$context;
	const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

	const invitation = await authContext.adapter.create<{ id: string }>({
		model: "invitation",
		data: {
			id: crypto.randomUUID(),
			organizationId: ctx.tenant.orgId,
			email,
			role: input.role,
			status: "pending",
			expiresAt,
			createdAt: new Date(),
			inviterId: ctx.tenant.userId,
		},
	});

	return {
		ok: true,
		invitation: {
			invitationId: invitation.id,
			email,
			role: input.role,
			expiresAt: expiresAt.toISOString(),
			acceptPath: `/accept-invitation?id=${invitation.id}`,
		},
	};
}

/** Remove a member. The next request by them re-checks membership and fails. */
async function removeMember(
	ctx: ToolContext,
	input: z.infer<typeof RemoveMemberInput>,
): Promise<{ ok: true } | { ok: false; message: string }> {
	const email = input.email.toLowerCase();

	const row = await ctx.authDb
		.prepare(
			`SELECT m.id AS memberId, m.role AS role, u.id AS userId
			 FROM member AS m JOIN "user" AS u ON u.id = m."userId"
			 WHERE m."organizationId" = ? AND lower(u.email) = ? LIMIT 1`,
		)
		.bind(ctx.tenant.orgId, email)
		.first<{ memberId: string; role: string; userId: string }>();

	if (!row) {
		return { ok: false, message: `No member of this company has the email ${input.email}.` };
	}
	if (row.userId === ctx.tenant.userId) {
		return { ok: false, message: "You cannot remove yourself. Ask another admin to do it." };
	}
	if (row.role === "admin") {
		const admins = await ctx.authDb
			.prepare('SELECT count(*) AS n FROM member WHERE "organizationId" = ? AND role = \'admin\'')
			.bind(ctx.tenant.orgId)
			.first<{ n: number }>();
		if ((admins?.n ?? 0) <= 1) {
			return { ok: false, message: "This is the company's last admin, so it cannot be removed." };
		}
	}

	const authContext = await ctx.auth.$context;
	await authContext.adapter.delete({
		model: "member",
		where: [{ field: "id", value: row.memberId }],
	});

	return { ok: true };
}

/** The companies a user belongs to, from D1 (the auth database). */
async function companyChoices(
	authDb: D1Database,
	userId: string,
): Promise<Array<{ id: string; name: string; role: "member" | "admin" }>> {
	const { results } = await authDb
		.prepare(
			`SELECT o.id AS id, o.name AS name, m.role AS role
			 FROM member AS m
			 JOIN organization AS o ON o.id = m."organizationId"
			 WHERE m."userId" = ?
			 ORDER BY m."createdAt" ASC`,
		)
		.bind(userId)
		.all<{ id: string; name: string; role: string }>();

	return results.map((row) => ({
		id: row.id,
		name: row.name,
		role: row.role === "admin" ? "admin" : "member",
	}));
}

// ============================================================
// The MCP server, built fresh for each request with its tenant
// ============================================================

export function createServer(ctx: ToolContext) {
	const server = new McpServer({
		name: "learn-mcp-step-12",
		version: "1.0.0",
	});

	// The ui:// pages the widget tools point to (src/widgets.ts).
	registerWidgetResources(server);

	// Skills over MCP (src/skills.ts): the shared monthly sales review plus
	// this company's own playbook. Attached per request, so every caller sees
	// only their company's skill, and nothing is cached across companies.
	companySkills(ctx).attach(server);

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

	registerAppTool(
		server,
		"list_orders",
		{
			title: "Show orders",
			description:
				"Show the signed-in user's company's individual orders, newest first, as an interactive table the user can page through (in apps without screens, as text). Filters: a date range, a customer name, a product name; cursor pagination. Each order has its date, customer, total value and line count. Use this when the user wants to see, find, list or browse orders (\"show me last month's orders\", \"orders from Acme\"). Do not use it for totals or trends: use get_sales_summary for those, and open_order_form to record a new order.",
			inputSchema: ListOrdersInput,
			outputSchema: ListOrdersOutput,
			annotations: { readOnlyHint: true },
			_meta: { ui: { resourceUri: WIDGETS.ordersTable.uri } },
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

	registerAppTool(
		server,
		"get_sales_summary",
		{
			title: "Chart sales totals",
			description:
				"Chart the signed-in user's company's sales totals as a bar chart, grouped by month, by product or by customer (in apps without screens, as text); the user can switch the grouping in the chart. It also returns the customer and product IDs that create_order needs. Use this for totals, trends and rankings (\"how much did we sell each month\", \"top products\", \"best customers\"). Do not use it to list individual orders: use list_orders for that.",
			inputSchema: SalesSummaryInput,
			outputSchema: SalesSummaryOutput,
			annotations: { readOnlyHint: true },
			_meta: { ui: { resourceUri: WIDGETS.salesChart.uri } },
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
				"Create a sales order for the signed-in user's company: one customer and one or more product lines, written together in one transaction so all of it is saved or none of it. Get the customer and product IDs from get_sales_summary first. The line price is copied from the catalog at the time of sale. Use this only when the user explicitly asks to record an order and has given the customer, products and quantities; when they want to fill in an order themselves, call open_order_form instead. The order form widget also calls this tool when the user presses Create order.",
			inputSchema: CreateOrderInput,
			outputSchema: CreateOrderOutput,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
		},
		async (input) => {
			const limited = await checkWriteLimit(ctx);
			if (limited) return limited;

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
		"add_to_draft",
		{
			title: "Add a product to the draft order",
			description:
				"Add a product, or more of one already there, to the signed-in user's own draft order. The draft survives between messages, so an order can be built over several turns: add the lines, review them with view_draft, then submit_draft. Give the customer when known. Get product and customer IDs from get_sales_summary first.",
			inputSchema: AddToDraftInput,
			outputSchema: DraftViewOutput,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
		},
		async (input) => {
			const limited = await checkWriteLimit(ctx);
			if (limited) return limited;

			try {
				// Check the IDs now, so a typo shows up where it is made rather
				// than at submit time, after the user has added more lines.
				const known = await ctx.companyData(async (client) => {
					const product = await client.query<{ name: string }>(
						"SELECT name FROM products WHERE org_id = $1 AND product_id = $2",
						[ctx.tenant.orgId, input.product_id],
					);
					if (product.rows.length === 0) return { product: null, customer: true };

					if (!input.customer_id) return { product: product.rows[0].name, customer: true };

					const customer = await client.query<{ name: string }>(
						"SELECT name FROM customers WHERE org_id = $1 AND customer_id = $2",
						[ctx.tenant.orgId, input.customer_id],
					);
					return { product: product.rows[0].name, customer: customer.rows.length > 0 };
				});

				if (known.product === null) {
					return errorResult(
						`There is no product ${input.product_id} in this company. Use find_products or get_sales_summary grouped by product to get a real ID.`,
					);
				}
				if (!known.customer) {
					return errorResult(
						`There is no customer ${input.customer_id} in this company. Use get_sales_summary grouped by customer to get a real ID.`,
					);
				}

				const view = await ctx.userState.addLine({
					productId: input.product_id,
					quantity: input.quantity,
					customerId: input.customer_id,
					orderedOn: input.ordered_on,
				});

				return {
					content: [
						{ type: "text", text: draftText(view, `Added ${input.quantity} x ${known.product} to the draft`) },
					],
					structuredContent: draftOutput(view, "Draft"),
				};
			} catch (error) {
				return errorResult(`The draft could not be updated: ${message(error)}. Nothing was added.`);
			}
		},
	);

	server.registerTool(
		"view_draft",
		{
			title: "View the draft order",
			description:
				"Show the signed-in user's own draft order: its customer, its lines and a total quantity, and when it will be cleared. Use this when the user asks what is in their draft or wants to review it before submitting. It changes nothing.",
			inputSchema: z.object({}),
			outputSchema: DraftViewOutput,
			annotations: { readOnlyHint: true },
		},
		async () => {
			try {
				const view = await ctx.userState.viewDraft();
				const text = draftText(view, "Draft");
				const expires = view.expiresAt
					? ` An untended draft is cleared at ${view.expiresAt}.`
					: "";
				return {
					content: [{ type: "text", text: text + expires }],
					structuredContent: draftOutput(view, "Draft"),
				};
			} catch (error) {
				return errorResult(`The draft could not be read: ${message(error)}.`);
			}
		},
	);

	server.registerTool(
		"clear_draft",
		{
			title: "Clear the draft order",
			description:
				"Throw away the signed-in user's own draft order, leaving no order behind. Use this when the user says to cancel, discard or start over. It changes only their draft, never a saved order.",
			inputSchema: z.object({}),
			outputSchema: DraftViewOutput,
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
		},
		async () => {
			const limited = await checkWriteLimit(ctx);
			if (limited) return limited;

			try {
				const view = await ctx.userState.clearDraft();
				return {
					content: [{ type: "text", text: "The draft order is empty. Nothing was saved." }],
					structuredContent: draftOutput(view, "Cleared"),
				};
			} catch (error) {
				return errorResult(`The draft could not be cleared: ${message(error)}.`);
			}
		},
	);

	server.registerTool(
		"submit_draft",
		{
			title: "Submit the draft order",
			description:
				"Turn the signed-in user's own draft order into a real order in the company's data, then empty the draft. The draft needs a customer and at least one line, added with add_to_draft. The order ID comes from the draft, so submitting again after a failure returns the order already saved instead of creating a second one. Use this when the user says to place, submit or save the draft order.",
			inputSchema: z.object({}),
			outputSchema: CreateOrderOutput,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
		},
		async () => {
			const limited = await checkWriteLimit(ctx);
			if (limited) return limited;

			try {
				const draft = await ctx.userState.beginSubmit();
				if (!draft) {
					return errorResult("There is no draft order to submit. Build one with add_to_draft first.");
				}
				if (draft.lines.length === 0) {
					return errorResult("The draft has no products yet. Add them with add_to_draft.");
				}
				if (!draft.customerId) {
					return errorResult(
						"The draft has no customer yet. Add a line with add_to_draft and pass customer_id.",
					);
				}
				if (draft.lines.length > 20) {
					return errorResult(
						`The draft has ${draft.lines.length} lines and an order allows at most 20. Remove some with clear_draft and add them again.`,
					);
				}
				const tooMany = draft.lines.find((line) => line.quantity > 1000);
				if (tooMany) {
					return errorResult(
						`The draft asks for ${tooMany.quantity} of ${tooMany.productId}, and a line allows at most 1000. Clear the draft and add that product again.`,
					);
				}

				const result = await createOrder(
					ctx,
					{
						customer_id: draft.customerId,
						ordered_on: draft.orderedOn ?? undefined,
						items: draft.lines.map((line) => ({
							product_id: line.productId,
							quantity: line.quantity,
						})),
					},
					// Same draft, same order ID: a retry finds the saved order.
					{ orderId: `o-${draft.submitToken}` },
				);

				if (!result.ok) {
					return errorResult(`${result.message} The draft was kept, so it can be fixed and submitted again.`);
				}

				// Only after the order is saved does the draft go: a failure
				// above leaves the user's work whole for another attempt.
				await ctx.userState.finishSubmit();

				const { order } = result;
				return {
					content: [
						{
							type: "text",
							text: `Submitted the draft as order ${order.orderId} for ${order.customer} on ${order.orderedOn}: ${order.lines
								.map((line) => `${line.quantity} x ${line.product} at ${line.unitPrice}`)
								.join(", ")}. Total: ${order.total}. The draft is now empty.`,
						},
					],
					structuredContent: order,
				};
			} catch (error) {
				return errorResult(`The draft could not be submitted: ${message(error)}. It was kept, so you can try again.`);
			}
		},
	);

	registerAppTool(
		server,
		"open_order_form",
		{
			title: "Open the order form",
			description:
				"Open an interactive order form for the signed-in user's company, listing its customers and products, so the user can pick a customer, add products and quantities, and press Create order themselves (the form then calls create_order). Use this when the user wants to enter, record, place or take a new order and has not already given every detail (\"I want to enter an order\", \"new order for a customer\"). It saves nothing by itself. In apps without screens, ask the user for the details and call create_order instead.",
			inputSchema: z.object({}),
			outputSchema: OrderFormOutput,
			annotations: { readOnlyHint: true },
			_meta: { ui: { resourceUri: WIDGETS.orderForm.uri } },
		},
		async () => {
			try {
				const result = await orderFormData(ctx);
				return {
					content: [{ type: "text", text: result.summary }],
					structuredContent: result,
				};
			} catch (error) {
				return errorResult(
					`The order form could not be opened because the database is unavailable: ${message(error)}.`,
				);
			}
		},
	);

	server.registerTool(
		"list_my_companies",
		{
			title: "List my companies",
			description:
				"List every company the signed-in user belongs to, with their role in each. Use this when the user asks which companies they have, or wants to work in another one: the company is chosen when they connect, so they reconnect and pick it - no tool changes it.",
			inputSchema: z.object({}),
			outputSchema: ListMyCompaniesOutput,
			annotations: { readOnlyHint: true },
		},
		async () => {
			const companies = (await companyChoices(ctx.authDb, ctx.tenant.userId)).map((company) => ({
				orgId: company.id,
				name: company.name,
				role: company.role,
			}));
			const note =
				"To work in another company, reconnect this app and choose it at sign-in. No tool can switch the company a connection speaks for.";

			return {
				content: [
					{
						type: "text",
						text: `You belong to ${companies.length} company(ies):\n${companies
							.map((company) => `- ${company.name} (${company.role}) ${company.orgId}`)
							.join("\n")}\n\n${note}`,
					},
				],
				structuredContent: { companies, note },
			};
		},
	);

	server.registerTool(
		"get_company_settings",
		{
			title: "Get company settings",
			description:
				"Read the signed-in user's company settings: currency, fiscal year start and sales threshold. Use this before answering questions about the company's rules, or before changing them with update_company_settings. The answer is cached per company.",
			inputSchema: z.object({}),
			outputSchema: GetCompanySettingsOutput,
			annotations: { readOnlyHint: true },
		},
		async () => {
			try {
				const { settings, cached } = await readCompanySettings(ctx);
				return {
					content: [
						{
							type: "text",
							text: `Settings for ${ctx.tenant.orgId}${cached ? " (cached)" : ""}: currency ${settings.currency}, fiscal year starts ${settings.fiscalYearStart}, sales threshold ${settings.salesThreshold}.`,
						},
					],
					structuredContent: { ...settings, cached },
				};
			} catch (error) {
				return errorResult(`The settings could not be read: ${message(error)}.`);
			}
		},
	);

	server.registerTool(
		"update_company_settings",
		{
			title: "Update company settings",
			description:
				"Change the signed-in user's company settings: currency, fiscal year start or sales threshold. Admin only: a member gets a 403-style error. Use this only when the user explicitly asks to change a setting; it clears the cached copy.",
			inputSchema: UpdateCompanySettingsInput,
			outputSchema: UpdateCompanySettingsOutput,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
		},
		async (input) => {
			const limited = await checkWriteLimit(ctx);
			if (limited) return limited;

			// The role was re-read from the database for this request, so a
			// demotion takes effect now, not when the token expires.
			if (ctx.tenant.role !== "admin") {
				return errorResult(
					"403 Forbidden: only a company admin can change company settings. Ask an admin to do it.",
				);
			}

			try {
				const settings = await writeCompanySettings(ctx, input);
				return {
					content: [
						{
							type: "text",
							text: `Settings updated: currency ${settings.currency}, fiscal year starts ${settings.fiscalYearStart}, sales threshold ${settings.salesThreshold}. The cached copy was cleared.`,
						},
					],
					structuredContent: settings,
				};
			} catch (error) {
				return errorResult(`The settings could not be changed: ${message(error)}. Nothing was saved.`);
			}
		},
	);

	server.registerTool(
		"update_company_playbook",
		{
			title: "Update the company playbook",
			description:
				"Record the signed-in user's company's own sales playbook: sales targets, product terms and sign-off steps. Admin only: a member gets a 403-style error. The company's company-playbook skill is rebuilt from these settings, so its file digests change and clients ask for approval again. Use this only when an admin explicitly asks to set or change one of them; omitted fields keep their current text.",
			inputSchema: UpdateCompanyPlaybookInput,
			outputSchema: UpdateCompanyPlaybookOutput,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
		},
		async (input) => {
			const limited = await checkWriteLimit(ctx);
			if (limited) return limited;

			if (ctx.tenant.role !== "admin") {
				return errorResult(
					"403 Forbidden: only a company admin can change the company playbook. Ask an admin to do it.",
				);
			}

			try {
				const playbook = await writeCompanyPlaybook(ctx, input);
				return {
					content: [
						{
							type: "text",
							text: `Company playbook updated at ${playbook.updatedAt}. The company-playbook skill now has the new text, with new digests, so the client asks for approval again.`,
						},
					],
					structuredContent: playbook,
				};
			} catch (error) {
				return errorResult(`The company playbook could not be changed: ${message(error)}. Nothing was saved.`);
			}
		},
	);

	server.registerTool(
		"invite_member",
		{
			title: "Invite a member",
			description:
				"Invite a colleague to the signed-in user's company by email, with a role. Admin only: a member gets a 403-style error. The invitee accepts on the accept-invitation page of this server after signing in with that email. Use this only when an admin explicitly asks to invite someone.",
			inputSchema: InviteMemberInput,
			outputSchema: InviteMemberOutput,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
		},
		async (input) => {
			const limited = await checkWriteLimit(ctx);
			if (limited) return limited;

			if (ctx.tenant.role !== "admin") {
				return errorResult(
					"403 Forbidden: only a company admin can invite members. Ask an admin to do it.",
				);
			}

			try {
				const result = await inviteMember(ctx, input);
				if (!result.ok) {
					return errorResult(result.message);
				}
				const { invitation } = result;
				return {
					content: [
						{
							type: "text",
							text: `Invited ${invitation.email} as ${invitation.role}. They accept at ${invitation.acceptPath} after signing in with that email. The invitation expires ${invitation.expiresAt}.`,
						},
					],
					structuredContent: invitation,
				};
			} catch (error) {
				return errorResult(`The invitation could not be created: ${message(error)}.`);
			}
		},
	);

	server.registerTool(
		"remove_member",
		{
			title: "Remove a member",
			description:
				"Remove a member from the signed-in user's company by email. Admin only: a member gets a 403-style error, and the last admin cannot be removed. Their next call is refused because membership is re-checked on every request. Use this only when an admin explicitly asks.",
			inputSchema: RemoveMemberInput,
			outputSchema: RemoveMemberOutput,
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
		},
		async (input) => {
			const limited = await checkWriteLimit(ctx);
			if (limited) return limited;

			if (ctx.tenant.role !== "admin") {
				return errorResult(
					"403 Forbidden: only a company admin can remove members. Ask an admin to do it.",
				);
			}

			try {
				const result = await removeMember(ctx, input);
				if (!result.ok) {
					return errorResult(result.message);
				}
				return {
					content: [
						{
							type: "text",
							text: `Removed ${input.email} from the company. Their next request is refused.`,
						},
					],
					structuredContent: { email: input.email, removed: true },
				};
			} catch (error) {
				return errorResult(`The member could not be removed: ${message(error)}.`);
			}
		},
	);

	server.registerTool(
		"search_sales_policy",
		{
			title: "Search sales policy",
			description:
				"Search the signed-in user's company policy documents by meaning (not by exact words) and return the closest rules with their document and line number. Use this for questions about discounts, returns, credit terms or any written policy. Always cite the document and line you used in your answer. If the result says abstained, tell the user plainly that the policies don't cover it; do not answer from memory.",
			inputSchema: SearchSalesPolicyInput,
			outputSchema: SearchSalesPolicyOutput,
			annotations: { readOnlyHint: true },
		},
		async ({ question }) => {
			try {
				const result = await ctx.companyData((client) =>
					searchPolicy(client, ctx.embedder, ctx.tenant.orgId, question, {
						limit: 3,
						threshold: SIMILARITY_THRESHOLD,
					}),
				);

				const summary = result.abstained
					? `Nothing in this company's policies is close enough to the question. ${result.message}`
					: result.passages
							.map(
								(passage) =>
									`- ${passage.documentId} line ${passage.line} (similarity ${passage.similarity}): ${passage.content}`,
							)
							.join("\n");

				return {
					content: [{ type: "text", text: summary }],
					structuredContent: { question, ...result },
				};
			} catch (error) {
				return errorResult(`The policy search could not run: ${message(error)}.`);
			}
		},
	);

	server.registerTool(
		"find_products",
		{
			title: "Find products",
			description:
				"Find the signed-in user's company products whose description is closest in meaning to what the user is looking for, such as 'something for keeping vaccines cold'. Use this when the user describes a need instead of naming a product; cite the product name and ID you use.",
			inputSchema: FindProductsInput,
			outputSchema: FindProductsOutput,
			annotations: { readOnlyHint: true },
		},
		async ({ query }) => {
			try {
				const products = await ctx.companyData((client) =>
					findProducts(client, ctx.embedder, ctx.tenant.orgId, query, 5),
				);

				const summary =
					products.length === 0
						? `No product in this company has a description yet.`
						: products
								.map(
									(product) =>
										`- ${product.name} (${product.productId}, similarity ${product.similarity}): ${product.description}`,
								)
								.join("\n");

				return {
					content: [{ type: "text", text: summary }],
					structuredContent: { query, products },
				};
			} catch (error) {
				return errorResult(`The product search could not run: ${message(error)}.`);
			}
		},
	);

	server.registerTool(
		"add_policy_document",
		{
			title: "Add a policy document",
			description:
				"Store a policy document for the signed-in user's company, split into one passage per numbered rule and embedded for search. A later call with the same document ID replaces the previous version. Admin only: a member gets a 403-style error. Use this only when an admin explicitly asks to add or update a policy document.",
			inputSchema: AddPolicyDocumentInput,
			outputSchema: AddPolicyDocumentOutput,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
		},
		async (input) => {
			const limited = await checkWriteLimit(ctx);
			if (limited) return limited;

			if (ctx.tenant.role !== "admin") {
				return errorResult(
					"403 Forbidden: only a company admin can add policy documents. Ask an admin to do it.",
				);
			}

			try {
				const passages = await ctx.companyData((client) =>
					upsertPolicyDocument(
						client,
						ctx.embedder,
						ctx.tenant.orgId,
						input.documentId,
						input.title,
						input.content,
					),
				);

				return {
					content: [
						{
							type: "text",
							text: `Stored "${input.title}" (${input.documentId}) as ${passages} passage(s). The previous version, if any, was replaced.`,
						},
					],
					structuredContent: {
						documentId: input.documentId,
						title: input.title,
						passages,
					},
				};
			} catch (error) {
				return errorResult(`The document could not be stored: ${message(error)}. Nothing was saved.`);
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
			// The role was re-read from the database for this request
			// (resolveTenant), so a demotion takes effect immediately.
			if (ctx.tenant.role !== "admin") {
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

	// ============================================================
	// Bulk imports (step 12)
	//
	// The call does the cheap part: check the CSV's shape, record one import
	// and send one message per batch. The rows themselves are written by the
	// queue consumer (src/imports.ts), so a slow import never holds a tool
	// call open, and a retried message cannot create a second order.
	// ============================================================

	server.registerTool(
		"bulk_import_orders",
		{
			description:
				"Start a background import of many orders from CSV text. The first line must be exactly customer_email,ordered_on,product_id,quantity; each later line is one order (a customer email from this company, a date as YYYY-MM-DD, a product ID from this company, and a whole number of units). Returns an import ID at once, before any row is written: rows are checked and saved in the background, and wrong rows are reported by get_import_status rather than failing the whole import. Use it when the user pastes or asks to load many orders at once.",
			inputSchema: BulkImportOrdersInput,
			outputSchema: BulkImportOrdersOutput,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
		},
		async ({ csv }) => {
			const limited = await checkWriteLimit(ctx);
			if (limited) return limited;

			const parsed = parseOrdersCsv(csv);
			if (!parsed.ok) return errorResult(parsed.message);

			const importId = crypto.randomUUID();
			const rows = parsed.rows;

			try {
				await ctx.companyData(async (client) => {
					await client.query(
						"INSERT INTO imports (org_id, import_id, user_id, total_rows) VALUES ($1, $2, $3, $4)",
						[ctx.tenant.orgId, importId, ctx.tenant.userId, rows.length],
					);
				});
			} catch (error) {
				return errorResult(
					`The import could not be recorded because the database is unavailable: ${message(error)}. Nothing was queued.`,
				);
			}

			const batches = batchRows(rows);
			const requestId = crypto.randomUUID();

			try {
				await ctx.queue.sendBatch(
					batches.map((batch) => ({
						body: {
							orgId: ctx.tenant.orgId,
							userId: ctx.tenant.userId,
							requestId,
							importId,
							rows: batch,
						} satisfies ImportMessage,
					})),
				);
			} catch (error) {
				// The import row exists but no rows will arrive, so it must not
				// sit at "running" forever: close it and say why.
				await ctx.companyData(async (client) => {
					await client.query(
						`UPDATE imports
						 SET refused_at = COALESCE(refused_at, now()),
						     refused_reason = COALESCE(refused_reason, $3)
						 WHERE org_id = $1 AND import_id = $2`,
						[
							ctx.tenant.orgId,
							importId,
							"The import queue was unavailable when this import was sent, so no rows were queued.",
						],
					);
				});
				return errorResult(
					`The rows could not be queued: ${message(error)}. Nothing was imported; try again in a moment.`,
				);
			}

			const summary = `Queued ${rows.length} order row(s) in ${batches.length} batch(es) as import ${importId}. The rows are written in the background, so nothing is saved yet: call get_import_status with this import ID to watch it, and it will name any row that failed and why.`;
			console.log("Import queued", {
				orgId: ctx.tenant.orgId,
				userId: ctx.tenant.userId,
				importId,
				rows: rows.length,
				batches: batches.length,
				requestId,
			});

			return {
				content: [{ type: "text", text: summary }],
				structuredContent: {
					importId,
					totalRows: rows.length,
					batchesQueued: batches.length,
					summary,
				},
			};
		},
	);

	server.registerTool(
		"get_import_status",
		{
			description:
				"Report how a background order import is going: how many rows are done, how many failed and why, and whether it has finished. Give the import ID from bulk_import_orders, or leave it out to list the ten most recent imports this person started. Counts come from the rows themselves, so they stay right even when the queue delivers a message twice.",
			inputSchema: ImportStatusInput,
			outputSchema: ImportStatusOutput,
			annotations: { readOnlyHint: true },
		},
		async ({ import_id }) => {
			try {
				const imports = await readImportStatuses(ctx.companyData, ctx.tenant, import_id);

				if (imports.length === 0) {
					if (import_id) {
						return errorResult(
							`No import with the ID "${import_id}" belongs to you in this company. Call get_import_status without an ID to list the imports you started.`,
						);
					}
					// An empty list is not a failure: this person simply has
					// not started an import yet.
					const summary = "You have not started any imports in this company yet.";
					return {
						content: [{ type: "text", text: summary }],
						structuredContent: { imports: [], summary },
					};
				}

				const summary = imports.map(importSummaryText).join("\n");
				return {
					content: [{ type: "text", text: summary }],
					structuredContent: { imports, summary },
				};
			} catch (error) {
				return errorResult(
					`The import status could not be read because the database is unavailable: ${message(error)}.`,
				);
			}
		},
	);

	return server;
}

// ============================================================
// Accepting an invitation
// ============================================================

/**
 * The signed-in page where an invitee joins a company.
 *
 * The organization plugin's accept endpoint needs the person's browser
 * session, so this page is the one place membership is created from an
 * invitation. The server sends no email: the admin shares the link, and the
 * signed-in email must match the invitation's.
 */
async function handleInvitationPage(
	request: Request,
	auth: ReturnType<typeof getAuth>,
	url: URL,
): Promise<Response> {
	const authContext = await auth.$context;

	const load = async (invitationId: string) => {
		const invitation = await authContext.adapter.findOne<{
			id: string;
			organizationId: string;
			email: string;
			role: string | null;
			status: string;
			expiresAt: Date | string;
		}>({ model: "invitation", where: [{ field: "id", value: invitationId }] });
		if (!invitation) return undefined;

		const organization = await authContext.adapter.findOne<{ name: string }>({
			model: "organization",
			where: [{ field: "id", value: invitation.organizationId }],
		});
		return { invitation, companyName: organization?.name ?? "the company" };
	};

	if (request.method === "GET") {
		const invitationId = url.searchParams.get("id") ?? "";
		const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
		const loaded = invitationId ? await load(invitationId) : undefined;

		if (!loaded) {
			return invitationResultPage({
				title: "Invitation not found",
				message: "This invitation link is not valid. Ask an admin for a new one.",
			});
		}

		return invitationPage({
			invitationId,
			companyName: loaded.companyName,
			email: loaded.invitation.email,
			role: loaded.invitation.role ?? "member",
			signedInEmail: session?.user.email,
		});
	}

	if (request.method !== "POST") {
		return new Response("Method not allowed", { status: 405 });
	}

	const form = await request.formData();
	const invitationId = String(form.get("id") ?? "");
	const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);

	if (!session) {
		return invitationResultPage({
			title: "Sign in first",
			message: "Sign in at /sign-in, then open the invitation link again.",
		});
	}

	const loaded = invitationId ? await load(invitationId) : undefined;
	if (!loaded) {
		return invitationResultPage({
			title: "Invitation not found",
			message: "This invitation link is not valid. Ask an admin for a new one.",
		});
	}

	const { invitation, companyName } = loaded;
	if (invitation.status !== "pending") {
		return invitationResultPage({
			title: "Invitation already used",
			message: "This invitation was accepted or cancelled already. Ask an admin for a new one.",
		});
	}
	if (new Date(invitation.expiresAt).getTime() < Date.now()) {
		return invitationResultPage({
			title: "Invitation expired",
			message: "This invitation has expired. Ask an admin for a new one.",
		});
	}
	if (invitation.email.toLowerCase() !== session.user.email.toLowerCase()) {
		return invitationResultPage({
			title: "Wrong account",
			message: `This invitation is for ${invitation.email}, but you are signed in as ${session.user.email}.`,
		});
	}

	await auth.api.acceptInvitation({ body: { invitationId }, headers: request.headers });

	return invitationResultPage({
		title: "Welcome",
		message: `You joined ${companyName}. Reconnect your MCP app and choose it to work there.`,
	});
}

// ============================================================
// Routing
// ============================================================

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

			// One tenant context per request: membership, role and tier are
			// read now, so a removal or a demotion takes effect on this call.
			const tenant = await resolveTenant({
				authDb: bindings.AUTH_D1,
				sharedDatabaseUrl: bindings.HYPERDRIVE.connectionString,
				userId,
				orgId,
			});

			if ("error" in tenant) {
				return jsonRpcError(403, tenant.error);
			}

			// A fresh handler per request carries the tenant into every tool. It
			// holds no state, so nothing leaks from one request to the next.
			const handler = createMcpHandler(() =>
				createServer({
					authDb: bindings.AUTH_D1,
					settingsCache: bindings.SETTINGS,
					tenant,
					auth,
					embedder: embedderFor(bindings),
					companyData: (work) => forCompany(bindings, tenant, work),
					// Same-named object on every request, named from the verified
					// token: this can only ever be this person's draft and count.
					userState: exports.UserState.getByName(userObjectName(tenant)),
					// The producer side of step 12: a tool sends batches here and
					// answers at once. This Worker consumes them in queue() below.
					queue: bindings.ORDER_IMPORTS,
				}),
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

				const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
				const companies = session ? await companyChoices(env.AUTH_D1, session.user.id) : undefined;
				const activeCompanyId = session
					? ((session.session as { activeOrganizationId?: string | null }).activeOrganizationId ??
						undefined)
					: undefined;

				return consentPage({
					oauthQuery,
					clientName,
					clientIdHost: displayHost(clientId),
					redirectHost: displayHost(params.get("redirect_uri") ?? undefined),
					scopes,
					companies,
					activeCompanyId,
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

				const chosenCompany = String(form.get("organizationId") ?? "");
				if (chosenCompany && accept) {
					const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
					if (!session) {
						return new Response(null, {
							status: 303,
							headers: { location: `/sign-in?${oauthQuery}`, "cache-control": "no-store" },
						});
					}

					// The company comes from the person's own membership, never
					// from the form alone: the form only says which one they want.
					const membership = await env.AUTH_D1.prepare(
						'SELECT 1 AS found FROM member WHERE "organizationId" = ? AND "userId" = ? LIMIT 1',
					)
						.bind(chosenCompany, session.user.id)
						.first();

					if (!membership) {
						return consentPage({
							oauthQuery,
							scopes,
							error: "You are not a member of that company. Pick one you belong to.",
						});
					}

					// The connection speaks for the session's active company: set it
					// before the token is minted, so the token carries it.
					await env.AUTH_D1.prepare(
						'UPDATE session SET "activeOrganizationId" = ? WHERE id = ?',
					)
						.bind(chosenCompany, session.session.id)
						.run();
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

		if (url.pathname === "/accept-invitation") {
			return handleInvitationPage(request, auth, url);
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

	/**
	 * The consumer (step 12).
	 *
	 * One queue carries import batches and a second carries the batches the
	 * first gave up on. `batch.queue` says which one arrived, so the same
	 * handler can serve both without guessing.
	 *
	 * Each message is acknowledged only after its work is saved: a thrown
	 * error leaves it unacknowledged, and the queue retries it. Because a
	 * delivery can repeat, the consumer writes each row idempotently
	 * (src/imports.ts): a repeated message finds rows already marked and
	 * skips them, and the dead-letter queue marks the rows failed so an
	 * import can always finish.
	 */
	async queue(batch: MessageBatch, env: Bindings): Promise<void> {
		// Background work needs the auth database (membership is re-checked
		// now) and both business databases (the tenant router picks one).
		const importBindings = {
			AUTH_D1: env.AUTH_D1,
			HYPERDRIVE: env.HYPERDRIVE,
			ENTERPRISE_HYPERDRIVE: env.ENTERPRISE_HYPERDRIVE,
		};

		const deadLetter = batch.queue === IMPORT_DEAD_LETTER_QUEUE;

		for (const queued of batch.messages) {
			try {
				if (deadLetter) {
					await consumeDeadLetter(importBindings, queued.body);
				} else {
					await consumeImportMessage(importBindings, queued.body);
				}
				queued.ack();
			} catch (error) {
				// A database that is briefly down is worth retrying; the queue
				// counts the attempts and sends the message to the dead-letter
				// queue once maxRetries is reached.
				console.error("An import message failed and will be retried", {
					queue: batch.queue,
					attempts: queued.attempts,
					error: message(error),
				});
				queued.retry();
			}
		}
	},
} satisfies ExportedHandler<Bindings>;
