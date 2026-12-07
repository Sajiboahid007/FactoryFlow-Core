import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import pg from 'pg';
import { createPool } from './db.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export async function runMigrations(
  pool: pg.Pool,
  migrationsDir?: string
): Promise<string[]> {
  const resolvedDir =
    migrationsDir ?? path.resolve(__dirname, '../../../supabase/migrations');

  const files = (await fs.readdir(resolvedDir))
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const applied: string[] = [];

  for (const file of files) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('CREATE SCHEMA IF NOT EXISTS interlock');
      await client.query(`
        CREATE TABLE IF NOT EXISTS interlock.schema_migrations (
          filename TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);

      const existing = await client.query<{ filename: string }>(
        'SELECT filename FROM interlock.schema_migrations WHERE filename = $1',
        [file]
      );

      if (existing.rowCount && existing.rowCount > 0) {
        await client.query('COMMIT');
        continue;
      }

      const sql = await fs.readFile(path.join(resolvedDir, file), 'utf8');
      await client.query(sql);
      await client.query(
        'INSERT INTO interlock.schema_migrations (filename) VALUES ($1) ON CONFLICT DO NOTHING',
        [file]
      );
      await client.query('COMMIT');
      applied.push(file);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  return applied;
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL is not set in environment.');
    process.exit(1);
  }
  const ssl = process.env.DATABASE_SSL !== 'false';
  const pool = createPool({ connectionString: databaseUrl, ssl });
  try {
    const applied = await runMigrations(pool);
    console.log(
      applied.length > 0
        ? `Applied migrations: ${applied.join(', ')}`
        : 'All migrations already applied.'
    );
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error('Migration failed:', err);
    process.exit(1);
  });
}
