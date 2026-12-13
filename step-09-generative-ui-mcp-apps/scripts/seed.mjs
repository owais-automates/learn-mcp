// Copies the demo company's sales into a real company, so the account you
// sign in with sees data. The demo rows belong to 'demo-company', the
// made-up company the migrations load.
//
// Usage: DATABASE_URL=postgresql://... npm run db:seed -- <org-id>
//
// Your org id is your company's organization ID. Ask the assistant in
// Claude or ChatGPT to list your company members: the answer includes it.
//
// Demo data stays in the demo company and in the staging schema, so
// compare_designs still has a "before" table to compare against.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";

const DEMO_ORG = "demo-company";

const targetOrg = process.argv[2];
if (!targetOrg) {
	console.error("Usage: npm run db:seed -- <org-id>");
	process.exit(1);
}
if (targetOrg === DEMO_ORG) {
	console.error("That is the demo company; pass your own company's org id instead.");
	process.exit(1);
}

/** Read one value from .dev.vars, the file `cf dev` uses for local secrets. */
function fromDevVars(name) {
	const file = path.join(process.cwd(), ".dev.vars");
	if (!existsSync(file)) return undefined;
	for (const line of readFileSync(file, "utf8").split("\n")) {
		const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
		if (match && match[1] === name) return match[2].trim();
	}
	return undefined;
}

const databaseUrl = process.env.DATABASE_URL ?? fromDevVars("DATABASE_URL");
if (!databaseUrl) {
	console.error("DATABASE_URL is not set.");
	process.exit(1);
}

const client = new Client({ connectionString: databaseUrl });
client.on("error", (error) => console.error("Postgres client error", error));

await client.connect();
try {
	await client.query("BEGIN");
	try {
		// Row-level security is forced on every business table, so even the
		// owner role sees only the company set for this transaction. The
		// `true` makes the setting last until COMMIT or ROLLBACK only.
		await client.query("SELECT set_config('app.tenant_id', $1, true)", [targetOrg]);

		// ON CONFLICT DO NOTHING makes the seed safe to run twice: the
		// second run copies nothing.
		const statements = [
			[`INSERT INTO customers (org_id, customer_id, name, email, city)
			  SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = $2
			  ON CONFLICT DO NOTHING`, [targetOrg, DEMO_ORG]],
			[`INSERT INTO categories (org_id, category_id, name)
			  SELECT $1, category_id, name FROM categories WHERE org_id = $2
			  ON CONFLICT DO NOTHING`, [targetOrg, DEMO_ORG]],
			[`INSERT INTO products (org_id, product_id, category_id, name, unit_price, description)
			  SELECT $1, product_id, category_id, name, unit_price, description FROM products WHERE org_id = $2
			  ON CONFLICT DO NOTHING`, [targetOrg, DEMO_ORG]],
			[`INSERT INTO orders (org_id, order_id, customer_id, ordered_on)
			  SELECT $1, order_id, customer_id, ordered_on FROM orders WHERE org_id = $2
			  ON CONFLICT DO NOTHING`, [targetOrg, DEMO_ORG]],
			[`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
			  SELECT $1, order_id, product_id, quantity, unit_price FROM order_items WHERE org_id = $2
			  ON CONFLICT DO NOTHING`, [targetOrg, DEMO_ORG]],
		];

		for (const [sql, values] of statements) {
			const result = await client.query(sql, values);
			console.log(`copied ${result.rowCount} row(s): ${sql.trim().split("\n")[0]}`);
		}

		await client.query("COMMIT");
		console.log(`Demo sales copied into ${targetOrg}.`);
	} catch (error) {
		await client.query("ROLLBACK");
		throw error;
	}
} finally {
	await client.end();
}
