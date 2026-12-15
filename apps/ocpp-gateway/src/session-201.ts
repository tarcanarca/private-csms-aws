/**
 * OCPP 2.0.1 protocol adapter for ONE connection (ADR 0007). No sockets, no HTTP, no SQL:
 * input is a raw frame, output is the raw reply frame (or null). Business decisions are delegated to ControlPort.
 * Error codes come from @csms/ocpp-2.0.1, never from the 1.6 table (ADR 0001 A4).
 */
import {
  InboundEventEnvelopeSchema,
  TransactionEventStartedRequestSchema,
  type InboundEventEnvelope,
  type RegistrationStatus,
} from '@csms/contracts';
import { PublishUnavailableError } from '@csms/messaging';
import {
  assertSupportedAction,
  isSupportedAction,
  assertValidResponsePayload,
  ErrorCode,
  fromAuthorizeDecision,
  fromBootDecision,
  fromTransactionEventStartedDecision,
  OcppCallError,
  parseFrame,
  serializeCallError,
  serializeCallResult,
  toCanonicalAuthorize,
  toCanonicalBoot,
  toCanonicalTransactionEventStarted,
  toEvseMeterValuesEnvelope,
  toEvseStatusNotificationEnvelope,
  toTransactionEventEnvelope,
  validateRequestPayload,
  type AuthorizeRequest201,
  type BootNotificationRequest201,
  type MeterValuesRequest201,
  type StatusNotificationRequest201,
  type TransactionEventRequest201,
  type SupportedAction,
} from '@csms/ocpp-2.0.1';
import { ControlUnavailableError } from './control-client.js';
import { observeOcppCall } from './ocpp-call.js';
import type { SessionOptions, StationSession } from './station-session.js';

export class Ocpp201Session implements StationSession {
  /** Result of the most recent BootNotification on THIS connection (undefined until one is made). */
  private bootStatus: RegistrationStatus | undefined;
  private readonly clock: () => Date;

  constructor(private readonly opts: SessionOptions) {
    this.clock = opts.clock ?? (() => new Date());
  }

  async handleMessage(raw: string): Promise<string | null> {
    const frame = parseFrame(raw);
    switch (frame.kind) {
      case 'invalid':
        return serializeCallError(frame.id, frame.code, frame.description);
      case 'result':
      case 'error':
        // Phase 3 sends no CALLs to the station, so nothing can be correlated.
        this.opts.logger.warn({ stationId: this.opts.stationId, id: frame.id }, 'ignoring unsolicited response frame');
        return null;
      case 'call':
        return observeOcppCall(
          {
            stationId: this.opts.stationId,
            connectionId: this.opts.connectionId,
            ocppVersion: '2.0.1',
            action: frame.action,
            messageId: frame.id,
            payload: frame.payload,
            supported: isSupportedAction,
            logger: this.opts.logger,
          },
          async () => {
            try {
              const payload = await this.dispatch(frame.id, frame.action, frame.payload);
              return { reply: serializeCallResult(frame.id, payload) };
            } catch (err) {
              return { reply: this.toCallError(frame.id, frame.action, err), error: err };
            }
          },
        );
    }
  }

  private async dispatch(id: string, action: string, payload: unknown): Promise<unknown> {
    assertSupportedAction(action);
    validateRequestPayload(action, payload);
    const response = await this.execute(id, action, payload);
    assertValidResponsePayload(action, response);
    return response;
  }

  private async execute(id: string, action: SupportedAction, payload: unknown): Promise<unknown> {
    // A station told "Rejected" on this connection may only retry BootNotification (ADR 0001 A3, ADR 0007 T3).
    if (action !== 'BootNotification' && this.bootStatus === 'Rejected') {
      throw new OcppCallError(ErrorCode.SecurityError, 'BootNotification was rejected');
    }
    const ctx = { stationId: this.opts.stationId, connectionId: this.opts.connectionId, ocppMessageId: id };
    switch (action) {
      case 'BootNotification': {
        const request = toCanonicalBoot({ ...ctx, receivedAt: this.clock() }, payload as BootNotificationRequest201);
        // Sync contract: the answer below exists only after Control committed it.
        const decision = await this.opts.control.boot(request);
        this.bootStatus = decision.status;
        if (decision.status === 'Accepted') this.opts.onBootAccepted?.();
        return fromBootDecision(decision);
      }
      case 'Authorize': {
        // Sync, read-only decision. Control failure or timeout becomes CALLERROR InternalError.
        const decision = await this.opts.control.authorize(toCanonicalAuthorize(ctx, payload as AuthorizeRequest201));
        return fromAuthorizeDecision(decision);
      }
      case 'Heartbeat':
        // Gateway-local: no domain round trip.
        return { currentTime: this.clock().toISOString() };
      case 'TransactionEvent': {
        const p = payload as TransactionEventRequest201;
        if (p.eventType === 'Started') return this.started(ctx, p);
        // Updated/Ended: async, acknowledged after SQS accepted the event (ADR 0007 T11). The response carries no
        // idTokenInfo and an idToken in the request is dropped.
        // FOLLOW-UP(ADR-0007 F1): late authorization (Updated with idToken, sync idTokenInfo) is not implemented.
        await this.enqueue(toTransactionEventEnvelope({ ...ctx, receivedAt: this.clock() }, p));
        return {};
      }
      case 'StatusNotification':
        await this.enqueue(toEvseStatusNotificationEnvelope({ ...ctx, receivedAt: this.clock() }, payload as StatusNotificationRequest201));
        return {};
      case 'MeterValues':
        await this.enqueue(toEvseMeterValuesEnvelope({ ...ctx, receivedAt: this.clock() }, payload as MeterValuesRequest201));
        return {};
    }
  }

  /**
   * Sync contract (ADR 0007 T8): the reply exists only after Control committed the session. A resend after a lost
   * reply is a duplicate in Control and returns the status stored first.
   */
  private async started(ctx: { stationId: string; connectionId: string; ocppMessageId: string }, p: TransactionEventRequest201): Promise<unknown> {
    // Refuse payloads that pass the OCPP schema but exceed platform limits here, as enqueue does for async events.
    const checked = TransactionEventStartedRequestSchema.safeParse(toCanonicalTransactionEventStarted({ ...ctx, receivedAt: this.clock() }, p));
    if (!checked.success) {
      throw new OcppCallError(
        ErrorCode.PropertyConstraintViolation,
        checked.error.issues.map((i) => `/${i.path.join('/')} ${i.message}`).join('; '),
      );
    }
    const decision = await this.opts.control.transactionEventStarted(checked.data);
    return fromTransactionEventStartedDecision(decision, p.idToken !== undefined);
  }

  /**
   * Async contract: the station is acknowledged only after SQS accepted the event.
   * Events that pass the OCPP schema but exceed platform limits are refused here, not dead-lettered later.
   */
  private async enqueue(envelope: InboundEventEnvelope): Promise<void> {
    const checked = InboundEventEnvelopeSchema.safeParse(envelope);
    if (!checked.success) {
      throw new OcppCallError(
        ErrorCode.PropertyConstraintViolation,
        checked.error.issues.map((i) => `/${i.path.slice(1).join('/')} ${i.message}`).join('; '),
      );
    }
    await this.opts.publisher.publish(checked.data);
  }

  private toCallError(id: string, action: string, err: unknown): string {
    if (err instanceof OcppCallError) {
      return serializeCallError(id, err.code, err.description, err.details);
    }
    if (err instanceof PublishUnavailableError) {
      this.opts.logger.warn({ stationId: this.opts.stationId, action, err: err.message }, 'inbound queue unavailable');
      return serializeCallError(id, ErrorCode.InternalError, 'Temporarily unable to process request');
    }
    if (err instanceof ControlUnavailableError) {
      this.opts.logger.warn({ stationId: this.opts.stationId, action, err: err.message }, 'control unavailable');
      return serializeCallError(id, ErrorCode.InternalError, 'Temporarily unable to process request');
    }
    this.opts.logger.error({ stationId: this.opts.stationId, action, err }, 'unexpected error');
    return serializeCallError(id, ErrorCode.InternalError, 'Internal error');
  }
}
