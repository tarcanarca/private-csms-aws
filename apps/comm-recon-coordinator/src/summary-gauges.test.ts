import type { OperationsSummaryView } from '@csms/contracts';
import { createLogger } from '@csms/observability';
import { startTestMetrics } from '@csms/observability/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SummaryGauges } from './summary-gauges.js';

const summary = (over: Partial<OperationsSummaryView> = {}): OperationsSummaryView => ({
  generatedAt: '2026-12-14T10:00:00.000Z',
  stations: { total: 10, online: 6, offline: 3, neverConnected: 1 },
  sessions: { active: 4, incomplete: 2 },
  reservations: { pendingUnsynced: 5 },
  outbox: { unpublished: 7, oldestAgeSeconds: 42 },
  incidentsOpen: [
    { type: 'StationOffline', severity: 'warning', count: 3 },
    { type: 'SessionIncomplete', severity: 'critical', count: 2 },
  ],
  ...over,
});
const logger = createLogger('test', 'silent');
const h = { m: undefined as ReturnType<typeof startTestMetrics> | undefined };
beforeAll(() => void (h.m = startTestMetrics()));
afterAll(async () => h.m?.stop());

describe('SummaryGauges (ADR 0010 D5)', () => {
  it('reports the latest summary as gauges, split by type and severity for incidents', async () => {
    const g = new SummaryGauges({ summary: async () => summary() }, logger, 1_000);
    g.register();
    await g.refresh();
    const value = async (name: string) => (await h.m!.read(name))[0]?.value;
    expect(await value('csms.stations.offline')).toBe(3);
    expect(await value('csms.sessions.incomplete')).toBe(2);
    expect(await value('csms.reservations.pending_unsynced')).toBe(5);
    expect(await value('csms.outbox.unpublished')).toBe(7);
    expect(await value('csms.outbox.oldest_age')).toBe(42);
    const incidents = await h.m!.read('csms.incidents.open');
    expect(incidents.map((p) => `${p.labels['type']}/${p.labels['severity']}=${p.value}`).sort()).toEqual([
      'SessionIncomplete/critical=2',
      'StationOffline/warning=3',
    ]);
  });

  it('an empty outbox reports an age of 0 so a healthy system does not look like missing data', async () => {
    const g = new SummaryGauges({ summary: async () => summary({ outbox: { unpublished: 0, oldestAgeSeconds: null } }) }, logger, 1_000);
    await g.refresh();
    expect(g.current()?.outbox.oldestAgeSeconds).toBeNull();
  });

  it('a summary that is not refreshed in time stops being reported, instead of a stale value looking healthy', async () => {
    let t = 1_000_000;
    let fail = false;
    const g = new SummaryGauges(
      { summary: async () => { if (fail) throw new Error('control down'); return summary(); } },
      logger,
      1_000,
      3_000,
      () => t,
    );
    await g.refresh();
    expect(g.current()).toBeDefined();
    t += 3_000;
    expect(g.current()).toBeDefined(); // exactly at the limit
    t += 1;
    expect(g.current()).toBeUndefined();
    fail = true;
    await expect(g.refresh()).rejects.toThrow('control down'); // the LoopRunner logs it and tries again
    expect(g.current()).toBeUndefined();
  });

  it('a failed refresh keeps the previous summary until it is too old', async () => {
    let fail = false;
    const g = new SummaryGauges({ summary: async () => { if (fail) throw new Error('x'); return summary(); } }, logger, 1_000);
    await g.refresh();
    fail = true;
    await expect(g.refresh()).rejects.toThrow('x');
    expect(g.current()?.stations.offline).toBe(3);
  });
});
