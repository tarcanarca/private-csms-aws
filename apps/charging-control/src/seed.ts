/**
 * One-off seed entrypoint: creates demo charge stations, drivers and RFID tags for local/dev testing.
 * Run after migrations. Refuses to run unless SEED_ENVIRONMENT is `local` or `dev`,
 * because the demo passwords are public (see seed-stations.ts).
 */
import { createLogger } from '@csms/observability';
import { createPool } from '@csms/persistence';
import { SEED_DRIVERS, seedAccess } from './seed-access.js';
import { SEED_STATIONS, demoPassword, seedStations } from './seed-stations.js';

const ALLOWED_ENVIRONMENTS = ['local', 'dev'];
const logger = createLogger('charging-control-seed');
const environment = process.env['SEED_ENVIRONMENT'];
if (!environment || !ALLOWED_ENVIRONMENTS.includes(environment)) {
  throw new Error(`SEED_ENVIRONMENT must be one of ${ALLOWED_ENVIRONMENTS.join(', ')} (got ${environment ?? 'unset'})`);
}
const url = process.env['DATABASE_URL'];
if (!url) throw new Error('DATABASE_URL is required');
const pepper = process.env['IDTAG_PEPPER'];
if (!pepper) throw new Error('IDTAG_PEPPER is required (the same value Charging Control uses)');

const pool = createPool(url, 2);
try {
  const result = await seedStations(pool);
  logger.info({ environment, ...result }, 'seed complete');
  // The passwords are fixed and public; printing them is not a leak. stdout, not the logger, so redaction does not mask them.
  for (const s of SEED_STATIONS) {
    const pw = s.hasCredential ? demoPassword(s.stationId) : '(none)';
    console.log(`${s.stationId.padEnd(14)} ${s.status.padEnd(9)} ${pw.padEnd(22)} ${s.description}`);
  }
  await seedAccess(pool, pepper);
  // Demo tags are public as well. Real tags are never printed or logged.
  for (const d of SEED_DRIVERS) console.log(`${d.idTag.padEnd(14)} ${d.description}`);
} finally {
  await pool.end();
}
