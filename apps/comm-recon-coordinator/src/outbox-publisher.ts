import { SendMessageBatchCommand, type SQSClient } from '@aws-sdk/client-sqs';
import { CommandTypeSchema, StationIdSchema } from '@csms/contracts';
import { SpanKind, contextFromTraceparent, markSpanError, startSpan, type Logger, type Span } from '@csms/observability';
import { traceMessageAttributes } from '@csms/messaging';
import { withTransaction, type Pool } from '@csms/persistence';
import { z } from 'zod';
import { LoopRunner, type LoopTickResult } from './loop.js';

/** Body of a command-work message. The outbox payload has the same shape (written by Control, ADR 0008). */
export const CommandWorkMessageSchema = z.object({
  commandId: z.string().uuid(),
  stationId: StationIdSchema,
  commandType: CommandTypeSchema,
  createdAt: z.string(),
});
export type CommandWorkMessage = z.infer<typeof CommandWorkMessageSchema>;

/** Maximum number of remembered poison outbox ids. */
export const POISON_CAP = 1_000;
const NO_PROGRESS_LOG_MS = 60_000;
function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
function endRowSpan(span: Span, published: boolean): void {
  span.setAttribute('csms.published', published);
  if (!published) markSpanError(span, 'not published; the row stays in the outbox');
  span.end();
}
/** SQS limit for SendMessageBatch. */
export const SQS_BATCH_LIMIT = 10;

export interface OutboxPublisherOptions {
  batch: number;
  pollMs: number;
  sendTimeoutMs: number;
  /** Minimum time between no-progress error logs (default 60 s). */
  noProgressLogMs?: number;
  /** Clock, for tests. */
  now?: () => number;
}
export interface OutboxRunResult {
  selected: number;
  published: number;
  failed: number;
  skipped: number;
}

/**
 * Outbox publisher (ADR 0008). Runs as `csms_coordinator`, which may only SELECT the outbox and UPDATE
 * `published_at`, so this class touches nothing else.
 *
 * One transaction per run: lock unpublished CommandRequested rows with FOR UPDATE SKIP LOCKED (replicas take
 * different rows), send them with SendMessageBatch, mark only the entries SQS accepted, commit. A crash between
 * the send and the commit republishes those rows on the next run. That is harmless: the job handler is
 * idempotent (it only wakes a gateway while the command is still Queued).
 */
export class OutboxPublisher {
  private readonly runner: LoopRunner;
  /**
   * Outbox ids whose payload could not be parsed. They are logged once and excluded from the SELECT so poison rows
   * cannot fill the head of the queue (LIMIT) and starve valid rows behind them. Bounded: past POISON_CAP the oldest
   * id is dropped (that row would be selected and logged again). Lost on restart, which only costs one more log line.
   */
  private readonly poison = new Set<string>();
  private consecutiveNoProgress = 0;
  private lastNoProgressLog = Number.NEGATIVE_INFINITY;
  constructor(
    private readonly pool: Pick<Pool, 'connect'>,
    private readonly sqs: Pick<SQSClient, 'send'>,
    private readonly queueUrl: string,
    private readonly logger: Logger,
    private readonly opts: OutboxPublisherOptions,
  ) {
    this.runner = new LoopRunner('outbox', () => this.tick(), opts.pollMs, logger);
  }
  start(): void {
    this.runner.start();
  }
  stop(): Promise<void> {
    return this.runner.stop();
  }
  private async tick(): Promise<LoopTickResult> {
    const r = await this.runOnce();
    // Poll again at once only when a full batch made progress; a batch full of unparsable rows must not spin.
    return { again: r.selected >= this.opts.batch && r.published > 0 };
  }

  /** Rows were sendable but none was published: count consecutive runs and log at error, at most once per interval. */
  private trackProgress(sendable: number, published: number): void {
    if (sendable === 0 || published > 0) {
      this.consecutiveNoProgress = 0;
      return;
    }
    this.consecutiveNoProgress++;
    const now = (this.opts.now ?? Date.now)();
    if (now - this.lastNoProgressLog < (this.opts.noProgressLogMs ?? NO_PROGRESS_LOG_MS)) return;
    this.lastNoProgressLog = now;
    this.logger.error(
      { pending: sendable, consecutiveFailedRuns: this.consecutiveNoProgress },
      'outbox publisher made no progress: rows are pending but nothing was published',
    );
  }
  async runOnce(): Promise<OutboxRunResult> {
    return withTransaction(this.pool, async (tx) => {
      const { rows } = await tx.query<{ id: string; payload: unknown; traceparent: string | null }>(
        `SELECT id, payload, traceparent FROM messaging.outbox_event
          WHERE event_type = 'CommandRequested' AND published_at IS NULL AND id <> ALL($2::uuid[])
          ORDER BY created_at, id
          LIMIT $1
          FOR UPDATE SKIP LOCKED`,
        [this.opts.batch, [...this.poison]],
      );
      const sendable: Array<{ id: string; body: string; attrs: ReturnType<typeof traceMessageAttributes>; span: Span }> = [];
      let skipped = 0;
      for (const row of rows) {
        const parsed = CommandWorkMessageSchema.safeParse(row.payload);
        if (!parsed.success) {
          skipped++;
          if (!this.poison.has(row.id)) {
            this.poison.add(row.id);
            if (this.poison.size > POISON_CAP) this.poison.delete(this.poison.values().next().value as string);
            this.logger.error({ outboxId: row.id }, 'unparsable CommandRequested payload; skipped (left unpublished)');
          }
          continue;
        }
        // One PRODUCER span per row, a child of the request that created the command (the stored traceparent), so
        // request, publish, job and claim are one trace. The span is ended below with the row's result.
        const { span, ctx } = startSpan('outbox.publish CommandRequested', {
          kind: SpanKind.PRODUCER,
          parent: contextFromTraceparent(row.traceparent),
          attributes: { 'messaging.system': 'aws_sqs', 'messaging.operation.type': 'publish', 'csms.outbox_id': row.id, 'csms.command_id': parsed.data.commandId },
        });
        sendable.push({ id: row.id, body: JSON.stringify(parsed.data), attrs: traceMessageAttributes(ctx), span });
      }
      const publishedIds: string[] = [];
      let failed = 0;
      const chunks: Array<typeof sendable> = [];
      for (let i = 0; i < sendable.length; i += SQS_BATCH_LIMIT) chunks.push(sendable.slice(i, i + SQS_BATCH_LIMIT));
      // All chunks are in flight at once: the transaction (and its row locks) lasts one send timeout, not up to five,
      // which keeps it under idle_in_transaction_session_timeout (config.ts validates the send timeout).
      const results = await Promise.allSettled(
        chunks.map((chunk) =>
          this.sqs.send(
            new SendMessageBatchCommand({
              QueueUrl: this.queueUrl,
              Entries: chunk.map((e) => ({ Id: e.id, MessageBody: e.body, MessageAttributes: e.attrs })),
            }),
            { abortSignal: AbortSignal.timeout(this.opts.sendTimeoutMs) },
          ),
        ),
      );
      results.forEach((result, idx) => {
        const chunk = chunks[idx]!;
        if (result.status === 'rejected') {
          // Whole call failed (timeout, network, throttling): this chunk stays unpublished; other chunks are unaffected.
          failed += chunk.length;
          for (const e of chunk) endRowSpan(e.span, false);
          this.logger.warn({ err: errorMessage(result.reason) }, 'SendMessageBatch failed; its rows stay unpublished');
          return;
        }
        const res = result.value;
        const ok = new Set((res.Successful ?? []).map((s) => s.Id));
        for (const e of chunk) {
          if (ok.has(e.id)) publishedIds.push(e.id);
          else failed++;
          endRowSpan(e.span, ok.has(e.id));
        }
        if ((res.Failed?.length ?? 0) > 0) {
          this.logger.warn({ failed: res.Failed?.map((f) => ({ id: f.Id, code: f.Code })) }, 'SendMessageBatch reported failed entries');
        }
      });
      if (publishedIds.length > 0) {
        await tx.query('UPDATE messaging.outbox_event SET published_at = now() WHERE id = ANY($1)', [publishedIds]);
      }
      this.trackProgress(sendable.length, publishedIds.length);
      return { selected: rows.length, published: publishedIds.length, failed, skipped };
    });
  }
}
