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

/** OCPP 1.6 IdToken: at most 20 characters, case-insensitive. */
export const IdTagSchema = z.string().min(1).max(20);

/**
 * Phase 2 returns only these two statuses.
 * FOLLOW-UP(ADR-0006 F1): add Blocked (and Expired) when they are introduced.
 */
export const AuthorizationStatusSchema = z.enum(['Accepted', 'Invalid']);
export type AuthorizationStatus = z.infer<typeof AuthorizationStatusSchema>;

export const AuthorizeRequestSchema = z.object({
  stationId: StationIdSchema,
  connectionId: z.string().uuid(),
  ocppMessageId: z.string().min(1).max(36),
  /** Raw tag. Control hashes it immediately; it is never stored, logged or returned. */
  idTag: IdTagSchema,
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

export const ErrorBodySchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});
