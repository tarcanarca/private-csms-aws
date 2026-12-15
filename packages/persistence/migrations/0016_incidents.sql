-- Phase 6 task 6 (ADR 0010 D8): operational incidents. New table only; no existing row or column changes.
-- Written by Charging Control (the detectors and the operator API). The Coordinator only calls Control, so its role (migration
-- 0009) gets no access.
CREATE TABLE operation.incident (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    type             text NOT NULL CHECK (type IN
        ('StationOffline', 'StationFaulted', 'SessionStale', 'SessionIncomplete', 'CommandIndeterminate', 'ReservationUnknown', 'InboxConflict')),
    severity         text NOT NULL CHECK (severity IN ('warning', 'critical')),
    -- What the incident is about (a station id, a session id, a command id, an idempotency key). Unique among unresolved
    -- incidents of one type, so repeated detection and several replicas give one row.
    subject          text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 300),
    station_id       text,
    state            text NOT NULL DEFAULT 'Open' CHECK (state IN ('Open', 'Acknowledged', 'Resolved')),
    summary          text NOT NULL,
    -- Plain values only (see IncidentDetails): never a raw RFID tag, group token or station-supplied free text.
    details          jsonb NOT NULL DEFAULT '{}'::jsonb,
    detected_at      timestamptz NOT NULL,
    last_seen_at     timestamptz NOT NULL,
    acknowledged_at  timestamptz,
    acknowledged_by  text,
    resolved_at      timestamptz,
    resolved_by      text,
    resolution       text,
    -- Optimistic concurrency (rule L2).
    row_version      integer NOT NULL DEFAULT 1,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT incident_ack CHECK ((acknowledged_at IS NULL) = (acknowledged_by IS NULL)),
    CONSTRAINT incident_resolved CHECK ((state = 'Resolved') = (resolved_at IS NOT NULL) AND (resolved_at IS NULL) = (resolved_by IS NULL))
);
-- One unresolved incident per (type, subject). Resolved ones accumulate as history.
CREATE UNIQUE INDEX incident_unresolved_subject ON operation.incident (type, subject) WHERE state <> 'Resolved';
CREATE INDEX incident_list ON operation.incident (detected_at DESC, id DESC);
CREATE INDEX incident_unresolved ON operation.incident (severity, type) WHERE state <> 'Resolved';
CREATE INDEX incident_station ON operation.incident (station_id, detected_at DESC) WHERE station_id IS NOT NULL;
