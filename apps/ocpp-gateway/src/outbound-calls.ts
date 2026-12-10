import type { ConnectionHandle } from './server.js';
import type { PendingResult } from './pending-calls.js';

/** How one CSMS-initiated CALL ended. `not_sent` means the frame was provably not written. */
export type CallOutcome = { kind: 'not_sent' } | PendingResult;

/**
 * The one place the gateway puts a CSMS-initiated CALL on a station's socket (ADR 0008, ADR 0009).
 *
 * OCPP allows one outstanding CALL per direction, so everything that sends a CALL to a station runs through `serialize`:
 * remote commands and capability probes share one queue per station. A task holds the queue until it returns, so a slow
 * task delays the next one for at most its own timeout.
 *
 * `send` registers the pending call BEFORE the write, so a fast response cannot overtake the registration, and settles
 * exactly once by a response, the timeout, or the socket closing. It never logs and never retries: what to do with the
 * outcome is the caller's decision.
 */
export class OutboundCalls {
  private readonly chains = new Map<string, Promise<unknown>>();

  /** Runs `task` after every earlier task of the same station has finished. A failing task does not block the next one. */
  serialize<T>(stationId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(stationId) ?? Promise.resolve();
    const run = prev.then(task);
    const tail = run.catch(() => undefined);
    this.chains.set(stationId, tail);
    void tail.then(() => {
      if (this.chains.get(stationId) === tail) this.chains.delete(stationId);
    });
    return run;
  }

  /** Writes the CALL frame and waits for its outcome. Call it inside `serialize`. */
  async send(connection: ConnectionHandle, messageId: string, frame: string, timeoutMs: number): Promise<CallOutcome> {
    const pending = connection.pendingCalls.register(messageId, timeoutMs);
    try {
      connection.send(frame);
    } catch {
      // The socket was not open (or refused the write), so the CALL was provably not written. Clear the pending entry
      // and its timer, and report a definite outcome instead of an ambiguous one.
      connection.pendingCalls.failOne(messageId);
      await pending;
      return { kind: 'not_sent' };
    }
    return pending;
  }
}
