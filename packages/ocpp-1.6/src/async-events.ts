/**
 * Protocol adapter: OCPP 1.6 asynchronous messages (StatusNotification, MeterValues, StopTransaction)
 * -> canonical inbound event envelopes. The gateway enqueues the envelope before it acknowledges.
 */
import {
  inboundIdempotencyKey,
  type InboundEventEnvelope,
  type MeterValue,
  type StatusNotificationEvent,
} from '@csms/contracts';
import type { MessageContext } from './authorize.js';

export interface StatusNotificationRequest16 {
  connectorId: number;
  errorCode: string;
  status: StatusNotificationEvent['status'];
  info?: string;
  timestamp?: string;
  vendorId?: string;
  vendorErrorCode?: string;
}

export interface MeterValuesRequest16 {
  connectorId: number;
  transactionId?: number;
  meterValue: MeterValue[];
}

export interface StopTransactionRequest16 {
  idTag?: string;
  meterStop: number;
  timestamp: string;
  transactionId: number;
  reason?: string;
  transactionData?: MeterValue[];
}

type Ctx = MessageContext & { receivedAt: Date };

function base(ctx: Ctx, eventType: InboundEventEnvelope['eventType']) {
  return {
    schemaVersion: 1 as const,
    idempotencyKey: inboundIdempotencyKey({ ocppVersion: '1.6', eventType, ...ctx }),
    stationId: ctx.stationId,
    ocppVersion: '1.6' as const,
    connectionId: ctx.connectionId,
    ocppMessageId: ctx.ocppMessageId,
    receivedAt: ctx.receivedAt.toISOString(),
  };
}

const defined = <T extends object>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

export function toStatusNotificationEnvelope(ctx: Ctx, p: StatusNotificationRequest16): InboundEventEnvelope {
  return {
    ...base(ctx, 'StatusNotification'),
    eventType: 'StatusNotification',
    payload: defined({
      connectorId: p.connectorId,
      status: p.status,
      errorCode: p.errorCode,
      info: p.info,
      vendorId: p.vendorId,
      vendorErrorCode: p.vendorErrorCode,
      timestamp: p.timestamp,
    }),
  };
}

export function toMeterValuesEnvelope(ctx: Ctx, p: MeterValuesRequest16): InboundEventEnvelope {
  return {
    ...base(ctx, 'MeterValues'),
    eventType: 'MeterValues',
    payload: defined({ connectorId: p.connectorId, transactionId: p.transactionId, meterValue: p.meterValue }),
  };
}

/** The idTag of a StopTransaction is dropped here: raw tags never go on the queue. */
export function toStopTransactionEnvelope(ctx: Ctx, p: StopTransactionRequest16): InboundEventEnvelope {
  return {
    ...base(ctx, 'StopTransaction'),
    eventType: 'StopTransaction',
    payload: defined({
      transactionId: p.transactionId,
      meterStopWh: p.meterStop,
      timestamp: p.timestamp,
      reason: p.reason,
      transactionData: p.transactionData,
    }),
  };
}
