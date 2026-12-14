import { routeSpanName, tracedFetch } from '@csms/observability';
import {
  InternalCommandViewSchema,
  OperationsSummarySchema,
  ReconcileResultSchema,
  SweepResultSchema,
  type InternalCommandView,
  type OperationsSummaryView,
  type ReconcileResultView,
  type SweepResult,
} from '@csms/contracts';
export interface ControlClient {
  /** The command, or null on 404. Throws on any other failure (network, timeout, non-2xx, bad body). */
  getCommand(id: string): Promise<InternalCommandView | null>;
  sweep(): Promise<SweepResult>;
  /** The counts behind the operational gauges (ADR 0010 D5). */
  summary(): Promise<OperationsSummaryView>;
  /** One run of Control's incident detectors (ADR 0010 D8). */
  reconcile(): Promise<ReconcileResultView>;
}
export class HttpControlClient implements ControlClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly timeoutMs: number,
  ) {}
  async getCommand(id: string): Promise<InternalCommandView | null> {
    const res = await tracedFetch(routeSpanName('GET', '/internal/commands/:id'), new URL(`/internal/commands/${encodeURIComponent(id)}`, this.baseUrl), {
      headers: { authorization: `Bearer ${this.token}` },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`control answered ${res.status}`);
    }
    return InternalCommandViewSchema.parse(await res.json());
  }
  async sweep(): Promise<SweepResult> {
    // No body and no content-type: Control accepts that (and an empty JSON body).
    const res = await tracedFetch(routeSpanName('POST', '/internal/commands/sweep'), new URL('/internal/commands/sweep', this.baseUrl), {
      method: 'POST',
      headers: { authorization: `Bearer ${this.token}` },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`control answered ${res.status}`);
    }
    return SweepResultSchema.parse(await res.json());
  }
  async summary(): Promise<OperationsSummaryView> {
    const res = await tracedFetch(routeSpanName('GET', '/internal/operations/summary'), new URL('/internal/operations/summary', this.baseUrl), {
      headers: { authorization: `Bearer ${this.token}` },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`control answered ${res.status}`);
    }
    return OperationsSummarySchema.parse(await res.json());
  }
  async reconcile(): Promise<ReconcileResultView> {
    // Same timeout as every Control call. The detectors are read queries under the database statement timeout (5 s).
    const res = await tracedFetch(routeSpanName('POST', '/internal/operations/reconcile'), new URL('/internal/operations/reconcile', this.baseUrl), {
      method: 'POST',
      headers: { authorization: `Bearer ${this.token}` },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`control answered ${res.status}`);
    }
    return ReconcileResultSchema.parse(await res.json());
  }
}
