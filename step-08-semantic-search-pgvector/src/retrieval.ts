import type { Client } from "pg";
import { embedOne, type Embedder, toVectorLiteral } from "./embeddings";

/**
 * The lowest cosine similarity the search accepts. Below it, the tool
 * abstains instead of offering the closest wrong rule. Tuned on the
 * question set in evals/retrieval.json (see NOTES.md).
 */
export const SIMILARITY_THRESHOLD = 0.45;

export type PolicyPassage = {
	documentId: string;
	line: number;
	content: string;
	similarity: number;
};

/**
 * Split a policy document into one passage per rule.
 *
 * A rule starts with "N." at the beginning of a line; a line without a
 * number continues the rule above it. One rule per passage means a match,
 * its citation and the answer are all about the same thing.
 */
export function splitPolicyDocument(content: string): Array<{ line: number; content: string }> {
	const passages: Array<{ line: number; content: string }> = [];
	let section = "";

	for (const raw of content.split("\n")) {
		const line = raw.trim();
		if (!line) continue;

		// A heading names the section the next rules belong to; it is kept as
		// context in each rule's text, not stored as a passage of its own.
		const heading = line.match(/^#{1,6}\s+(.*)$/);
		if (heading) {
			section = heading[1].trim();
			continue;
		}

		const rule = line.match(/^(\d+)\.\s+(.*)$/);
		if (rule) {
			const text = rule[2].trim();
			passages.push({ line: Number(rule[1]), content: section ? `${section}: ${text}` : text });
		} else if (passages.length > 0) {
			const last = passages[passages.length - 1];
			last.content = `${last.content} ${line}`;
		}
	}

	return passages;
}

/**
 * The nearest policy passages for a question, or an abstention.
 *
 * The caller runs this inside the tenant transaction (the company is set),
 * and the query filters by org_id as well: two guards, one of them the
 * database's own.
 */
export async function searchPolicy(
	client: Client,
	embedder: Embedder,
	orgId: string,
	question: string,
	options: { limit: number; threshold: number },
): Promise<{ passages: PolicyPassage[]; abstained: boolean; message?: string }> {
	const vector = toVectorLiteral(await embedOne(embedder, question));

	const result = await client.query<PolicyPassage>(
		`SELECT document_id AS "documentId",
				line,
				content,
				ROUND((1 - (embedding <=> $2::vector))::numeric, 3)::float8 AS similarity
		 FROM policy_passages
		 WHERE org_id = $1
		   AND 1 - (embedding <=> $2::vector) >= $4
		 ORDER BY embedding <=> $2::vector
		 LIMIT $3`,
		[orgId, vector, options.limit, options.threshold],
	);

	if (result.rows.length === 0) {
		return {
			passages: [],
			abstained: true,
			message:
				"The company's policy documents do not cover this. Say plainly that the policies don't cover it and suggest asking a manager; do not answer from memory.",
		};
	}

	return { passages: result.rows, abstained: false };
}

/** Products whose description is closest in meaning to the query. */
export async function findProducts(
	client: Client,
	embedder: Embedder,
	orgId: string,
	query: string,
	limit: number,
): Promise<
	Array<{ productId: string; name: string; description: string; similarity: number }>
> {
	const vector = toVectorLiteral(await embedOne(embedder, query));

	const result = await client.query<{
		productId: string;
		name: string;
		description: string;
		similarity: number;
	}>(
		`SELECT product_id AS "productId",
				name,
				description,
				ROUND((1 - (description_embedding <=> $2::vector))::numeric, 3)::float8 AS similarity
		 FROM products
		 WHERE org_id = $1 AND description_embedding IS NOT NULL
		 ORDER BY description_embedding <=> $2::vector
		 LIMIT $3`,
		[orgId, vector, limit],
	);

	return result.rows;
}

/**
 * Store a policy document as one passage per rule, replacing the previous
 * version of it. Runs in the caller's transaction, so a failure leaves the
 * old version in place.
 */
export async function upsertPolicyDocument(
	client: Client,
	embedder: Embedder,
	orgId: string,
	documentId: string,
	title: string,
	content: string,
): Promise<number> {
	const passages = splitPolicyDocument(content);
	if (passages.length === 0) {
		throw new Error("The document has no numbered rules, so there is nothing to store. Start each rule with '1.', '2.' and so on.");
	}

	const vectors = await embedder(passages.map((passage) => passage.content));

	await client.query(
		`INSERT INTO policy_documents (org_id, document_id, title, updated_at)
		 VALUES ($1, $2, $3, now())
		 ON CONFLICT (org_id, document_id) DO UPDATE SET title = EXCLUDED.title, updated_at = now()`,
		[orgId, documentId, title],
	);

	await client.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [
		orgId,
		documentId,
	]);

	for (const [index, passage] of passages.entries()) {
		await client.query(
			`INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
			 VALUES ($1, $2, $3, $4, $5::vector)`,
			[orgId, documentId, passage.line, passage.content, toVectorLiteral(vectors[index])],
		);
	}

	return passages.length;
}
