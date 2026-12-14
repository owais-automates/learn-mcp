import { z } from "zod";

// bge-m3 turns text into 1,024 numbers. The same model must embed the
// passages and the questions: similarity only means something when both
// sides come from one model - two models can produce vectors of the same
// length that share no space, and every result would be noise.

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

export type Embedder = (texts: string[]) => Promise<number[][]>;

const EmbeddingResponse = z.object({
	data: z.array(z.array(z.number())),
});

/**
 * Check every vector before it is stored or compared.
 *
 * A wrong length would be refused by the column (vector(1024)), but only at
 * insert time and with a cryptic error; checking here says which text and
 * which model are wrong.
 */
export function checkVectors(vectors: number[][]): number[][] {
	for (const [index, vector] of vectors.entries()) {
		if (vector.length !== EMBEDDING_DIMENSIONS) {
			throw new Error(
				`Embedding ${index} has ${vector.length} numbers, but ${EMBEDDING_MODEL} must return ${EMBEDDING_DIMENSIONS}. Do not store or compare it.`,
			);
		}
		if (!vector.every((value) => Number.isFinite(value))) {
			throw new Error(`Embedding ${index} contains a value that is not a finite number.`);
		}
	}
	return vectors;
}

/** The real model, through the Worker's AI binding. */
export function workersAiEmbedder(ai: Ai): Embedder {
	return async (texts) => {
		const response = EmbeddingResponse.parse(await ai.run(EMBEDDING_MODEL, { text: texts }));
		return checkVectors(response.data);
	};
}

/**
 * A deterministic embedder for tests and CI: no network, no Cloudflare login.
 *
 * It hashes each word into one of the 1,024 dimensions and normalizes, so
 * texts that share words get similar vectors - enough to test that search,
 * citations and abstention work, and never used for the measured run.
 */
export function testEmbedder(): Embedder {
	return async (texts) => texts.map(testVector);
}

function testVector(text: string): number[] {
	const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
	for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
		// A small FNV-1a hash, so the same word always lands in the same slot.
		let hash = 0x811c9dc5;
		for (let i = 0; i < word.length; i++) {
			hash ^= word.charCodeAt(i);
			hash = Math.imul(hash, 0x01000193) >>> 0;
		}
		vector[hash % EMBEDDING_DIMENSIONS] += 1;
	}
	const length = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1;
	return vector.map((value) => value / length);
}

/**
 * Pick the embedder for this environment.
 *
 * `EMBEDDER=test` (set by the test config) gives the deterministic one;
 * otherwise the Worker uses Workers AI.
 */
export function embedderFor(env: { AI: Ai; EMBEDDER?: string }): Embedder {
	return env.EMBEDDER === "test" ? testEmbedder() : workersAiEmbedder(env.AI);
}

/** One text to one vector. */
export async function embedOne(embedder: Embedder, text: string): Promise<number[]> {
	const [vector] = await embedder([text]);
	return vector;
}

/** pgvector takes a vector as a string like [0.1,0.2,...]. */
export function toVectorLiteral(vector: number[]): string {
	return `[${vector.join(",")}]`;
}
