import { randomUUID } from 'node:crypto';
import { INCIDENT_CATALOG, type StoredIncident } from './incident.js';
import type { IncidentListFilter, IncidentRepository, IncidentUpdate, NewIncident } from './ports.js';
import type { OpenIncidentCount } from './summary.js';

/**
 * In-memory implementation of the incident port, for unit tests (rule P1, ADR 0003). It keeps the one rule the database
 * enforces with a partial unique index: one unresolved incident per (type, subject).
 */
export class InMemoryIncidentRepository implements IncidentRepository {
  readonly rows = new Map<string, StoredIncident>();

  async openOrTouch(n: NewIncident, now: string): Promise<{ incident: StoredIncident; created: boolean }> {
    const existing = [...this.rows.values()].find((r) => r.type === n.type && r.subject === n.subject && r.state !== 'Resolved');
    if (existing) {
      const touched = { ...existing, lastSeenAt: now, details: n.details };
      this.rows.set(existing.id, touched);
      return { incident: touched, created: false };
    }
    const info = INCIDENT_CATALOG[n.type];
    const incident: StoredIncident = {
      id: randomUUID(),
      type: n.type,
      severity: info.severity,
      subject: n.subject,
      stationId: n.stationId,
      state: 'Open',
      summary: info.summary,
      details: n.details,
      detectedAt: now,
      lastSeenAt: now,
      acknowledgedAt: null,
      acknowledgedBy: null,
      resolvedAt: null,
      resolvedBy: null,
      resolution: null,
      rowVersion: 1,
    };
    this.rows.set(incident.id, incident);
    return { incident, created: true };
  }

  async resolveUntouched(type: StoredIncident['type'], runStartedAt: string, now: string, by: string, reason: string): Promise<StoredIncident[]> {
    const out: StoredIncident[] = [];
    for (const r of this.rows.values()) {
      if (r.type !== type || r.state === 'Resolved' || r.lastSeenAt >= runStartedAt) continue;
      const next = { ...r, state: 'Resolved' as const, resolvedAt: now, resolvedBy: by, resolution: reason, rowVersion: r.rowVersion + 1 };
      this.rows.set(r.id, next);
      out.push(next);
    }
    return out;
  }

  async operatorResolvedSubjects(type: StoredIncident['type'], subjects: string[]): Promise<Set<string>> {
    const wanted = new Set(subjects);
    return new Set(
      [...this.rows.values()].filter((r) => r.type === type && r.state === 'Resolved' && r.resolvedBy !== 'system' && wanted.has(r.subject)).map((r) => r.subject),
    );
  }

  async get(id: string): Promise<StoredIncident | null> {
    return this.rows.get(id) ?? null;
  }

  async list(f: IncidentListFilter): Promise<StoredIncident[]> {
    return [...this.rows.values()]
      .filter((r) => (!f.state || r.state === f.state) && (!f.type || r.type === f.type) && (!f.severity || r.severity === f.severity) && (!f.stationId || r.stationId === f.stationId))
      .sort((a, b) => (a.detectedAt === b.detectedAt ? b.id.localeCompare(a.id) : b.detectedAt.localeCompare(a.detectedAt)))
      .filter((r) => !f.before || r.detectedAt < f.before.detectedAt || (r.detectedAt === f.before.detectedAt && r.id < f.before.id))
      .slice(0, f.limit);
  }

  async update(id: string, expectedRowVersion: number, u: IncidentUpdate, _now: string): Promise<StoredIncident | null> {
    const r = this.rows.get(id);
    if (!r || r.rowVersion !== expectedRowVersion) return null;
    const next = { ...r, ...u, rowVersion: r.rowVersion + 1 };
    this.rows.set(id, next);
    return next;
  }

  async countOpen(): Promise<OpenIncidentCount[]> {
    const counts = new Map<string, OpenIncidentCount>();
    for (const r of this.rows.values()) {
      if (r.state === 'Resolved') continue;
      const key = `${r.type}/${r.severity}`;
      const c = counts.get(key) ?? { type: r.type, severity: r.severity, count: 0 };
      c.count++;
      counts.set(key, c);
    }
    return [...counts.values()];
  }
}
