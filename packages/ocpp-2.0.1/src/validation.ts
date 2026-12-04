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
