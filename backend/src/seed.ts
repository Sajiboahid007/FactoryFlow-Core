import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import pg from 'pg';
import { createInitialState } from './domain/stateMachine.js';
import { DEFAULT_SCORING, DEFAULT_TIMING, JunctionConfig } from './domain/types.js';
import { AuditRepository } from './persistence/AuditRepository.js';
import { createPool, withTransaction } from './persistence/db.js';
import { JunctionRepository } from './persistence/JunctionRepository.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);

export const SEED_JUNCTION_A_CONFIG: JunctionConfig = {
  id: 'junction-a',
  name: 'Junction A',
  directions: ['NORTH', 'SOUTH', 'EAST', 'WEST'],
  phases: [
    { id: 'NS', directions: ['NORTH', 'SOUTH'] },
    { id: 'EW', directions: ['EAST', 'WEST'] },
  ],
  timing: { ...DEFAULT_TIMING },
  scoring: { ...DEFAULT_SCORING },
};

export async function seedJunctionA(pool: pg.Pool): Promise<boolean> {
  const junctionRepo = new JunctionRepository();
  const auditRepo = new AuditRepository();

  return withTransaction(pool, async (client) => {
    const existing = await junctionRepo.listJunctions(client);
    if (existing.length > 0) {
      return false;
    }

    const now = new Date();
    const initialState = createInitialState(SEED_JUNCTION_A_CONFIG, now);
    await junctionRepo.createJunction(client, SEED_JUNCTION_A_CONFIG, initialState, {
      ack_mode: 'AUTO',
      auto_ack_delay_ms: 200,
    });
    await auditRepo.insertAuditEntries(
      client,
      SEED_JUNCTION_A_CONFIG.id,
      [
        {
          event_type: 'JUNCTION_CREATED',
          direction: null,
          mode: initialState.mode,
          phase_state: initialState.phase_state,
          from_state: null,
          to_state: { config: SEED_JUNCTION_A_CONFIG },
          actor: 'system',
          correlation_id: null,
          details: { seeded: true },
        },
      ],
      now.toISOString()
    );
    return true;
  });
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL is not set.');
    process.exit(1);
  }
  const ssl = process.env.DATABASE_SSL !== 'false';
  const pool = createPool({ connectionString: databaseUrl, ssl });
  try {
    const created = await seedJunctionA(pool);
    console.log(created ? 'Seeded Junction A.' : 'Database already has junctions; seed skipped.');
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
  });
}
