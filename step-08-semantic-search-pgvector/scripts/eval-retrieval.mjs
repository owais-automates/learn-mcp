// Measures retrieval against the fixed question set in evals/retrieval.json.
//
// Usage:
//   npm run eval:retrieval            real model (@cf/baai/bge-m3 via `cf ai run`)
//   npm run eval:retrieval -- --test  the deterministic test embedder
//
// Found-in-top-three counts answerable questions whose expected passage is in
// the top three. Correct abstentions counts off-topic questions the search
// refused. The script exits non-zero when either drops below the minimums in
// the question set, so a retrieval change that makes things worse fails.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "pg";

const DIMENSIONS = 1024;
const dir = process.cwd();
const useTest = process.argv.includes("--test");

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
	const result = spawnSync(process.execPath, [cf, "ai", "run", "@cf/baai/bge-m3", "--text", text], {
		cwd: dir,
		encoding: "utf8",
		maxBuffer: 10 * 1024 * 1024,
	});
	if (result.status !== 0) throw new Error(`cf ai run failed: ${(result.stderr || "").slice(-300)}`);
	const output = result.stdout;
	return JSON.parse(output.slice(output.indexOf("{"))).data[0];
}

const embed = (text) => (useTest ? testVector(text) : realVector(text));
const literal = (vector) => `[${vector.join(",")}]`;

const questionSet = JSON.parse(readFileSync(path.join(dir, "evals", "retrieval.json"), "utf8"));
const threshold = questionSet.threshold;

const connections = {
	shared: get("DATABASE_URL"),
	enterprise: get("ENTERPRISE_DATABASE_URL"),
};
const orgIds = {
	shared: get("SHARED_ORG_ID"),
	enterprise: get("ENTERPRISE_ORG_ID"),
};

let found = 0;
let answerable = 0;
let abstainedRightly = 0;
let offTopic = 0;

for (const entry of questionSet.questions) {
	const client = new Client({ connectionString: connections[entry.company] });
	client.on("error", () => {});
	await client.connect();
	try {
		await client.query("BEGIN");
		await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgIds[entry.company]]);

		const vector = literal(await embed(entry.question));
		const result = await client.query(
			`SELECT document_id AS "documentId", line,
					ROUND((1 - (embedding <=> $2::vector))::numeric, 3)::float8 AS similarity
			 FROM policy_passages
			 WHERE org_id = $1
			   AND 1 - (embedding <=> $2::vector) >= $3
			 ORDER BY embedding <=> $2::vector
			 LIMIT 3`,
			[orgIds[entry.company], vector, threshold],
		);

		if (entry.expect === "abstain") {
			offTopic += 1;
			const ok = result.rows.length === 0;
			if (ok) abstainedRightly += 1;
			console.log(`${ok ? "ok  " : "MISS"} abstain  [${entry.company}] ${entry.question}`);
		} else {
			answerable += 1;
			const ok = result.rows.some(
				(row) => row.documentId === entry.expect.documentId && row.line === entry.expect.line,
			);
			if (ok) found += 1;
			const top = result.rows[0];
			console.log(
				`${ok ? "ok  " : "MISS"} found    [${entry.company}] ${entry.question} -> ${top ? `${top.documentId} line ${top.line} (${top.similarity})` : "abstained"}`,
			);
		}

		await client.query("ROLLBACK");
	} finally {
		await client.end();
	}
}

console.log("");
console.log(`Found in top three: ${found}/${answerable}`);
console.log(`Correct abstentions: ${abstainedRightly}/${offTopic}`);

const worse =
	found < questionSet.minimums.foundInTop3 ||
	abstainedRightly < questionSet.minimums.correctAbstentions;
if (worse) {
	console.error(
		`Retrieval dropped below the minimums (foundInTop3 ${questionSet.minimums.foundInTop3}, correctAbstentions ${questionSet.minimums.correctAbstentions}).`,
	);
	process.exit(1);
}
