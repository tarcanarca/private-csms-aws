-- Phase 4 (ADR 0008): least-privilege role for the Coordinator's outbox publisher.
-- Roles are cluster-wide, so the CREATE is guarded; the GRANTs are per database.
-- NOLOGIN here: the login password (or IAM mapping) is set out of band, never in a migration.
-- On managed PostgreSQL (for example RDS) the migrating user may lack CREATEROLE. In that case
-- create the role once as an administrator before migrating; the guard below then skips CREATE
-- and only the GRANTs run. The migrating user must own, or have grant option on, the outbox table.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'csms_coordinator') THEN
    CREATE ROLE csms_coordinator NOLOGIN;
  END IF;
EXCEPTION WHEN duplicate_object THEN
  NULL; -- another migrator created it between the check and the CREATE
END
$$;

GRANT USAGE ON SCHEMA messaging TO csms_coordinator;
GRANT SELECT ON messaging.outbox_event TO csms_coordinator;
-- Column-level: the publisher may only mark rows published. No INSERT, DELETE or other columns.
GRANT UPDATE (published_at) ON messaging.outbox_event TO csms_coordinator;

-- Publisher scan: unpublished events of one type in creation order (0004 has a type-agnostic index).
CREATE INDEX IF NOT EXISTS outbox_event_unpublished_by_type
  ON messaging.outbox_event (event_type, created_at, id) WHERE published_at IS NULL;
