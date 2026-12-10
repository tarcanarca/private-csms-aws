import type { ReservationCapabilityView } from '@csms/contracts';
import type { CapacityFacts, StationCapabilityRepository, StationRecord, StationRepository } from '@csms/domain-stations';
import { describe, expect, it, vi } from 'vitest';
import { ReservationCapabilityService } from './reservation-capability-service.js';

const NOW = new Date('2027-01-01T12:00:00Z');
const POLICY = { heartbeatIntervalSeconds: 300, retryIntervalSeconds: 60 };
const UNKNOWN: ReservationCapabilityView = { support: 'Unknown', enabled: null, ocppVersion: null, observedAt: null, evidence: {}, lastProbeAt: null, lastProbeOutcome: null, lastProbeFailure: null };
const station = (lastSeenAt: string | null): StationRecord => ({
  stationId: 'CS-1', registrationStatus: 'Accepted', vendor: null, model: null, serialNumber: null, firmwareVersion: null,
  protocolVersion: '1.6', lastBootAt: null, bootCount: 0, createdAt: NOW.toISOString(), lastSeenAt,
});
const facts = (over: Partial<CapacityFacts> = {}): CapacityFacts => ({ protocolVersion: '1.6', connectors: [], evseConnectors: [], occupiedSlotIds: [], observedAt: null, ...over });

function setup(opts: { record?: StationRecord | null; facts?: CapacityFacts | null; capability?: ReservationCapabilityView } = {}) {
  const repo: StationCapabilityRepository = {
    recordReservationCapability: vi.fn(async () => ({ recorded: true as const, applied: true })),
    getReservationCapability: vi.fn(async () => opts.capability ?? UNKNOWN),
    getCapacityFacts: vi.fn(async () => (opts.facts === undefined ? facts() : opts.facts)),
  };
  const stations = { getStation: vi.fn(async () => (opts.record === undefined ? station(NOW.toISOString()) : opts.record)) } as unknown as Pick<StationRepository, 'getStation'>;
  return { repo, service: new ReservationCapabilityService(repo, stations, POLICY, () => NOW) };
}

describe('ReservationCapabilityService.status (ADR 0009 D3)', () => {
  it('counts 1.6 connectors above zero, leaves out Faulted and Unavailable ones, and subtracts sessions', async () => {
    const { service } = setup({
      facts: facts({
        connectors: [
          { connectorId: 0, status: 'Available' }, { connectorId: 1, status: 'Available' }, { connectorId: 2, status: 'Faulted' },
          { connectorId: 3, status: 'Unavailable' }, { connectorId: 4, status: null }, { connectorId: 5, status: 'Charging' },
        ],
        occupiedSlotIds: [1, 2],
        observedAt: '2027-01-01T11:00:00.000Z',
      }),
    });
    expect((await service.status('CS-1'))!.capacity).toEqual({
      discovered: 5, usable: 3, occupied: 1, reserved: 0, remaining: 2, overbooked: false, observedAt: '2027-01-01T11:00:00.000Z', basis: 'live',
    });
  });
  it('counts a 2.0.1 EVSE once however many connectors it has', async () => {
    const { service } = setup({
      record: { ...station(NOW.toISOString()), protocolVersion: '2.0.1' },
      facts: facts({
        protocolVersion: '2.0.1',
        evseConnectors: [
          { evseId: 1, connectorId: 1, status: 'Available' }, { evseId: 1, connectorId: 2, status: 'Available' },
          { evseId: 2, connectorId: 1, status: 'Faulted' }, { evseId: 2, connectorId: 2, status: 'Unavailable' },
        ],
        occupiedSlotIds: [1],
      }),
    });
    expect((await service.status('CS-1'))!.capacity).toMatchObject({ discovered: 2, usable: 1, occupied: 1, remaining: 0 });
  });
  it('has no slots before the first boot, and does not mix up the protocols', async () => {
    const never = setup({ facts: facts({ protocolVersion: null, connectors: [{ connectorId: 1, status: 'Available' }] }) });
    expect((await never.service.status('CS-1'))!.capacity).toMatchObject({ discovered: 0, remaining: 0 });
    // A 2.0.1 station's old 1.6 connector rows are not slots.
    const mixed = setup({ facts: facts({ protocolVersion: '2.0.1', connectors: [{ connectorId: 1, status: 'Available' }] }) });
    expect((await mixed.service.status('CS-1'))!.capacity.discovered).toBe(0);
  });
  it('says last_known when the station was last seen longer ago than twice the heartbeat interval', async () => {
    const fresh = setup({ record: station(new Date(NOW.getTime() - 599_000).toISOString()) });
    expect((await fresh.service.status('CS-1'))!.capacity.basis).toBe('live');
    const stale = setup({ record: station(new Date(NOW.getTime() - 601_000).toISOString()) });
    expect((await stale.service.status('CS-1'))!.capacity.basis).toBe('last_known');
    expect((await setup({ record: station(null) }).service.status('CS-1'))!.capacity.basis).toBe('last_known');
  });
  it('passes the capability through and returns null for an unknown station', async () => {
    const capability: ReservationCapabilityView = { ...UNKNOWN, support: 'Supported', observedAt: '2027-01-01T10:00:00.000Z' };
    expect((await setup({ capability }).service.status('CS-1'))!.capability).toEqual(capability);
    expect(await setup({ record: null }).service.status('NOPE')).toBeNull();
    expect(await setup({ facts: null }).service.status('NOPE')).toBeNull();
  });
});
