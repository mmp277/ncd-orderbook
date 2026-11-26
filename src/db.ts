import { Pool, PoolClient, QueryResultRow } from 'pg';
import { config } from './config';

export const pool = new Pool({
  connectionString: config.databaseUrl,
  max: config.dbPoolMax,
  connectionTimeoutMillis: config.dbAcquireTimeoutMs,
  // Close idle connections well before a serverless Postgres (e.g. Neon) suspends, so we never
  // hand a dead connection to a request.
  idleTimeoutMillis: 30_000,
  keepAlive: true,
  statement_timeout: config.statementTimeoutMs,
  application_name: 'ncd-orderbook',
});

// An idle client erroring (e.g. the DB restarts) must not crash the process.
pool.on('error', () => {});

// SQLSTATEs that mean "the database chose a victim, try again". With the fixed lock order
// they should never occur; the retry is a safety net and is counted in metrics.
const RETRYABLE = new Set(['40P01', '40001']);

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: unknown[] = [],
  onRetry?: (code: string) => void,
): Promise<T[]> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await pool.query<T>(text, params);
      return res.rows;
    } catch (err: any) {
      if (RETRYABLE.has(err?.code) && attempt < 5) {
        onRetry?.(err.code);
        await new Promise((r) => setTimeout(r, 5 * attempt + Math.random() * 20));
        continue;
      }
      throw err;
    }
  }
}

export async function withClient<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    return await fn(c);
  } finally {
    c.release();
  }
}
