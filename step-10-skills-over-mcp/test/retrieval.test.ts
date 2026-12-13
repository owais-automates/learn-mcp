import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import questionSetData from "../evals/retrieval.json";
import { testEmbedder } from "../src/embeddings";
import { searchPolicy, splitPolicyDocument, upsertPolicyDocument } from "../src/retrieval";
import { ENTERPRISE_POLICY, SHARED_POLICY } from "../src/policies";

// Retrieval tests against the step-10-dev database (through the Hyperdrive
// binding's local connection string), with the deterministic test embedder:
// no network, no Cloudflare login. Run `npm run db:migrate` first.

const COMPANY_A = "retrieval-company-a";
const COMPANY_B = "retrieval-company-b";
const TIMEOUT = 180_000;

const questionSet = questionSetData as {
	threshold: number;
	minimums: { foundInTop3: number; correctAbstentions: number };
	testMinimums: { foundInTop3: number; correctAbstentions: number };
	questions: Array<{
		company: "shared" | "enterprise";
		question: string;
		expect: { documentId: string; line: number } | "abstain";
	}>;
};

function connect(): Client {
	const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
	client.on("error", (error) => console.error("Postgres client error", error));
	return client;
}

async function withTenant(orgId: string, work: (client: Client) => Promise<void>): Promise<void> {
	const client = connect();
	await client.connect();
	try {
		await client.query("BEGIN");
		await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
		await work(client);
		await client.query("ROLLBACK");
	} finally {
		await client.end();
	}
}

describe("Splitting a policy into passages", () => {
	it("gives one passage per rule, with the section as context", () => {
		const passages = splitPolicyDocument(SHARED_POLICY);
		expect(passages.length).toBe(8);
		expect(passages[0]).toEqual({
			line: 1,
			content: "Discounts: A sales rep may give up to 10% discount on an order without approval.",
		});
		expect(passages[7].line).toBe(8);
	});
});

describe("Search by meaning", () => {
	it(
		"one company's search never returns another company's passage",
		{ timeout: TIMEOUT },
		async () => {
			const embedder = testEmbedder();
			const client = connect();
			await client.connect();
			try {
				// Company A gets the shared policy, company B the enterprise one;
				// their discount limits differ, so a leak would be visible.
				for (const [org, policy] of [
					[COMPANY_A, SHARED_POLICY],
					[COMPANY_B, ENTERPRISE_POLICY],
				] as const) {
					await client.query("BEGIN");
					await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
					await upsertPolicyDocument(client, embedder, org, "sales-policy", "Sales policy", policy);
					await client.query("COMMIT");
				}

				const question = "How much discount can a sales rep give without approval?";
				const [vector] = await embedder([question]);

				for (const org of [COMPANY_A, COMPANY_B]) {
					await client.query("BEGIN");
					await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
					const result = await searchPolicy(client, embedder, org, question, {
						limit: 3,
						threshold: 0.1,
					});
					await client.query("ROLLBACK");

					expect(result.passages.length).toBeGreaterThan(0);
					// The passages a company gets are its own: line 1 of A says 10%,
					// of B says 5%.
					const own = org === COMPANY_A ? "10%" : "5%";
					const other = org === COMPANY_A ? "5%" : "10%";
					const text = result.passages.map((passage) => passage.content).join(" ");
					expect(text).toContain(own);
					expect(text.includes(`up to ${other} discount`)).toBe(false);
				}

				// Clean up the fixtures (as each company, so RLS allows it).
				for (const org of [COMPANY_A, COMPANY_B]) {
					await client.query("BEGIN");
					await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
					await client.query("DELETE FROM policy_documents WHERE org_id = $1", [org]);
					await client.query("COMMIT");
				}
				void vector;
			} finally {
				await client.end();
			}
		},
	);

	it(
		"the question set keeps found-in-top-three and abstentions above the minimums",
		{ timeout: 300_000 },
		async () => {
			const embedder = testEmbedder();

			// Load both companies' policies into one test company each.
			const client = connect();
			await client.connect();
			try {
				for (const [org, policy] of [
					[COMPANY_A, SHARED_POLICY],
					[COMPANY_B, ENTERPRISE_POLICY],
				] as const) {
					await client.query("BEGIN");
					await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
					await upsertPolicyDocument(client, embedder, org, "sales-policy", "Sales policy", policy);
					await client.query("COMMIT");
				}

				let found = 0;
				let answerable = 0;
				let abstainedRightly = 0;
				let offTopic = 0;

				for (const entry of questionSet.questions) {
					const org = entry.company === "shared" ? COMPANY_A : COMPANY_B;
					await client.query("BEGIN");
					await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
					const result = await searchPolicy(client, embedder, org, entry.question, {
						limit: 3,
						// The test embedder's similarities are not the real model's:
						// this threshold exercises the mechanics, while the measured
						// run tunes the real one (see evals/retrieval.json).
						threshold: 0.1,
					});
					await client.query("ROLLBACK");

					if (entry.expect === "abstain") {
						offTopic += 1;
						if (result.abstained) abstainedRightly += 1;
					} else {
						const expected = entry.expect;
						answerable += 1;
						const ok = result.passages.some(
							(passage) =>
								passage.documentId === expected.documentId && passage.line === expected.line,
						);
						if (ok) found += 1;
					}
				}

				// The numbers a change must not drop below (see evals/retrieval.json):
				// testMinimums for this embedder, minimums for the measured real-model run.
				console.log(`test embedder: found ${found}/${answerable}, abstained ${abstainedRightly}/${offTopic}`);
				expect(found).toBeGreaterThanOrEqual(questionSet.testMinimums.foundInTop3);
				expect(abstainedRightly).toBeGreaterThanOrEqual(questionSet.testMinimums.correctAbstentions);
				expect(answerable).toBe(10);
				expect(offTopic).toBe(2);

				for (const org of [COMPANY_A, COMPANY_B]) {
					await client.query("BEGIN");
					await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
					await client.query("DELETE FROM policy_documents WHERE org_id = $1", [org]);
					await client.query("COMMIT");
				}
			} finally {
				await client.end();
			}
		},
	);
});
