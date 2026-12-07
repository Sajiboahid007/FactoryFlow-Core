import crypto from 'node:crypto';
import request from 'supertest';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPool } from '../../src/persistence/db.js';
import { runMigrations } from '../../src/persistence/migrate.js';
import { seedJunctionA } from '../../src/seed.js';
import { createServerRuntime, ServerRuntime } from '../../src/transport/http/app.js';

const testDbUrl = process.env.DATABASE_URL_TEST;

if (testDbUrl && /supabase\.co|pooler\.supabase/i.test(testDbUrl)) {
  throw new Error('Refusing to run destructive integration tests against a Supabase host!');
}

describe.skipIf(!testDbUrl)('Backend Integration Suite (PostgreSQL)', () => {
  let pool: pg.Pool;
  let runtime: ServerRuntime;

  async function resetSchema() {
    await pool.query('DROP SCHEMA IF EXISTS interlock CASCADE');
    await runMigrations(pool);
    await seedJunctionA(pool);
  }

  async function waitForSettledGreen(junctionId: string, timeoutMs = 6000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const snap = await request(runtime.app).get(`/api/junctions/${junctionId}`);
      if (snap.body.phase_state === 'GREEN' && !snap.body.controller?.pending_command) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Junction ${junctionId} did not reach a confirmed GREEN in ${timeoutMs} ms`);
  }

  beforeAll(async () => {
    pool = createPool({
      connectionString: testDbUrl!,
      ssl: process.env.DATABASE_SSL_TEST === 'true', // separate from DATABASE_SSL (Supabase)
      max: 10,
    });
  });

  beforeEach(async () => {
    await resetSchema();
    runtime = createServerRuntime({ pool });
    await runtime.start();
    // Wait briefly for initial ALL_RED AUTO ACK (200ms)
    await new Promise((r) => setTimeout(r, 350));
  });

  afterEach(() => {
    // Each test starts its own runtime; stop it so its timers don't keep
    // ticking against the schema the next test drops and recreates.
    runtime?.shutdown();
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('ingests telemetry with validation, dedupe, conflict, and out-of-order handling', async () => {
    const baseEvent = {
      event_id: crypto.randomUUID(),
      junction_id: 'junction-a',
      event_type: 'VEHICLE_ARRIVED',
      vehicle_id: 'TRK-100',
      vehicle_type: 'TRUCK',
      direction: 'NORTH',
      sequence_no: 2,
      timestamp: new Date().toISOString(),
    };

    const r1 = await request(runtime.app).post('/api/telemetry/events').send(baseEvent);
    expect(r1.status).toBe(201);
    expect(r1.body.status).toBe('accepted');
    expect(r1.body.junction.queues.NORTH.count).toBe(1);

    // Duplicate same event_id + same payload -> 200 duplicate
    const rDup = await request(runtime.app).post('/api/telemetry/events').send(baseEvent);
    expect(rDup.status).toBe(200);
    expect(rDup.body.status).toBe('duplicate');

    // Same event_id + different payload -> 409 EVENT_ID_CONFLICT
    const rConf = await request(runtime.app)
      .post('/api/telemetry/events')
      .send({ ...baseEvent, direction: 'EAST' });
    expect(rConf.status).toBe(409);
    expect(rConf.body.error.code).toBe('EVENT_ID_CONFLICT');

    // Out-of-order stale seq 1 -> 200 stale_ignored
    const rStale = await request(runtime.app)
      .post('/api/telemetry/events')
      .send({
        ...baseEvent,
        event_id: crypto.randomUUID(),
        sequence_no: 1,
      });
    expect(rStale.status).toBe(200);
    expect(rStale.body.status).toBe('stale_ignored');
  });

  it('rejects raw signals key (INV-3) and responds in < 200ms without blocking', async () => {
    const bad = await request(runtime.app)
      .post('/api/junctions/junction-a/commands')
      .send({
        type: 'MANUAL_GREEN_REQUEST',
        direction: 'EAST',
        operator_id: 'op-1',
        signals: { EAST: 'GREEN' },
      });
    expect(bad.status).toBe(400);

    // Startup runs ALL_RED (2 s) before the first GREEN. A manual request for
    // another phase during that transition is correctly rejected with 409
    // TRANSITION_IN_PROGRESS (POL-1), so wait for a confirmed GREEN first.
    await waitForSettledGreen('junction-a');

    const start = Date.now();
    const ok = await request(runtime.app)
      .post('/api/junctions/junction-a/commands')
      .send({
        type: 'MANUAL_GREEN_REQUEST',
        direction: 'EAST',
        operator_id: 'op-1',
      });
    const elapsed = Date.now() - start;
    expect([200, 202]).toContain(ok.status);
    expect(elapsed).toBeLessThan(200);
  });

  it('creates Junction B dynamically and keeps audit_log immutable', async () => {
    const created = await request(runtime.app)
      .post('/api/junctions')
      .send({ name: 'Junction B', id: 'junction-b' });
    expect(created.status).toBe(201);
    expect(created.body.id).toBe('junction-b');

    const dup = await request(runtime.app)
      .post('/api/junctions')
      .send({ name: 'Junction B', id: 'junction-b' });
    expect(dup.status).toBe(409);

    const history = await request(runtime.app).get('/api/junctions/junction-a/history');
    expect(history.status).toBe(200);
    expect(history.body.data.length).toBeGreaterThan(0);

    // Direct SQL UPDATE/DELETE on audit_log must fail via DB triggers
    await expect(
      pool.query(`UPDATE interlock.audit_log SET event_type = 'TAMPERED'`)
    ).rejects.toThrow(/append-only/);
    await expect(pool.query(`DELETE FROM interlock.audit_log`)).rejects.toThrow(/append-only/);
  });

  it('handles 50 concurrent telemetry requests + 5 commands without corruption (CON-1)', async () => {
    const telemetryPromises = Array.from({ length: 50 }, (_, i) =>
      request(runtime.app)
        .post('/api/telemetry/events')
        .send({
          event_id: crypto.randomUUID(),
          junction_id: 'junction-a',
          event_type: 'VEHICLE_ARRIVED',
          vehicle_id: `V-${i}`,
          vehicle_type: i === 25 ? 'EMERGENCY' : 'TRUCK',
          direction: i % 2 === 0 ? 'NORTH' : 'EAST',
          sequence_no: 1,
          timestamp: new Date().toISOString(),
        })
    );

    const commandPromises = Array.from({ length: 5 }, (_, i) =>
      request(runtime.app)
        .post('/api/junctions/junction-a/commands')
        .send({
          type: 'MANUAL_GREEN_REQUEST',
          direction: i % 2 === 0 ? 'EAST' : 'NORTH',
          operator_id: `op-${i}`,
        })
    );

    const results = await Promise.all([...telemetryPromises, ...commandPromises]);
    const telResults = results.slice(0, 50);
    expect(telResults.every((r) => r.status === 201)).toBe(true);

    const snap = await request(runtime.app).get('/api/junctions/junction-a');
    expect(snap.status).toBe(200);
    expect(snap.body.queues.NORTH.count).toBe(25);
    expect(snap.body.queues.EAST.count).toBe(25);
    expect(snap.body.mode).toBe('EMERGENCY');
  });

  it('recovers safely across abrupt server restart without skipping clearance (REC-1)', async () => {
    // Wait until Junction A reaches GREEN
    await new Promise((r) => setTimeout(r, 2300));
    const before = await request(runtime.app).get('/api/junctions/junction-a');
    expect(before.body.phase_state).toBe('GREEN');

    // Abruptly drop runtime without clean transition
    runtime.shutdown();

    // Start fresh runtime instance on same DB
    const recoveredRuntime = createServerRuntime({ pool });
    await recoveredRuntime.start();
    const after = await request(recoveredRuntime.app).get('/api/junctions/junction-a');
    expect(['YELLOW', 'ALL_RED']).toContain(after.body.phase_state);

    const history = await request(recoveredRuntime.app).get(
      '/api/junctions/junction-a/history?event_type=RECOVERY_STARTED,RECOVERY_COMPLETED'
    );
    expect(history.body.data.length).toBeGreaterThanOrEqual(2);
    recoveredRuntime.shutdown();
  });
});
