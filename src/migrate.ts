import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withClient } from './db';

const MIGRATIONS_DIR = join(__dirname, '..', 'migrations');
const LOCK_KEY = 4242_0001; // pg_advisory_lock key: only one instance migrates at a time

/** Applies migrations/*.sql in name order, once each. Safe to run from several instances. */
export async function migrate(log: (msg: string) => void): Promise<void> {
  await withClient(async (c) => {
    await c.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    try {
      await c.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
        version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
      const done = new Set(
        (await c.query<{ version: string }>('SELECT version FROM schema_migrations')).rows.map((r) => r.version),
      );
      const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
      for (const f of files) {
        if (done.has(f)) continue;
        const sql = readFileSync(join(MIGRATIONS_DIR, f), 'utf8');
        await c.query('BEGIN');
        try {
          await c.query(sql);
          await c.query('INSERT INTO schema_migrations (version) VALUES ($1)', [f]);
          await c.query('COMMIT');
          log(`applied migration ${f}`);
        } catch (e) {
          await c.query('ROLLBACK');
          throw e;
        }
      }
    } finally {
      await c.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]);
    }
  });
}
