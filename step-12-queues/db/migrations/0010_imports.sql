-- Step 12, migration 10: imports and their rows.
--
-- An import is one CSV a user asked to load. It lives in the company's own
-- database with every other business row, so row-level security applies to
-- it exactly as it does to orders.
--
-- import_rows is the progress record: one row per CSV row, marked done or
-- failed with a reason. The consumer reads it to skip work a retry already
-- did, so a message that arrives twice never creates a second order, and
-- get_import_status counts it instead of trusting counters that a retry
-- could double.

CREATE TABLE imports (
	org_id         TEXT NOT NULL,
	import_id      TEXT NOT NULL,
	user_id        TEXT NOT NULL,
	total_rows     INTEGER NOT NULL CHECK (total_rows > 0),
	created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
	refused_at     TIMESTAMPTZ,
	refused_reason TEXT,
	PRIMARY KEY (org_id, import_id)
);

CREATE TABLE import_rows (
	org_id     TEXT NOT NULL,
	import_id  TEXT NOT NULL,
	row_number INTEGER NOT NULL CHECK (row_number > 0),
	status     TEXT NOT NULL CHECK (status IN ('done', 'failed')),
	reason     TEXT,
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	PRIMARY KEY (org_id, import_id, row_number),
	FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id)
);

-- Counting one import's rows is the status tool's whole job.
CREATE INDEX import_rows_status_idx ON import_rows (org_id, import_id, status);

-- The step 6 policy loop ran before these tables existed, so they get the
-- same policy here. Both comparisons read the company the server set for
-- this transaction, never anything the CSV says.
ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON imports
	FOR ALL
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON import_rows
	FOR ALL
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Explicit, like the earlier steps: the connector writes import progress but
-- may never change the schema.
GRANT SELECT, INSERT, UPDATE, DELETE ON imports, import_rows TO mcp_connector;
