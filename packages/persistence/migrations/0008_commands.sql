-- Phase 4: operator commands and the fencing epoch (ADR 0008). Additive.
-- Epoch: incremented in the same UPDATE that sets connected_connection_id on a non-stale 'connected' report.
ALTER TABLE station.station ADD COLUMN connection_epoch bigint NOT NULL DEFAULT 0;
CREATE SCHEMA IF NOT EXISTS operation;
-- 2.0.1 RequestStartTransaction remoteStartId is a JSON integer; keep it in the int32 range.
CREATE SEQUENCE operation.remote_start_id_seq AS integer START 1 NO CYCLE;
CREATE TABLE operation.remote_command (
    id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    request_idempotency_key   text NOT NULL,
    station_id                text NOT NULL REFERENCES station.station (station_id),
    command_type              text NOT NULL CHECK (command_type IN ('RemoteStart', 'RemoteStop')),
    connector_id              integer CHECK (connector_id >= 0),
    evse_id                   integer CHECK (evse_id >= 0),
    -- RemoteStop target.
    session_id                uuid REFERENCES session.charging_session (id),
    remote_start_id           integer,
    -- HMAC of the tag (see access.id_tag); the raw tag lives only in dispatch_payload.
    id_tag_hash               text CHECK (id_tag_hash ~ '^[0-9a-f]{64}$'),
    -- Masked tag for operator views (not secret, not scrubbed).
    id_tag_hint               text,
    -- Holds the raw idTag until the command is terminal, then '{}'. Never logged or published (ADR 0008 D5a).
    dispatch_payload          jsonb NOT NULL DEFAULT '{}'::jsonb,
    state                     text NOT NULL DEFAULT 'Queued' CHECK (state IN
        ('Queued', 'Dispatched', 'Acknowledged', 'Indeterminate', 'Completed', 'Rejected', 'Failed', 'Expired')),
    expires_at                timestamptz NOT NULL,
    dispatched_at             timestamptz,
    -- Session that satisfied a RemoteStart.
    matched_session_id        uuid REFERENCES session.charging_session (id),
    -- Optimistic concurrency (rule L2).
    row_version               integer NOT NULL DEFAULT 1,
    created_at                timestamptz NOT NULL DEFAULT now(),
    updated_at                timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT remote_command_idempotency_key UNIQUE (request_idempotency_key)
);
CREATE INDEX remote_command_station_state ON operation.remote_command (station_id, state, created_at);
CREATE INDEX remote_command_state_expiry ON operation.remote_command (state, expires_at);
-- Operator audit trail: one row per claim.
CREATE TABLE operation.command_attempt (
    id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    command_id           uuid NOT NULL REFERENCES operation.remote_command (id),
    connection_id        uuid NOT NULL,
    connection_epoch     bigint NOT NULL,
    gateway_instance_id  text NOT NULL,
    ocpp_message_id      text NOT NULL,
    claimed_at           timestamptz NOT NULL DEFAULT now(),
    -- Set when the CALL frame was written to the socket.
    sent_at              timestamptz,
    outcome              text CHECK (outcome IN
        ('Accepted', 'Rejected', 'CallError', 'Timeout', 'ConnectionLost', 'InvalidResponse', 'Unknown')),
    response_payload     jsonb,
    responded_at         timestamptz
);
CREATE INDEX command_attempt_command ON operation.command_attempt (command_id, claimed_at);
-- One send at most: a command never has two attempts that were sent (remote start and stop are not resent).
CREATE UNIQUE INDEX command_attempt_one_sent ON operation.command_attempt (command_id) WHERE sent_at IS NOT NULL;
