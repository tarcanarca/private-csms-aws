/**
 * OCPP 1.6J protocol adapter for ONE connection. No sockets, no HTTP, no SQL:
 * input is a raw frame, output is the raw reply frame (or null). Business
 * decisions are delegated to ControlPort.
 */
import { InboundEventEnvelopeSchema, type InboundEventEnvelope, type RegistrationStatus } from '@csms/contracts';
import { PublishUnavailableError } from '@csms/messaging';
import {
  assertSupportedAction,
  isSupportedAction,
  assertValidResponsePayload,
  ErrorCode,
  fromAuthorizeDecision,
  fromBootDecision,
  fromStartTransactionDecision,
  OcppCallError,
  parseFrame,
  serializeCallError,
  serializeCallResult,
  toCanonicalAuthorize,
  toCanonicalBoot,
  toCanonicalStartTransaction,
  toMeterValuesEnvelope,
  toStatusNotificationEnvelope,
  toStopTransactionEnvelope,
  validateRequestPayload,
  type AuthorizeRequest16,
  type BootNotificationRequest16,
  type StartTransactionRequest16,
  type MeterValuesRequest16,
  type StatusNotificationRequest16,
  type StopTransactionRequest16,
  type SupportedAction,
} from '@csms/ocpp-1.6';
import { ControlUnavailableError } from './control-client.js';
import { observeOcppCall } from './ocpp-call.js';
import type { SessionOptions, StationSession } from './station-session.js';


export class Ocpp16Session implements StationSession {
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
        // Phase 1 sends no CALLs to the station, so nothing can be correlated.
        this.opts.logger.warn({ stationId: this.opts.stationId, id: frame.id }, 'ignoring unsolicited response frame');
        return null;
      case 'call':
        return observeOcppCall(
          {
            stationId: this.opts.stationId,
            connectionId: this.opts.connectionId,
            ocppVersion: '1.6',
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
    // A station told "Rejected" on this connection may only retry BootNotification (ADR 0001 A3).
    if (action !== 'BootNotification' && this.bootStatus === 'Rejected') {
      throw new OcppCallError(ErrorCode.SecurityError, 'BootNotification was rejected');
    }
    const ctx = { stationId: this.opts.stationId, connectionId: this.opts.connectionId, ocppMessageId: id };
    switch (action) {
      case 'BootNotification': {
        const request = toCanonicalBoot(
          {
            stationId: this.opts.stationId,
            connectionId: this.opts.connectionId,
            ocppMessageId: id,
            receivedAt: this.clock(),
          },
          payload as BootNotificationRequest16,
        );
        // Sync contract: the answer below exists only after Control committed it.
        const decision = await this.opts.control.boot(request);
        this.bootStatus = decision.status;
        if (decision.status === 'Accepted') this.opts.onBootAccepted?.();
        return fromBootDecision(decision);
      }
      case 'Authorize': {
        // Sync, read-only decision. Control failure or timeout becomes CALLERROR InternalError.
        const decision = await this.opts.control.authorize(toCanonicalAuthorize(ctx, payload as AuthorizeRequest16));
        return fromAuthorizeDecision(decision);
      }
      case 'StartTransaction': {
        // Sync contract: the transactionId exists only after Control committed the session.
        // A resend after a lost reply returns the same transactionId (natural key, ADR 0006).
        const request = toCanonicalStartTransaction(
          { ...ctx, receivedAt: this.clock() },
          payload as StartTransactionRequest16,
        );
        return fromStartTransactionDecision(await this.opts.control.startTransaction(request));
      }
      case 'StatusNotification':
        await this.enqueue(toStatusNotificationEnvelope({ ...ctx, receivedAt: this.clock() }, payload as StatusNotificationRequest16));
        return {};
      case 'MeterValues':
        await this.enqueue(toMeterValuesEnvelope({ ...ctx, receivedAt: this.clock() }, payload as MeterValuesRequest16));
        return {};
      case 'StopTransaction':
        await this.enqueue(toStopTransactionEnvelope({ ...ctx, receivedAt: this.clock() }, payload as StopTransactionRequest16));
        // idTagInfo is optional in the 1.6 response and omitted: the stop is processed asynchronously (ADR 0006).
        return {};
      case 'Heartbeat':
        // Gateway-local: no domain round trip.
        return { currentTime: this.clock().toISOString() };
    }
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
        checked.error.issues.map((i) => `/${i.path.slice(1).join('/')} ${i.message}`).join('; ').slice(0, 255),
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
