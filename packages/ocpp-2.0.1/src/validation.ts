import AjvModule from 'ajv';
import type { ErrorObject, Options, ValidateFunction } from 'ajv';
import draft06 from 'ajv/dist/refs/json-schema-draft-06.json' with { type: 'json' };
import authorizeRequest from './schemas/AuthorizeRequest.json' with { type: 'json' };
import authorizeResponse from './schemas/AuthorizeResponse.json' with { type: 'json' };
import bootRequest from './schemas/BootNotificationRequest.json' with { type: 'json' };
import bootResponse from './schemas/BootNotificationResponse.json' with { type: 'json' };
import heartbeatRequest from './schemas/HeartbeatRequest.json' with { type: 'json' };
import heartbeatResponse from './schemas/HeartbeatResponse.json' with { type: 'json' };
import meterRequest from './schemas/MeterValuesRequest.json' with { type: 'json' };
import meterResponse from './schemas/MeterValuesResponse.json' with { type: 'json' };
import statusRequest from './schemas/StatusNotificationRequest.json' with { type: 'json' };
import statusResponse from './schemas/StatusNotificationResponse.json' with { type: 'json' };
import txRequest from './schemas/TransactionEventRequest.json' with { type: 'json' };
import txResponse from './schemas/TransactionEventResponse.json' with { type: 'json' };
import startRequestOut from './schemas/RequestStartTransactionRequest.json' with { type: 'json' };
import startResponseOut from './schemas/RequestStartTransactionResponse.json' with { type: 'json' };
import stopRequestOut from './schemas/RequestStopTransactionRequest.json' with { type: 'json' };
import stopResponseOut from './schemas/RequestStopTransactionResponse.json' with { type: 'json' };
import reserveNowRequest from './schemas/ReserveNowRequest.json' with { type: 'json' };
import reserveNowResponse from './schemas/ReserveNowResponse.json' with { type: 'json' };
import cancelReservationRequest from './schemas/CancelReservationRequest.json' with { type: 'json' };
import cancelReservationResponse from './schemas/CancelReservationResponse.json' with { type: 'json' };
import getVariablesRequest from './schemas/GetVariablesRequest.json' with { type: 'json' };
import getVariablesResponse from './schemas/GetVariablesResponse.json' with { type: 'json' };
import { ErrorCode, OcppCallError } from './errors.js';

/** Actions Phase 3 supports, with their OCA JSON schemas (see schemas/SOURCES.md). */
export const SUPPORTED_ACTIONS = [
  'Authorize',
  'BootNotification',
  'Heartbeat',
  'MeterValues',
  'StatusNotification',
  'TransactionEvent',
] as const;
export type SupportedAction = (typeof SUPPORTED_ACTIONS)[number];

/** Charging-station-initiated 2.0.1 actions that exist in the spec but are not implemented (ADR 0007 F5). */
const KNOWN_UNSUPPORTED = new Set([
  'ClearedChargingLimit',
  'DataTransfer',
  'FirmwareStatusNotification',
  'Get15118EVCertificate',
  'GetCertificateStatus',
  'LogStatusNotification',
  'NotifyChargingLimit',
  'NotifyCustomerInformation',
  'NotifyDisplayMessages',
  'NotifyEVChargingNeeds',
  'NotifyEVChargingSchedule',
  'NotifyEvent',
  'NotifyMonitoringReport',
  'NotifyReport',
  'PublishFirmwareStatusNotification',
  'ReportChargingProfiles',
  'ReservationStatusUpdate',
  'SecurityEventNotification',
  'SignCertificate',
]);

// OCA 2.0.1 schemas are draft-06. `strict:false` because they carry the non-standard `javaType` annotation.
// CJS/ESM interop: under NodeNext the class sits on `.default` in types, on the module itself at runtime.
const Ajv = ((AjvModule as unknown as { default?: unknown }).default ?? AjvModule) as unknown as new (o: Options) => {
  compile: (s: object) => ValidateFunction;
  addFormat: (n: string, f: unknown) => unknown;
  addMetaSchema: (s: object) => unknown;
};
const ajv = new Ajv({ allErrors: true, strict: false });
ajv.addMetaSchema(draft06);
// RFC 3339 date-time (the only format used by the supported schemas).
const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
ajv.addFormat('date-time', {
  type: 'string',
  validate: (v: string) => RFC3339.test(v) && !Number.isNaN(Date.parse(v)),
});

const requestValidators: Record<SupportedAction, ValidateFunction> = {
  Authorize: ajv.compile(authorizeRequest),
  BootNotification: ajv.compile(bootRequest),
  Heartbeat: ajv.compile(heartbeatRequest),
  MeterValues: ajv.compile(meterRequest),
  StatusNotification: ajv.compile(statusRequest),
  TransactionEvent: ajv.compile(txRequest),
};
const responseValidators: Record<SupportedAction, ValidateFunction> = {
  Authorize: ajv.compile(authorizeResponse),
  BootNotification: ajv.compile(bootResponse),
  Heartbeat: ajv.compile(heartbeatResponse),
  MeterValues: ajv.compile(meterResponse),
  StatusNotification: ajv.compile(statusResponse),
  TransactionEvent: ajv.compile(txResponse),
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
      return ErrorCode.OccurrenceConstraintViolation;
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
    first ? keywordToCode(first) : ErrorCode.FormatViolation,
    first ? describe(first) : 'Payload does not conform to schema',
    { errors: errors.map(describe) },
  );
}

/** Self-check of our own CALLRESULT payload; a failure is a server bug (InternalError). */
export function assertValidResponsePayload(action: SupportedAction, payload: unknown): void {
  const validate = responseValidators[action];
  if (validate(payload)) return;
  throw new OcppCallError(ErrorCode.InternalError, 'Server produced an invalid response payload', {
    errors: (validate.errors ?? []).map(describe),
  });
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
  START: ajv.compile(startRequestOut),
  STOP: ajv.compile(stopRequestOut),
  RESERVE: ajv.compile(reserveNowRequest),
  CANCEL: ajv.compile(cancelReservationRequest),
};
const outboundResponseValidators = {
  START: ajv.compile(startResponseOut),
  STOP: ajv.compile(stopResponseOut),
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

/** Throws OutboundPayloadError if our RequestStartTransaction payload violates the schema. */
export function validateRemoteStartRequest(payload: unknown): void {
  assertOutboundRequest('START', 'RequestStartTransaction', payload);
}
/** Throws OutboundPayloadError if our RequestStopTransaction payload violates the schema. */
export function validateRemoteStopRequest(payload: unknown): void {
  assertOutboundRequest('STOP', 'RequestStopTransaction', payload);
}
/** Station's RequestStartTransaction response: `ok:false` when it is not schema-valid (the CALL then counts as an invalid response). */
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
/** Station's RequestStopTransaction response: `ok:false` when it is not schema-valid. */
export function parseRemoteStopResponse(payload: unknown): OutboundResponse {
  return parseOutboundResponse('STOP', payload);
}

// ---------- GetVariables (reservation capability probe, ADR 0009 D9) ----------
const getVariablesRequestValidator = ajv.compile(getVariablesRequest);
const getVariablesResponseValidator = ajv.compile(getVariablesResponse);
export interface GetVariableResult201 {
  attributeStatus: 'Accepted' | 'Rejected' | 'UnknownComponent' | 'UnknownVariable' | 'NotSupportedAttributeType';
  attributeType?: 'Actual' | 'Target' | 'MinSet' | 'MaxSet';
  attributeValue?: string;
  component: { name: string; instance?: string; evse?: { id: number; connectorId?: number } };
  variable: { name: string; instance?: string };
}
/** Throws OutboundPayloadError if our GetVariables payload violates the schema. */
export function validateGetVariablesRequest(payload: unknown): void {
  if (getVariablesRequestValidator(payload)) return;
  const errors = (getVariablesRequestValidator.errors ?? []).map(describe);
  throw new OutboundPayloadError(`Outbound GetVariables payload is invalid: ${errors.join('; ')}`, errors);
}
/** Station's GetVariables response: `ok:false` (an invalid response) when it is not schema-valid. */
export function parseGetVariablesResponse(payload: unknown): { ok: true; results: GetVariableResult201[] } | { ok: false; reason: string } {
  if (!getVariablesResponseValidator(payload)) {
    return { ok: false, reason: (getVariablesResponseValidator.errors ?? []).map(describe).join('; ') || 'Response does not conform to schema' };
  }
  return { ok: true, results: (payload as { getVariableResult: GetVariableResult201[] }).getVariableResult };
}
