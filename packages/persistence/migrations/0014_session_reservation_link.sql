-- Phase 5 task 7: a session that starts for a driver, and the reservation it used (ADR 0009 D13). Additive.
-- Both columns are nullable and nothing reads them before this release writes them, so the previous release keeps working:
-- it inserts sessions without them. `session.charging_session.reservation_id` stays what the charger reported (an integer).
ALTER TABLE session.charging_session
    ADD COLUMN driver_id uuid REFERENCES access.driver (id),
    ADD COLUMN csms_reservation_id uuid REFERENCES operation.reservation (id);
-- One session consumes a reservation and a reservation is consumed by one session (operation.reservation.consumed_session_id).
CREATE UNIQUE INDEX charging_session_reservation ON session.charging_session (csms_reservation_id) WHERE csms_reservation_id IS NOT NULL;
