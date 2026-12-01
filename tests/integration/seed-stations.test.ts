import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedStations, SEED_STATIONS, demoPassword } from '../../apps/charging-control/src/seed-stations.js';
import { verifyPassword } from '../../apps/charging-control/src/password.js';
import { getCredentialHash, getStation } from '@csms/persistence';
import { createTestDatabase, type TestDatabase } from '../support/db.js';

describe('seedStations', () => {
  let db: TestDatabase;
  beforeAll(async () => void (db = await createTestDatabase()));
  afterAll(async () => db.drop());

  it('creates every demo station, and a second run updates instead of failing', async () => {
    const first = await seedStations(db.pool);
    expect(first.created).toHaveLength(SEED_STATIONS.length);
    const second = await seedStations(db.pool);
    expect(second.created).toEqual([]);
    expect(second.updated).toHaveLength(SEED_STATIONS.length);
    const { rows } = await db.pool.query('SELECT count(*)::int AS n FROM station.station');
    expect(rows[0].n).toBe(SEED_STATIONS.length);
  });

  it('stores credentials that verify with the demo password, and none for the no-credential station', async () => {
    const hash = await getCredentialHash(db.pool, 'DEMO-001');
    expect(await verifyPassword(demoPassword('DEMO-001'), hash!)).toBe(true);
    expect(await getCredentialHash(db.pool, 'DEMO-NOCRED')).toBeNull();
    expect((await getStation(db.pool, 'DEMO-REJECTED'))?.registrationStatus).toBe('Rejected');
  });

  it('does not reset boot-derived state on re-seed', async () => {
    await db.pool.query("UPDATE station.station SET vendor = 'Acme', boot_count = 3 WHERE station_id = 'DEMO-002'");
    await seedStations(db.pool);
    const s = await getStation(db.pool, 'DEMO-002');
    expect(s?.vendor).toBe('Acme');
    expect(s?.bootCount).toBe(3);
  });
});
