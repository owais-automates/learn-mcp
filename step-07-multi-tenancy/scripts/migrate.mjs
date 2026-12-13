// Applies the numbered SQL files in db/migrations/ in order, once each.
//
// The schema_migrations table remembers which files already ran, so every
// database (a dev branch, a fresh branch, production) ends up the same
// after `npm run db:migrate`, and a file that already ran is never applied
// twice.
//
// Usage: DATABASE_URL=postgresql://... npm run db:migrate

import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";

/**
 * Read one value from .dev.vars, the file `cf dev` uses for local secrets.
 * This keeps the connection string out of shell history and out of the
 * command line.
 */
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
	console.error("DATABASE_URL is not set. Put it in .dev.vars, or pass it in the environment.");
	process.exit(1);
}

const migrationsDir = path.join(process.cwd(), "db", "migrations");

const client = new Client({ connectionString: databaseUrl });
client.on("error", (error) => console.error("Postgres client error", error));

await client.connect();
try {
	await client.query(`
		CREATE TABLE IF NOT EXISTS schema_migrations (
			name       TEXT PRIMARY KEY,
			applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
		)
	`);

	const files = (await readdir(migrationsDir))
		.filter((file) => file.endsWith(".sql"))
		.sort();

	const { rows } = await client.query("SELECT name FROM schema_migrations");
	const applied = new Set(rows.map((row) => row.name));

	for (const file of files) {
		if (applied.has(file)) {
			console.log(`skip  ${file} (already applied)`);
			continue;
		}

		const sql = await readFile(path.join(migrationsDir, file), "utf8");
		console.log(`apply ${file}`);

		// One transaction per file: a migration either fully runs or
		// leaves the database exactly as it was.
		await client.query("BEGIN");
		try {
			await client.query(sql);
			await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
			await client.query("COMMIT");
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		}
	}

	console.log("All migrations applied.");
} finally {
	await client.end();
}
