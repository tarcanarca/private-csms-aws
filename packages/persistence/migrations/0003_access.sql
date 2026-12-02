-- Phase 2: drivers and RFID tags (ADR 0006). Additive.
CREATE SCHEMA IF NOT EXISTS access;

CREATE TABLE access.driver (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 100),
    active       boolean NOT NULL DEFAULT true,
    -- Optimistic concurrency (rule L2).
    row_version  integer NOT NULL DEFAULT 1,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now()
);

-- The raw tag is never stored: tag_hmac is HMAC-SHA256(pepper, upper(idTag)) in hex, hint is masked.
CREATE TABLE access.id_tag (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    driver_id    uuid NOT NULL REFERENCES access.driver (id),
    tag_hmac     text NOT NULL CHECK (tag_hmac ~ '^[0-9a-f]{64}$'),
    hint         text NOT NULL,
    blocked      boolean NOT NULL DEFAULT false,
    row_version  integer NOT NULL DEFAULT 1,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT id_tag_hmac_unique UNIQUE (tag_hmac)
);

CREATE INDEX id_tag_driver ON access.id_tag (driver_id);
