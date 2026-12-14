import { createHash, timingSafeEqual } from 'node:crypto';
import {
  AcknowledgeIncidentRequestSchema,
  AuthenticateStationRequestSchema,
  AuthorizeRequestSchema,
  BootRequestSchema,
  ClaimCommandRequestSchema,
  CommandStateSchema,
  ConnectivityEventSchema,
  ReservationCapabilityReportSchema,
  CreateDriverRequestSchema,
  CreateReservationRequestSchema,
  CreateStationRequestSchema,
  EnrolTagRequestSchema,
  InboundEventEnvelopeSchema,
  RemoteStartRequestSchema,
  RemoteStopRequestSchema,
  ResolveIncidentRequestSchema,
  IncidentSeveritySchema,
  IncidentStateSchema,
  IncidentTypeSchema,
  type IncidentListViewType,
  type IncidentView,
  ReservationLifecycleSchema,
  StartTransactionRequestSchema,
  StationIdSchema,
  TransactionEventStartedRequestSchema,
  VersionedRequestSchema,
} from '@csms/contracts';
import {
  IdTagHasher,
  NotFoundError,
  TagAlreadyEnrolledError,
  VersionConflictError,
} from '@csms/domain-access';
import { DEFAULT_COMMAND_TIMINGS } from '@csms/domain-commands';
import { DEFAULT_INCIDENT_THRESHOLDS, IncidentStateError, decodeIncidentCursor, encodeIncidentCursor, type StoredIncident } from '@csms/domain-incidents';
import { DEFAULT_RESERVATION_TIMINGS } from '@csms/domain-reservations';
import { createCounter, instrumentHttpServer, type HookableApp, type Logger } from '@csms/observability';
import { StationAlreadyExistsError } from '@csms/domain-stations';
import { ConflictingEventError, decodeSessionCursor, UnknownTransactionError } from '@csms/domain-sessions';
import {
  PgAccessRepository,
  PgAuthorizationEvidenceRepository,
  PgStationCapabilityRepository,
  PgCommandRepository,
  PgIncidentDetectionRepository,
  PgIncidentRepository,
  PgInboundEventRepository,
  PgOperationsSummaryRepository,
  PgReservationRepository,
  PgSessionReadRepository,
  PgSessionRepository,
  PgStationRepository,
  PgTransactionEventRepository,
  type Pool,
} from '@csms/persistence';
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { ZodError, z } from 'zod';
import type { ControlConfig } from './config.js';
import { AccessService } from './access-service.js';
import {
  ClaimRejectedError,
  CommandService,
  ConflictingIdempotencyKeyError,
  SessionNotActiveError,
  StartAlreadyPendingError,
  TagNotEligibleError,
  UnsupportedTargetError,
} from './command-service.js';
import { InboundEventService } from './inbound-event-service.js';
import { SessionQueryService } from './session-query-service.js';
import { SessionService } from './session-service.js';
import { TransactionEventService } from './transaction-event-service.js';
import { ReservationCapabilityService } from './reservation-capability-service.js';
import {
  ConflictingReservationKeyError,
  REFUSAL_HTTP,
  ReservationNotCancellableError,
  ReservationRefusedError,
  ReservationService,
} from './reservation-service.js';
import { DEFAULT_ACTOR, IncidentService } from './incident-service.js';
import { OperationsService } from './operations-service.js';
import { StationService } from './station-service.js';

/** Same idempotency key with a different payload: never overwritten, answered 422 and dead-lettered (architecture section 7). */
const inboxPayloadConflicts = createCounter('csms.inbox.payload_conflict', 'Inbound events that reused an idempotency key with another payload');

function tokenMatches(header: string | undefined, expected: string): boolean {
  const presented = header?.startsWith('Bearer ') ? header.slice(7) : '';
  const a = createHash('sha256').update(presented).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

const DEPENDENCY_CODES = new Set(['ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE']);
function isDependencyFailure(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  const code = e.code ?? '';
  return (
    DEPENDENCY_CODES.has(code) ||
    /^(08|53|57)/.test(code) ||
    /timeout exceeded when trying to connect|Connection terminated|Failed to commit/i.test(e.message ?? '')
  );
}

export function buildApp(deps: {
  pool: Pool;
  config: Pick<ControlConfig, 'internalApiToken' | 'operatorApiToken' | 'policy' | 'idTagPepper'> &
    Partial<Pick<ControlConfig, 'commandTimings' | 'authorizationEvidenceWindowMs' | 'reservationsEnabled' | 'reservationExpiryMinSeconds' | 'reservationExpiryMaxSeconds' | 'incidentThresholds'>>;
  logger: Logger;
  clock?: () => Date;
}): FastifyInstance {
  const { pool, config, logger } = deps;
  const service = new StationService(new PgStationRepository(pool), config.policy, deps.clock);
  const reservationRepo = new PgReservationRepository(pool);
  const access = new AccessService(new PgAccessRepository(pool), new IdTagHasher(config.idTagPepper), {
    evidence: new PgAuthorizationEvidenceRepository(pool),
    reservations: reservationRepo,
    ...(config.authorizationEvidenceWindowMs !== undefined && { evidenceWindowMs: config.authorizationEvidenceWindowMs }),
    ...(deps.clock && { clock: deps.clock }),
  });
  const timings = config.commandTimings ?? DEFAULT_COMMAND_TIMINGS;
  const observation = { matchWindowMs: timings.matchWindowMs, clock: deps.clock ?? (() => new Date()) };
  const sessions = new SessionService(new PgSessionRepository(pool), access, logger, observation);
  const transactionEvents = new TransactionEventService(new PgTransactionEventRepository(pool), access, logger, observation);
  const inbound = new InboundEventService(new PgInboundEventRepository(pool), logger, observation);
  const commands = new CommandService(
    new PgCommandRepository(pool),
    access,
    new PgStationRepository(pool),
    new PgSessionReadRepository(pool),
    timings,
    logger,
    deps.clock,
  );
  const reservationCapability = new ReservationCapabilityService(
    new PgStationCapabilityRepository(pool),
    new PgStationRepository(pool),
    config.policy,
    deps.clock,
    reservationRepo,
  );
  const reservationService = new ReservationService(reservationRepo, access, new PgStationRepository(pool), config.policy, logger, {
    enabled: config.reservationsEnabled ?? false,
    timings: {
      expiryMinSeconds: config.reservationExpiryMinSeconds ?? DEFAULT_RESERVATION_TIMINGS.expiryMinSeconds,
      expiryMaxSeconds: config.reservationExpiryMaxSeconds ?? DEFAULT_RESERVATION_TIMINGS.expiryMaxSeconds,
    },
    ...(deps.clock && { clock: deps.clock }),
  });
  const sessionQueries = new SessionQueryService(new PgSessionReadRepository(pool));
  const incidentService = new IncidentService(
    new PgIncidentRepository(pool),
    new PgIncidentDetectionRepository(pool),
    config.incidentThresholds ?? DEFAULT_INCIDENT_THRESHOLDS,
    logger,
    deps.clock,
  );
  const operations = new OperationsService(new PgOperationsSummaryRepository(pool), config.policy, deps.clock);
  const app = Fastify({
    loggerInstance: logger as unknown as FastifyBaseLogger,
    bodyLimit: 64 * 1024,
    // Load balancer health checks would otherwise log two lines per probe.
    logController: new LogController({ disableRequestLogging: (req) => req.url === '/healthz' }),
  });

  // An empty body with content-type: application/json is `{}` (sweep and remote-stop have no required fields).
  // Anything else goes through Fastify's own parser, which keeps the strict JSON and prototype-poisoning handling.
  const strictJson = app.getDefaultJsonParser('error', 'error');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    if (body === '') return done(null, {});
    strictJson(req, body as string, done);
  });
  // First hook: every request, including a refused one, runs in a SERVER span that continues the caller's trace (ADR 0010).
  instrumentHttpServer(app as unknown as HookableApp);
  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0] ?? '';
    const expected = path.startsWith('/internal/')
      ? config.internalApiToken
      : path.startsWith('/api/')
        ? config.operatorApiToken
        : null;
    if (expected !== null && !tokenMatches(req.headers.authorization, expected)) {
      await reply.code(401).send({ error: { code: 'unauthorized', message: 'Missing or invalid bearer token' } });
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({ error: { code: 'invalid_request', message: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') } });
    }
    if (err instanceof StationAlreadyExistsError) {
      return reply.code(409).send({ error: { code: 'station_exists', message: err.message } });
    }
    if (err instanceof TagAlreadyEnrolledError) {
      return reply.code(409).send({ error: { code: 'tag_exists', message: err.message } });
    }
    if (err instanceof VersionConflictError) {
      return reply.code(409).send({ error: { code: 'version_conflict', message: err.message } });
    }
    if (err instanceof UnknownTransactionError) {
      return reply.code(409).send({ error: { code: 'unknown_transaction', message: err.message } });
    }
    if (err instanceof ConflictingEventError) {
      inboxPayloadConflicts.add(1);
      req.log.warn({ event: 'inbox.payload_conflict', err: err.message }, 'conflicting inbound event');
      // An operator decides what a contradicting duplicate means (ADR 0010 D8). Never throws, never delays the answer.
      const body = (req.body ?? {}) as { idempotencyKey?: unknown; stationId?: unknown; eventType?: unknown };
      if (typeof body.idempotencyKey === 'string' && body.idempotencyKey.length >= 1 && body.idempotencyKey.length <= 300) {
        const station = StationIdSchema.safeParse(body.stationId);
        void incidentService.raiseInboxConflict({
          idempotencyKey: body.idempotencyKey,
          stationId: station.success ? station.data : null,
          eventType: typeof body.eventType === 'string' && /^[A-Za-z]{1,40}$/.test(body.eventType) ? body.eventType : null,
        });
      }
      return reply.code(422).send({ error: { code: 'conflicting_event', message: err.message } });
    }
    if (err instanceof IncidentStateError) {
      return reply.code(409).send({ error: { code: 'incident_resolved', message: err.message } });
    }
    if (err instanceof TagNotEligibleError) {
      return reply.code(422).send({ error: { code: 'tag_not_eligible', message: err.message } });
    }
    if (err instanceof UnsupportedTargetError) {
      return reply.code(422).send({ error: { code: 'unsupported_target', message: err.message } });
    }
    if (err instanceof ConflictingIdempotencyKeyError) {
      return reply.code(422).send({ error: { code: 'idempotency_key_conflict', message: err.message } });
    }
    if (err instanceof StartAlreadyPendingError) {
      return reply.code(409).send({ error: { code: 'start_already_pending', message: err.message } });
    }
    if (err instanceof SessionNotActiveError) {
      return reply.code(409).send({ error: { code: 'session_not_active', message: err.message } });
    }
    if (err instanceof ReservationRefusedError) {
      const { status, code } = REFUSAL_HTTP[err.refusal];
      return reply.code(status).send({ error: { code, message: err.message } });
    }
    if (err instanceof ReservationNotCancellableError) {
      return reply.code(409).send({ error: { code: 'reservation_not_cancellable', message: err.message } });
    }
    if (err instanceof ConflictingReservationKeyError) {
      return reply.code(422).send({ error: { code: 'idempotency_key_conflict', message: err.message } });
    }
    if (err instanceof ClaimRejectedError) {
      return reply.code(409).send({ error: { code: err.code, message: err.message } });
    }
    if (err instanceof NotFoundError) {
      return reply.code(404).send({ error: { code: 'not_found', message: err.message } });
    }
    const statusCode = (err as { statusCode?: number }).statusCode;
    if (statusCode !== undefined && statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({ error: { code: 'bad_request', message: (err as Error).message } });
    }
    req.log.error({ err }, 'request failed');
    if (isDependencyFailure(err)) {
      return reply.code(503).send({ error: { code: 'dependency_unavailable', message: 'Database unavailable' } });
    }
    return reply.code(500).send({ error: { code: 'internal_error', message: 'Internal error' } });
  });

  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/readyz', async (_req, reply) => {
    try {
      await pool.query('SELECT 1');
      return { status: 'ready' };
    } catch {
      return reply.code(503).send({ status: 'not_ready' });
    }
  });

  // ----- Internal API (Gateway) -----
  app.post('/internal/stations/authenticate', async (req) => {
    const body = AuthenticateStationRequestSchema.parse(req.body);
    return { authenticated: await service.authenticate(body.stationId, body.password) };
  });

  app.post('/internal/ocpp/boot', async (req) => {
    const body = BootRequestSchema.parse(req.body);
    return service.boot(body);
  });

  app.post('/internal/stations/:stationId/connectivity', async (req, reply) => {
    const { stationId } = z.object({ stationId: StationIdSchema }).parse(req.params);
    const body = ConnectivityEventSchema.parse(req.body);
    const result = await service.recordConnectivity(stationId, body);
    if (!result) {
      return reply.code(404).send({ error: { code: 'not_found', message: 'Station not found' } });
    }
    if (body.event === 'disconnected') {
      // Best effort: the evidence of a closed connection can never match a start on another connection, and it expires
      // by itself. Failing the report would only make the gateway retry a disconnect that already happened.
      await access.invalidateEvidence(stationId, body.connectionId).catch((err: unknown) =>
        req.log.warn({ stationId, err: err instanceof Error ? err.message : String(err) }, 'could not close authorization evidence'),
      );
    }
    return result;
  });

  // Gateway: what a post-boot probe found. 404 for an unknown station. `applied: false` is a normal answer (stale or resent).
  app.post('/internal/stations/:stationId/reservation-capability', async (req, reply) => {
    const { stationId } = z.object({ stationId: StationIdSchema }).parse(req.params);
    const result = await reservationCapability.record(stationId, ReservationCapabilityReportSchema.parse(req.body));
    if (!result) return reply.code(404).send({ error: { code: 'not_found', message: 'Station not found' } });
    return result;
  });

  app.post('/internal/ocpp/authorize', async (req) => {
    const body = AuthorizeRequestSchema.parse(req.body);
    return access.authorize(body);
  });

  app.post('/internal/ocpp/start-transaction', async (req) => {
    const body = StartTransactionRequestSchema.parse(req.body);
    return sessions.startTransaction(body);
  });

  // OCPP 2.0.1 TransactionEvent Started (sync, ADR 0007 T8). Updated/Ended arrive through /internal/ocpp/events.
  app.post('/internal/ocpp/transaction-event', async (req) => {
    const body = TransactionEventStartedRequestSchema.parse(req.body);
    return transactionEvents.started(body);
  });

  // Called by the Event Processor. 200: done (incl. duplicate/stale), 409: retry later, 400/422: dead-letter.
  // An envelope is slightly larger than the 64 KiB OCPP frame it came from.
  app.post('/internal/ocpp/events', { bodyLimit: 256 * 1024 }, async (req) => {
    const body = InboundEventEnvelopeSchema.parse(req.body);
    return { outcome: await inbound.process(body) };
  });

  // Gateway: fenced claim of a Queued command. The response carries the raw idTag of a remote start: never log it.
  app.post('/internal/commands/:id/claim', async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    return commands.claim(id, ClaimCommandRequestSchema.parse(req.body));
  });
  app.get('/internal/stations/:stationId/commands', async (req) => {
    const { stationId } = z.object({ stationId: StationIdSchema }).parse(req.params);
    z.object({ state: z.literal('Queued') }).parse(req.query);
    return { items: await commands.internalListQueuedForStation(stationId) };
  });
  // One detector run (ADR 0010 D8, D9). Idempotent and safe on several Coordinator replicas; it never changes a session.
  app.post('/internal/operations/reconcile', async () => incidentService.reconcile());
  // The counts behind the operational gauges. The Coordinator is the single emitter (ADR 0010 D5).
  app.get('/internal/operations/summary', async () => operations.summary());
  // The Coordinator's sweep also closes reservations past their expiry (ADR 0009 D11).
  app.post('/internal/commands/sweep', async () => ({ ...(await commands.sweep()), reservationsExpired: await reservationService.sweepExpired() }));
  app.get('/internal/commands/:id', async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const c = await commands.internalGet(id);
    if (!c) return reply.code(404).send({ error: { code: 'not_found', message: 'Command not found' } });
    return c;
  });

  // ----- Operator API -----
  app.post('/api/v1/stations', async (req, reply) => {
    const body = CreateStationRequestSchema.parse(req.body);
    const { station, password } = await service.createStation(body);
    // The password is shown exactly once; only its hash is stored.
    return reply.code(201).send({ ...station, password });
  });

  // Reservation capability and slot capacity (ADR 0009). `basis: last_known` means the station is not online now.
  app.get('/api/v1/stations/:stationId/reservation-capacity', async (req, reply) => {
    const { stationId } = z.object({ stationId: StationIdSchema }).parse(req.params);
    const status = await reservationCapability.status(stationId);
    if (!status) return reply.code(404).send({ error: { code: 'not_found', message: 'Station not found' } });
    return status;
  });

  app.get('/api/v1/stations/:stationId', async (req, reply) => {
    const { stationId } = z.object({ stationId: StationIdSchema }).parse(req.params);
    const station = await service.getStation(stationId);
    if (!station) return reply.code(404).send({ error: { code: 'not_found', message: 'Station not found' } });
    return station;
  });

  app.get('/api/v1/stations', async (req) => {
    const q = z
      .object({ limit: z.coerce.number().int().min(1).max(200).default(50), after: StationIdSchema.optional() })
      .parse(req.query);
    return { items: await service.list(q.limit, q.after) };
  });

  // Drivers and tags. State changes use optimistic row versions (L2): send the rowVersion you last read.
  const idParam = z.object({ id: z.string().uuid() });
  const page = z.object({
    limit: z.coerce.number().int().min(1).max(200).default(50),
    after: z.string().uuid().optional(),
  });
  const notFound = (what: string) => ({ error: { code: 'not_found', message: `${what} not found` } });

  app.post('/api/v1/drivers', async (req, reply) => {
    const body = CreateDriverRequestSchema.parse(req.body);
    return reply.code(201).send(await access.createDriver(body.displayName));
  });
  app.get('/api/v1/drivers', async (req) => {
    const q = page.parse(req.query);
    return { items: await access.listDrivers(q.limit, q.after) };
  });
  app.get('/api/v1/drivers/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const driver = await access.getDriver(id);
    if (!driver) return reply.code(404).send(notFound('Driver'));
    return { ...driver, tags: await access.listTags(id) };
  });
  app.post('/api/v1/drivers/:id/deactivate', async (req) => {
    const { id } = idParam.parse(req.params);
    const { rowVersion } = VersionedRequestSchema.parse(req.body);
    return access.deactivateDriver(id, rowVersion);
  });
  app.post('/api/v1/drivers/:id/tags', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { idTag } = EnrolTagRequestSchema.parse(req.body);
    return reply.code(201).send(await access.enrolTag(id, idTag));
  });
  app.post('/api/v1/tags/:id/block', async (req) => {
    const { id } = idParam.parse(req.params);
    const { rowVersion } = VersionedRequestSchema.parse(req.body);
    return access.setTagBlocked(id, true, rowVersion);
  });
  app.post('/api/v1/tags/:id/unblock', async (req) => {
    const { id } = idParam.parse(req.params);
    const { rowVersion } = VersionedRequestSchema.parse(req.body);
    return access.setTagBlocked(id, false, rowVersion);
  });

  // Operational incidents (ADR 0010 D8). The shared operator token names no person, so `actor` is for the audit trail only.
  const incidentView = (i: StoredIncident): IncidentView => ({ ...i });
  app.get('/api/v1/incidents', async (req): Promise<IncidentListViewType> => {
    const q = z
      .object({
        limit: z.coerce.number().int().min(1).max(200).default(50),
        before: z
          .string()
          .transform((raw, ctx) => decodeIncidentCursor(raw) ?? (ctx.addIssue({ code: 'custom', message: 'invalid cursor' }), z.NEVER))
          .optional(),
        state: IncidentStateSchema.optional(),
        type: IncidentTypeSchema.optional(),
        severity: IncidentSeveritySchema.optional(),
        stationId: StationIdSchema.optional(),
      })
      .parse(req.query);
    const rows = await incidentService.list({
      limit: q.limit,
      ...(q.before !== undefined && { before: q.before }),
      ...(q.state !== undefined && { state: q.state }),
      ...(q.type !== undefined && { type: q.type }),
      ...(q.severity !== undefined && { severity: q.severity }),
      ...(q.stationId !== undefined && { stationId: q.stationId }),
    });
    const last = rows.at(-1);
    return { items: rows.map(incidentView), nextBefore: last && rows.length === q.limit ? encodeIncidentCursor(last) : null };
  });
  app.get('/api/v1/incidents/:id', async (req) => incidentView(await incidentService.get(idParam.parse(req.params).id)));
  app.post('/api/v1/incidents/:id/acknowledge', async (req) => {
    const { id } = idParam.parse(req.params);
    const body = AcknowledgeIncidentRequestSchema.parse(req.body ?? {});
    return incidentView(await incidentService.acknowledge(id, body.actor ?? DEFAULT_ACTOR));
  });
  app.post('/api/v1/incidents/:id/resolve', async (req) => {
    const { id } = idParam.parse(req.params);
    const body = ResolveIncidentRequestSchema.parse(req.body ?? {});
    return incidentView(await incidentService.resolve(id, body.actor ?? DEFAULT_ACTOR, body.reason));
  });

  // Sessions and connectors (read-only).
  app.get('/api/v1/sessions', async (req) => {
    const q = z
      .object({
        limit: z.coerce.number().int().min(1).max(200).default(50),
        // Opaque keyset cursor from `nextBefore` (ADR 0007 R1).
        before: z
          .string()
          .transform((raw, ctx) => decodeSessionCursor(raw) ?? (ctx.addIssue({ code: 'custom', message: 'invalid cursor' }), z.NEVER))
          .optional(),
        stationId: StationIdSchema.optional(),
        state: z.enum(['Active', 'Completed']).optional(),
      })
      .parse(req.query);
    return sessionQueries.list({
      limit: q.limit,
      ...(q.before !== undefined && { before: q.before }),
      ...(q.stationId !== undefined && { stationId: q.stationId }),
      ...(q.state !== undefined && { state: q.state }),
    });
  });
  app.get('/api/v1/sessions/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const s = await sessionQueries.get(id);
    if (!s) return reply.code(404).send(notFound('Session'));
    return s;
  });
  app.get('/api/v1/stations/:stationId/connectors', async (req, reply) => {
    const { stationId } = z.object({ stationId: StationIdSchema }).parse(req.params);
    const items = await sessionQueries.connectors(stationId);
    if (!items) return reply.code(404).send(notFound('Station'));
    return { items };
  });

  // Remote commands (ADR 0008). The idempotency key is scoped per target so equal keys on different targets do not collide.
  const idempotencyKey = z.string().min(1).max(200);
  const keyHeader = (req: { headers: Record<string, unknown> }) =>
    z.object({ 'idempotency-key': idempotencyKey }).parse(req.headers)['idempotency-key'];
  app.post('/api/v1/stations/:stationId/commands/remote-start', async (req, reply) => {
    const { stationId } = z.object({ stationId: StationIdSchema }).parse(req.params);
    const key = keyHeader(req);
    const body = RemoteStartRequestSchema.parse(req.body);
    const { command, created } = await commands.createRemoteStart(stationId, `start:${stationId}:${key}`, body);
    return reply.code(created ? 201 : 200).send(command);
  });
  app.post('/api/v1/sessions/:id/remote-stop', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const key = keyHeader(req);
    const body = RemoteStopRequestSchema.parse(req.body ?? {});
    const { command, created } = await commands.createRemoteStop(id, `stop:${id}:${key}`, body);
    return reply.code(created ? 201 : 200).send(command);
  });
  app.get('/api/v1/commands/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const c = await commands.getCommand(id);
    if (!c) return reply.code(404).send(notFound('Command'));
    return c;
  });
  app.get('/api/v1/commands', async (req) => {
    const q = z.object({ stationId: StationIdSchema.optional(), state: CommandStateSchema.optional() }).parse(req.query);
    return {
      items: await commands.listCommands({
        ...(q.stationId !== undefined && { stationId: q.stationId }),
        ...(q.state !== undefined && { state: q.state }),
      }),
    };
  });

  // Reservations (ADR 0009). Creating needs RESERVATIONS_ENABLED; reading does not.
  app.post('/api/v1/stations/:stationId/reservations', async (req, reply) => {
    const { stationId } = z.object({ stationId: StationIdSchema }).parse(req.params);
    const key = keyHeader(req);
    const body = CreateReservationRequestSchema.parse(req.body);
    const { reservation, created } = await reservationService.create(stationId, `reserve:${stationId}:${key}`, body);
    return reply.code(created ? 201 : 200).send(reservation);
  });
  app.post('/api/v1/reservations/:id/cancel', async (req) => {
    const { id } = idParam.parse(req.params);
    return reservationService.cancel(id);
  });
  app.get('/api/v1/reservations/:id', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const r = await reservationService.get(id);
    if (!r) return reply.code(404).send(notFound('Reservation'));
    return r;
  });
  app.get('/api/v1/reservations', async (req) => {
    const q = z
      .object({
        stationId: StationIdSchema.optional(),
        driverId: z.string().uuid().optional(),
        lifecycle: ReservationLifecycleSchema.optional(),
        limit: z.coerce.number().int().min(1).max(200).default(100),
      })
      .parse(req.query);
    return {
      items: await reservationService.list(
        {
          ...(q.stationId !== undefined && { stationId: q.stationId }),
          ...(q.driverId !== undefined && { driverId: q.driverId }),
          ...(q.lifecycle !== undefined && { lifecycle: q.lifecycle }),
        },
        q.limit,
      ),
    };
  });
  return app;
}
