import { randomUUID } from 'node:crypto';
import type { ProbeFailure, ReservationCapabilityReport, ReservationCapabilityResult } from '@csms/contracts';
import type { Logger } from '@csms/observability';
import * as ocpp16 from '@csms/ocpp-1.6';
import * as ocpp201 from '@csms/ocpp-2.0.1';
import { OutboundCalls } from './outbound-calls.js';
import type { ConnectionDirectory, Subprotocol } from './server.js';

/** Where a probe result goes. Best effort: it is never part of an OCPP reply. */
export interface CapabilityReportPort {
  reportReservationCapability(stationId: string, report: ReservationCapabilityReport): Promise<ReservationCapabilityResult>;
}

export interface ReservationProbeOptions {
  responseTimeoutMs: number;
  clock?: () => Date;
  newMessageId?: () => string;
  /** Shared with CommandDelivery so a probe and a remote command never overlap on one station. */
  calls?: OutboundCalls;
  /**
   * Called after Control recorded an observed result. Work that waited for the probe is offered again here: a `ReserveNow`
   * is not claimable until a probe succeeded on the current connection (ADR 0009 D10). Must not throw; errors are only logged.
   */
  onObserved?: (stationId: string, connectionId: string) => Promise<unknown>;
}

const PROTOCOLS = {
  'ocpp1.6': {
    ocppVersion: '1.6',
    action: ocpp16.RESERVATION_PROBE_ACTION,
    request: ocpp16.toReservationProbeRequest,
    parse: ocpp16.parseReservationProbeResponse,
    serializeCall: ocpp16.serializeCall,
  },
  'ocpp2.0.1': {
    ocppVersion: '2.0.1',
    action: ocpp201.RESERVATION_PROBE_ACTION,
    request: ocpp201.toReservationProbeRequest,
    parse: ocpp201.parseReservationProbeResponse,
    serializeCall: ocpp201.serializeCall,
  },
} as const satisfies Record<Subprotocol, unknown>;

/**
 * Asks a station whether it can hold station-level reservations (ADR 0009 D9) and reports the answer to Control.
 *
 * - It runs after the accepted BootNotification reply was written (the server calls `probe` from its post-reply hook), so a
 *   slow or silent station can never delay or change the boot answer.
 * - It is best effort and never throws. A failed probe is reported as failed. Nothing is retried: the next accepted boot probes again.
 * - It shares the per-station CALL queue with remote commands, so it can wait for a command, and a command can wait for it
 *   for at most `responseTimeoutMs`.
 * - It never logs a request or response payload, and what it reports to Control is fixed words, not text from the station.
 */
export class ReservationCapabilityProbe {
  private readonly clock: () => Date;
  private readonly newMessageId: () => string;
  private readonly calls: OutboundCalls;

  constructor(
    private readonly connections: ConnectionDirectory,
    private readonly reporter: CapabilityReportPort,
    private readonly logger: Logger,
    private readonly opts: ReservationProbeOptions,
  ) {
    this.clock = opts.clock ?? (() => new Date());
    this.newMessageId = opts.newMessageId ?? randomUUID;
    this.calls = opts.calls ?? new OutboundCalls();
  }

  async probe(stationId: string, connectionId: string): Promise<void> {
    const log = this.logger.child({ stationId, connectionId });
    try {
      const report = await this.calls.serialize(stationId, () => this.ask(stationId, connectionId, log));
      if (!report) return;
      const result = await this.reporter.reportReservationCapability(stationId, report);
      log.info({ outcome: report.result.outcome, applied: result.applied }, 'reservation capability reported');
      if (report.result.outcome === 'Observed' && this.opts.onObserved) {
        await this.opts.onObserved(stationId, connectionId).catch((err: unknown) =>
          log.warn({ err: err instanceof Error ? err.message : String(err) }, 'work waiting for the capability probe could not be offered'),
        );
      }
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, 'reservation capability probe failed; the next accepted boot probes again');
    }
  }

  /** The wire part, inside the station's CALL queue. Null when there is nothing to report. */
  private async ask(stationId: string, connectionId: string, log: Logger): Promise<ReservationCapabilityReport | null> {
    const connection = this.connections.getConnection(stationId);
    if (!connection || connection.connectionId !== connectionId) {
      log.info('connection is gone or replaced; no probe sent');
      return null;
    }
    const proto = PROTOCOLS[connection.protocol];
    const ocppMessageId = this.newMessageId();
    let frame: string;
    try {
      frame = proto.serializeCall(ocppMessageId, proto.action, proto.request());
    } catch (err) {
      // Our own request is invalid: a local bug, not a station fact. Nothing to report.
      log.error({ reason: err instanceof Error && err.name === 'OutboundPayloadError' ? err.message : 'unexpected error' }, 'probe request failed local validation; not sending');
      return null;
    }
    const probedAt = this.clock().toISOString();
    const outcome = await this.calls.send(connection, ocppMessageId, frame, this.opts.responseTimeoutMs);
    const base = { connectionId, ocppVersion: proto.ocppVersion, ocppMessageId, probedAt } as const;
    const failed = (failure: ProbeFailure): ReservationCapabilityReport => ({ ...base, result: { outcome: 'Failed', failure } });
    switch (outcome.kind) {
      case 'not_sent':
        return failed('not_sent');
      case 'timeout':
        return failed('timeout');
      case 'connection_lost':
        return failed('connection_lost');
      case 'error':
        return failed('call_error');
      case 'result': {
        const parsed = proto.parse(outcome.payload);
        return parsed.ok ? { ...base, result: { outcome: 'Observed', observation: parsed.observation } } : failed('invalid_response');
      }
    }
  }
}
