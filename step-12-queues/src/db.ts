import { Client } from "pg";

/**
 * Run `work` with a connected Postgres client, then close the connection.
 *
 * The error listener is not optional. Without it, a connection that drops
 * mid-query surfaces as an unhandled error and takes the whole request down
 * with a stack trace. With it, the failure is logged and the tool can answer
 * with a recoverable error instead.
 */
export async function withPostgres<T>(
	connectionString: string,
	work: (client: Client) => Promise<T>,
): Promise<T> {
	const client = new Client({ connectionString });
	client.on("error", (error) => {
		console.error("Postgres client error", error);
	});

	await client.connect();
	try {
		return await work(client);
	} finally {
		await client.end();
	}
}

/**
 * Run `work` in one transaction with the company set for that transaction only.
 *
 * Row-level security reads app.tenant_id. set_config(..., true) makes the
 * setting local to the transaction: when it ends, the setting is gone, so a
 * pooled connection never carries one company's setting into the next
 * request. The company always comes from the verified token, passed as a
 * parameter, never from tool input.
 */
export async function forTenant<T>(
	connectionString: string,
	orgId: string,
	work: (client: Client) => Promise<T>,
): Promise<T> {
	return withPostgres(connectionString, async (client) => {
		await client.query("BEGIN");
		try {
			await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
			const result = await work(client);
			await client.query("COMMIT");
			return result;
		} catch (error) {
			await client.query("ROLLBACK");
			throw error;
		}
	});
}
