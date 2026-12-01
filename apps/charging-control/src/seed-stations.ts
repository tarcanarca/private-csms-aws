import type { RegistrationStatus } from '@csms/contracts';
import { upsertStation, type Pool } from '@csms/persistence';
import { hashPassword } from './password.js';

export interface SeedStation {
  stationId: string;
  status: RegistrationStatus;
  /** false seeds a station with no credential: it exists but cannot authenticate. */
  hasCredential: boolean;
  description: string;
}

/** Demo password for a seeded station. Public by design: never use these stations outside local/dev. */
export function demoPassword(stationId: string): string {
  return `demo-${stationId}`;
}

export const SEED_STATIONS: readonly SeedStation[] = [
  { stationId: 'DEMO-001', status: 'Accepted', hasCredential: true, description: 'Accepted, can boot' },
  { stationId: 'DEMO-002', status: 'Accepted', hasCredential: true, description: 'Accepted, can boot' },
  { stationId: 'DEMO-003', status: 'Accepted', hasCredential: true, description: 'Accepted, can boot' },
  { stationId: 'DEMO-PENDING', status: 'Pending', hasCredential: true, description: 'Boot returns Pending' },
  { stationId: 'DEMO-REJECTED', status: 'Rejected', hasCredential: true, description: 'Boot returns Rejected' },
  { stationId: 'DEMO-NOCRED', status: 'Accepted', hasCredential: false, description: 'No credential: authentication fails' },
];

export interface SeedResult {
  created: string[];
  updated: string[];
}

/** Idempotent: re-running converges the demo stations to the definitions above. */
export async function seedStations(pool: Pool, stations: readonly SeedStation[] = SEED_STATIONS): Promise<SeedResult> {
  const result: SeedResult = { created: [], updated: [] };
  for (const s of stations) {
    const hash = s.hasCredential ? await hashPassword(demoPassword(s.stationId)) : null;
    const outcome = await upsertStation(pool, s.stationId, s.status, hash);
    result[outcome].push(s.stationId);
  }
  return result;
}
