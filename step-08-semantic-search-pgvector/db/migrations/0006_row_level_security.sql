-- Step 6, migration 6: row-level security on every business table.
--
-- ENABLE turns the policies on; FORCE makes them apply to the table owner
-- too, so not even neondb_owner skips them by owning the table.
--
-- The policy compares each row's org_id with app.tenant_id, which the server
-- sets inside each tool's transaction with
--   set_config('app.tenant_id', $1, true)
-- The `true` makes it local to that transaction, so a pooled connection
-- never carries one company's setting into the next request.
--
-- current_setting('app.tenant_id', true) returns null when nothing is set.
-- null = anything is never true, so a query with no company set sees no
-- rows and can write none: the policy fails closed.
--
-- USING decides which rows a read, update or delete may see; WITH CHECK
-- decides which rows an insert or update may write. Both use the same
-- comparison: a row you cannot see is a row you cannot create either.

DO $$
DECLARE
	t record;
BEGIN
	FOR t IN
		SELECT DISTINCT table_schema, table_name
		FROM information_schema.columns
		WHERE column_name = 'org_id'
			AND table_schema IN ('public', 'staging')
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
