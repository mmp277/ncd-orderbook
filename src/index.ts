import { createHash } from 'node:crypto';
import { config } from './config';
import { pool } from './db';
import { sidePool } from './metrics';
import { migrate } from './migrate';
import { buildApp, AppState } from './app';

async function main() {
  const state: AppState = { migrated: false };
  const app = buildApp(state);

  // Listen first so /healthz answers during a cold start; /readyz stays 503 until the
  // database is reachable and migrated. Migration retries until the DB comes up.
  await app.listen({ port: config.port, host: config.host });
  // A short hash prefix lets an operator confirm which admin key is configured without the
  // key itself ever appearing in logs.
  app.log.info(
    { admin_key_fingerprint: createHash('sha256').update(config.adminKey).digest('hex').slice(0, 8) },
    'admin key loaded',
  );

  (async function migrateWithRetry(attempt = 1): Promise<void> {
    try {
      await migrate((m) => app.log.info(m));
      state.migrated = true;
      app.log.info('database ready');
    } catch (err) {
      const delay = Math.min(10_000, 500 * attempt);
      app.log.warn({ err, attempt }, `migration failed, retrying in ${delay}ms`);
      setTimeout(() => void migrateWithRetry(attempt + 1), delay);
    }
  })();

  const shutdown = async (signal: string) => {
    app.log.info(`${signal} received, shutting down`);
    await app.close();
    await Promise.allSettled([pool.end(), sidePool.end()]);
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(JSON.stringify({ level: 'fatal', msg: 'startup failed', error: String(err?.message ?? err) }));
  process.exit(1);
});
