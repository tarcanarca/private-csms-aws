-- Phase 5: driver group token and authorization evidence (ADR 0009 D5, D7). Additive.

-- The token a charger recognises a driver by in a reservation: the last 20 hexadecimal characters of the driver UUID,
-- uppercase. The last characters, not the first, because they stay random for UUIDv4 and for time-ordered UUIDv7 (whose
-- first 48 bits are a timestamp), and they differ for the sequential demo drivers of the seed (000...0001, 000...0002). A generated column backfills existing drivers and needs no change in the writers, so the previous release
-- keeps inserting drivers without naming it. 20 characters is the OCPP 1.6 idTag and parentIdTag limit.
-- Accepted trade-off (ADR 0009 D5): a stable derivative of the internal identifier, not a random value.
ALTER TABLE access.driver
    ADD COLUMN group_token text GENERATED ALWAYS AS (upper(substr(replace(id::text, '-', ''), 13, 20))) STORED,
    ADD CONSTRAINT driver_group_token_format CHECK (group_token ~ '^[0-9A-F]{20}$'),
    ADD CONSTRAINT driver_group_token_unique UNIQUE (group_token);

-- A successful OCPP 2.0.1 Authorize, kept so a TransactionEvent Started without an idToken on the same connection can be
-- tied to the driver who just authorized. The raw tag is never stored. A row is idempotent on the OCPP message, valid for
-- a short window, closed when the connection closes, and consumed at most once (by the session it started).
CREATE TABLE access.authorization_evidence (
    id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    station_id           text NOT NULL REFERENCES station.station (station_id),
    connection_id        uuid NOT NULL,
    ocpp_message_id      text NOT NULL,
    driver_id            uuid NOT NULL REFERENCES access.driver (id),
    -- Snapshot of access.driver.group_token at authorization time.
    driver_group_token   text NOT NULL CHECK (driver_group_token ~ '^[0-9A-F]{20}$'),
    authorized_at        timestamptz NOT NULL,
    expires_at           timestamptz NOT NULL,
    consumed_at          timestamptz,
    consumed_session_id  uuid REFERENCES session.charging_session (id),
    invalidated_at       timestamptz,
    created_at           timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT authorization_evidence_key UNIQUE (station_id, connection_id, ocpp_message_id),
    CONSTRAINT authorization_evidence_consumed CHECK ((consumed_at IS NULL) = (consumed_session_id IS NULL)),
    CONSTRAINT authorization_evidence_window CHECK (expires_at > authorized_at)
);

-- The lookup for one connection only needs rows that can still be used.
CREATE INDEX authorization_evidence_open ON access.authorization_evidence (station_id, connection_id, expires_at)
    WHERE consumed_at IS NULL AND invalidated_at IS NULL;
