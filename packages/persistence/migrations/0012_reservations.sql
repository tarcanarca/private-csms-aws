-- Phase 5: reservations and the commands that carry them to a station (ADR 0009 D2, D11, D12). Additive.

-- The integer the charger knows a reservation by (OCPP 1.6 reservationId, 2.0.1 id). One sequence, so it is unique per
-- station and across stations. int32 range: chargers commonly store it as such.
CREATE SEQUENCE operation.reservation_wire_id_seq AS integer START 1 NO CYCLE;

CREATE TABLE operation.reservation (
    id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    request_idempotency_key   text NOT NULL,
    station_id                text NOT NULL REFERENCES station.station (station_id),
    driver_id                 uuid NOT NULL REFERENCES access.driver (id),
    -- Snapshot of access.driver.group_token. Pseudonymous: kept out of logs, the outbox, queues and Redis.
    driver_group_token        text NOT NULL CHECK (driver_group_token ~ '^[0-9A-F]{20}$'),
    wire_reservation_id       integer NOT NULL DEFAULT nextval('operation.reservation_wire_id_seq'),
    -- What the operator asked for, and what the charger is known to do about it. Two dimensions on purpose (ADR 0009 D11).
    lifecycle                 text NOT NULL DEFAULT 'Active' CHECK (lifecycle IN ('Active', 'Consumed', 'Cancelled', 'Expired')),
    enforcement               text NOT NULL DEFAULT 'Pending' CHECK (enforcement IN ('Pending', 'Confirmed', 'Rejected', 'Unknown', 'CancelPending', 'Cancelled')),
    expires_at                timestamptz NOT NULL,
    -- 'live' when the station was online at admission, else the numbers came from the last status it reported.
    availability_basis        text NOT NULL CHECK (availability_basis IN ('live', 'last_known')),
    availability_observed_at  timestamptz,
    -- The last thing the charger said about a reservation operation, as a fixed word. Never text from the charger.
    last_charger_status       text CHECK (last_charger_status IN
        ('Accepted', 'Faulted', 'Occupied', 'Rejected', 'Unavailable', 'CallError', 'Timeout', 'ConnectionLost', 'InvalidResponse')),
    consumed_session_id       uuid REFERENCES session.charging_session (id),
    -- Optimistic concurrency (rule L2).
    row_version               integer NOT NULL DEFAULT 1,
    created_at                timestamptz NOT NULL DEFAULT now(),
    updated_at                timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT reservation_idempotency_key UNIQUE (request_idempotency_key),
    CONSTRAINT reservation_wire_id UNIQUE (station_id, wire_reservation_id),
    CONSTRAINT reservation_consumed CHECK ((lifecycle = 'Consumed') = (consumed_session_id IS NOT NULL)),
    -- Only the combinations the state machine can reach (packages/domain/reservations/src/state.ts).
    CONSTRAINT reservation_state CHECK (
        (lifecycle = 'Active' AND enforcement IN ('Pending', 'Confirmed', 'Rejected', 'Unknown'))
        OR (lifecycle = 'Consumed' AND enforcement IN ('Confirmed', 'Unknown', 'Cancelled'))
        OR (lifecycle = 'Cancelled' AND enforcement IN ('CancelPending', 'Confirmed', 'Unknown', 'Cancelled', 'Rejected'))
        OR (lifecycle = 'Expired' AND enforcement IN ('Cancelled', 'Rejected'))
    )
);
CREATE INDEX reservation_station ON operation.reservation (station_id, created_at DESC);
CREATE INDEX reservation_driver_open ON operation.reservation (driver_id)
    WHERE lifecycle IN ('Active', 'Cancelled');
CREATE INDEX reservation_expiry ON operation.reservation (expires_at)
    WHERE lifecycle IN ('Active', 'Cancelled');

-- ReserveNow and CancelReservation travel as commands, so they get the fenced claim, the attempt trail and the outcome
-- pipeline of Phase 4. The command points at its reservation. The unnamed CHECK of migration 0008 is replaced by a named one.
ALTER TABLE operation.remote_command DROP CONSTRAINT remote_command_command_type_check;
ALTER TABLE operation.remote_command
    ADD COLUMN reservation_id uuid REFERENCES operation.reservation (id),
    ADD CONSTRAINT remote_command_type CHECK (command_type IN ('RemoteStart', 'RemoteStop', 'ReserveNow', 'CancelReservation')),
    ADD CONSTRAINT remote_command_reservation CHECK ((command_type IN ('ReserveNow', 'CancelReservation')) = (reservation_id IS NOT NULL));
-- At most one ReserveNow and one CancelReservation per reservation, whatever the idempotency keys.
CREATE UNIQUE INDEX remote_command_reservation_operation ON operation.remote_command (reservation_id, command_type)
    WHERE reservation_id IS NOT NULL;
