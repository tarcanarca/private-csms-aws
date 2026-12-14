-- Phase 6 task 3 (ADR 0010): the trace context of the request that wrote an outbox row.
-- The Coordinator publishes the row later, in another process, so the request's trace cannot reach the publish step
-- any other way. The publisher adds a span link to this W3C traceparent. Additive and backward compatible: the column is
-- nullable, the previous release inserts rows without it, and rows written before this release keep NULL.
-- The Coordinator's role (migration 0009) has table-wide SELECT on the outbox, so it can read the new column; its UPDATE
-- grant stays limited to published_at.
ALTER TABLE messaging.outbox_event ADD COLUMN traceparent text;
