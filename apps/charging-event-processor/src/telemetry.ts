import { startTelemetry } from '@csms/observability';

/**
 * Imported FIRST by main.ts (ADR 0010). The pg, ioredis and AWS SDK instrumentations patch a library when it is first
 * loaded, so the SDK must start before those libraries are imported. Off unless TELEMETRY_ENABLED=true.
 */
export const telemetry = startTelemetry('charging-event-processor');
