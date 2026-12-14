-- Step 10, migration 9: each company's own sales playbook.
--
-- These are the settings the server renders into that company's
-- company-playbook skill: its sales targets, product terms and sign-off
-- steps. They live in the company's own database like the rest of its data,
-- and an admin edits them through update_company_playbook.

CREATE TABLE company_playbooks (
	org_id        TEXT NOT NULL,
	sales_targets TEXT NOT NULL DEFAULT '' CHECK (char_length(sales_targets) <= 500),
	product_terms TEXT NOT NULL DEFAULT '' CHECK (char_length(product_terms) <= 500),
	signoff_steps TEXT NOT NULL DEFAULT '' CHECK (char_length(signoff_steps) <= 500),
	updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
	PRIMARY KEY (org_id)
);

-- The same tenant policy as every other company table (see migration 7):
-- a row is visible and writable only with app.tenant_id set to its company.
ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbooks
	FOR ALL
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector role gets the same rights here as on the other tables.
GRANT SELECT, INSERT, UPDATE, DELETE ON company_playbooks TO mcp_connector;
