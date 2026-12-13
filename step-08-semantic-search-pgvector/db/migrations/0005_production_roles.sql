-- Step 6, migration 5: a least-privilege role for the Worker.
--
-- Two roles from now on:
--   * the owner role (neondb_owner) runs migrations and owns the tables;
--   * mcp_connector is the role the Worker connects as: it can read and
--     write business rows, but it cannot change the schema, and it has no
--     BYPASSRLS, so row-level security applies to it.
--
-- The role is created here, in a migration, and never in the Neon console:
-- a role made in the console or through the API joins neon_superuser and
-- gets BYPASSRLS, which would skip every policy in the next migration.
--
-- Its password is set separately (scripts/set-connector-password.mjs), so
-- no password ever appears in a committed file.

CREATE ROLE mcp_connector LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;

GRANT USAGE ON SCHEMA public, staging TO mcp_connector;

-- The business rows: read and write, nothing else.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public, staging TO mcp_connector;

-- Tables added by later migrations get the same rights automatically.
ALTER DEFAULT PRIVILEGES IN SCHEMA public, staging
	GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO mcp_connector;

-- No TRUNCATE: row-level security does not apply to it, so one statement
-- could empty a table for every company at once.
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public, staging FROM mcp_connector;

-- The migration record is the owner's, not the connector's: a Worker that
-- could edit it could make a migration run twice.
REVOKE ALL ON schema_migrations FROM mcp_connector;

-- No DDL: the connector cannot create objects in the schemas it uses.
REVOKE CREATE ON SCHEMA public, staging FROM mcp_connector;
