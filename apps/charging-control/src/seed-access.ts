import { IdTagHasher, maskIdTag } from '@csms/domain-access';
import { PgAccessRepository, type Pool } from '@csms/persistence';

export interface SeedDriver {
  driverId: string;
  displayName: string;
  active: boolean;
  /** Public demo tag. Never use these outside local/dev. */
  idTag: string;
  blocked: boolean;
  description: string;
}

export const SEED_DRIVERS: readonly SeedDriver[] = [
  { driverId: '00000000-0000-4000-8000-000000000001', displayName: 'Demo driver', active: true, idTag: 'DEMOTAG001', blocked: false, description: 'Authorize returns Accepted' },
  { driverId: '00000000-0000-4000-8000-000000000002', displayName: 'Demo driver (blocked tag)', active: true, idTag: 'DEMOTAG002', blocked: true, description: 'Blocked tag: Invalid (ADR 0006 F1)' },
  { driverId: '00000000-0000-4000-8000-000000000003', displayName: 'Demo driver (deactivated)', active: false, idTag: 'DEMOTAG003', blocked: false, description: 'Deactivated driver: Invalid (ADR 0006 F1)' },
];

/** Idempotent: re-running converges the demo drivers and tags to the definitions above. */
export async function seedAccess(pool: Pool, pepper: string, drivers: readonly SeedDriver[] = SEED_DRIVERS): Promise<number> {
  const repo = new PgAccessRepository(pool);
  const hasher = new IdTagHasher(pepper);
  for (const d of drivers) {
    await repo.upsertDemoDriverWithTag(d.driverId, d.displayName, d.active, hasher.hash(d.idTag), maskIdTag(d.idTag), d.blocked);
  }
  return drivers.length;
}
