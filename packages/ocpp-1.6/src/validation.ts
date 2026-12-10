import Ajv04Module from 'ajv-draft-04';
import type { ErrorObject, Options, ValidateFunction } from 'ajv';
import authorizeRequest from './schemas/Authorize.json' with { type: 'json' };
import authorizeResponse from './schemas/AuthorizeResponse.json' with { type: 'json' };
import startRequest from './schemas/StartTransaction.json' with { type: 'json' };
import startResponse from './schemas/StartTransactionResponse.json' with { type: 'json' };
import statusRequest from './schemas/StatusNotification.json' with { type: 'json' };
import statusResponse from './schemas/StatusNotificationResponse.json' with { type: 'json' };
import meterRequest from './schemas/MeterValues.json' with { type: 'json' };
import meterResponse from './schemas/MeterValuesResponse.json' with { type: 'json' };
import stopRequest from './schemas/StopTransaction.json' with { type: 'json' };
import stopResponse from './schemas/StopTransactionResponse.json' with { type: 'json' };
import bootRequest from './schemas/BootNotification.json' with { type: 'json' };
import bootResponse from './schemas/BootNotificationResponse.json' with { type: 'json' };
import heartbeatRequest from './schemas/Heartbeat.json' with { type: 'json' };
import heartbeatResponse from './schemas/HeartbeatResponse.json' with { type: 'json' };
import remoteStartRequest from './schemas/RemoteStartTransaction.json' with { type: 'json' };
import remoteStartResponse from './schemas/RemoteStartTransactionResponse.json' with { type: 'json' };
import remoteStopRequest from './schemas/RemoteStopTransaction.json' with { type: 'json' };
import remoteStopResponse from './schemas/RemoteStopTransactionResponse.json' with { type: 'json' };
import reserveNowRequest from './schemas/ReserveNow.json' with { type: 'json' };
import reserveNowResponse from './schemas/ReserveNowResponse.json' with { type: 'json' };
import cancelReservationRequest from './schemas/CancelReservation.json' with { type: 'json' };
import cancelReservationResponse from './schemas/CancelReservationResponse.json' with { type: 'json' };
import getConfigurationRequest from './schemas/GetConfiguration.json' with { type: 'json' };
import getConfigurationResponse from './schemas/GetConfigurationResponse.json' with { type: 'json' };
import { ErrorCode, OcppCallError } from './errors.js';

/** Actions this slice supports, with their official OCA JSON schemas (see schemas/SOURCES.md). */
export const SUPPORTED_ACTIONS = [
  'Authorize',
  'BootNotification',
  'Heartbeat',
  'MeterValues',
  'StartTransaction',
  'StatusNotification',
  'StopTransaction',
] as const;
export type SupportedAction = (typeof SUPPORTED_ACTIONS)[number];

/** Charge-point-initiated 1.6 actions that exist in the spec but are not yet implemented. */
const KNOWN_UNSUPPORTED = new Set([
  'DataTransfer',
  'DiagnosticsStatusNotification',
  'FirmwareStatusNotification',
]);

// OCA schemas are draft-04; `strict:false` because the official files contain
// annotations (e.g. additionalProperties on a string) that strict mode rejects.
// CJS/ESM interop: under NodeNext the class sits on `.default` in types, on the module itself at runtime.
const Ajv04 = ((Ajv04Module as unknown as { default?: unknown }).default ?? Ajv04Module) as unknown as new (o: Options) => { compile: (s: object) => ValidateFunction; addFormat: (n: string, f: unknown) => unknown };
const ajv = new Ajv04({ allErrors: true, strict: false });
// RFC 3339 date-time (the only format used by the supported schemas).
const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
ajv.addFormat('date-time', {
  type: 'string',
  validate: (v: string) => RFC3339.test(v) && !Number.isNaN(Date.parse(v)),
});

const requestValidators: Record<SupportedAction, ValidateFunction> = {
  Authorize: ajv.compile(authorizeRequest),
  StartTransaction: ajv.compile(startRequest),
  StatusNotification: ajv.compile(statusRequest),
  MeterValues: ajv.compile(meterRequest),
  StopTransaction: ajv.compile(stopRequest),
  BootNotification: ajv.compile(bootRequest),
  Heartbeat: ajv.compile(heartbeatRequest),
};
const responseValidators: Record<SupportedAction, ValidateFunction> = {
  Authorize: ajv.compile(authorizeResponse),
  StartTransaction: ajv.compile(startResponse),
  StatusNotification: ajv.compile(statusResponse),
  MeterValues: ajv.compile(meterResponse),
  StopTransaction: ajv.compile(stopResponse),
  BootNotification: ajv.compile(bootResponse),
  Heartbeat: ajv.compile(heartbeatResponse),
};

export function isSupportedAction(action: string): action is SupportedAction {
  return (SUPPORTED_ACTIONS as readonly string[]).includes(action);
}

/** Throws OcppCallError(NotSupported | NotImplemented) for actions we do not handle. */
export function assertSupportedAction(action: string): asserts action is SupportedAction {
  if (isSupportedAction(action)) return;
  if (KNOWN_UNSUPPORTED.has(action)) {
    throw new OcppCallError(ErrorCode.NotSupported, `Action ${action} is not supported yet`);
  }
  throw new OcppCallError(ErrorCode.NotImplemented, `Unknown action ${action}`);
}

function keywordToCode(e: ErrorObject): ErrorCode {
  switch (e.keyword) {
    case 'required':
      return ErrorCode.OccurenceConstraintViolation;
    case 'type':
      return ErrorCode.TypeConstraintViolation;
    default:
      // maxLength, enum, format, additionalProperties, ...
      return ErrorCode.PropertyConstraintViolation;
  }
}

function describe(e: ErrorObject): string {
  const path = e.instancePath || '(root)';
  const extra = e.keyword === 'required' ? ` (${String(e.params['missingProperty'])})` : '';
  return `${path} ${e.message ?? 'is invalid'}${extra}`;
}

/** Validate an inbound CALL payload; throws a version-correct OcppCallError. */
export function validateRequestPayload(action: SupportedAction, payload: unknown): void {
  const validate = requestValidators[action];
  if (validate(payload)) return;
  const errors = validate.errors ?? [];
  // Precedence: a missing property is reported ahead of value-level violations.
  const first = errors.find((e) => e.keyword === 'required') ?? errors[0];
  throw new OcppCallError(
    first ? keywordToCode(first) : ErrorCode.FormationViolation,
    first ? describe(first) : 'Payload does not conform to schema',
    { errors: errors.map(describe) },
  );
}

/** Self-check of our own CALLRESULT payload; a failure is a server bug (InternalError). */
export function assertValidResponsePayload(action: SupportedAction, payload: unknown): void {
  const validate = responseValidators[action];
  if (validate(payload)) return;
  throw new OcppCallError(
    ErrorCode.InternalError,
    'Server produced an invalid response payload',
    { errors: (validate.errors ?? []).map(describe) },
  );
}

// ---------- Outbound (CSMS -> station) ----------

/** Our own outbound payload does not conform to the OCA schema. A bug on our side; it must never reach the wire. */
export class OutboundPayloadError extends Error {
  constructor(
    message: string,
    readonly errors: string[] = [],
  ) {
    super(message);
    this.name = 'OutboundPayloadError';
  }
}

/**
 * `status` is what the command machine needs. `detail` is set for a refused ReserveNow: the station's own status word
 * (Faulted, Occupied, Rejected or Unavailable), one of a fixed list that the schema enforces.
 */
export type OutboundResponse = { ok: true; status: 'Accepted' | 'Rejected'; detail?: string } | { ok: false; reason: string };
type OutboundKind = 'START' | 'STOP' | 'RESERVE' | 'CANCEL';

const outboundRequestValidators = {
  START: ajv.compile(remoteStartRequest),
  STOP: ajv.compile(remoteStopRequest),
  RESERVE: ajv.compile(reserveNowRequest),
  CANCEL: ajv.compile(cancelReservationRequest),
};
const outboundResponseValidators = {
  START: ajv.compile(remoteStartResponse),
  STOP: ajv.compile(remoteStopResponse),
  RESERVE: ajv.compile(reserveNowResponse),
  CANCEL: ajv.compile(cancelReservationResponse),
};

// Error text carries only schema paths and keyword messages, never payload values (the payload may hold an idTag).
function assertOutboundRequest(kind: OutboundKind, action: string, payload: unknown): void {
  const validate = outboundRequestValidators[kind];
  if (validate(payload)) return;
  const errors = (validate.errors ?? []).map(describe);
  throw new OutboundPayloadError(`Outbound ${action} payload is invalid: ${errors.join('; ')}`, errors);
}

function parseOutboundResponse(kind: OutboundKind, payload: unknown): OutboundResponse {
  const validate = outboundResponseValidators[kind];
  if (!validate(payload)) {
    return { ok: false, reason: (validate.errors ?? []).map(describe).join('; ') || 'Response does not conform to schema' };
  }
  const status = (payload as { status: string }).status;
  if (status === 'Accepted') return { ok: true, status: 'Accepted' };
  // ReserveNow has four ways to say no; keep which one. The schema limits it to a fixed list, so it is safe to pass on.
  return kind === 'RESERVE' ? { ok: true, status: 'Rejected', detail: status } : { ok: true, status: 'Rejected' };
}

/** Throws OutboundPayloadError if our RemoteStartTransaction payload violates the schema. */
export function validateRemoteStartRequest(payload: unknown): void {
  assertOutboundRequest('START', 'RemoteStartTransaction', payload);
}
/** Throws OutboundPayloadError if our RemoteStopTransaction payload violates the schema. */
export function validateRemoteStopRequest(payload: unknown): void {
  assertOutboundRequest('STOP', 'RemoteStopTransaction', payload);
}
/** Station's RemoteStartTransaction response: `ok:false` when it is not schema-valid (the CALL then counts as an invalid response). */
export function parseRemoteStartResponse(payload: unknown): OutboundResponse {
  return parseOutboundResponse('START', payload);
}
/** Throws OutboundPayloadError if our ReserveNow payload violates the schema. */
export function validateReserveNowRequest(payload: unknown): void {
  assertOutboundRequest('RESERVE', 'ReserveNow', payload);
}
/** Throws OutboundPayloadError if our CancelReservation payload violates the schema. */
export function validateCancelReservationRequest(payload: unknown): void {
  assertOutboundRequest('CANCEL', 'CancelReservation', payload);
}
/** Station's ReserveNow response: Accepted, or Rejected with the station's status word in `detail`. `ok:false` when invalid. */
export function parseReserveNowResponse(payload: unknown): OutboundResponse {
  return parseOutboundResponse('RESERVE', payload);
}
/** Station's CancelReservation response: Accepted or Rejected. `ok:false` when it is not schema-valid. */
export function parseCancelReservationResponse(payload: unknown): OutboundResponse {
  return parseOutboundResponse('CANCEL', payload);
}
/** Station's RemoteStopTransaction response: `ok:false` when it is not schema-valid. */
export function parseRemoteStopResponse(payload: unknown): OutboundResponse {
  return parseOutboundResponse('STOP', payload);
}

// ---------- GetConfiguration (reservation capability probe, ADR 0009 D9) ----------
const getConfigurationRequestValidator = ajv.compile(getConfigurationRequest);
const getConfigurationResponseValidator = ajv.compile(getConfigurationResponse);
export interface GetConfigurationResponse16 {
  configurationKey?: Array<{ key: string; readonly: boolean; value?: string }>;
  unknownKey?: string[];
}
/** Throws OutboundPayloadError if our GetConfiguration payload violates the schema. */
export function validateGetConfigurationRequest(payload: unknown): void {
  if (getConfigurationRequestValidator(payload)) return;
  const errors = (getConfigurationRequestValidator.errors ?? []).map(describe);
  throw new OutboundPayloadError(`Outbound GetConfiguration payload is invalid: ${errors.join('; ')}`, errors);
}
/** Station's GetConfiguration response: `ok:false` (an invalid response) when it is not schema-valid. */
export function parseGetConfigurationResponse(payload: unknown): { ok: true; response: GetConfigurationResponse16 } | { ok: false; reason: string } {
  if (!getConfigurationResponseValidator(payload)) {
    return { ok: false, reason: (getConfigurationResponseValidator.errors ?? []).map(describe).join('; ') || 'Response does not conform to schema' };
  }
  return { ok: true, response: payload as GetConfigurationResponse16 };
}
