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
/**
 * Control's answer to a connectivity report (ADR 0008 D2). `connectionEpoch` is set for a non-stale `connected`
 * report; `superseded` is true when a newer connection already owns the station. Both are absent otherwise.
 */
export const ConnectivityResultSchema = z.object({
  recorded: z.literal(true),
  connectionEpoch: z.number().int().min(1).optional(),
  superseded: z.literal(true).optional(),
});
export type ConnectivityResult = z.infer<typeof ConnectivityResultSchema>;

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

/**
 * The opaque token a charger knows a driver by in a reservation (ADR 0009 D5): 20 uppercase hexadecimal characters, the
 * OCPP 1.6 `idTag` and `parentIdTag` limit. Pseudonymous: never log it.
 */
export const DriverGroupTokenSchema = z.string().regex(/^[0-9A-F]{20}$/);

export const AuthorizeDecisionSchema = z.object({
  status: AuthorizationStatusSchema,
  /**
   * Set only for an accepted, enrolled tag whose driver has a consumable reservation at the station (ADR 0009 D6). The 1.6
   * adapter sends it as `idTagInfo.parentIdTag`. Optional, so a gateway from before Phase 5 simply never sees it.
   */
  driverGroupToken: DriverGroupTokenSchema.optional(),
});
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
  /** As in `AuthorizeDecisionSchema`: for a station that starts without a separate Authorize. */
  driverGroupToken: DriverGroupTokenSchema.optional(),
});
export type StartTransactionDecision = z.infer<typeof StartTransactionDecisionSchema>;

// ---------- Async inbound events: Gateway -> SQS -> Event Processor -> Control ----------
// The gateway enqueues the canonical event, then acknowledges the station (enqueue-before-ack).
// Raw idTags are never put on the queue.

export const ConnectorStatusSchema = z.enum([
  'Available', 'Preparing', 'Charging', 'SuspendedEVSE', 'SuspendedEV', 'Finishing', 'Reserved', 'Unavailable', 'Faulted',
]);
export type ConnectorStatus = z.infer<typeof ConnectorStatusSchema>;

/** OCPP 2.0.1 ConnectorStatusEnumType. */
export const EvseConnectorStatusSchema = z.enum(['Available', 'Occupied', 'Reserved', 'Unavailable', 'Faulted']);
export type EvseConnectorStatus = z.infer<typeof EvseConnectorStatusSchema>;

/** Operator view: the union of the 1.6 and 2.0.1 connector status enums (ADR 0007 T5b). */
export const AnyConnectorStatusSchema = z.enum([...ConnectorStatusSchema.options, 'Occupied']);
export type AnyConnectorStatus = z.infer<typeof AnyConnectorStatusSchema>;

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

// ---------- OCPP 2.0.1 TransactionEvent (ADR 0007 T6 to T11) ----------

export const TransactionEventTypeSchema = z.enum(['Started', 'Updated', 'Ended']);
export type TransactionEventType = z.infer<typeof TransactionEventTypeSchema>;

/** Canonical TransactionEvent fields shared by the sync Started call and the async Updated/Ended envelope. */
export const transactionEventFields = {
  /** Station-generated transaction id. */
  transactionId: z.string().min(1).max(36),
  seqNo: z.number().int(),
  /** Station clock. */
  timestamp: z.string().datetime({ offset: true }),
  triggerReason: z.string().min(1).max(50),
  evseId: z.number().int().min(0).optional(),
  connectorId: z.number().int().min(0).optional(),
  chargingState: z.string().min(1).max(20).optional(),
  stoppedReason: z.string().min(1).max(30).optional(),
  reservationId: z.number().int().optional(),
  /** Canonical meter values: string `value`, unit multiplier already applied by the gateway. */
  meterValue: z.array(MeterValueSchema).min(1).max(100).optional(),
};

/** Gateway -> Control: POST /internal/ocpp/transaction-event (sync, Started only; ADR 0007 T8, T12). */
export const TransactionEventStartedRequestSchema = z.object({
  stationId: StationIdSchema,
  ocppVersion: z.literal('2.0.1'),
  connectionId: z.string().uuid(),
  ocppMessageId: z.string().min(1).max(36),
  receivedAt: z.string().datetime(),
  eventType: z.literal('Started'),
  ...transactionEventFields,
  /** Raw token. Control hashes it immediately; it is never stored, logged, queued or returned. */
  idToken: z.object({ idToken: IdTagSchema, type: IdTokenTypeSchema }).optional(),
  /** `transactionInfo.remoteStartId`: set when the transaction answers a RequestStartTransaction (ADR 0008 D5). */
  remoteStartId: z.number().int().optional(),
});
export type TransactionEventStartedRequest = z.infer<typeof TransactionEventStartedRequestSchema>;

/** Null when the Started carried no idToken. A resend after a lost reply returns the status stored first. */
export const TransactionEventStartedDecisionSchema = z.object({
  authorizationStatus: AuthorizationStatusSchema.nullable(),
  /** As in `AuthorizeDecisionSchema` (ADR 0009 D6): the driver group token, sent as `idTokenInfo.groupIdToken`. */
  driverGroupToken: DriverGroupTokenSchema.optional(),
});
export type TransactionEventStartedDecision = z.infer<typeof TransactionEventStartedDecisionSchema>;

/** Async TransactionEvent payload (Updated/Ended only). The idToken is never put on the queue (ADR 0007 F1). */
export const TransactionEventUpdateSchema = z.object({
  eventType: z.enum(['Updated', 'Ended']),
  ...transactionEventFields,
});
export type TransactionEventUpdate = z.infer<typeof TransactionEventUpdateSchema>;

/** OCPP 2.0.1 StatusNotification: connector on an EVSE, timestamp required. */
export const EvseStatusNotificationEventSchema = z.object({
  timestamp: z.string().datetime({ offset: true }),
  connectorStatus: EvseConnectorStatusSchema,
  evseId: z.number().int().min(0),
  connectorId: z.number().int().min(0),
});
export type EvseStatusNotificationEvent = z.infer<typeof EvseStatusNotificationEventSchema>;

/** OCPP 2.0.1 standalone MeterValues (outside a transaction). Canonical values, multiplier applied. */
export const EvseMeterValuesEventSchema = z.object({
  evseId: z.number().int().min(0),
  meterValue: z.array(MeterValueSchema).min(1).max(100),
});
export type EvseMeterValuesEvent = z.infer<typeof EvseMeterValuesEventSchema>;

// ---------- Outbound commands (ADR 0008) ----------
export const CommandTypeSchema = z.enum(['RemoteStart', 'RemoteStop', 'ReserveNow', 'CancelReservation']);
export type CommandType = z.infer<typeof CommandTypeSchema>;
/** Commands that carry a reservation (Phase 5, ADR 0009). They end on the charger's answer, not on a later observation. */
export const RESERVATION_COMMAND_TYPES = ['ReserveNow', 'CancelReservation'] as const satisfies readonly CommandType[];
export function isReservationCommandType(t: CommandType): t is (typeof RESERVATION_COMMAND_TYPES)[number] {
  return (RESERVATION_COMMAND_TYPES as readonly string[]).includes(t);
}
/**
 * What the charger last said about a reservation operation, as a fixed word: the five `ReserveNow` statuses, the call-level
 * failures, and `Accepted` for a cancellation. Never text from the charger (ADR 0009 D12).
 */
export const ReservationChargerStatusSchema = z.enum([
  'Accepted', 'Faulted', 'Occupied', 'Rejected', 'Unavailable', 'CallError', 'Timeout', 'ConnectionLost', 'InvalidResponse',
  // Not an answer of the charger: the reconnect probe found reservations unsupported or disabled, so nothing was sent (D10).
  'NotSupported',
]);
export type ReservationChargerStatus = z.infer<typeof ReservationChargerStatusSchema>;
export const CommandStateSchema = z.enum([
  'Queued', 'Dispatched', 'Acknowledged', 'Indeterminate', 'Completed', 'Rejected', 'Failed', 'Expired',
]);
export type CommandState = z.infer<typeof CommandStateSchema>;
/** How one CALL ended, as observed by the gateway. */
export const CommandOutcomeKindSchema = z.enum(['Accepted', 'Rejected', 'CallError', 'Timeout', 'ConnectionLost', 'InvalidResponse']);
export type CommandOutcomeKind = z.infer<typeof CommandOutcomeKindSchema>;
export const CommandAttemptOutcomeSchema = CommandOutcomeKindSchema.or(z.literal('Unknown'));
export type CommandAttemptOutcome = z.infer<typeof CommandAttemptOutcomeSchema>;

export const COMMAND_TTL_MIN_SECONDS = 30;
export const COMMAND_TTL_MAX_SECONDS = 900;
export const COMMAND_TTL_DEFAULT_SECONDS = 120;

/** Operator: POST /api/v1/stations/:stationId/commands/remote-start. Header `Idempotency-Key` is required. */
export const RemoteStartRequestSchema = z.object({
  connectorId: z.number().int().min(1).optional(),
  /** OCPP 2.0.1 stations only (RequestStartTransaction.evseId). Rejected for 1.6 stations, which have no EVSE concept on the wire. */
  evseId: z.number().int().min(1).optional(),
  /** Raw tag. Checked against an active enrolled tag, kept only until the command is terminal (ADR 0008 D5a). */
  idTag: IdTagSchema,
  ttlSeconds: z.number().int().min(COMMAND_TTL_MIN_SECONDS).max(COMMAND_TTL_MAX_SECONDS).optional(),
  // Strict: a field the API does not know is a 400, never silently stripped (an unknown evseId was once dropped this way).
}).strict();
export type RemoteStartRequest = z.infer<typeof RemoteStartRequestSchema>;
/** Operator: POST /api/v1/sessions/:id/remote-stop. Header `Idempotency-Key` is required. */
export const RemoteStopRequestSchema = z.object({
  ttlSeconds: z.number().int().min(COMMAND_TTL_MIN_SECONDS).max(COMMAND_TTL_MAX_SECONDS).optional(),
}).strict();
export type RemoteStopRequest = z.infer<typeof RemoteStopRequestSchema>;

export const CommandAttemptViewSchema = z.object({
  id: z.string().uuid(),
  connectionId: z.string().uuid(),
  connectionEpoch: z.number().int(),
  gatewayInstanceId: z.string(),
  ocppMessageId: z.string(),
  claimedAt: z.string(),
  sentAt: z.string().nullable(),
  outcome: CommandAttemptOutcomeSchema.nullable(),
  respondedAt: z.string().nullable(),
});
export type CommandAttemptView = z.infer<typeof CommandAttemptViewSchema>;
/** Operator view. Never contains the raw idTag. */
export const CommandViewSchema = z.object({
  id: z.string().uuid(),
  stationId: StationIdSchema,
  commandType: CommandTypeSchema,
  state: CommandStateSchema,
  connectorId: z.number().int().nullable(),
  evseId: z.number().int().nullable(),
  /** Target session of a RemoteStop, or the session that satisfied a RemoteStart. */
  sessionId: z.string().uuid().nullable(),
  matchedSessionId: z.string().uuid().nullable(),
  idTagHint: z.string().nullable(),
  expiresAt: z.string(),
  dispatchedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  attempts: z.array(CommandAttemptViewSchema),
});
export type CommandView = z.infer<typeof CommandViewSchema>;
export const CommandListViewSchema = z.object({ items: z.array(CommandViewSchema) });
export type CommandListView = z.infer<typeof CommandListViewSchema>;

/** Gateway -> Control: POST /internal/commands/:id/claim (ADR 0008 D2, section 3.3). */
export const ClaimCommandRequestSchema = z.object({
  stationId: StationIdSchema,
  connectionId: z.string().uuid(),
  connectionEpoch: z.number().int().min(1),
  gatewayInstanceId: z.string().min(1).max(100),
  /** OCPP unique id the gateway will put on the CALL. */
  ocppMessageId: z.string().min(1).max(36),
});
export type ClaimCommandRequest = z.infer<typeof ClaimCommandRequestSchema>;
/**
 * What a gateway needs to send `ReserveNow` or `CancelReservation` (ADR 0009 D8). Returned only by the fenced claim: it is
 * never in the outbox, the queue, Redis or the outcome. The group token is pseudonymous; never log it.
 */
export const ClaimedReservationSchema = z.object({
  /** The integer the station knows the reservation by. */
  wireReservationId: z.number().int().min(1),
  driverGroupToken: z.string().regex(/^[0-9A-F]{20}$/),
  expiresAt: z.string().datetime(),
});
export type ClaimedReservation = z.infer<typeof ClaimedReservationSchema>;
/** Canonical command handed to the owning gateway. Carries the raw idTag; never log it. */
export const ClaimedCommandSchema = z.object({
  commandId: z.string().uuid(),
  attemptId: z.string().uuid(),
  stationId: StationIdSchema,
  commandType: CommandTypeSchema,
  connectorId: z.number().int().min(1).nullable(),
  evseId: z.number().int().min(0).nullable(),
  /** RemoteStop target: 1.6 integer transaction id as a string, or the 2.0.1 station transaction id. */
  transactionId: z.string().nullable(),
  /** RemoteStart only. */
  idTag: IdTagSchema.nullable(),
  /** 2.0.1 RequestStartTransaction `remoteStartId`. */
  remoteStartId: z.number().int().nullable(),
  /** ReserveNow and CancelReservation only. A gateway from before Phase 5 never sees it (Control answers old claims the same way). */
  reservation: ClaimedReservationSchema.nullable().default(null),
});
export type ClaimedCommand = z.infer<typeof ClaimedCommandSchema>;
/**
 * Gateway -> Control 409 codes: `fenced` (stale epoch or connection), `not_claimable` (not Queued, expired, or a reservation
 * that can no longer be sent), `capability_pending` (a `ReserveNow` waits for a capability probe on this connection, D10).
 */
export const ClaimRejectionCodeSchema = z.enum(['fenced', 'not_claimable', 'capability_pending']);
export type ClaimRejectionCode = z.infer<typeof ClaimRejectionCodeSchema>;

/** Coordinator/Gateway: GET /internal/commands/:id and GET /internal/stations/:id/commands?state=Queued. No raw idTag. */
export const InternalCommandViewSchema = z.object({
  id: z.string().uuid(),
  stationId: StationIdSchema,
  commandType: CommandTypeSchema,
  state: CommandStateSchema,
  expiresAt: z.string(),
  createdAt: z.string(),
});
export type InternalCommandView = z.infer<typeof InternalCommandViewSchema>;
export const InternalCommandListSchema = z.object({ items: z.array(InternalCommandViewSchema) });
export type InternalCommandList = z.infer<typeof InternalCommandListSchema>;

/** Coordinator -> Control: POST /internal/commands/sweep. Counts of rows moved by this call. */
export const SweepResultSchema = z.object({
  expired: z.number().int(),
  indeterminate: z.number().int(),
  failed: z.number().int(),
  /** Reservations moved to Expired or whose charger status was closed by this call (Phase 5). Absent from an older Control. */
  reservationsExpired: z.number().int().optional(),
});
export type SweepResult = z.infer<typeof SweepResultSchema>;

/** Payload of the `CommandOutcome` envelope. The envelope idempotency key is `commandId:attemptId`. */
export const CommandOutcomeEventSchema = z.object({
  commandId: z.string().uuid(),
  attemptId: z.string().uuid(),
  outcome: CommandOutcomeKindSchema,
  /**
   * CALLERROR code or validation message. Never contains an idTag. For a refused `ReserveNow` it is the station's status
   * word (Faulted, Occupied, Rejected or Unavailable), taken from a fixed list.
   */
  detail: z.string().max(500).optional(),
  /** Gateway clock when the outcome was observed. */
  observedAt: z.string().datetime(),
});
export type CommandOutcomeEvent = z.infer<typeof CommandOutcomeEventSchema>;
export function commandOutcomeIdempotencyKey(commandId: string, attemptId: string): string {
  return `${commandId}:${attemptId}`;
}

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
  z.object({ ...envelopeBase, eventType: z.literal('TransactionEvent'), payload: TransactionEventUpdateSchema }),
  z.object({ ...envelopeBase, eventType: z.literal('EvseStatusNotification'), payload: EvseStatusNotificationEventSchema }),
  z.object({ ...envelopeBase, eventType: z.literal('EvseMeterValues'), payload: EvseMeterValuesEventSchema }),
  /** Outbound command outcome (ADR 0008). `idempotencyKey` is `commandOutcomeIdempotencyKey`, not `inboundIdempotencyKey`. */
  z.object({ ...envelopeBase, eventType: z.literal('CommandOutcome'), payload: CommandOutcomeEventSchema }),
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

/**
 * Control's answer to POST /internal/ocpp/events.
 * `buffered`: a 2.0.1 TransactionEvent is stored but waits for Started or for a missing seqNo (ADR 0007 R2).
 */
export const InboundEventOutcomeSchema = z.enum(['applied', 'duplicate', 'stale', 'no_transaction', 'buffered']);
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

/**
 * One shape for OCPP 1.6 and 2.0.1 sessions (ADR 0007 R1, T10).
 * - `Active`: no end seen yet.
 * - `Incomplete` (2.0.1 only): an `Ended` event is stored but an earlier seqNo is missing; see `missingSeqNos`.
 * - `Complete`: the end is applied. Late meter values may still be added.
 */
export const CompletenessSchema = z.enum(['Active', 'Incomplete', 'Complete']);
export type Completeness = z.infer<typeof CompletenessSchema>;

export const SessionViewSchema = z.object({
  id: z.string().uuid(),
  ocppVersion: OcppVersionSchema,
  /** 1.6: the CSMS-generated integer as a string. 2.0.1: the station-generated id. */
  transactionId: z.string(),
  stationId: StationIdSchema,
  /** 2.0.1 EVSE id; null for 1.6. */
  evseId: z.number().int().nullable(),
  /** 1.6 connector id, or the 2.0.1 connector on the EVSE (null when the station did not send one). */
  connectorId: z.number().int().nullable(),
  /** Masked tag; the raw tag is never returned. Null for a 2.0.1 transaction started without an idToken. */
  idTagHint: z.string().nullable(),
  authorizationStatus: AuthorizationStatusSchema.nullable(),
  state: z.enum(['Active', 'Completed']),
  completeness: CompletenessSchema,
  startedAt: z.string(),
  stoppedAt: z.string().nullable(),
  /** Null when a 2.0.1 Started carried no energy register reading. */
  meterStartWh: z.number().int().nullable(),
  meterStopWh: z.number().int().nullable(),
  /** Completed: meterStop - meterStart. Active: latest energy register reading - meterStart, or null. */
  energyWh: z.number().int().nullable(),
  stopReason: z.string().nullable(),
  /** The reservation this session consumed (ADR 0009 D13), or null. */
  reservationId: z.string().uuid().nullable(),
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

export const SessionDetailViewSchema = SessionViewSchema.extend({
  meterReadings: z.array(MeterReadingViewSchema),
  /** 2.0.1: seqNos missing before the stored `Ended` (first 100). Always empty for 1.6. */
  missingSeqNos: z.array(z.number().int()),
});
export type SessionDetailView = z.infer<typeof SessionDetailViewSchema>;

export const SessionListViewSchema = z.object({
  items: z.array(SessionViewSchema),
  /** Opaque cursor for the next page (`before=`), or null on the last page. */
  nextBefore: z.string().nullable(),
});
export type SessionListView = z.infer<typeof SessionListViewSchema>;

export const ConnectorViewSchema = z.object({
  ocppVersion: OcppVersionSchema,
  /** 2.0.1 EVSE id; null for 1.6. */
  evseId: z.number().int().nullable(),
  connectorId: z.number().int(),
  status: AnyConnectorStatusSchema.nullable(),
  errorCode: z.string().nullable(),
  info: z.string().nullable(),
  vendorErrorCode: z.string().nullable(),
  statusAt: z.string().nullable(),
});
export type ConnectorView = z.infer<typeof ConnectorViewSchema>;

// ---------- Reservation capability and capacity (ADR 0009 D3, D9, D10) ----------

/** Whether a station can hold a station-level reservation. `Unknown` is not `Unsupported`: it blocks dispatch but is not a verdict. */
export const ReservationSupportSchema = z.enum(['Supported', 'Unsupported', 'Unknown']);
export type ReservationSupport = z.infer<typeof ReservationSupportSchema>;

/** Why a probe produced no observation. Fixed vocabulary: never text from the charger. */
export const ProbeFailureSchema = z.enum(['timeout', 'call_error', 'connection_lost', 'invalid_response', 'not_sent']);
export type ProbeFailure = z.infer<typeof ProbeFailureSchema>;

/**
 * What the probe read, reduced to fixed words (for example `available: 'true'`). Kept as evidence next to the verdict.
 * Bounded so a charger cannot make Control store arbitrary data.
 */
export const CapabilityEvidenceSchema = z
  .record(z.string().min(1).max(40), z.string().min(1).max(40))
  .refine((e) => Object.keys(e).length <= 10, 'at most 10 evidence entries');
export type CapabilityEvidence = z.infer<typeof CapabilityEvidenceSchema>;

export const ReservationObservationSchema = z.object({
  support: ReservationSupportSchema,
  /** OCPP 2.0.1 `ReservationCtrlr.Enabled`. Null where the protocol has no such flag (1.6) or it could not be read. */
  enabled: z.boolean().nullable(),
  evidence: CapabilityEvidenceSchema,
});
export type ReservationObservation = z.infer<typeof ReservationObservationSchema>;

/** Gateway -> Control: POST /internal/stations/:id/reservation-capability. One report per probe, observed or failed. */
export const ReservationCapabilityReportSchema = z.object({
  /** The connection the probe ran on. It only changes the station's current capability while it is the current connection. */
  connectionId: z.string().uuid(),
  ocppVersion: OcppVersionSchema,
  /** The message id of the probe CALL. With the connection it makes the report idempotent. */
  ocppMessageId: z.string().min(1).max(36),
  /** Gateway clock when the CALL was sent. Orders probes of one station. */
  probedAt: z.string().datetime(),
  result: z.discriminatedUnion('outcome', [
    z.object({ outcome: z.literal('Observed'), observation: ReservationObservationSchema }),
    z.object({ outcome: z.literal('Failed'), failure: ProbeFailureSchema }),
  ]),
});
export type ReservationCapabilityReport = z.infer<typeof ReservationCapabilityReportSchema>;

export const ReservationCapabilityResultSchema = z.object({
  recorded: z.literal(true),
  /** False when the report was kept as evidence only (stale connection, older probe, or a resend). */
  applied: z.boolean(),
});
export type ReservationCapabilityResult = z.infer<typeof ReservationCapabilityResultSchema>;

/** Operator view of the station's current reservation capability. */
export const ReservationCapabilityViewSchema = z.object({
  support: ReservationSupportSchema,
  enabled: z.boolean().nullable(),
  ocppVersion: OcppVersionSchema.nullable(),
  /** When the last successful observation was made. A later failed probe does not erase it. Null before the first one. */
  observedAt: z.string().nullable(),
  evidence: CapabilityEvidenceSchema,
  lastProbeAt: z.string().nullable(),
  lastProbeOutcome: z.enum(['Observed', 'Failed']).nullable(),
  lastProbeFailure: ProbeFailureSchema.nullable(),
});
export type ReservationCapabilityView = z.infer<typeof ReservationCapabilityViewSchema>;

/**
 * Operator view of reservation slots at a station. `basis` says how far to trust it: `last_known` when the station is not
 * currently online, so the numbers come from the last status the station reported.
 */
export const ReservationCapacityViewSchema = z.object({
  /** Slots seen at all: 1.6 connectors above zero, or 2.0.1 EVSEs above zero. Zero means unknown inventory. */
  discovered: z.number().int().min(0),
  /** Discovered slots not explicitly Unavailable or Faulted. */
  usable: z.number().int().min(0),
  /** Usable slots with an active session. */
  occupied: z.number().int().min(0),
  /** Conflict-active reservations at the station. */
  reserved: z.number().int().min(0),
  remaining: z.number().int().min(0),
  overbooked: z.boolean(),
  /** Latest status time among the slots counted. Null when nothing was observed. */
  observedAt: z.string().nullable(),
  basis: z.enum(['live', 'last_known']),
});
export type ReservationCapacityView = z.infer<typeof ReservationCapacityViewSchema>;

export const StationReservationStatusViewSchema = z.object({
  stationId: StationIdSchema,
  capability: ReservationCapabilityViewSchema,
  capacity: ReservationCapacityViewSchema,
});
export type StationReservationStatusView = z.infer<typeof StationReservationStatusViewSchema>;

// ---------- Reservations (ADR 0009) ----------

export const ReservationLifecycleSchema = z.enum(['Active', 'Consumed', 'Cancelled', 'Expired']);
export type ReservationLifecycleView = z.infer<typeof ReservationLifecycleSchema>;
export const ReservationEnforcementSchema = z.enum(['Pending', 'Confirmed', 'Rejected', 'Unknown', 'CancelPending', 'Cancelled']);
export type ReservationEnforcementView = z.infer<typeof ReservationEnforcementSchema>;
/** `live`: the station was online when the reservation was admitted. `last_known`: the facts are what it last reported. */
export const AvailabilityBasisSchema = z.enum(['live', 'last_known']);
export type AvailabilityBasis = z.infer<typeof AvailabilityBasisSchema>;

/**
 * Operator: POST /api/v1/stations/:stationId/reservations. Header `Idempotency-Key` is required.
 * The operator names the driver. When this becomes a Driver API the driver id comes from the authenticated subject and a
 * caller can no longer choose it (ADR 0009 D1).
 */
export const CreateReservationRequestSchema = z
  .object({
    driverId: z.string().uuid(),
    /** Absolute expiry, within the configured bounds. */
    expiresAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type CreateReservationRequest = z.infer<typeof CreateReservationRequestSchema>;

/**
 * Operator view. Never contains the driver group token or any RFID. `enforcement` says what the charger is known to do:
 * only `Confirmed` means the charger accepted the reservation. A reservation admitted on `last_known` facts, or one that
 * is still `Pending`, does not guarantee a free charger.
 */
export const ReservationViewSchema = z.object({
  id: z.string().uuid(),
  stationId: StationIdSchema,
  driverId: z.string().uuid(),
  /** The integer the charger knows the reservation by. */
  wireReservationId: z.number().int().min(1),
  lifecycle: ReservationLifecycleSchema,
  enforcement: ReservationEnforcementSchema,
  expiresAt: z.string(),
  availabilityBasis: AvailabilityBasisSchema,
  /** When the capacity and capability facts used at admission were observed. Null when none was. */
  availabilityObservedAt: z.string().nullable(),
  lastChargerStatus: ReservationChargerStatusSchema.nullable(),
  consumedSessionId: z.string().uuid().nullable(),
  rowVersion: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ReservationView = z.infer<typeof ReservationViewSchema>;
export const ReservationListViewSchema = z.object({ items: z.array(ReservationViewSchema) });
export type ReservationListView = z.infer<typeof ReservationListViewSchema>;

export const ErrorBodySchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

// ---------- Operations summary (ADR 0010 D5) ----------

/** Control -> Coordinator: GET /internal/operations/summary. The counts behind the P0 gauges. */
export const OperationsSummarySchema = z.object({
  generatedAt: z.string().datetime(),
  stations: z.object({ total: z.number().int(), online: z.number().int(), offline: z.number().int(), neverConnected: z.number().int() }),
  sessions: z.object({ active: z.number().int(), incomplete: z.number().int() }),
  reservations: z.object({ pendingUnsynced: z.number().int() }),
  outbox: z.object({ unpublished: z.number().int(), oldestAgeSeconds: z.number().nonnegative().nullable() }),
  incidentsOpen: z.array(z.object({ type: z.string(), severity: z.string(), count: z.number().int() })),
});
export type OperationsSummaryView = z.infer<typeof OperationsSummarySchema>;

// ---------- Operational incidents (ADR 0010 D8) ----------

/** Kept equal to `INCIDENT_TYPES` in `@csms/domain-incidents` (checked by a test in apps/charging-control). */
export const IncidentTypeSchema = z.enum([
  'StationOffline',
  'StationFaulted',
  'SessionStale',
  'SessionIncomplete',
  'CommandIndeterminate',
  'ReservationUnknown',
  'InboxConflict',
]);
export type IncidentTypeName = z.infer<typeof IncidentTypeSchema>;
export const IncidentSeveritySchema = z.enum(['warning', 'critical']);
export const IncidentStateSchema = z.enum(['Open', 'Acknowledged', 'Resolved']);

export const IncidentViewSchema = z.object({
  id: z.string().uuid(),
  type: IncidentTypeSchema,
  severity: IncidentSeveritySchema,
  subject: z.string(),
  stationId: z.string().nullable(),
  state: IncidentStateSchema,
  summary: z.string(),
  /** Ids, counters and timestamps. Never a raw RFID tag or group token. */
  details: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  detectedAt: z.string(),
  lastSeenAt: z.string(),
  acknowledgedAt: z.string().nullable(),
  acknowledgedBy: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  /** `system` when a detector resolved it because the condition stopped holding. */
  resolvedBy: z.string().nullable(),
  resolution: z.string().nullable(),
});
export type IncidentView = z.infer<typeof IncidentViewSchema>;

export const IncidentListView = z.object({ items: z.array(IncidentViewSchema), nextBefore: z.string().nullable() });
export type IncidentListViewType = z.infer<typeof IncidentListView>;

/** Who did it. The operator API has one shared token, so this names a person for the audit trail but does not prove it. */
const ActorSchema = z.string().regex(/^[A-Za-z0-9._@-]{1,64}$/, 'actor: 1 to 64 characters of letters, digits and . _ @ -');
export const AcknowledgeIncidentRequestSchema = z.object({ actor: ActorSchema.optional() }).strict();
export const ResolveIncidentRequestSchema = z.object({ actor: ActorSchema.optional(), reason: z.string().trim().min(1).max(500) }).strict();
export type AcknowledgeIncidentRequest = z.infer<typeof AcknowledgeIncidentRequestSchema>;
export type ResolveIncidentRequest = z.infer<typeof ResolveIncidentRequestSchema>;

/** Control's answer to POST /internal/operations/reconcile. */
export const ReconcileResultSchema = z.record(IncidentTypeSchema, z.object({ detected: z.number().int(), opened: z.number().int(), resolved: z.number().int() }));
export type ReconcileResultView = z.infer<typeof ReconcileResultSchema>;
