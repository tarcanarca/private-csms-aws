import type { BootRequest, ConnectivityEvent } from '@csms/contracts';
import {
  StationAlreadyExistsError,
  type KnownStation,
  type StationRecord,
  type StationRepository,
  type StationTx,
} from '@csms/domain-stations';
import { describe, expect, it } from 'vitest';
import { StationService } from './station-service.js';

const NOW = new Date('2026-12-02T10:00:00.000Z');
const POLICY = { heartbeatIntervalSeconds: 300, retryIntervalSeconds: 60 };
const CONN = '11111111-1111-4111-8111-111111111111';

/** In-memory StationRepository. Transactions are not isolated: unit tests only exercise logic. */
class FakeStationRepository implements StationRepository {
  stations = new Map<string, StationRecord & { credentialHash: string }>();
  boots = new Map<string, { status: 'Accepted' | 'Pending' | 'Rejected'; intervalSeconds: number; serverTime: string }>();
  locks: string[] = [];
  failCommit = false;
  connectivity: Array<[string, ConnectivityEvent]> = [];

  async withTransaction<T>(work: (tx: StationTx) => Promise<T>): Promise<T> {
    const snapshot = new Map(this.boots);
    const tx: StationTx = {
      lockStation: async (id): Promise<KnownStation | null> => {
        this.locks.push(id);
        const s = this.stations.get(id);
        return s ? { stationId: id, registrationStatus: s.registrationStatus } : null;
      },
      findBootDecision: async (id, conn, msg) => this.boots.get(`${id}|${conn}|${msg}`) ?? null,
      recordBoot: async (req, decision) => {
        this.boots.set(`${req.stationId}|${req.connectionId}|${req.ocppMessageId}`, decision);
      },
    };
    const result = await work(tx);
    if (this.failCommit) {
      this.boots = snapshot;
      throw new Error('Failed to commit');
    }
    return result;
  }
  async getCredentialHash(id: string) {
    return this.stations.get(id)?.credentialHash ?? null;
  }
  async insertStation(id: string, status: 'Accepted' | 'Pending' | 'Rejected', credentialHash: string) {
    if (this.stations.has(id)) throw new StationAlreadyExistsError(id);
    const rec: StationRecord = {
      stationId: id, registrationStatus: status, vendor: null, model: null, serialNumber: null,
      firmwareVersion: null, protocolVersion: null, lastBootAt: null, bootCount: 0,
      createdAt: NOW.toISOString(), lastSeenAt: null,
    };
    this.stations.set(id, { ...rec, credentialHash });
    return rec;
  }
  async getStation(id: string) {
    return this.stations.get(id) ?? null;
  }
  async listStations() {
    return [...this.stations.values()];
  }
  async recordConnectivity(id: string, event: ConnectivityEvent) {
    const s = this.stations.get(id);
    if (!s) return null;
    this.connectivity.push([id, event]);
    s.lastSeenAt = event.at;
    return { recorded: true as const };
  }
}

const bootReq = (over: Partial<BootRequest> = {}): BootRequest => ({
  stationId: 'CP1', ocppVersion: '1.6', connectionId: CONN, ocppMessageId: 'm1',
  receivedAt: NOW.toISOString(), station: { vendor: 'ACME', model: 'Z1' }, protocolPayload: {}, ...over,
});

async function setup(status: 'Accepted' | 'Pending' | 'Rejected' = 'Accepted') {
  const repo = new FakeStationRepository();
  let now = NOW;
  const service = new StationService(repo, POLICY, () => now);
  await service.createStation({ stationId: 'CP1', registrationStatus: status });
  return { repo, service, setNow: (d: Date) => (now = d) };
}

describe('StationService (in-memory repository)', () => {
  it('accepts a boot for an Accepted station under the station lock and stores the decision', async () => {
    const { repo, service } = await setup();
    const d = await service.boot(bootReq());
    expect(d).toEqual({ status: 'Accepted', intervalSeconds: 300, serverTime: NOW.toISOString() });
    expect(repo.locks).toEqual(['CP1']);
    expect(repo.boots.size).toBe(1);
  });

  it('returns the stored decision for a replayed (connection, message id)', async () => {
    const { repo, service, setNow } = await setup();
    const first = await service.boot(bootReq());
    setNow(new Date(NOW.getTime() + 5_000));
    const replay = await service.boot(bootReq());
    expect(replay).toEqual(first);
    expect(repo.boots.size).toBe(1);
  });

  it('rejects an unknown station and persists nothing', async () => {
    const { repo, service } = await setup();
    const d = await service.boot(bootReq({ stationId: 'NOPE' }));
    expect(d.status).toBe('Rejected');
    expect(repo.boots.size).toBe(0);
  });

  it('persists nothing when commit fails', async () => {
    const { repo, service } = await setup();
    repo.failCommit = true;
    await expect(service.boot(bootReq())).rejects.toThrow('Failed to commit');
    expect(repo.boots.size).toBe(0);
  });

  it('authenticates with the stored hash and fails for wrong or unknown credentials', async () => {
    const repo = new FakeStationRepository();
    const service = new StationService(repo, POLICY, () => NOW);
    const { password } = await service.createStation({ stationId: 'CP1', registrationStatus: 'Accepted' });
    expect(await service.authenticate('CP1', password)).toBe(true);
    expect(await service.authenticate('CP1', 'wrong')).toBe(false);
    expect(await service.authenticate('NOPE', password)).toBe(false);
  });

  it('derives online from last seen within 2 x the heartbeat interval', async () => {
    const { service, setNow } = await setup();
    expect((await service.getStation('CP1'))?.online).toBe(false);
    const seen = new Date(NOW.getTime() - 100_000);
    await service.recordConnectivity('CP1', { event: 'heartbeat', connectionId: CONN, at: seen.toISOString() });
    const view = await service.getStation('CP1');
    expect(view).toMatchObject({ online: true, lastSeenAt: seen.toISOString() });
    setNow(new Date(seen.getTime() + 600_001));
    expect((await service.getStation('CP1'))?.online).toBe(false);
  });

  it('reports null for connectivity of an unknown station', async () => {
    const { service } = await setup();
    expect(await service.recordConnectivity('NOPE', { event: 'connected', connectionId: CONN, at: NOW.toISOString() })).toBeNull();
  });

  it('surfaces a duplicate station as StationAlreadyExistsError', async () => {
    const { service } = await setup();
    await expect(service.createStation({ stationId: 'CP1', registrationStatus: 'Accepted' })).rejects.toBeInstanceOf(StationAlreadyExistsError);
  });
});
