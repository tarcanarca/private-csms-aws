/** How one CSMS-initiated CALL ended on the wire (ADR 0008). */
export type PendingResult =
  | { kind: 'result'; payload: unknown }
  | { kind: 'error'; code: string; description: string }
  | { kind: 'timeout' }
  | { kind: 'connection_lost' };
interface Entry {
  resolve: (r: PendingResult) => void;
  timer: NodeJS.Timeout;
}
/**
 * Outstanding CSMS-initiated CALLs of one connection, keyed by OCPP message id. A call settles exactly once:
 * by its response, its timer, or the socket closing. Responses for an unknown id (late, duplicate, unsolicited)
 * are refused with `false`; the caller logs them without payload.
 */
export class PendingCalls {
  private readonly entries = new Map<string, Entry>();
  get size(): number {
    return this.entries.size;
  }
  /** Register BEFORE writing the CALL, so a fast response cannot overtake the registration. */
  register(messageId: string, timeoutMs: number): Promise<PendingResult> {
    if (this.entries.has(messageId)) throw new Error('Duplicate pending message id');
    return new Promise<PendingResult>((resolve) => {
      const timer = setTimeout(() => this.settle(messageId, { kind: 'timeout' }), timeoutMs);
      timer.unref();
      this.entries.set(messageId, { resolve, timer });
    });
  }
  resolveResult(messageId: string, payload: unknown): boolean {
    return this.settle(messageId, { kind: 'result', payload });
  }
  resolveError(messageId: string, code: string, description: string): boolean {
    return this.settle(messageId, { kind: 'error', code, description });
  }
  /** The CALL could not be written. */
  failOne(messageId: string): boolean {
    return this.settle(messageId, { kind: 'connection_lost' });
  }
  /** Socket closed: everything still pending is lost. */
  failAll(kind: 'connection_lost'): void {
    for (const id of [...this.entries.keys()]) this.settle(id, { kind });
  }
  private settle(messageId: string, result: PendingResult): boolean {
    const entry = this.entries.get(messageId);
    if (!entry) return false;
    this.entries.delete(messageId);
    clearTimeout(entry.timer);
    entry.resolve(result);
    return true;
  }
}
