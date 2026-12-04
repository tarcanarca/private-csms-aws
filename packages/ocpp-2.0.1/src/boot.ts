/** Protocol adapter: OCPP 2.0.1 BootNotification <-> canonical contracts. */
import type { BootDecision, BootRequest } from '@csms/contracts';

export interface BootNotificationRequest201 {
  reason: string;
  chargingStation: {
    vendorName: string;
    model: string;
    serialNumber?: string;
    firmwareVersion?: string;
    modem?: { iccid?: string; imsi?: string };
  };
}

export interface BootNotificationResponse201 {
  status: 'Accepted' | 'Pending' | 'Rejected';
  currentTime: string;
  interval: number;
}

export interface BootContext {
  stationId: string;
  connectionId: string;
  ocppMessageId: string;
  receivedAt: Date;
}

/** Payload must already be schema-validated. `reason` is kept only as audit evidence in `protocolPayload`. */
export function toCanonicalBoot(ctx: BootContext, p: BootNotificationRequest201): BootRequest {
  const cs = p.chargingStation;
  return {
    stationId: ctx.stationId,
    ocppVersion: '2.0.1',
    connectionId: ctx.connectionId,
    ocppMessageId: ctx.ocppMessageId,
    receivedAt: ctx.receivedAt.toISOString(),
    station: {
      vendor: cs.vendorName,
      model: cs.model,
      ...(cs.serialNumber !== undefined && { serialNumber: cs.serialNumber }),
      ...(cs.firmwareVersion !== undefined && { firmwareVersion: cs.firmwareVersion }),
      ...(cs.modem?.iccid !== undefined && { modemIccid: cs.modem.iccid }),
      ...(cs.modem?.imsi !== undefined && { modemImsi: cs.modem.imsi }),
    },
    protocolPayload: { ...p },
  };
}

export function fromBootDecision(d: BootDecision): BootNotificationResponse201 {
  return { status: d.status, currentTime: d.serverTime, interval: d.intervalSeconds };
}
