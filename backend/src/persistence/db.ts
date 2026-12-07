import pg from 'pg';

const { Pool } = pg;

export type DbClient = pg.PoolClient;

export interface DbConfig {
  connectionString: string;
  ssl: boolean;
  max?: number;
}

export class DatabaseUnavailableError extends Error {
  readonly code = 'DATABASE_UNAVAILABLE';
  constructor(message: string, public readonly causeError?: unknown) {
    super(message);
    this.name = 'DatabaseUnavailableError';
  }
}

export class ConcurrentModificationError extends Error {
  readonly code = 'CONCURRENT_MODIFICATION';
  constructor(message: string) {
    super(message);
    this.name = 'ConcurrentModificationError';
  }
}

export function createPool(config: DbConfig): pg.Pool {
  return new Pool({
    connectionString: config.connectionString,
    ssl: config.ssl ? { rejectUnauthorized: false } : false,
    max: config.max ?? 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}

export function isDbConnectionError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; message?: string };
  const connCodes = new Set([
    'ECONNREFUSED',
    'ENOTFOUND',
    'ETIMEDOUT',
    'ECONNRESET',
    'EHOSTUNREACH',
    '57P01', // admin_shutdown
    '57P02', // crash_shutdown
    '57P03', // cannot_connect_now
    '08000',
    '08003',
    '08006',
  ]);
  if (e.code && connCodes.has(e.code)) return true;
  if (e.message && /Connection terminated|timeout expired|connect ECONNREFUSED/i.test(e.message)) {
    return true;
  }
  return false;
}

export async function withTransaction<T>(
  pool: pg.Pool,
  fn: (client: DbClient) => Promise<T>
): Promise<T> {
  let client: pg.PoolClient;
  try {
    client = await pool.connect();
  } catch (err) {
    if (isDbConnectionError(err)) {
      throw new DatabaseUnavailableError('Unable to connect to PostgreSQL', err);
    }
    throw err;
  }

  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore rollback errors on broken connections
    }
    if (isDbConnectionError(err)) {
      throw new DatabaseUnavailableError('PostgreSQL transaction failed due to connection error', err);
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function checkHealth(pool: pg.Pool): Promise<{ ok: boolean; latencyMs: number }> {
  const start = Date.now();
  try {
    await pool.query('SELECT 1');
    return { ok: true, latencyMs: Date.now() - start };
  } catch {
    return { ok: false, latencyMs: Date.now() - start };
  }
}
