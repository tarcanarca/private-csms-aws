import {
  AuthenticateStationResponseSchema,
  AuthorizeDecisionSchema,
  StartTransactionDecisionSchema,
  type StartTransactionDecision,
  type StartTransactionRequest,
  type AuthorizeDecision,
  type AuthorizeRequest,
  BootDecisionSchema,
  type BootDecision,
  type BootRequest,
  type ConnectivityEvent,
  ConnectivityResultSchema,
  type ConnectivityResult,
  TransactionEventStartedDecisionSchema,
  type TransactionEventStartedDecision,
  type TransactionEventStartedRequest,
  ClaimCommandRequestSchema,
  ClaimedCommandSchema,
  ClaimRejectionCodeSchema,
  InternalCommandListSchema,
  ReservationCapabilityResultSchema,
  type ReservationCapabilityReport,
  type ReservationCapabilityResult,
  type ClaimCommandRequest,
  type ClaimedCommand,
  type InternalCommandView,
} from '@csms/contracts';

import { routeSpanName, tracedFetch } from '@csms/observability';
import type { CapabilityReportPort } from './capability-probe.js';
/** The only way the gateway talks to the domain. Everything else is protocol work. */
export interface ControlPort {
  /** Resolves false for bad credentials; throws ControlUnavailableError when no decision could be obtained. */
  authenticate(stationId: string, password: string): Promise<boolean>;
  boot(req: BootRequest): Promise<BootDecision>;
  authorize(req: AuthorizeRequest): Promise<AuthorizeDecision>;
  startTransaction(req: StartTransactionRequest): Promise<StartTransactionDecision>;
  /** OCPP 2.0.1 TransactionEvent Started (ADR 0007 T8). */
  transactionEventStarted(req: TransactionEventStartedRequest): Promise<TransactionEventStartedDecision>;
  /**
   * Fenced claim of a Queued command (ADR 0008). 409 `fenced` / `not_claimable` are results; any other failure
   * throws ControlUnavailableError (the claim may or may not have been applied).
   */
  claimCommand(commandId: string, req: ClaimCommandRequest): Promise<ClaimResult>;
  /** Queued commands of a station in creation order. Throws ControlUnavailableError. */
  listQueuedCommands(stationId: string): Promise<InternalCommandView[]>;
}
export type ClaimResult =
  | { kind: 'claimed'; command: ClaimedCommand }
  | { kind: 'fenced' }
  | { kind: 'not_claimable' }
  | { kind: 'capability_pending' };

/** Best-effort reporting of station connectivity. Never part of an OCPP reply. */
export interface ConnectivityPort {
  reportConnectivity(stationId: string, event: ConnectivityEvent): Promise<ConnectivityResult>;
}

export class ControlUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ControlUnavailableError';
  }
}

export class HttpControlClient implements ControlPort, ConnectivityPort, CapabilityReportPort {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly timeouts: {
      authMs: number;
      bootMs: number;
      authorizeMs?: number;
      startTransactionMs?: number;
      transactionEventMs?: number;
      connectivityMs?: number;
      claimMs?: number;
      capabilityMs?: number;
    },
  ) {}

  async authenticate(stationId: string, password: string): Promise<boolean> {
    const body = await this.post('/internal/stations/authenticate', { stationId, password }, this.timeouts.authMs);
    return AuthenticateStationResponseSchema.parse(body).authenticated;
  }

  async boot(req: BootRequest): Promise<BootDecision> {
    const body = await this.post('/internal/ocpp/boot', req, this.timeouts.bootMs);
    return BootDecisionSchema.parse(body);
  }

  async authorize(req: AuthorizeRequest): Promise<AuthorizeDecision> {
    const body = await this.post('/internal/ocpp/authorize', req, this.timeouts.authorizeMs ?? 5_000);
    return AuthorizeDecisionSchema.parse(body);
  }

  async startTransaction(req: StartTransactionRequest): Promise<StartTransactionDecision> {
    const body = await this.post('/internal/ocpp/start-transaction', req, this.timeouts.startTransactionMs ?? 5_000);
    return StartTransactionDecisionSchema.parse(body);
  }

  async transactionEventStarted(req: TransactionEventStartedRequest): Promise<TransactionEventStartedDecision> {
    const body = await this.post('/internal/ocpp/transaction-event', req, this.timeouts.transactionEventMs ?? 5_000);
    return TransactionEventStartedDecisionSchema.parse(body);
  }

  async claimCommand(commandId: string, req: ClaimCommandRequest): Promise<ClaimResult> {
    const res = await this.fetchControl(
      'POST',
      `/internal/commands/${encodeURIComponent(commandId)}/claim`,
      ClaimCommandRequestSchema.parse(req),
      this.timeouts.claimMs ?? 5_000,
    );
    if (res.status === 409) {
      let code: unknown;
      try {
        code = ((await res.json()) as { error?: { code?: unknown } }).error?.code;
      } catch {
        code = undefined;
      }
      const parsed = ClaimRejectionCodeSchema.safeParse(code);
      if (!parsed.success) throw new ControlUnavailableError('Control responded 409 without a known claim code');
      return { kind: parsed.data };
    }
    const body = await this.readOk(res);
    // The body carries the raw idTag. Never put it, or a zod issue that could echo it, into an error.
    const parsed = ClaimedCommandSchema.safeParse(body);
    if (!parsed.success) throw new ControlUnavailableError('Control returned an invalid claim response');
    return { kind: 'claimed', command: parsed.data };
  }
  async listQueuedCommands(stationId: string): Promise<InternalCommandView[]> {
    const res = await this.fetchControl(
      'GET',
      `/internal/stations/${encodeURIComponent(stationId)}/commands?state=Queued`,
      undefined,
      this.timeouts.claimMs ?? 5_000,
    );
    const parsed = InternalCommandListSchema.safeParse(await this.readOk(res));
    if (!parsed.success) throw new ControlUnavailableError('Control returned an invalid command list');
    return parsed.data.items;
  }
  async reportConnectivity(stationId: string, event: ConnectivityEvent): Promise<ConnectivityResult> {
    const body = await this.post(
      `/internal/stations/${encodeURIComponent(stationId)}/connectivity`,
      event,
      this.timeouts.connectivityMs ?? 2_000,
    );
    const parsed = ConnectivityResultSchema.safeParse(body);
    if (!parsed.success) throw new ControlUnavailableError('Control returned an invalid connectivity result');
    return parsed.data;
  }

  async reportReservationCapability(stationId: string, report: ReservationCapabilityReport): Promise<ReservationCapabilityResult> {
    const body = await this.post(
      `/internal/stations/${encodeURIComponent(stationId)}/reservation-capability`,
      report,
      this.timeouts.capabilityMs ?? 3_000,
    );
    const parsed = ReservationCapabilityResultSchema.safeParse(body);
    if (!parsed.success) throw new ControlUnavailableError('Control returned an invalid capability result');
    return parsed.data;
  }
  private async post(path: string, payload: unknown, timeoutMs: number): Promise<unknown> {
    return this.readOk(await this.fetchControl('POST', path, payload, timeoutMs));
  }
  private async fetchControl(method: 'GET' | 'POST', path: string, payload: unknown, timeoutMs: number): Promise<Response> {
    try {
      return await tracedFetch(routeSpanName(method, path), new URL(path, this.baseUrl), {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(payload !== undefined && { 'content-type': 'application/json' }),
        },
        ...(payload !== undefined && { body: JSON.stringify(payload) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new ControlUnavailableError(`Control request failed: ${(err as Error).message}`, { cause: err });
    }
  }
  private async readOk(res: Response): Promise<unknown> {
    if (!res.ok) {
      await res.body?.cancel();
      // Any non-2xx means no domain decision exists for this request; never fabricate one.
      throw new ControlUnavailableError(`Control responded ${res.status}`);
    }
    try {
      return await res.json();
    } catch (err) {
      throw new ControlUnavailableError('Control returned an unreadable body', { cause: err });
    }
  }
}
