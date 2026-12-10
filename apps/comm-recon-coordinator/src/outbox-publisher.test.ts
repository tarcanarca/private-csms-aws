import { SendMessageBatchCommand } from '@aws-sdk/client-sqs';
import { createLogger } from '@csms/observability';
import { describe, expect, it } from 'vitest';
import { OutboxPublisher, POISON_CAP } from './outbox-publisher.js';

const logger = createLogger('test', 'silent');
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const payload = (n: number) => ({ commandId: uuid(n), stationId: 'CP-1', commandType: 'RemoteStart', createdAt: '2026-01-01T00:00:00.000Z' });
interface Row {
  id: string;
  payload: unknown;
}
function fakePool(rows: Row[], opts: { failUpdate?: boolean } = {}) {
  const log: Array<{ sql: string; params?: unknown[] }> = [];
  const pool = {
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        log.push({ sql: sql.replace(/\s+/g, ' ').trim(), ...(params && { params }) });
        if (opts.failUpdate && sql.startsWith('UPDATE')) throw new Error('db down');
        if (sql.startsWith('SELECT')) {
          const excluded = new Set((params?.[1] as string[] | undefined) ?? []);
          return { rows: rows.filter((r) => !excluded.has(r.id)).slice(0, params?.[0] as number) };
        }
        return { rows: [] };
      },
      release: () => undefined,
    }),
  };
  return { pool: pool as never, log };
}
function fakeSqs(behaviour: (entries: Array<{ Id: string; MessageBody: string }>, call: number) => unknown) {
  const calls: Array<Array<{ Id: string; MessageBody: string }>> = [];
  return {
    calls,
    sqs: {
      send: async (cmd: unknown) => {
        expect(cmd).toBeInstanceOf(SendMessageBatchCommand);
        const entries = (cmd as SendMessageBatchCommand).input.Entries as Array<{ Id: string; MessageBody: string }>;
        calls.push(entries);
        return behaviour(entries, calls.length) as never;
      },
    } as never,
  };
}
const allOk = (entries: Array<{ Id: string }>) => ({ Successful: entries.map((e) => ({ Id: e.Id })), Failed: [] });
const opts = { batch: 50, pollMs: 10, sendTimeoutMs: 100 };

describe('OutboxPublisher.runOnce', () => {
  it('selects with SKIP LOCKED, sends the validated body and marks published', async () => {
    const { pool, log } = fakePool([{ id: uuid(1), payload: payload(1) }]);
    const { sqs, calls } = fakeSqs(allOk);
    const r = await new OutboxPublisher(pool, sqs, 'q', logger, opts).runOnce();
    expect(r).toMatchObject({ selected: 1, published: 1, failed: 0, skipped: 0 });
    expect(JSON.parse(calls[0]![0]!.MessageBody)).toEqual(payload(1));
    const sqlText = log.map((l) => l.sql);
    expect(sqlText[0]).toBe('BEGIN');
    expect(sqlText[1]).toContain("event_type = 'CommandRequested' AND published_at IS NULL AND id <> ALL($2::uuid[]) ORDER BY created_at, id LIMIT $1 FOR UPDATE SKIP LOCKED");
    expect(log[1]!.params).toEqual([50, []]);
    expect(log[2]).toEqual({ sql: 'UPDATE messaging.outbox_event SET published_at = now() WHERE id = ANY($1)', params: [[uuid(1)]] });
    expect(sqlText[3]).toBe('COMMIT');
  });

  // ADR 0009 D15: the Coordinator understands the reservation operations before any producer exists. An old one would
  // treat these as poison, which is why the producer stays off until every Coordinator is new.
  it.each(['ReserveNow', 'CancelReservation'])('publishes a %s work message and never leaves it as poison', async (commandType) => {
    const { pool } = fakePool([{ id: uuid(1), payload: { ...payload(1), commandType } }]);
    const { sqs, calls } = fakeSqs(allOk);
    const r = await new OutboxPublisher(pool, sqs, 'q', logger, opts).runOnce();
    expect(r).toMatchObject({ selected: 1, published: 1, skipped: 0 });
    expect(JSON.parse(calls[0]![0]!.MessageBody)).toMatchObject({ commandType });
  });
  it('still refuses a command type it does not know', async () => {
    const { pool } = fakePool([{ id: uuid(1), payload: { ...payload(1), commandType: 'Reset' } }]);
    const { sqs, calls } = fakeSqs(allOk);
    expect(await new OutboxPublisher(pool, sqs, 'q', logger, opts).runOnce()).toMatchObject({ published: 0, skipped: 1 });
    expect(calls).toHaveLength(0);
  });
  it('chunks into SendMessageBatch calls of at most 10', async () => {
    const rows = Array.from({ length: 23 }, (_, i) => ({ id: uuid(i + 1), payload: payload(i + 1) }));
    const { pool } = fakePool(rows);
    const { sqs, calls } = fakeSqs(allOk);
    const r = await new OutboxPublisher(pool, sqs, 'q', logger, opts).runOnce();
    expect(calls.map((c) => c.length)).toEqual([10, 10, 3]);
    expect(r.published).toBe(23);
  });

  it('marks only entries reported successful', async () => {
    const rows = [1, 2, 3].map((n) => ({ id: uuid(n), payload: payload(n) }));
    const { pool, log } = fakePool(rows);
    const { sqs } = fakeSqs((entries) => ({
      Successful: [{ Id: entries[0]!.Id }, { Id: entries[2]!.Id }],
      Failed: [{ Id: entries[1]!.Id, Code: 'Throttled', SenderFault: false }],
    }));
    const r = await new OutboxPublisher(pool, sqs, 'q', logger, opts).runOnce();
    expect(r).toMatchObject({ published: 2, failed: 1 });
    expect(log.find((l) => l.sql.startsWith('UPDATE'))!.params).toEqual([[uuid(1), uuid(3)]]);
  });

  it('keeps successful chunks when another chunk send throws; sets nothing when all throw', async () => {
    const rows = Array.from({ length: 15 }, (_, i) => ({ id: uuid(i + 1), payload: payload(i + 1) }));
    const a = fakePool(rows);
    const first = fakeSqs((entries, call) => {
      if (call === 2) throw new Error('timeout');
      return allOk(entries);
    });
    const r = await new OutboxPublisher(a.pool, first.sqs, 'q', logger, opts).runOnce();
    expect(r).toMatchObject({ published: 10, failed: 5 });
    expect(first.calls).toHaveLength(2); // both chunks were attempted
    expect((a.log.find((l) => l.sql.startsWith('UPDATE'))!.params![0] as string[]).length).toBe(10);

    const b = fakePool(rows);
    const none = fakeSqs(() => {
      throw new Error('down');
    });
    const r2 = await new OutboxPublisher(b.pool, none.sqs, 'q', logger, opts).runOnce();
    expect(r2.published).toBe(0);
    expect(b.log.some((l) => l.sql.startsWith('UPDATE'))).toBe(false);
  });

  it('skips unparsable payloads without blocking the batch and logs each id once', async () => {
    const errors: unknown[] = [];
    const spyLogger = { ...logger, error: (o: unknown) => errors.push(o), warn: () => undefined } as never;
    const rows = [
      { id: uuid(1), payload: { nonsense: true } },
      { id: uuid(2), payload: payload(2) },
    ];
    const { pool, log } = fakePool(rows);
    const { sqs, calls } = fakeSqs(allOk);
    const p = new OutboxPublisher(pool, sqs, 'q', spyLogger, opts);
    const r = await p.runOnce();
    await p.runOnce();
    expect(r).toMatchObject({ selected: 2, published: 1, skipped: 1 });
    expect(calls[0]).toHaveLength(1);
    expect(log.find((l) => l.sql.startsWith('UPDATE'))!.params).toEqual([[uuid(2)]]);
    expect(errors).toEqual([{ outboxId: uuid(1) }]);
  });

  it('rolls back when the update fails; rows stay unpublished and are sent again next run (duplicate is tolerated)', async () => {
    const rows = [{ id: uuid(1), payload: payload(1) }];
    const { pool, log } = fakePool(rows, { failUpdate: true });
    const { sqs, calls } = fakeSqs(allOk);
    const p = new OutboxPublisher(pool, sqs, 'q', logger, opts);
    await expect(p.runOnce()).rejects.toThrow('db down');
    await expect(p.runOnce()).rejects.toThrow('db down');
    expect(log.map((l) => l.sql).filter((s) => s === 'ROLLBACK')).toHaveLength(2);
    expect(calls).toHaveLength(2); // the same message was published twice
    expect(calls[0]![0]!.MessageBody).toBe(calls[1]![0]!.MessageBody);
  });
});

describe('OutboxPublisher hardening', () => {
  it('sends all chunks concurrently', async () => {
    const rows = Array.from({ length: 45 }, (_, i) => ({ id: uuid(i + 1), payload: payload(i + 1) }));
    const { pool } = fakePool(rows);
    let inFlight = 0;
    let peak = 0;
    const sqs = {
      send: async (cmd: SendMessageBatchCommand) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 20));
        inFlight--;
        return allOk(cmd.input.Entries as Array<{ Id: string }>);
      },
    } as never;
    const r = await new OutboxPublisher(pool, sqs, 'q', logger, opts).runOnce();
    expect(peak).toBe(5);
    expect(r.published).toBe(45);
  });
  it('does not let unparsable rows at the head starve a valid row', async () => {
    const rows = [
      ...Array.from({ length: 60 }, (_, i) => ({ id: uuid(i + 1), payload: { bad: i } })),
      { id: uuid(100), payload: payload(100) },
    ];
    const { pool } = fakePool(rows);
    const { sqs, calls } = fakeSqs(allOk);
    const p = new OutboxPublisher(pool, sqs, 'q', logger, opts);
    const r1 = await p.runOnce();
    expect(r1).toMatchObject({ selected: 50, published: 0, skipped: 50 });
    const r2 = await p.runOnce();
    expect(r2.published).toBe(1);
    expect(calls.flat().map((e) => e.Id)).toEqual([uuid(100)]);
  });
  it('bounds the poison set (oldest dropped)', async () => {
    const rows = Array.from({ length: POISON_CAP + 5 }, (_, i) => ({ id: uuid(i + 1), payload: { bad: i } }));
    const { pool } = fakePool(rows);
    const p = new OutboxPublisher(pool, fakeSqs(allOk).sqs, 'q', logger, { ...opts, batch: POISON_CAP + 5 });
    await p.runOnce();
    const set = (p as unknown as { poison: Set<string> }).poison;
    expect(set.size).toBe(POISON_CAP);
    expect(set.has(uuid(1))).toBe(false);
    expect(set.has(uuid(POISON_CAP + 5))).toBe(true);
  });
  it('logs an error, throttled, when rows are pending but nothing is published, and resets on progress', async () => {
    const errors: unknown[] = [];
    const spy = { ...logger, error: (o: unknown) => errors.push(o), warn: () => undefined } as never;
    let t = 1_000_000;
    let fail = true;
    const { pool } = fakePool([{ id: uuid(1), payload: payload(1) }]);
    const { sqs } = fakeSqs((entries) => {
      if (fail) throw new Error('down');
      return allOk(entries);
    });
    const p = new OutboxPublisher(pool, sqs, 'q', spy, { ...opts, noProgressLogMs: 60_000, now: () => t });
    await p.runOnce();
    await p.runOnce();
    t += 61_000;
    await p.runOnce();
    expect(errors).toEqual([
      { pending: 1, consecutiveFailedRuns: 1 },
      { pending: 1, consecutiveFailedRuns: 3 },
    ]);
    fail = false;
    await p.runOnce();
    fail = true;
    t += 61_000;
    await p.runOnce();
    expect(errors[2]).toEqual({ pending: 1, consecutiveFailedRuns: 1 });
  });
});
describe('OutboxPublisher loop', () => {
  it('polls again at once after a full batch and survives a failing tick', async () => {
    let selects = 0;
    const rows = [{ id: uuid(1), payload: payload(1) }];
    const pool = {
      connect: async () => ({
        query: async (sql: string) => {
          if (sql.startsWith('SELECT')) {
            selects++;
            if (selects === 1) throw new Error('db blip');
            return { rows: selects < 5 ? rows : [] };
          }
          return { rows: [] };
        },
        release: () => undefined,
      }),
    } as never;
    const { sqs } = fakeSqs(allOk);
    const p = new OutboxPublisher(pool, sqs, 'q', logger, { batch: 1, pollMs: 20, sendTimeoutMs: 100 });
    p.start();
    await new Promise((r) => setTimeout(r, 150));
    await p.stop();
    // 1 failing tick, then (after 20 ms) three full batches back to back, then an empty one.
    expect(selects).toBeGreaterThanOrEqual(5);
  });
});
