-- Phase 3: one session table for OCPP 1.6 and 2.0.1 (ADR 0007 T5, T5b). Additive.
-- The 1.6 insert path (session-repository.ts) is unchanged, so the previous release keeps working during a
-- rolling deploy: its rows get ocpp_version '1.6' from the default and satisfy the shape check below.

ALTER TABLE session.charging_session
    ADD COLUMN ocpp_version             text NOT NULL DEFAULT '1.6' CHECK (ocpp_version IN ('1.6', '2.0.1')),
    -- 2.0.1 EVSE and connector-on-EVSE. NULL for 1.6 (connector_id holds the 1.6 connector).
    ADD COLUMN evse_id                  integer CHECK (evse_id >= 0),
    ADD COLUMN evse_connector_id        integer CHECK (evse_connector_id >= 0),
    -- Station-generated 2.0.1 transaction id (string, at most 36 characters). NULL for 1.6.
    ADD COLUMN external_transaction_id  text CHECK (char_length(external_transaction_id) BETWEEN 1 AND 36);

-- 2.0.1 Started may omit the idToken and the meter value, and has no CSMS-generated integer id.
-- The (station_id, connector_id) FK is MATCH SIMPLE, so it is not checked for 2.0.1 rows (connector_id NULL).
-- The natural key treats NULLs as distinct, so 2.0.1 rows never collide on it.
ALTER TABLE session.charging_session
    ALTER COLUMN transaction_id        DROP NOT NULL,
    ALTER COLUMN connector_id          DROP NOT NULL,
    ALTER COLUMN id_tag_hash           DROP NOT NULL,
    ALTER COLUMN id_tag_hint           DROP NOT NULL,
    ALTER COLUMN authorization_status  DROP NOT NULL,
    ALTER COLUMN meter_start_wh        DROP NOT NULL;

-- 1.6 rows keep every Phase 2 invariant. 2.0.1 rows carry the station id and never a CSMS integer id.
-- The 2.0.1 writer must insert transaction_id = NULL explicitly (the column default still serves 1.6).
ALTER TABLE session.charging_session
    ADD CONSTRAINT charging_session_version_shape CHECK (
        (ocpp_version = '1.6'
            AND transaction_id IS NOT NULL AND connector_id IS NOT NULL AND id_tag_hash IS NOT NULL
            AND id_tag_hint IS NOT NULL AND authorization_status IS NOT NULL AND meter_start_wh IS NOT NULL
            AND external_transaction_id IS NULL AND evse_id IS NULL AND evse_connector_id IS NULL)
        OR (ocpp_version = '2.0.1'
            AND external_transaction_id IS NOT NULL AND transaction_id IS NULL AND connector_id IS NULL
            AND (id_tag_hash IS NULL) = (id_tag_hint IS NULL))
    );

CREATE UNIQUE INDEX charging_session_external_transaction
    ON session.charging_session (station_id, external_transaction_id) WHERE ocpp_version = '2.0.1';

-- 2.0.1 connector status (StatusNotification with evseId + connectorId). The 1.6 station.connector is unchanged.
CREATE TABLE station.evse_connector (
    station_id    text NOT NULL REFERENCES station.station (station_id),
    evse_id       integer NOT NULL CHECK (evse_id >= 0),
    connector_id  integer NOT NULL CHECK (connector_id >= 0),
    status        text CHECK (status IN ('Available', 'Occupied', 'Reserved', 'Unavailable', 'Faulted')),
    status_at     timestamptz,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (station_id, evse_id, connector_id)
);
