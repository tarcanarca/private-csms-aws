import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { StationIdSchema } from '@csms/contracts';
import type { Logger } from '@csms/observability';
import { SUBPROTOCOL_16, ErrorCode as ErrorCode16, parseFrame as parseFrame16, serializeCallError as serializeCallError16 } from '@csms/ocpp-1.6';
import { SUBPROTOCOL_201, ErrorCode as ErrorCode201, parseFrame as parseFrame201, serializeCallError as serializeCallError201 } from '@csms/ocpp-2.0.1';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { GatewayConfig } from './config.js';
import { connectionsTotal, registerGatewayGauges } from './metrics.js';
import { ControlUnavailableError, type ControlPort } from './control-client.js';
import type { InboundPublisher } from '@csms/messaging';
import type { ConnectivityReporter } from './connectivity-reporter.js';
import { Ocpp16Session } from './session.js';
import { Ocpp201Session } from './session-201.js';
import { PendingCalls } from './pending-calls.js';
import type { SessionOptions, StationSession } from './station-session.js';

const CLOSE_SUPERSEDED = 4000;

export type Subprotocol = typeof SUBPROTOCOL_16 | typeof SUBPROTOCOL_201;
const SUPPORTED_SUBPROTOCOLS: readonly string[] = [SUBPROTOCOL_16, SUBPROTOCOL_201];

/** The first supported subprotocol in the station's own order, or null (ADR 0007 T1). */
export function selectSubprotocol(offered: Iterable<string>): Subprotocol | null {
  for (const p of offered) if (SUPPORTED_SUBPROTOCOLS.includes(p)) return p as Subprotocol;
  return null;
}

/**
 * A local connection as seen by command delivery. `epoch` is the Control-issued fencing epoch of this connection,
 * or null until it is known (set by `GatewayServer.setEpoch`).
 */
export interface ConnectionHandle {
  readonly connectionId: string;
  readonly protocol: Subprotocol;
  readonly epoch: number | null;
  /** Writes one frame. Throws when the socket is not open. */
  send(frame: string): void;
  readonly pendingCalls: PendingCalls;
}
/** One new connection as seen by the ownership flow. */
export interface ConnectionContext {
  stationId: string;
  connectionId: string;
  /** Records the fencing epoch on this connection; false when it is no longer the station's current one. */
  setEpoch(epoch: number): boolean;
  /** Closes the socket (4000 = superseded). */
  close(code: number, reason: string): void;
  isOpen(): boolean;
}
/**
 * Cross-instance ownership hooks (ADR 0008), kept narrow so the server is testable without Redis. When present, the
 * lifecycle owns the `connected` report (it needs Control's answer); the server still reports heartbeat/disconnect.
 */
export interface ConnectionLifecycle {
  /** Must not throw and must not block: runs beside the OCPP reply path. */
  onConnected(ctx: ConnectionContext): void;
  onClosed(stationId: string, connectionId: string): void;
  /** Graceful drain: release leases, unsubscribe, close clients. */
  stop(): Promise<void>;
}
/**
 * Actions the server triggers on protocol events. Each must not throw and must not block: it runs beside the OCPP reply
 * path, after the reply was written.
 */
export interface GatewayHooks {
  /** A BootNotification was Accepted and its CALLRESULT is on the socket (ADR 0009 D9: the capability probe starts here). */
  onBootAccepted?(stationId: string, connectionId: string): void;
}
/** What CommandDelivery needs from the server. */

export interface ConnectionDirectory {
  getConnection(stationId: string): ConnectionHandle | undefined;
}
class Connection implements ConnectionHandle {
  epoch: number | null = null;
  readonly pendingCalls = new PendingCalls();
  constructor(
    readonly connectionId: string,
    readonly protocol: Subprotocol,
    private readonly ws: WebSocket,
  ) {}
  send(frame: string): void {
    if (this.ws.readyState !== this.ws.OPEN) throw new Error('Socket is not open');
    this.ws.send(frame);
  }
}
// Cheap pre-check so CALLs (the common case) are not parsed twice: only frames starting [3 or [4 are candidates.
const RESPONSE_FRAME = /^\s*\[\s*[34]\s*,/;
const PROTOCOLS: Record<
  Subprotocol,
  { session: (o: SessionOptions) => StationSession; internalError: () => string; parseFrame: (raw: string) => ReturnType<typeof parseFrame16> | ReturnType<typeof parseFrame201> }
> = {
  [SUBPROTOCOL_16]: {
    parseFrame: parseFrame16,
    session: (o) => new Ocpp16Session(o),
    internalError: () => serializeCallError16(null, ErrorCode16.InternalError, 'Internal error'),
  },
  [SUBPROTOCOL_201]: {
    parseFrame: parseFrame201,
    session: (o) => new Ocpp201Session(o),
    internalError: () => serializeCallError201(null, ErrorCode201.InternalError, 'Internal error'),
  },
};

/** Why a close happened, as a metric label: a fixed, small set. 4000 is our own "superseded" close. */
export function closeReason(code: number): 'normal' | 'superseded' | 'abnormal' {
  if (code === CLOSE_SUPERSEDED) return 'superseded';
  // 1005: the peer closed without a status code, which is how many clients close on purpose.
  return code === 1000 || code === 1001 || code === 1005 ? 'normal' : 'abnormal';
}

function reject(socket: Duplex, status: number, reason: string, headers: Record<string, string> = {}): void {
  const lines = [`HTTP/1.1 ${status} ${reason}`, 'Connection: close', 'Content-Length: 0'];
  for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
  socket.end(lines.join('\r\n') + '\r\n\r\n');
}

function parseBasic(header: string | undefined): { user: string; password: string } | null {
  if (!header?.startsWith('Basic ')) return null;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const i = decoded.indexOf(':');
  return i < 0 ? null : { user: decoded.slice(0, i), password: decoded.slice(i + 1) };
}

export class GatewayServer {
  private readonly http: http.Server;
  private readonly wss: WebSocketServer;
  private readonly sockets = new Map<string, WebSocket>();
  private readonly connections = new Map<string, Connection>();
  private draining = false;
  private pingTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly config: GatewayConfig,
    private readonly control: ControlPort,
    private readonly publisher: InboundPublisher,
    private readonly logger: Logger,
    private readonly clock: () => Date = () => new Date(),
    private readonly connectivity?: ConnectivityReporter,
    private readonly lifecycle?: ConnectionLifecycle,
    private readonly hooks: GatewayHooks = {},
  ) {
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: config.maxPayloadBytes,
      // A Set keeps insertion order, which is the order of the Sec-WebSocket-Protocol header.
      handleProtocols: (protocols) => selectSubprotocol(protocols) ?? false,
    });
    this.http = http.createServer((req, res) => {
      if (req.url === '/healthz') return void res.writeHead(200).end('ok');
      if (req.url === '/readyz') return void res.writeHead(this.draining ? 503 : 200).end(this.draining ? 'draining' : 'ready');
      res.writeHead(404).end();
    });
    this.http.on('upgrade', (req, socket, head) => {
      this.onUpgrade(req, socket, head).catch((err: unknown) => {
        this.logger.error({ err }, 'upgrade failed');
        if (!socket.destroyed) reject(socket, 500, 'Internal Server Error');
      });
    });
  }

  get connectionCount(): number {
    return this.sockets.size;
  }

  /** The live local connection of a station, if any. */
  getConnection(stationId: string): ConnectionHandle | undefined {
    return this.connections.get(stationId);
  }
  /** Records the fencing epoch of a connection. False when that connection is no longer the station's current one. */
  setEpoch(stationId: string, connectionId: string, epoch: number): boolean {
    const c = this.connections.get(stationId);
    if (!c || c.connectionId !== connectionId) return false;
    c.epoch = epoch;
    return true;
  }
  async start(): Promise<number> {
    await new Promise<void>((resolve) => this.http.listen(this.config.port, '0.0.0.0', resolve));
    this.pingTimer = setInterval(() => this.pingAll(), this.config.pingIntervalMs);
    this.pingTimer.unref();
    registerGatewayGauges(() => this.sockets.size);
    return (this.http.address() as { port: number }).port;
  }

  /** Graceful drain: fail readiness, refuse new upgrades, tell stations to reconnect, then stop. */
  async stop(): Promise<void> {
    this.draining = true;
    clearInterval(this.pingTimer);
    const closing = [...this.sockets.values()].map(
      (ws) =>
        new Promise<void>((resolve) => {
          ws.once('close', () => resolve());
          ws.close(1001, 'Gateway draining'); // "going away": station reconnects (through the ALB, to another task)
        }),
    );
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, this.config.drainTimeoutMs).unref());
    await Promise.race([Promise.all(closing), timeout]);
    for (const ws of this.sockets.values()) ws.terminate();
    // 'close' handlers queue the disconnect reports; let them start, then wait (each is time-bounded).
    await new Promise<void>((resolve) => setImmediate(resolve));
    await this.connectivity?.flush();
    await this.lifecycle?.stop();
    this.http.closeAllConnections();
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
  }

  private async onUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    if (this.draining) return this.refuse(socket, 'draining', 503, 'Service Unavailable');

    const match = /^\/ocpp\/([^/?]+)\/?(?:\?.*)?$/.exec(req.url ?? '');
    const idParse = StationIdSchema.safeParse(match?.[1] ? safeDecode(match[1]) : '');
    if (!idParse.success) return this.refuse(socket, 'bad_station_id', 404, 'Not Found');
    const stationId = idParse.data;

    const offered = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((p) => p.trim());
    const protocol = selectSubprotocol(offered);
    if (protocol === null) {
      this.logger.info({ stationId, offered }, 'rejecting handshake: no supported OCPP subprotocol');
      return this.refuse(socket, 'no_subprotocol', 400, 'Bad Request');
    }
    if (this.config.requireForwardedHttps && req.headers['x-forwarded-proto'] !== 'https') {
      return this.refuse(socket, 'insecure_transport', 403, 'Forbidden');
    }

    const creds = parseBasic(req.headers.authorization);
    const challenge = { 'WWW-Authenticate': 'Basic realm="ocpp"' };
    if (!creds || creds.user !== stationId) return this.refuse(socket, 'credentials_missing', 401, 'Unauthorized', challenge);

    let ok: boolean;
    try {
      ok = await this.control.authenticate(stationId, creds.password);
    } catch (err) {
      if (!(err instanceof ControlUnavailableError)) throw err;
      this.logger.warn({ stationId, err: err.message }, 'handshake auth unavailable');
      return this.refuse(socket, 'auth_unavailable', 503, 'Service Unavailable', { 'Retry-After': '30' });
    }
    if (!ok) {
      this.logger.info({ stationId }, 'handshake auth failed');
      return this.refuse(socket, 'auth_failed', 401, 'Unauthorized', challenge);
    }
    if (socket.destroyed || this.draining) {
      socket.destroy();
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, stationId, protocol));
  }

  /** A handshake that was refused. Counted by reason, never by station. */
  private refuse(socket: Duplex, reason: string, status: number, text: string, headers: Record<string, string> = {}): void {
    connectionsTotal.add(1, { outcome: 'rejected', reason });
    reject(socket, status, text, headers);
  }

  private onConnection(ws: WebSocket, stationId: string, protocol: Subprotocol): void {
    const connectionId = randomUUID();
    const log = this.logger.child({ stationId, connectionId, protocol });
    const adapter = PROTOCOLS[protocol];

    // Newest connection wins on this instance. Cross-instance fencing is Phase 4 (Redis lease + epoch).
    const previous = this.sockets.get(stationId);
    this.sockets.set(stationId, ws);
    const connection = new Connection(connectionId, protocol, ws);
    this.connections.set(stationId, connection);
    previous?.close(CLOSE_SUPERSEDED, 'Superseded by a newer connection');
    const ocppVersion = protocol === SUBPROTOCOL_16 ? '1.6' : '2.0.1';
    connectionsTotal.add(1, { outcome: 'connected', ocppVersion });
    log.info({ event: 'gateway.connected' }, 'station connected');
    if (this.lifecycle) {
      this.lifecycle.onConnected({
        stationId,
        connectionId,
        setEpoch: (epoch) => this.setEpoch(stationId, connectionId, epoch),
        close: (code, reason) => ws.close(code, reason),
        isOpen: () => ws.readyState === ws.OPEN,
      });
    } else {
      void this.connectivity?.connected(stationId, connectionId);
    }

    // Actions a session asked for while handling one message. They run only after that message's CALLRESULT was written.
    let afterReply: Array<() => void> = [];
    const session = adapter.session({
      stationId,
      connectionId,
      control: this.control,
      publisher: this.publisher,
      logger: log,
      clock: this.clock,
      onBootAccepted: () => afterReply.push(() => this.hooks.onBootAccepted?.(stationId, connectionId)),
    });
    // The protocol allows one in-flight CALL; serialize defensively and bound the backlog.
    let chain: Promise<void> = Promise.resolve();
    let queued = 0;
    (ws as WebSocket & { isAlive?: boolean }).isAlive = true;
    ws.on('pong', () => ((ws as WebSocket & { isAlive?: boolean }).isAlive = true));

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) return ws.close(1003, 'Binary frames are not supported');
      // Responses to our own CALLs bypass the inbound chain and its backlog limit: a CALLRESULT must never wait
      // behind an inbound CALL (ADR 0008). Anything that does not parse as a response takes the normal path.
      const raw = rawToString(data);
      if (RESPONSE_FRAME.test(raw)) {
        const frame = adapter.parseFrame(raw);
        if (frame.kind === 'result' || frame.kind === 'error') {
          void this.connectivity?.seen(stationId, connectionId);
          const matched =
            frame.kind === 'result'
              ? connection.pendingCalls.resolveResult(frame.id, frame.payload)
              : connection.pendingCalls.resolveError(frame.id, frame.code, frame.description);
          // Never log the payload: it is station-controlled and may echo command data.
          if (!matched) log.warn({ ocppMessageId: frame.id, frameKind: frame.kind }, 'ignoring response without a pending call');
          return;
        }
      }
      if (queued >= this.config.maxQueuedCalls) return ws.close(1008, 'Too many outstanding messages');
      queued++;
      void this.connectivity?.seen(stationId, connectionId);
      chain = chain
        .then(async () => {
          const reply = await session.handleMessage(raw);
          const actions = afterReply;
          afterReply = [];
          if (reply === null || ws.readyState !== ws.OPEN) return;
          ws.send(reply);
          // Only a CALLRESULT counts: a CALLERROR means the station was not told "Accepted".
          if (reply.startsWith('[3,')) for (const action of actions) this.runHook(action, log);
        })
        .catch((err: unknown) => {
          afterReply = [];
          log.error({ err }, 'session failure');
          if (ws.readyState === ws.OPEN) ws.send(adapter.internalError());
        })
        .finally(() => void queued--);
    });
    ws.on('error', (err) => log.warn({ err: err.message }, 'socket error'));
    ws.on('close', (code) => {
      if (this.sockets.get(stationId) === ws) this.sockets.delete(stationId);
      if (this.connections.get(stationId) === connection) this.connections.delete(stationId);
      connection.pendingCalls.failAll('connection_lost');
      connectionsTotal.add(1, { outcome: 'disconnected', ocppVersion, reason: closeReason(code) });
      log.info({ event: 'gateway.disconnected', code }, 'station disconnected');
      void this.connectivity?.disconnected(stationId, connectionId);
      this.lifecycle?.onClosed(stationId, connectionId);
    });
  }

  private runHook(action: () => void, log: Logger): void {
    try {
      action();
    } catch (err) {
      log.error({ err: err instanceof Error ? err.message : String(err) }, 'gateway hook failed');
    }
  }

  private pingAll(): void {
    for (const ws of this.sockets.values()) {
      const s = ws as WebSocket & { isAlive?: boolean };
      if (s.isAlive === false) {
        ws.terminate();
        continue;
      }
      s.isAlive = false;
      ws.ping();
    }
  }
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return '';
  }
}

function rawToString(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return data.toString('utf8');
}
