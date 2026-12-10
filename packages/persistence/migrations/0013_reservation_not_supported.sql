-- Phase 5 task 5: one more fixed word for the last charger status (ADR 0009 D10). Additive.
-- After a reconnect the gateway probes reservation capability before it sends a ReserveNow. If the station now answers that
-- reservations are unsupported or disabled, the reservation is Rejected without any CALL: 'NotSupported' says so, and it is
-- not a status the charger sent. The unnamed CHECK of migration 0012 is replaced by a named one that allows it.
-- Backward compatible: the previous release never writes the new word and reads the column as text.
ALTER TABLE operation.reservation DROP CONSTRAINT reservation_last_charger_status_check;
ALTER TABLE operation.reservation
    ADD CONSTRAINT reservation_charger_status CHECK (last_charger_status IN
        ('Accepted', 'Faulted', 'Occupied', 'Rejected', 'Unavailable', 'CallError', 'Timeout', 'ConnectionLost', 'InvalidResponse', 'NotSupported'));
