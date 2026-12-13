// Embeds each company's policy documents (one passage per rule) and product
// descriptions, and loads them into that company's database.
//
// Usage:
//   npm run embed            real model (@cf/baai/bge-m3 via `cf ai run`)
//   npm run embed -- --test  the deterministic test embedder, no network
//
// The company IDs come from .dev.vars (SHARED_ORG_ID, ENTERPRISE_ORG_ID), so
// no ID is ever typed on the command line. The shared company's data goes to
// the shared database, the enterprise company's to its own.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { ENTERPRISE_POLICY, POLICY_DOCUMENT_ID, POLICY_TITLE, SHARED_POLICY } from "../src/policies.ts";

const DIMENSIONS = 1024;
const dir = process.cwd();

function fromDevVars(name) {
	const file = path.join(dir, ".dev.vars");
	if (!existsSync(file)) return undefined;
	for (const line of readFileSync(file, "utf8").split("\n")) {
		const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
		if (match && match[1] === name) return match[2].trim();
	}
	return undefined;
}

const get = (name) => process.env[name] ?? fromDevVars(name);

// ------------------------------------------------------------
// Embedders: the real model through the cf CLI (it holds the
// login), or a deterministic one for offline runs.
// ------------------------------------------------------------

function testVector(text) {
	const vector = new Array(DIMENSIONS).fill(0);
	for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
		let hash = 0x811c9dc5;
		for (let i = 0; i < word.length; i++) {
			hash ^= word.charCodeAt(i);
			hash = Math.imul(hash, 0x01000193) >>> 0;
		}
		vector[hash % DIMENSIONS] += 1;
	}
	const length = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1;
	return vector.map((value) => value / length);
}

function realVector(text) {
	const cf = path.join(dir, "node_modules", "cf", "bin", "cf");
	const result = spawnSync(
		process.execPath,
		[cf, "ai", "run", "@cf/baai/bge-m3", "--text", text],
		{ cwd: dir, encoding: "utf8", maxBuffer: 10 * 1024 * 1024 },
	);
	if (result.status !== 0) {
		throw new Error(`cf ai run failed: ${(result.stderr || result.stdout || "").slice(-400)}`);
	}
	const output = result.stdout;
	const data = JSON.parse(output.slice(output.indexOf("{"))).data;
	return data[0];
}

const useTest = process.argv.includes("--test");
const embed = async (text) => {
	const vector = useTest ? testVector(text) : realVector(text);
	if (vector.length !== DIMENSIONS) {
		throw new Error(`The embedder returned ${vector.length} numbers, expected ${DIMENSIONS}.`);
	}
	return `[${vector.join(",")}]`;
};

// ------------------------------------------------------------
// Splitting a document into one passage per rule.
// (Keep in step with splitPolicyDocument in src/retrieval.ts.)
// ------------------------------------------------------------

function splitPolicyDocument(content) {
	const passages = [];
	let section = "";
	for (const raw of content.split("\n")) {
		const line = raw.trim();
		if (!line) continue;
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

// ------------------------------------------------------------

const companies = [
	{ name: "shared", orgId: get("SHARED_ORG_ID"), connection: get("DATABASE_URL"), policy: SHARED_POLICY },
	{ name: "enterprise", orgId: get("ENTERPRISE_ORG_ID"), connection: get("ENTERPRISE_DATABASE_URL"), policy: ENTERPRISE_POLICY },
];

for (const company of companies) {
	if (!company.orgId || !company.connection) {
		console.error(`Missing SHARED_ORG_ID/ENTERPRISE_ORG_ID or a connection string in .dev.vars.`);
		process.exit(1);
	}

	const passages = splitPolicyDocument(company.policy);

	const client = new Client({ connectionString: company.connection });
	client.on("error", (error) => console.error("Postgres client error", error));
	await client.connect();
	try {
		await client.query("BEGIN");
		await client.query("SELECT set_config('app.tenant_id', $1, true)", [company.orgId]);

		// Replace the document and its passages.
		await client.query(
			`INSERT INTO policy_documents (org_id, document_id, title, updated_at)
			 VALUES ($1, $2, $3, now())
			 ON CONFLICT (org_id, document_id) DO UPDATE SET title = EXCLUDED.title, updated_at = now()`,
			[company.orgId, POLICY_DOCUMENT_ID, POLICY_TITLE],
		);
		await client.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [
			company.orgId,
			POLICY_DOCUMENT_ID,
		]);

		for (const passage of passages) {
			console.log(`${company.name}: embedding rule ${passage.line}`);
			await client.query(
				`INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
				 VALUES ($1, $2, $3, $4, $5::vector)`,
				[company.orgId, POLICY_DOCUMENT_ID, passage.line, passage.content, await embed(passage.content)],
			);
		}

		const products = await client.query(
			"SELECT product_id, name, description FROM products WHERE org_id = $1 AND description IS NOT NULL",
			[company.orgId],
		);
		for (const product of products.rows) {
			await client.query(
				"UPDATE products SET description_embedding = $3::vector WHERE org_id = $1 AND product_id = $2",
				[company.orgId, product.product_id, await embed(product.description)],
			);
		}

		await client.query("COMMIT");
		console.log(`${company.name}: ${passages.length} passages and ${products.rows.length} product descriptions embedded.`);
	} catch (error) {
		await client.query("ROLLBACK");
		throw error;
	} finally {
		await client.end();
	}
}
