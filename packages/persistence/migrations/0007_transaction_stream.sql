-- Phase 3: OCPP 2.0.1 TransactionEvent store and per-transaction ordering state (ADR 0007 T6 to T9). Additive.

-- One row per station transaction. Locked FOR UPDATE while an event is stored and projected, which serializes
-- events of one transaction across replicas (the short pessimistic pattern of rule L1, per transaction).
CREATE TABLE session.transaction_stream (
    station_id      text NOT NULL REFERENCES station.station (station_id),
    transaction_id  text NOT NULL CHECK (char_length(transaction_id) BETWEEN 1 AND 36),
    -- seqNo of Started (ADR 0007 T7); NULL until Started arrived.
    base_seq_no     integer,
    -- Next seqNo the projection applies; NULL until Started arrived.
    next_seq_no     integer,
    -- seqNo of the stored Ended, applied or not.
    ended_seq_no    integer,
    session_id      uuid REFERENCES session.charging_session (id),
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (station_id, transaction_id),
    CHECK ((base_seq_no IS NULL) = (next_seq_no IS NULL))
);

-- Every received TransactionEvent, applied or not. Raw idTokens are never stored (ADR 0006 K).
CREATE TABLE session.transaction_event (
    station_id      text NOT NULL,
    transaction_id  text NOT NULL,
    seq_no          integer NOT NULL,
    event_type      text NOT NULL CHECK (event_type IN ('Started', 'Updated', 'Ended')),
    trigger_reason  text NOT NULL,
    occurred_at     timestamptz NOT NULL,
    -- Canonical event content (TransactionEventData).
    payload         jsonb NOT NULL,
    -- SHA-256 of the canonical content plus the tag hash for Started (dedup vs conflict, ADR 0007 T9).
    payload_hash    text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
    received_at     timestamptz NOT NULL,
    applied_at      timestamptz,
    created_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (station_id, transaction_id, seq_no),
    FOREIGN KEY (station_id, transaction_id) REFERENCES session.transaction_stream (station_id, transaction_id)
);

CREATE INDEX transaction_event_unapplied ON session.transaction_event (station_id, transaction_id, seq_no) WHERE applied_at IS NULL;

-- Latest 2.0.1 chargingState (NULL for 1.6).
ALTER TABLE session.charging_session ADD COLUMN charging_state text;
