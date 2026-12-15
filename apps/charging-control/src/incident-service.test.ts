import { IncidentTypeSchema, ReconcileResultSchema } from '@csms/contracts';
import { NotFoundError, VersionConflictError } from '@csms/domain-access';
import {
  DEFAULT_INCIDENT_THRESHOLDS,
  INCIDENT_TYPES,
  IncidentStateError,
  InMemoryIncidentRepository,
  decodeIncidentCursor,
  encodeIncidentCursor,
  type IncidentDetectionRepository,
  type IncidentUpdate,
  type StoredIncident,
} from '@csms/domain-incidents';
import { createLogger } from '@csms/observability';
import { startTestMetrics } from '@csms/observability/testing';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { IncidentService } from './incident-service.js';

const none: IncidentDetectionRepository = {
  offlineStations: async () => [],
  faultedConnectors: async () => [],
  staleSessions: async () => [],
  incompleteSessions: async () => [],
  indeterminateCommands: async () => [],
  unknownReservations: async () => [],
};
const lines: Array<Record<string, unknown>> = [];
const logger = createLogger('test', 'info', new Writable({ write: (c: Buffer, _e, cb) => (lines.push(JSON.parse(c.toString()) as Record<string, unknown>), cb()) }));
const events = (name: string) => lines.filter((l) => l['event'] === name);
const m = { t: undefined as ReturnType<typeof startTestMetrics> | undefined };
beforeAll(() => void (m.t = startTestMetrics()));
afterAll(async () => m.t?.stop());
beforeEach(async () => {
  lines.length = 0;
  await m.t!.reset();
});

function make(detection: Partial<IncidentDetectionRepository> = {}, repo = new InMemoryIncidentRepository()) {
  const clock = () => new Date('2026-12-14T10:00:00.000Z');
  return { repo, service: new IncidentService(repo, { ...none, ...detection }, DEFAULT_INCIDENT_THRESHOLDS, logger, clock) };
}
const open = async (repo: InMemoryIncidentRepository, subject = 'CP1') =>
  (await repo.openOrTouch({ type: 'StationOffline', subject, stationId: subject, details: {} }, '2026-12-14T09:00:00.000Z')).incident;

describe('contracts and the domain agree', () => {
  it('the incident types in the API schema are the domain types', () => {
    expect([...IncidentTypeSchema.options].sort()).toEqual([...INCIDENT_TYPES].sort());
  });
  it('a reconcile result has an entry for each type', async () => {
    const { service } = make();
    expect(ReconcileResultSchema.parse(await service.reconcile())).toBeDefined();
  });
});

describe('IncidentService.reconcile', () => {
  it('audits each opened and resolved incident with the actor, counts them, and logs one summary line', async () => {
    let offline = [{ subject: 'CP1', stationId: 'CP1', details: {} }];
    const { service } = make({ offlineStations: async () => offline });
    await service.reconcile();
    expect(events('incident.opened')).toMatchObject([{ type: 'StationOffline', severity: 'warning', subject: 'CP1', actor: 'system' }]);
    expect(events('reconcile.completed')).toHaveLength(1);
    expect(await m.t!.total('csms.incidents.opened', { type: 'StationOffline', severity: 'warning' })).toBe(1);

    lines.length = 0;
    offline = [];
    await new Promise((r) => setTimeout(r, 5)); // lastSeenAt must be before the next run's start
    const later = new IncidentService(
      (service as unknown as { incidents: InMemoryIncidentRepository }).incidents,
      { ...none, offlineStations: async () => offline },
      DEFAULT_INCIDENT_THRESHOLDS,
      logger,
      () => new Date('2026-12-14T10:05:00.000Z'),
    );
    await later.reconcile();
    expect(events('incident.resolved')).toMatchObject([{ actor: 'system', reason: 'condition cleared' }]);
    expect(await m.t!.total('csms.incidents.resolved', { type: 'StationOffline', outcome: 'system' })).toBe(1);
  });

  it('says nothing when nothing changed', async () => {
    await make().service.reconcile();
    expect(events('reconcile.completed')).toHaveLength(0);
  });
});

describe('IncidentService.raiseInboxConflict', () => {
  it('opens one incident per key even when the same poison message is received several times', async () => {
    const { repo, service } = make();
    const c = { idempotencyKey: '1.6:CP1:conn:m1:StopTransaction', stationId: 'CP1', eventType: 'StopTransaction' };
    await service.raiseInboxConflict(c);
    await service.raiseInboxConflict(c);
    const all = await repo.list({ limit: 10 });
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ type: 'InboxConflict', severity: 'critical', subject: c.idempotencyKey, stationId: 'CP1', state: 'Open' });
    expect(events('incident.opened')).toHaveLength(1);
  });
  it('never throws, so the 422 answer does not depend on it', async () => {
    const broken = new InMemoryIncidentRepository();
    broken.openOrTouch = async () => {
      throw new Error('database down');
    };
    const { service } = make({}, broken);
    await expect(service.raiseInboxConflict({ idempotencyKey: 'k', stationId: null, eventType: null })).resolves.toBeUndefined();
    expect(events('incident.raise_failed')).toHaveLength(1);
  });
});

describe('IncidentService transitions (operator)', () => {
  it('acknowledge records who, and audits once; a second acknowledge is a no-op with no second audit line', async () => {
    const { repo, service } = make();
    const i = await open(repo);
    const a = await service.acknowledge(i.id, 'anna');
    expect(a).toMatchObject({ state: 'Acknowledged', acknowledgedBy: 'anna' });
    const b = await service.acknowledge(i.id, 'bob');
    expect(b.acknowledgedBy).toBe('anna');
    expect(events('incident.acknowledged')).toHaveLength(1);
  });

  it('resolve records who and why, counts it as an operator resolution, and the first reason stands', async () => {
    const { repo, service } = make();
    const i = await open(repo);
    await service.resolve(i.id, 'anna', 'modem replaced');
    await service.resolve(i.id, 'bob', 'something else');
    const r = (await repo.get(i.id))!;
    expect(r).toMatchObject({ state: 'Resolved', resolvedBy: 'anna', resolution: 'modem replaced' });
    expect(events('incident.resolved')).toMatchObject([{ actor: 'anna', reason: 'modem replaced' }]);
    expect(await m.t!.total('csms.incidents.resolved', { outcome: 'operator' })).toBe(1);
  });

  it('a resolved incident (also one a detector resolved) cannot be acknowledged', async () => {
    const { repo, service } = make();
    const i = await open(repo);
    await repo.resolveUntouched('StationOffline', '2026-12-14T10:00:00.000Z', '2026-12-14T10:01:00.000Z', 'system', 'condition cleared');
    await expect(service.acknowledge(i.id, 'anna')).rejects.toBeInstanceOf(IncidentStateError);
  });

  it('an unknown incident is NotFound', async () => {
    await expect(make().service.get('11111111-1111-4111-8111-111111111111')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('retries when another writer changed the row first, then applies on the fresh version', async () => {
    const { repo, service } = make();
    const i = await open(repo);
    const real = repo.update.bind(repo);
    let calls = 0;
    repo.update = async (id: string, v: number, u: IncidentUpdate, now: string) => {
      calls++;
      if (calls === 1) {
        // Someone else resolves it between our read and our write.
        await real(id, v, { state: 'Acknowledged', acknowledgedAt: now, acknowledgedBy: 'other', resolvedAt: null, resolvedBy: null, resolution: null }, now);
        return null;
      }
      return real(id, v, u, now);
    };
    const out = await service.resolve(i.id, 'anna', 'done');
    expect(calls).toBe(2);
    expect(out).toMatchObject({ state: 'Resolved', acknowledgedBy: 'other', resolvedBy: 'anna' });
  });

  it('gives up with a version conflict after repeated races', async () => {
    const { repo, service } = make();
    const i = await open(repo);
    repo.update = async () => null;
    await expect(service.acknowledge(i.id, 'anna')).rejects.toBeInstanceOf(VersionConflictError);
  });
});

describe('incident cursor', () => {
  it('round-trips and rejects anything else', () => {
    const c = { detectedAt: '2026-12-14T10:00:00.000Z', id: '11111111-1111-4111-8111-111111111111' };
    expect(decodeIncidentCursor(encodeIncidentCursor(c))).toEqual(c);
    for (const bad of ['', 'not base64 json', Buffer.from('[1,2]').toString('base64url'), Buffer.from('["x","y"]').toString('base64url')]) {
      expect(decodeIncidentCursor(bad)).toBeNull();
    }
  });
});

export type { StoredIncident };
