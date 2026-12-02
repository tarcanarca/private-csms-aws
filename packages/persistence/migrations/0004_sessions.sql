-- Phase 2: connectors, charging sessions and the transactional outbox (ADR 0006). Additive.

CREATE TABLE station.connector (
    station_id    text NOT NULL REFERENCES station.station (station_id),
    connector_id  integer NOT NULL CHECK (connector_id >= 0),
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (station_id, connector_id)
);

CREATE SCHEMA IF NOT EXISTS session;

-- OCPP 1.6 transactionId is a JSON integer; chargers commonly store it as int32.
CREATE SEQUENCE session.transaction_id_seq AS integer START 1 NO CYCLE;

CREATE TABLE session.charging_session (
    id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    transaction_id         integer NOT NULL DEFAULT nextval('session.transaction_id_seq'),
    station_id             text NOT NULL,
    connector_id           integer NOT NULL CHECK (connector_id >= 1),
    -- HMAC of the tag (see access.id_tag); the raw tag is never stored.
    id_tag_hash            text NOT NULL CHECK (id_tag_hash ~ '^[0-9a-f]{64}$'),
    id_tag_hint            text NOT NULL,
    authorization_status   text NOT NULL CHECK (authorization_status IN ('Accepted', 'Invalid')),
    started_at             timestamptz NOT NULL,
    meter_start_wh         bigint NOT NULL CHECK (meter_start_wh >= 0),
    reservation_id         integer,
    state                  text NOT NULL DEFAULT 'Active' CHECK (state IN ('Active', 'Completed')),
    stopped_at             timestamptz,
    meter_stop_wh          bigint,
    stop_reason            text,
    -- Optimistic concurrency (rule L2) for later transitions.
    row_version            integer NOT NULL DEFAULT 1,
    start_connection_id    uuid NOT NULL,
    start_ocpp_message_id  text NOT NULL,
    received_at            timestamptz NOT NULL,
    created_at             timestamptz NOT NULL DEFAULT now(),
    updated_at             timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT charging_session_transaction_id UNIQUE (transaction_id),
    -- Lost-response recovery: a resend of the same start maps to the same session (ADR 0006).
    CONSTRAINT charging_session_natural_key
        UNIQUE (station_id, connector_id, id_tag_hash, started_at, meter_start_wh),
    FOREIGN KEY (station_id, connector_id) REFERENCES station.connector (station_id, connector_id)
);

ALTER SEQUENCE session.transaction_id_seq OWNED BY session.charging_session.transaction_id;

CREATE INDEX charging_session_active ON session.charging_session (station_id, connector_id) WHERE state = 'Active';
CREATE INDEX charging_session_started ON session.charging_session (started_at DESC, id);

CREATE SCHEMA IF NOT EXISTS messaging;

-- Written by Charging Control in the same transaction as the domain change. Published by the
-- Phase 4 Coordinator, which is the only other component allowed to touch this table (ADR 0006).
CREATE TABLE messaging.outbox_event (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    aggregate_type  text NOT NULL,
    aggregate_id    uuid NOT NULL,
    event_type      text NOT NULL,
    payload         jsonb NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    published_at    timestamptz
);

CREATE INDEX outbox_event_unpublished ON messaging.outbox_event (created_at, id) WHERE published_at IS NULL;
CREATE INDEX outbox_event_aggregate ON messaging.outbox_event (aggregate_id, created_at);
