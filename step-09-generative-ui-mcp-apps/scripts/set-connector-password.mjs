// Sets the password of the mcp_connector role, from CONNECTOR_PASSWORD in
// the environment or in .dev.vars. The password never appears in a
// committed file or on the command line.
//
// Usage: npm run db:connector-password

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";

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
const password = process.env.CONNECTOR_PASSWORD ?? fromDevVars("CONNECTOR_PASSWORD");

if (!databaseUrl || !password) {
	console.error("DATABASE_URL and CONNECTOR_PASSWORD must be set (environment or .dev.vars).");
	process.exit(1);
}

const client = new Client({ connectionString: databaseUrl });
client.on("error", (error) => console.error("Postgres client error", error));

await client.connect();
try {
	// ALTER ROLE cannot take a query parameter, so the password is passed as
	// a setting and quoted by format(%L) inside the transaction.
	await client.query("BEGIN");
	await client.query("SELECT set_config('app.connector_password', $1, true)", [password]);
	await client.query(
		`DO $$
		BEGIN
			EXECUTE format('ALTER ROLE mcp_connector PASSWORD %L', current_setting('app.connector_password'));
		END
		$$`,
	);
	await client.query("COMMIT");
	console.log("mcp_connector password set.");
} catch (error) {
	await client.query("ROLLBACK");
	throw error;
} finally {
	await client.end();
}
