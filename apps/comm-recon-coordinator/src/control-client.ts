import { routeSpanName, tracedFetch } from '@csms/observability';
import { InternalCommandViewSchema, OperationsSummarySchema, SweepResultSchema, type InternalCommandView, type OperationsSummaryView, type SweepResult } from '@csms/contracts';
export interface ControlClient {
  /** The command, or null on 404. Throws on any other failure (network, timeout, non-2xx, bad body). */
  getCommand(id: string): Promise<InternalCommandView | null>;
  sweep(): Promise<SweepResult>;
  /** The counts behind the operational gauges (ADR 0010 D5). */
  summary(): Promise<OperationsSummaryView>;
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
}
