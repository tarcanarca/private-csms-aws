import { describe, expect, it } from 'vitest';
import { InMemoryIncidentRepository } from './in-memory.js';
import { type DetectedCondition, type IncidentDetectionRepository } from './ports.js';
import { DEFAULT_INCIDENT_THRESHOLDS, reconcile, type IncidentThresholds } from './reconcile.js';

/** A detection port whose answers the test sets, and which records the instants it was asked about. */
class FakeDetection implements IncidentDetectionRepository {
  offline: DetectedCondition[] = [];
  faulted: DetectedCondition[] = [];
  stale: DetectedCondition[] = [];
  incomplete: DetectedCondition[] = [];
  indeterminate: DetectedCondition[] = [];
  unknown: DetectedCondition[] = [];
  asked: Record<string, string> = {};
  async offlineStations(before: string) { this.asked['offline'] = before; return this.offline; }
  async faultedConnectors() { return this.faulted; }
  async staleSessions(before: string) { this.asked['stale'] = before; return this.stale; }
  async incompleteSessions(before: string) { this.asked['incomplete'] = before; return this.incomplete; }
  async indeterminateCommands() { return this.indeterminate; }
  async unknownReservations(before: string) { this.asked['unknown'] = before; return this.unknown; }
}
const cond = (subject: string, stationId: string | null = null): DetectedCondition => ({ subject, stationId, details: { subject } });

function world(thresholds: IncidentThresholds = DEFAULT_INCIDENT_THRESHOLDS) {
  const incidents = new InMemoryIncidentRepository();
  const detection = new FakeDetection();
  let t = Date.parse('2026-12-14T10:00:00.000Z');
  const clock = () => new Date(t);
  const run = (events = {}) => reconcile(incidents, detection, thresholds, clock, events);
  return { incidents, detection, run, advance: (ms: number) => void (t += ms) };
}

describe('reconcile', () => {
  it('opens an incident for each condition found, with the severity and summary of its type', async () => {
    const w = world();
    w.detection.offline = [cond('CP1', 'CP1'), cond('CP2', 'CP2')];
    w.detection.incomplete = [cond('s1', 'CP3')];
    const r = await w.run();
    expect(r.StationOffline).toEqual({ detected: 2, opened: 2, resolved: 0 });
    expect(r.SessionIncomplete).toEqual({ detected: 1, opened: 1, resolved: 0 });
    const open = await w.incidents.list({ limit: 10 });
    expect(open.map((i) => `${i.type}:${i.subject}:${i.severity}:${i.state}`).sort()).toEqual([
      'SessionIncomplete:s1:critical:Open',
      'StationOffline:CP1:warning:Open',
      'StationOffline:CP2:warning:Open',
    ]);
  });

  it('seeing the same condition again opens nothing new and refreshes lastSeenAt', async () => {
    const w = world();
    w.detection.offline = [cond('CP1', 'CP1')];
    await w.run();
    w.advance(60_000);
    const r = await w.run();
    expect(r.StationOffline).toEqual({ detected: 1, opened: 0, resolved: 0 });
    const [i] = await w.incidents.list({ limit: 10 });
    expect(i?.lastSeenAt).toBe('2026-12-14T10:01:00.000Z');
    expect(i?.detectedAt).toBe('2026-12-14T10:00:00.000Z');
  });

  it('resolves an incident, with the system as actor, when its condition no longer holds', async () => {
    const w = world();
    w.detection.offline = [cond('CP1', 'CP1'), cond('CP2', 'CP2')];
    await w.run();
    w.advance(60_000);
    w.detection.offline = [cond('CP2', 'CP2')]; // CP1 is back
    const resolvedIds: string[] = [];
    const r = await w.run({ resolved: (i: { subject: string }) => resolvedIds.push(i.subject) });
    expect(r.StationOffline).toEqual({ detected: 1, opened: 0, resolved: 1 });
    expect(resolvedIds).toEqual(['CP1']);
    const all = await w.incidents.list({ limit: 10 });
    expect(all.find((i) => i.subject === 'CP1')).toMatchObject({ state: 'Resolved', resolvedBy: 'system', resolution: 'condition cleared' });
    expect(all.find((i) => i.subject === 'CP2')?.state).toBe('Open');
  });

  it('an acknowledged incident stays acknowledged while the condition holds, and is resolved when it clears', async () => {
    const w = world();
    w.detection.offline = [cond('CP1', 'CP1')];
    await w.run();
    const [i] = await w.incidents.list({ limit: 1 });
    await w.incidents.update(i!.id, i!.rowVersion, { state: 'Acknowledged', acknowledgedAt: '2026-12-14T10:00:30.000Z', acknowledgedBy: 'anna', resolvedAt: null, resolvedBy: null, resolution: null }, 'x');
    w.advance(60_000);
    await w.run();
    expect((await w.incidents.get(i!.id))?.state).toBe('Acknowledged');
    w.advance(60_000);
    w.detection.offline = [];
    await w.run();
    expect(await w.incidents.get(i!.id)).toMatchObject({ state: 'Resolved', acknowledgedBy: 'anna', resolvedBy: 'system' });
  });

  it('a condition that returns after it was resolved opens a new incident, and the old one stays as history', async () => {
    const w = world();
    w.detection.offline = [cond('CP1', 'CP1')];
    await w.run();
    w.advance(60_000);
    w.detection.offline = [];
    await w.run();
    w.advance(60_000);
    w.detection.offline = [cond('CP1', 'CP1')];
    const r = await w.run();
    expect(r.StationOffline.opened).toBe(1);
    expect((await w.incidents.list({ limit: 10 })).map((i) => i.state).sort()).toEqual(['Open', 'Resolved']);
  });

  it('does not reopen what an operator resolved while the condition holds, for one-off subjects (a command)', async () => {
    const w = world();
    w.detection.indeterminate = [cond('cmd-1', 'CP1')];
    await w.run();
    const [i] = await w.incidents.list({ limit: 1 });
    await w.incidents.update(i!.id, i!.rowVersion, { state: 'Resolved', acknowledgedAt: null, acknowledgedBy: null, resolvedAt: '2026-12-14T10:30:00.000Z', resolvedBy: 'anna', resolution: 'checked with the driver' }, 'x');
    w.advance(60_000);
    const r = await w.run();
    expect(r.CommandIndeterminate).toEqual({ detected: 1, opened: 0, resolved: 0 });
    expect(await w.incidents.list({ limit: 10 })).toHaveLength(1);
  });

  it('does reopen for a station that went offline again after an operator resolved the earlier outage', async () => {
    const w = world();
    w.detection.offline = [cond('CP1', 'CP1')];
    await w.run();
    const [i] = await w.incidents.list({ limit: 1 });
    await w.incidents.update(i!.id, i!.rowVersion, { state: 'Resolved', acknowledgedAt: null, acknowledgedBy: null, resolvedAt: '2026-12-14T10:30:00.000Z', resolvedBy: 'anna', resolution: 'rebooted the modem' }, 'x');
    w.advance(60_000);
    const r = await w.run();
    expect(r.StationOffline.opened).toBe(1);
  });

  it('never auto-resolves InboxConflict: an operator resolves it', async () => {
    const w = world();
    await w.incidents.openOrTouch({ type: 'InboxConflict', subject: 'k1', stationId: 'CP1', details: {} }, '2026-12-14T09:00:00.000Z');
    w.advance(3_600_000);
    const r = await w.run();
    expect(r.InboxConflict).toEqual({ detected: 0, opened: 0, resolved: 0 });
    expect((await w.incidents.list({ type: 'InboxConflict', limit: 5 }))[0]?.state).toBe('Open');
  });

  it('one type clearing does not touch another type with the same subject', async () => {
    const w = world();
    w.detection.offline = [cond('CP1', 'CP1')];
    w.detection.faulted = [cond('CP1', 'CP1')];
    await w.run();
    w.advance(60_000);
    w.detection.faulted = [];
    await w.run();
    const all = await w.incidents.list({ limit: 10 });
    expect(all.find((i) => i.type === 'StationOffline')?.state).toBe('Open');
    expect(all.find((i) => i.type === 'StationFaulted')?.state).toBe('Resolved');
  });

  it('asks each detector about the instant that is its threshold before now', async () => {
    const w = world({ stationOfflineSeconds: 100, sessionStaleSeconds: 200, sequenceGapGraceSeconds: 300, reservationUnknownSeconds: 400 });
    await w.run();
    const now = Date.parse('2026-12-14T10:00:00.000Z');
    const iso = (s: number) => new Date(now - s * 1000).toISOString();
    expect(w.detection.asked).toEqual({ offline: iso(100), stale: iso(200), incomplete: iso(300), unknown: iso(400) });
  });

  it('reports every type, also those with nothing to do', async () => {
    const r = await world().run();
    expect(Object.keys(r).sort()).toEqual(['CommandIndeterminate', 'InboxConflict', 'ReservationUnknown', 'SessionIncomplete', 'SessionStale', 'StationFaulted', 'StationOffline']);
  });

  it('two runs at once leave one incident per subject', async () => {
    const w = world();
    w.detection.offline = [cond('CP1', 'CP1')];
    await Promise.all([w.run(), w.run()]);
    expect(await w.incidents.list({ limit: 10 })).toHaveLength(1);
  });
});
