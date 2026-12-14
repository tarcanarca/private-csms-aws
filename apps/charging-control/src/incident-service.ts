import { NotFoundError, VersionConflictError } from '@csms/domain-access';
import {
  INCIDENT_CATALOG,
  acknowledge,
  reconcile,
  resolve,
  type IncidentDetectionRepository,
  type IncidentListFilter,
  type IncidentRepository,
  type IncidentThresholds,
  type ReconcileResult,
  type StoredIncident,
  type TransitionResult,
} from '@csms/domain-incidents';
import { createCounter, type Logger } from '@csms/observability';

/** type, severity of an incident a detector or an event opened. */
const incidentsOpened = createCounter('csms.incidents.opened', 'Operational incidents opened');
/** outcome: `system` (a detector saw the condition clear) or `operator`. */
const incidentsResolved = createCounter('csms.incidents.resolved', 'Operational incidents resolved');

export const DEFAULT_ACTOR = 'operator';
const MAX_ATTEMPTS = 3;

/**
 * Operational incidents (ADR 0010 D8 to D9): the detector run, the one incident raised from an event, and the operator's
 * acknowledge and resolve. Every transition writes an audit log line with who did it.
 */
export class IncidentService {
  constructor(
    private readonly incidents: IncidentRepository,
    private readonly detection: IncidentDetectionRepository,
    private readonly thresholds: IncidentThresholds,
    private readonly logger: Logger,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** One detector run. It reads facts and writes incidents only; it never changes a session, command or reservation. */
  async reconcile(): Promise<ReconcileResult> {
    const result = await reconcile(this.incidents, this.detection, this.thresholds, this.clock, {
      opened: (i) => this.auditOpened(i, 'system'),
      resolved: (i) => {
        incidentsResolved.add(1, { type: i.type, outcome: 'system' });
        this.logger.info({ event: 'incident.resolved', incidentId: i.id, type: i.type, subject: i.subject, actor: i.resolvedBy, reason: i.resolution }, 'incident resolved');
      },
    });
    const opened = Object.values(result).reduce((n, r) => n + r.opened, 0);
    const resolved = Object.values(result).reduce((n, r) => n + r.resolved, 0);
    if (opened + resolved > 0) this.logger.info({ event: 'reconcile.completed', opened, resolved, byType: result }, 'reconciliation changed incidents');
    return result;
  }

  /**
   * An inbound event reused an idempotency key with another payload. Unlike the detectors this is raised where it happens: the
   * conflict is a fact about one delivery, not a state to look for later. An operator resolves it. Never throws: the 422 answer
   * (and its dead-lettering) must not depend on this write.
   */
  async raiseInboxConflict(c: { idempotencyKey: string; stationId: string | null; eventType: string | null }): Promise<void> {
    try {
      const { incident, created } = await this.incidents.openOrTouch(
        { type: 'InboxConflict', subject: c.idempotencyKey, stationId: c.stationId, details: { idempotencyKey: c.idempotencyKey, eventType: c.eventType } },
        this.clock().toISOString(),
      );
      if (created) this.auditOpened(incident, 'system');
    } catch (err) {
      this.logger.error({ event: 'incident.raise_failed', type: 'InboxConflict', err: (err as Error).message }, 'could not record the conflict as an incident');
    }
  }

  list(filter: IncidentListFilter): Promise<StoredIncident[]> {
    return this.incidents.list(filter);
  }

  async get(id: string): Promise<StoredIncident> {
    const i = await this.incidents.get(id);
    if (!i) throw new NotFoundError('incident');
    return i;
  }

  async acknowledge(id: string, actor: string): Promise<StoredIncident> {
    const now = this.clock().toISOString();
    const { incident, changed } = await this.transition(id, (i) => acknowledge(i, actor, now), now);
    if (changed) this.logger.info({ event: 'incident.acknowledged', incidentId: id, type: incident.type, subject: incident.subject, actor }, 'incident acknowledged');
    return incident;
  }

  async resolve(id: string, actor: string, reason: string): Promise<StoredIncident> {
    const now = this.clock().toISOString();
    const { incident, changed } = await this.transition(id, (i) => resolve(i, actor, reason, now), now);
    if (changed) {
      incidentsResolved.add(1, { type: incident.type, outcome: 'operator' });
      this.logger.info({ event: 'incident.resolved', incidentId: id, type: incident.type, subject: incident.subject, actor, reason }, 'incident resolved');
    }
    return incident;
  }

  /** Optimistic update (rule L2): re-read and re-apply when another writer got there first. A request that is already satisfied is not an error. */
  private async transition(id: string, apply: (i: StoredIncident) => TransitionResult, now: string): Promise<TransitionResult> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const current = await this.get(id);
      const next = apply(current);
      if (!next.changed) return { incident: current, changed: false };
      const saved = await this.incidents.update(
        id,
        current.rowVersion,
        {
          state: next.incident.state,
          acknowledgedAt: next.incident.acknowledgedAt,
          acknowledgedBy: next.incident.acknowledgedBy,
          resolvedAt: next.incident.resolvedAt,
          resolvedBy: next.incident.resolvedBy,
          resolution: next.incident.resolution,
        },
        now,
      );
      if (saved) return { incident: saved, changed: true };
    }
    throw new VersionConflictError('incident');
  }

  private auditOpened(i: StoredIncident, actor: string): void {
    incidentsOpened.add(1, { type: i.type, severity: i.severity });
    this.logger.info(
      { event: 'incident.opened', incidentId: i.id, type: i.type, severity: i.severity, subject: i.subject, stationId: i.stationId, actor },
      'incident opened',
    );
  }
}

export { INCIDENT_CATALOG };
