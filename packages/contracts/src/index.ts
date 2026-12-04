/**
 * Version-independent contracts shared by the OCPP Gateway (protocol adapter)
 * and Charging Control (domain). Raw OCPP payloads never cross this boundary
 * except as opaque `protocolPayload` evidence.
 */
import { z } from 'zod';

export const StationIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,48}$/, 'invalid station id');

export const RegistrationStatusSchema = z.enum(['Accepted', 'Pending', 'Rejected']);
export type RegistrationStatus = z.infer<typeof RegistrationStatusSchema>;

/** Protocol versions the platform understands; Phase 1 only exercises 1.6. */
export const OcppVersionSchema = z.enum(['1.6', '2.0.1']);
export type OcppVersion = z.infer<typeof OcppVersionSchema>;

// ---------- Gateway -> Control: station handshake authentication ----------

export const AuthenticateStationRequestSchema = z.object({
  stationId: StationIdSchema,
  password: z.string().min(1).max(256),
});
export type AuthenticateStationRequest = z.infer<typeof AuthenticateStationRequestSchema>;

export const AuthenticateStationResponseSchema = z.object({ authenticated: z.boolean() });
export type AuthenticateStationResponse = z.infer<typeof AuthenticateStationResponseSchema>;

// ---------- Gateway -> Control: boot decision (POST /internal/ocpp/boot) ----------

export const BootRequestSchema = z.object({
  stationId: StationIdSchema,
  ocppVersion: OcppVersionSchema,
  /** Gateway-generated id of the physical WebSocket connection. */
  connectionId: z.string().uuid(),
  /** OCPP unique message id. Unique per (station, connection) for idempotency. */
  ocppMessageId: z.string().min(1).max(36),
  receivedAt: z.string().datetime(),
  station: z.object({
    vendor: z.string().min(1).max(50),
    model: z.string().min(1).max(50),
    serialNumber: z.string().max(50).optional(),
    firmwareVersion: z.string().max(50).optional(),
    modemIccid: z.string().max(20).optional(),
    modemImsi: z.string().max(20).optional(),
  }),
  /** Raw protocol payload kept only as audit evidence. Not a domain input. */
  protocolPayload: z.record(z.unknown()),
});
export type BootRequest = z.infer<typeof BootRequestSchema>;

export const BootDecisionSchema = z.object({
  status: RegistrationStatusSchema,
  /** Heartbeat interval when Accepted, retry interval otherwise (seconds). */
  intervalSeconds: z.number().int().min(1),
  serverTime: z.string().datetime(),
});
export type BootDecision = z.infer<typeof BootDecisionSchema>;

// ---------- Gateway -> Control: connectivity (POST /internal/stations/:id/connectivity) ----------
export const ConnectivityEventSchema = z.object({
  event: z.enum(['connected', 'heartbeat', 'disconnected']),
  /** Gateway-generated id of the physical WebSocket connection. */
  connectionId: z.string().uuid(),
  /** Gateway clock at the time of the event. */
  at: z.string().datetime(),
});
export type ConnectivityEvent = z.infer<typeof ConnectivityEventSchema>;

// ---------- Gateway -> Control: authorization (POST /internal/ocpp/authorize) ----------

/**
 * Raw idToken, case-insensitive. OCPP 2.0.1 allows 36 characters; the 1.6 schema still limits 1.6 tags to 20
 * at the gateway (ADR 0007 R4).
 */
export const IdTagSchema = z.string().min(1).max(36);

/** OCPP 2.0.1 IdTokenEnumType. Only RFID-like types are looked up in the tag table (ADR 0007 R4). */
export const IdTokenTypeSchema = z.enum(['Central', 'eMAID', 'ISO14443', 'ISO15693', 'KeyCode', 'Local', 'MacAddress', 'NoAuthorization']);
export type IdTokenType = z.infer<typeof IdTokenTypeSchema>;

/**
 * Phase 2 returns only these two statuses.
 * FOLLOW-UP(ADR-0006 F1): add Blocked (and Expired) when they are introduced.
 */
export const AuthorizationStatusSchema = z.enum(['Accepted', 'Invalid']);
export type AuthorizationStatus = z.infer<typeof AuthorizationStatusSchema>;

export const AuthorizeRequestSchema = z.object({
  stationId: StationIdSchema,
  /** Defaults to 1.6 so a gateway from before Phase 3 keeps working during a rolling deploy. */
  ocppVersion: OcppVersionSchema.default('1.6'),
  connectionId: z.string().uuid(),
  ocppMessageId: z.string().min(1).max(36),
  /** Raw tag. Control hashes it immediately; it is never stored, logged or returned. */
  idTag: IdTagSchema,
  /** OCPP 2.0.1 only; absent for 1.6. */
  idTokenType: IdTokenTypeSchema.optional(),
});
export type AuthorizeRequest = z.infer<typeof AuthorizeRequestSchema>;

export const AuthorizeDecisionSchema = z.object({ status: AuthorizationStatusSchema });
export type AuthorizeDecision = z.infer<typeof AuthorizeDecisionSchema>;

// ---------- Gateway -> Control: StartTransaction (POST /internal/ocpp/start-transaction) ----------

export const StartTransactionRequestSchema = z.object({
  stationId: StationIdSchema,
  ocppVersion: OcppVersionSchema,
  connectionId: z.string().uuid(),
  ocppMessageId: z.string().min(1).max(36),
  receivedAt: z.string().datetime(),
  connectorId: z.number().int().min(1),
  /** Raw tag. Control hashes it immediately; it is never stored, logged or returned. */
  idTag: IdTagSchema,
  meterStartWh: z.number().int().min(0),
  /** Station clock at transaction start. Part of the natural key. */
  timestamp: z.string().datetime({ offset: true }),
  reservationId: z.number().int().optional(),
});
export type StartTransactionRequest = z.infer<typeof StartTransactionRequestSchema>;

export const StartTransactionDecisionSchema = z.object({
  transactionId: z.number().int(),
  authorizationStatus: AuthorizationStatusSchema,
});
export type StartTransactionDecision = z.infer<typeof StartTransactionDecisionSchema>;

// ---------- Async inbound events: Gateway -> SQS -> Event Processor -> Control ----------
// The gateway enqueues the canonical event, then acknowledges the station (enqueue-before-ack).
// Raw idTags are never put on the queue.

export const ConnectorStatusSchema = z.enum([
  'Available', 'Preparing', 'Charging', 'SuspendedEVSE', 'SuspendedEV', 'Finishing', 'Reserved', 'Unavailable', 'Faulted',
]);
export type ConnectorStatus = z.infer<typeof ConnectorStatusSchema>;

export const StatusNotificationEventSchema = z.object({
  connectorId: z.number().int().min(0),
  status: ConnectorStatusSchema,
  errorCode: z.string().min(1).max(50),
  info: z.string().max(50).optional(),
  vendorId: z.string().max(255).optional(),
  vendorErrorCode: z.string().max(50).optional(),
  /** Station clock; absent in some 1.6 messages, then the gateway receive time is used for ordering. */
  timestamp: z.string().datetime({ offset: true }).optional(),
});
export type StatusNotificationEvent = z.infer<typeof StatusNotificationEventSchema>;

export const SampledValueSchema = z.object({
  value: z.string().max(100),
  context: z.string().max(50).optional(),
  format: z.string().max(20).optional(),
  measurand: z.string().max(50).optional(),
  phase: z.string().max(10).optional(),
  location: z.string().max(10).optional(),
  unit: z.string().max(20).optional(),
});
export type SampledValue = z.infer<typeof SampledValueSchema>;

export const MeterValueSchema = z.object({
  timestamp: z.string().datetime({ offset: true }),
  sampledValue: z.array(SampledValueSchema).min(1).max(100),
});
export type MeterValue = z.infer<typeof MeterValueSchema>;

export const MeterValuesEventSchema = z.object({
  connectorId: z.number().int().min(0),
  transactionId: z.number().int().optional(),
  meterValue: z.array(MeterValueSchema).min(1).max(100),
});
export type MeterValuesEvent = z.infer<typeof MeterValuesEventSchema>;

export const StopTransactionEventSchema = z.object({
  transactionId: z.number().int(),
  meterStopWh: z.number().int(),
  timestamp: z.string().datetime({ offset: true }),
  reason: z.string().max(30).optional(),
  transactionData: z.array(MeterValueSchema).max(100).optional(),
});
export type StopTransactionEvent = z.infer<typeof StopTransactionEventSchema>;

const envelopeBase = {
  schemaVersion: z.literal(1),
  /** `<ocppVersion>:<stationId>:<connectionId>:<ocppMessageId>:<eventType>`; unique per inbound message. */
  idempotencyKey: z.string().min(1).max(300),
  stationId: StationIdSchema,
  ocppVersion: OcppVersionSchema,
  connectionId: z.string().uuid(),
  ocppMessageId: z.string().min(1).max(36),
  receivedAt: z.string().datetime(),
};

export const InboundEventEnvelopeSchema = z.discriminatedUnion('eventType', [
  z.object({ ...envelopeBase, eventType: z.literal('StatusNotification'), payload: StatusNotificationEventSchema }),
  z.object({ ...envelopeBase, eventType: z.literal('MeterValues'), payload: MeterValuesEventSchema }),
  z.object({ ...envelopeBase, eventType: z.literal('StopTransaction'), payload: StopTransactionEventSchema }),
]);
export type InboundEventEnvelope = z.infer<typeof InboundEventEnvelopeSchema>;
export type InboundEventType = InboundEventEnvelope['eventType'];

export function inboundIdempotencyKey(e: {
  ocppVersion: OcppVersion;
  stationId: string;
  connectionId: string;
  ocppMessageId: string;
  eventType: InboundEventType;
}): string {
  return `${e.ocppVersion}:${e.stationId}:${e.connectionId}:${e.ocppMessageId}:${e.eventType}`;
}

/** Control's answer to POST /internal/ocpp/events. */
export const InboundEventOutcomeSchema = z.enum(['applied', 'duplicate', 'stale', 'no_transaction']);
export type InboundEventOutcome = z.infer<typeof InboundEventOutcomeSchema>;
export const InboundEventResultSchema = z.object({ outcome: InboundEventOutcomeSchema });
export type InboundEventResult = z.infer<typeof InboundEventResultSchema>;

// ---------- Operator API ----------

export const CreateStationRequestSchema = z.object({
  stationId: StationIdSchema,
  registrationStatus: RegistrationStatusSchema.default('Accepted'),
});
export type CreateStationRequest = z.infer<typeof CreateStationRequestSchema>;

export const StationViewSchema = z.object({
  stationId: StationIdSchema,
  registrationStatus: RegistrationStatusSchema,
  vendor: z.string().nullable(),
  model: z.string().nullable(),
  serialNumber: z.string().nullable(),
  firmwareVersion: z.string().nullable(),
  protocolVersion: OcppVersionSchema.nullable(),
  lastBootAt: z.string().nullable(),
  bootCount: z.number().int(),
  createdAt: z.string(),
  /** Last time any gateway reported a sign of life (persisted; survives gateway restarts). */
  lastSeenAt: z.string().nullable(),
  /** Derived: last seen within 2 x the heartbeat interval. */
  online: z.boolean(),
});
export type StationView = z.infer<typeof StationViewSchema>;

export const CreateDriverRequestSchema = z.object({
  displayName: z.string().trim().min(1).max(100),
});
export type CreateDriverRequest = z.infer<typeof CreateDriverRequestSchema>;

/** Optimistic concurrency (L2): the caller states the row version it last read. */
export const VersionedRequestSchema = z.object({ rowVersion: z.number().int().min(1) });
export type VersionedRequest = z.infer<typeof VersionedRequestSchema>;

export const EnrolTagRequestSchema = z.object({ idTag: IdTagSchema });
export type EnrolTagRequest = z.infer<typeof EnrolTagRequestSchema>;

export const IdTagViewSchema = z.object({
  id: z.string().uuid(),
  driverId: z.string().uuid(),
  /** Masked tag, for example `****1A2B`. The raw tag is never returned. */
  hint: z.string(),
  blocked: z.boolean(),
  rowVersion: z.number().int(),
  createdAt: z.string(),
});
export type IdTagView = z.infer<typeof IdTagViewSchema>;

export const DriverViewSchema = z.object({
  id: z.string().uuid(),
  displayName: z.string(),
  active: z.boolean(),
  rowVersion: z.number().int(),
  createdAt: z.string(),
});
export type DriverView = z.infer<typeof DriverViewSchema>;

export const SessionViewSchema = z.object({
  id: z.string().uuid(),
  transactionId: z.number().int(),
  stationId: StationIdSchema,
  connectorId: z.number().int(),
  /** Masked tag; the raw tag is never returned. */
  idTagHint: z.string(),
  authorizationStatus: AuthorizationStatusSchema,
  state: z.enum(['Active', 'Completed']),
  /** `Complete` once the stop is recorded; late meter values may still be added. */
  completeness: z.enum(['Active', 'Complete']),
  startedAt: z.string(),
  stoppedAt: z.string().nullable(),
  meterStartWh: z.number().int(),
  meterStopWh: z.number().int().nullable(),
  /** Completed: meterStop - meterStart. Active: latest energy register reading - meterStart, or null. */
  energyWh: z.number().int().nullable(),
  stopReason: z.string().nullable(),
});
export type SessionView = z.infer<typeof SessionViewSchema>;

export const MeterReadingViewSchema = z.object({
  sampledAt: z.string(),
  measurand: z.string(),
  phase: z.string().nullable(),
  location: z.string().nullable(),
  unit: z.string().nullable(),
  context: z.string().nullable(),
  value: z.string(),
});
export type MeterReadingView = z.infer<typeof MeterReadingViewSchema>;

export const SessionDetailViewSchema = SessionViewSchema.extend({ meterReadings: z.array(MeterReadingViewSchema) });
export type SessionDetailView = z.infer<typeof SessionDetailViewSchema>;

export const ConnectorViewSchema = z.object({
  connectorId: z.number().int(),
  status: ConnectorStatusSchema.nullable(),
  errorCode: z.string().nullable(),
  info: z.string().nullable(),
  vendorErrorCode: z.string().nullable(),
  statusAt: z.string().nullable(),
});
export type ConnectorView = z.infer<typeof ConnectorViewSchema>;

export const ErrorBodySchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});
