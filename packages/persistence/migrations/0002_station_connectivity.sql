-- Phase 2: persisted connectivity (ADR 0001 A2). Additive.
ALTER TABLE station.station
    ADD COLUMN last_seen_at             timestamptz,
    -- Connection the station is currently believed to hold. NULL after a matching disconnect.
    ADD COLUMN connected_connection_id  uuid,
    ADD COLUMN connectivity_changed_at  timestamptz;
