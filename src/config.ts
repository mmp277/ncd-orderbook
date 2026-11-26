function int(name: string, def: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new Error(`${name} must be an integer`);
  return n;
}

function required(name: string, devDefault: string): string {
  // Trim: a value pasted into a dashboard often carries a stray space or newline.
  const v = process.env[name]?.trim();
  if (v && v.length > 0) return v;
  if (process.env.NODE_ENV === 'production') {
    throw new Error(`${name} must be set in production`);
  }
  return devDefault;
}

export const config = {
  port: int('PORT', 8080),
  host: process.env.HOST ?? '0.0.0.0',
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/ncd',
  adminKey: required('ADMIN_KEY', 'dev-admin-key'),
  jwtSecret: required('JWT_SECRET', 'dev-jwt-secret-change-me'),
  tokenTtlSeconds: int('TOKEN_TTL_SECONDS', 24 * 3600),
  // Connections to Postgres. Applications on one category serialise on its row lock anyway,
  // so a modest pool is enough; extra requests wait in the pool queue (not an error).
  dbPoolMax: int('DB_POOL_MAX', 20),
  // How long a request may wait for a pooled connection during a stampede before failing.
  dbAcquireTimeoutMs: int('DB_ACQUIRE_TIMEOUT_MS', 120_000),
  statementTimeoutMs: int('DB_STATEMENT_TIMEOUT_MS', 60_000),
  logLevel: process.env.LOG_LEVEL ?? 'info',
};
