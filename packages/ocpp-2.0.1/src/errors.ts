/**
 * OCPP-J 2.0.1 CALLERROR error codes (OCPP 2.0.1 Part 4, section 4.3).
 * NOTE: 2.0.1 spells "FormatViolation" and "OccurrenceConstraintViolation" differently from 1.6 and adds
 * MessageTypeNotSupported and RpcFrameworkError. Do not share this table with packages/ocpp-1.6 (ADR 0001 A4).
 */
export const ErrorCode = {
  FormatViolation: 'FormatViolation',
  GenericError: 'GenericError',
  InternalError: 'InternalError',
  MessageTypeNotSupported: 'MessageTypeNotSupported',
  NotImplemented: 'NotImplemented',
  NotSupported: 'NotSupported',
  OccurrenceConstraintViolation: 'OccurrenceConstraintViolation',
  PropertyConstraintViolation: 'PropertyConstraintViolation',
  ProtocolError: 'ProtocolError',
  RpcFrameworkError: 'RpcFrameworkError',
  SecurityError: 'SecurityError',
  TypeConstraintViolation: 'TypeConstraintViolation',
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export class OcppCallError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly description: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(`${code}: ${description}`);
    this.name = 'OcppCallError';
  }
}
