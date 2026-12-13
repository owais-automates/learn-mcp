-- Step 8, migration 8: search by meaning with pgvector.
--
-- Vectors live in the same database, the same tables and under the same
-- forced row-level security as every other business row: a search adds no
-- new way for one company to see another's documents.
--
-- An embedding is a list of numbers a model makes from text. bge-m3 makes
-- 1,024 of them per text, so every vector column is vector(1024), and the
-- same model must embed the passages and the questions (vectors from two
-- models are not comparable).

CREATE EXTENSION IF NOT EXISTS vector;

-- One row per policy document, and one row per passage (one rule) of it.
-- A passage keeps its document and its line number, so every answer can
-- cite exactly where it came from.
CREATE TABLE policy_documents (
	org_id      TEXT NOT NULL,
	document_id TEXT NOT NULL,
	title       TEXT NOT NULL,
	updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
	PRIMARY KEY (org_id, document_id)
);

CREATE TABLE policy_passages (
	org_id      TEXT NOT NULL,
	document_id TEXT NOT NULL,
	line        INTEGER NOT NULL CHECK (line > 0),
	content     TEXT NOT NULL,
	embedding   vector(1024) NOT NULL,
	PRIMARY KEY (org_id, document_id, line),
	FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Product descriptions, and their embeddings, for search by meaning.
ALTER TABLE products ADD COLUMN description TEXT;
ALTER TABLE products ADD COLUMN description_embedding vector(1024);

-- The same policy as step 6, for the tables added here.
DO $$
DECLARE
	t record;
BEGIN
	FOR t IN
		SELECT DISTINCT table_schema, table_name
		FROM information_schema.columns
		WHERE column_name = 'org_id'
			AND table_schema IN ('public', 'staging')
			AND NOT EXISTS (
				SELECT 1
				FROM pg_policies p
				WHERE p.schemaname = table_schema AND p.tablename = table_name
			)
	LOOP
		EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', t.table_schema, t.table_name);
		EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', t.table_schema, t.table_name);
		EXECUTE format(
			'CREATE POLICY tenant_isolation ON %I.%I
				FOR ALL
				USING (org_id = current_setting(''app.tenant_id'', true))
				WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
			t.table_schema,
			t.table_name
		);
	END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO mcp_connector;

-- A short description for each sample product, one plain sentence, so
-- find_products has something to search by meaning.
UPDATE products SET description = CASE name
	WHEN 'Thermal label printer' THEN 'Prints shipping and price labels on rolls of thermal paper.'
	WHEN 'Receipt printer' THEN 'Prints customer receipts at the counter.'
	WHEN 'Barcode scanner' THEN 'Reads barcodes and QR codes at the till or in the warehouse.'
	WHEN 'Handheld scanner' THEN 'A small portable scanner for stock checks on the shelf.'
	WHEN 'Shelving unit' THEN 'Steel shelves for storing boxes in the back room.'
	WHEN 'Pallet rack' THEN 'Heavy-duty racking for pallets in a warehouse.'
	ELSE 'A product for shops and warehouses.'
END;

-- At this size a sequential scan is fast and exact; the HNSW index is
-- added here anyway so the plan can use it once the table grows. It is
-- approximate: it trades exactness for speed at scale.
CREATE INDEX policy_passages_embedding_idx ON policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX products_description_embedding_idx ON products USING hnsw (description_embedding vector_cosine_ops);
