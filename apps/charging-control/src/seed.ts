/**
 * One-off seed entrypoint: creates demo charge stations for local/dev testing.
 * Run after migrations. Refuses to run unless SEED_ENVIRONMENT is `local` or `dev`,
 * because the demo passwords are public (see seed-stations.ts).
 */
import { createLogger } from '@csms/observability';
import { createPool } from '@csms/persistence';
import { SEED_STATIONS, demoPassword, seedStations } from './seed-stations.js';

const ALLOWED_ENVIRONMENTS = ['local', 'dev'];
const logger = createLogger('charging-control-seed');
const environment = process.env['SEED_ENVIRONMENT'];
if (!environment || !ALLOWED_ENVIRONMENTS.includes(environment)) {
  throw new Error(`SEED_ENVIRONMENT must be one of ${ALLOWED_ENVIRONMENTS.join(', ')} (got ${environment ?? 'unset'})`);
}
const url = process.env['DATABASE_URL'];
if (!url) throw new Error('DATABASE_URL is required');

const pool = createPool(url, 2);
try {
  const result = await seedStations(pool);
  logger.info({ environment, ...result }, 'seed complete');
  // The passwords are fixed and public; printing them is not a leak. stdout, not the logger, so redaction does not mask them.
  for (const s of SEED_STATIONS) {
    const pw = s.hasCredential ? demoPassword(s.stationId) : '(none)';
    console.log(`${s.stationId.padEnd(14)} ${s.status.padEnd(9)} ${pw.padEnd(22)} ${s.description}`);
  }
} finally {
  await pool.end();
}
