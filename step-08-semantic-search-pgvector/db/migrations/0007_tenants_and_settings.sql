-- Step 7, migration 7: tenant routing and per-company settings.
--
-- tenants says which isolation model a company uses. It lives in the shared
-- database, because the server reads it to decide where to route. `database`
-- names the Hyperdrive binding ('shared' or 'enterprise'); the router maps
-- that name to a connection. Tool code never reads this table.
--
-- company_settings holds each company's rules (currency, fiscal year start,
-- sales threshold) in the company's own database, so an enterprise company's
-- settings live in its dedicated database like the rest of its data.

CREATE TABLE tenants (
	org_id   TEXT NOT NULL,
	tier     TEXT NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'enterprise')),
	database TEXT NOT NULL DEFAULT 'shared' CHECK (database IN ('shared', 'enterprise')),
	PRIMARY KEY (org_id)
);

CREATE TABLE company_settings (
	org_id            TEXT NOT NULL,
	currency          TEXT NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
	fiscal_year_start TEXT NOT NULL DEFAULT '07-01' CHECK (fiscal_year_start ~ '^(0[1-9]|1[0-2])-([0-2][0-9]|3[01])$'),
	sales_threshold   NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0),
	updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
	PRIMARY KEY (org_id)
);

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

-- The connector role gets the same rights on the new tables as on the old ones.
GRANT SELECT, INSERT, UPDATE, DELETE ON tenants, company_settings TO mcp_connector;
