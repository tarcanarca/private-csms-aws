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
  TransactionEventStartedDecisionSchema,
  type TransactionEventStartedDecision,
  type TransactionEventStartedRequest,
} from '@csms/contracts';

/** The only way the gateway talks to the domain. Everything else is protocol work. */
export interface ControlPort {
  /** Resolves false for bad credentials; throws ControlUnavailableError when no decision could be obtained. */
  authenticate(stationId: string, password: string): Promise<boolean>;
  boot(req: BootRequest): Promise<BootDecision>;
  authorize(req: AuthorizeRequest): Promise<AuthorizeDecision>;
  startTransaction(req: StartTransactionRequest): Promise<StartTransactionDecision>;
  /** OCPP 2.0.1 TransactionEvent Started (ADR 0007 T8). */
  transactionEventStarted(req: TransactionEventStartedRequest): Promise<TransactionEventStartedDecision>;
}

/** Best-effort reporting of station connectivity. Never part of an OCPP reply. */
export interface ConnectivityPort {
  reportConnectivity(stationId: string, event: ConnectivityEvent): Promise<void>;
}

export class ControlUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ControlUnavailableError';
  }
}

export class HttpControlClient implements ControlPort, ConnectivityPort {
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

  async reportConnectivity(stationId: string, event: ConnectivityEvent): Promise<void> {
    await this.post(
      `/internal/stations/${encodeURIComponent(stationId)}/connectivity`,
      event,
      this.timeouts.connectivityMs ?? 2_000,
    );
  }

  private async post(path: string, payload: unknown, timeoutMs: number): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(new URL(path, this.baseUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new ControlUnavailableError(`Control request failed: ${(err as Error).message}`, { cause: err });
    }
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
