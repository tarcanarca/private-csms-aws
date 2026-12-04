/**
 * Protocol adapter: OCPP 2.0.1 asynchronous messages (TransactionEvent Updated/Ended, StatusNotification,
 * MeterValues) -> canonical inbound event envelopes (ADR 0007 T11). The gateway enqueues before it acknowledges.
 */
import { inboundIdempotencyKey, type EvseConnectorStatus, type InboundEventEnvelope } from '@csms/contracts';
import type { MessageContext } from './authorize.js';
import { canonicalTransactionFields, toCanonicalMeterValues, type MeterValue201, type TransactionEventRequest201 } from './transaction.js';

export interface StatusNotificationRequest201 {
  timestamp: string;
  connectorStatus: EvseConnectorStatus;
  evseId: number;
  connectorId: number;
}

export interface MeterValuesRequest201 {
  evseId: number;
  meterValue: MeterValue201[];
}

type Ctx = MessageContext & { receivedAt: Date };

function base(ctx: Ctx, eventType: InboundEventEnvelope['eventType']) {
  return {
    schemaVersion: 1 as const,
    idempotencyKey: inboundIdempotencyKey({ ocppVersion: '2.0.1', eventType, ...ctx }),
    stationId: ctx.stationId,
    ocppVersion: '2.0.1' as const,
    connectionId: ctx.connectionId,
    ocppMessageId: ctx.ocppMessageId,
    receivedAt: ctx.receivedAt.toISOString(),
  };
}

/**
 * Updated or Ended. Any idToken is dropped here: raw tokens never go on the queue.
 * FOLLOW-UP(ADR-0007 F1): late authorization is not implemented. A token in Updated/Ended is not authorized.
 */
export function toTransactionEventEnvelope(ctx: Ctx, p: TransactionEventRequest201): InboundEventEnvelope {
  if (p.eventType === 'Started') throw new Error('Started is synchronous and never enqueued');
  return {
    ...base(ctx, 'TransactionEvent'),
    eventType: 'TransactionEvent',
    payload: { eventType: p.eventType, ...canonicalTransactionFields(p) },
  };
}

export function toEvseStatusNotificationEnvelope(ctx: Ctx, p: StatusNotificationRequest201): InboundEventEnvelope {
  return {
    ...base(ctx, 'EvseStatusNotification'),
    eventType: 'EvseStatusNotification',
    payload: { timestamp: p.timestamp, connectorStatus: p.connectorStatus, evseId: p.evseId, connectorId: p.connectorId },
  };
}

export function toEvseMeterValuesEnvelope(ctx: Ctx, p: MeterValuesRequest201): InboundEventEnvelope {
  return {
    ...base(ctx, 'EvseMeterValues'),
    eventType: 'EvseMeterValues',
    payload: { evseId: p.evseId, meterValue: toCanonicalMeterValues(p.meterValue) },
  };
}
