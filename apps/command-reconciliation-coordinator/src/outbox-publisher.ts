import { SendMessageBatchCommand, type SQSClient } from '@aws-sdk/client-sqs';
import { CommandTypeSchema, StationIdSchema } from '@csms/contracts';
import type { Logger } from '@csms/observability';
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

/** SQS limit for SendMessageBatch. */
export const SQS_BATCH_LIMIT = 10;

export interface OutboxPublisherOptions {
  batch: number;
  pollMs: number;
  sendTimeoutMs: number;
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
  /** Outbox ids whose payload could not be parsed; logged once per process so a poison row does not flood the log. */
  private readonly reportedBad = new Set<string>();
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

  async runOnce(): Promise<OutboxRunResult> {
    return withTransaction(this.pool, async (tx) => {
      const { rows } = await tx.query<{ id: string; payload: unknown }>(
        `SELECT id, payload FROM messaging.outbox_event
          WHERE event_type = 'CommandRequested' AND published_at IS NULL
          ORDER BY created_at, id
          LIMIT $1
          FOR UPDATE SKIP LOCKED`,
        [this.opts.batch],
      );
      const sendable: Array<{ id: string; body: string }> = [];
      let skipped = 0;
      for (const row of rows) {
        const parsed = CommandWorkMessageSchema.safeParse(row.payload);
        if (!parsed.success) {
          skipped++;
          if (!this.reportedBad.has(row.id)) {
            this.reportedBad.add(row.id);
            this.logger.error({ outboxId: row.id }, 'unparsable CommandRequested payload; skipped (left unpublished)');
          }
          continue;
        }
        sendable.push({ id: row.id, body: JSON.stringify(parsed.data) });
      }
      const publishedIds: string[] = [];
      let failed = 0;
      for (let i = 0; i < sendable.length; i += SQS_BATCH_LIMIT) {
        const chunk = sendable.slice(i, i + SQS_BATCH_LIMIT);
        try {
          const res = await this.sqs.send(
            new SendMessageBatchCommand({
              QueueUrl: this.queueUrl,
              Entries: chunk.map((e) => ({ Id: e.id, MessageBody: e.body })),
            }),
            { abortSignal: AbortSignal.timeout(this.opts.sendTimeoutMs) },
          );
          const ok = new Set((res.Successful ?? []).map((s) => s.Id));
          for (const e of chunk) {
            if (ok.has(e.id)) publishedIds.push(e.id);
            else failed++;
          }
          if ((res.Failed?.length ?? 0) > 0) {
            this.logger.warn({ failed: res.Failed?.map((f) => ({ id: f.Id, code: f.Code })) }, 'SendMessageBatch reported failed entries');
          }
        } catch (err) {
          // Whole call failed (timeout, network, throttling): stop here, keep what earlier chunks achieved.
          failed += sendable.length - i;
          this.logger.warn({ err: (err as Error).message }, 'SendMessageBatch failed; remaining rows stay unpublished');
          break;
        }
      }
      if (publishedIds.length > 0) {
        await tx.query('UPDATE messaging.outbox_event SET published_at = now() WHERE id = ANY($1)', [publishedIds]);
      }
      return { selected: rows.length, published: publishedIds.length, failed, skipped };
    });
  }
}
