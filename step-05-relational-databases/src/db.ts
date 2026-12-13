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
