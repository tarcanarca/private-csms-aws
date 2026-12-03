-- Phase 2: async inbound events (ADR 0006). Additive.

-- Connector status from StatusNotification. Applied only if newer than the stored status.
ALTER TABLE station.connector
    ADD COLUMN status             text,
    ADD COLUMN error_code         text,
    ADD COLUMN info               text,
    ADD COLUMN vendor_id          text,
    ADD COLUMN vendor_error_code  text,
    ADD COLUMN status_at          timestamptz;

-- Meter readings. Late readings (after StopTransaction) are retained.
CREATE TABLE session.meter_value (
    id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    session_id    uuid NOT NULL REFERENCES session.charging_session (id),
    sampled_at    timestamptz NOT NULL,
    measurand     text NOT NULL,
    phase         text,
    location      text,
    unit          text,
    context       text,
    format        text,
    value         text NOT NULL,
    value_numeric numeric,
    -- SHA-256 of the normalized sample: the same reading delivered twice is stored once.
    fingerprint   text NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT meter_value_dedup UNIQUE (session_id, fingerprint)
);

CREATE INDEX meter_value_session_time ON session.meter_value (session_id, sampled_at);

-- Inbox: one row per processed inbound event. Written in the same transaction as its domain effect.
CREATE TABLE messaging.inbox (
    idempotency_key text PRIMARY KEY,
    event_type      text NOT NULL,
    payload_hash    text NOT NULL,
    outcome         text,
    processed_at    timestamptz NOT NULL DEFAULT now()
);
