-- Phase 5: reservation capability discovery (ADR 0009 D9). Additive: two new tables, no change to existing ones.

-- Append-only evidence of every probe the gateway reported, observed or failed. Idempotent on the probe CALL, so a
-- resent report changes nothing. `applied` says whether the report changed the station's current capability: it does
-- not when it came from a connection that is not the station's current one, or is older than the last applied probe.
CREATE TABLE station.capability_probe_event (
    id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    station_id       text NOT NULL REFERENCES station.station (station_id),
    connection_id    uuid NOT NULL,
    ocpp_message_id  text NOT NULL,
    ocpp_version     text NOT NULL CHECK (ocpp_version IN ('1.6', '2.0.1')),
    probed_at        timestamptz NOT NULL,
    recorded_at      timestamptz NOT NULL DEFAULT now(),
    outcome          text NOT NULL CHECK (outcome IN ('Observed', 'Failed')),
    -- Set when outcome is Failed. Fixed vocabulary, never text from the station.
    failure          text CHECK (failure IN ('timeout', 'call_error', 'connection_lost', 'invalid_response', 'not_sent')),
    -- Set when outcome is Observed.
    support          text CHECK (support IN ('Supported', 'Unsupported', 'Unknown')),
    enabled          boolean,
    -- What the probe read, as fixed words (for example {"available": "true"}), at most 10 entries (checked by Control).
    evidence         jsonb NOT NULL DEFAULT '{}'::jsonb,
    applied          boolean NOT NULL DEFAULT false,
    CONSTRAINT capability_probe_event_key UNIQUE (station_id, connection_id, ocpp_message_id),
    CONSTRAINT capability_probe_event_shape CHECK (
        (outcome = 'Observed' AND support IS NOT NULL AND failure IS NULL)
        OR (outcome = 'Failed' AND failure IS NOT NULL AND support IS NULL AND enabled IS NULL)
    )
);
CREATE INDEX capability_probe_event_station ON station.capability_probe_event (station_id, probed_at DESC);

-- The station's current reservation capability: the last successful observation, kept apart from the health of the
-- latest probe. A failed probe updates only the last_probe_* columns, so it never erases what was last known.
CREATE TABLE station.reservation_capability (
    station_id              text PRIMARY KEY REFERENCES station.station (station_id),
    support                 text NOT NULL DEFAULT 'Unknown' CHECK (support IN ('Supported', 'Unsupported', 'Unknown')),
    enabled                 boolean,
    ocpp_version            text CHECK (ocpp_version IN ('1.6', '2.0.1')),
    evidence                jsonb NOT NULL DEFAULT '{}'::jsonb,
    -- When the last successful observation was made (gateway clock), and on which connection. Null before the first one.
    observed_at             timestamptz,
    observed_connection_id  uuid,
    last_probe_at           timestamptz NOT NULL,
    last_probe_outcome      text NOT NULL CHECK (last_probe_outcome IN ('Observed', 'Failed')),
    last_probe_failure      text CHECK (last_probe_failure IN ('timeout', 'call_error', 'connection_lost', 'invalid_response', 'not_sent')),
    updated_at              timestamptz NOT NULL DEFAULT now()
);
