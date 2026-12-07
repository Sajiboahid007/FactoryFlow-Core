import crypto from 'node:crypto';
import pg from 'pg';
import pino from 'pino';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPool } from '../../src/persistence/db.js';
import { runMigrations } from '../../src/persistence/migrate.js';
import { seedJunctionA } from '../../src/seed.js';
import { createServerRuntime, ServerRuntime } from '../../src/transport/http/app.js';

/** §17.2 cases not covered by api.test.ts. */

const testDbUrl = process.env.DATABASE_URL_TEST;

if (testDbUrl && /supabase\.co|pooler\.supabase/i.test(testDbUrl)) {
  throw new Error('Refusing to run destructive integration tests against a Supabase host!');
}

/** The snapshot fields these tests read. */
interface Snap {
  mode?: string;
  phase_state?: string;
  controller?: { status?: string; pending_command?: { command_id: string } | null };
}

describe.skipIf(!testDbUrl)('Backend Integration Suite — extra coverage', () => {
  let pool: pg.Pool;
  let runtime: ServerRuntime;

  const api = () => request(runtime.app);

  function event(overrides: Record<string, unknown> = {}) {
    return {
      event_id: crypto.randomUUID(),
      junction_id: 'junction-a',
      event_type: 'VEHICLE_ARRIVED',
      vehicle_id: `TRK-${crypto.randomUUID().slice(0, 8)}`,
      vehicle_type: 'TRUCK',
      direction: 'EAST',
      sequence_no: 1,
      timestamp: new Date().toISOString(),
      ...overrides,
    };
  }

  async function waitForSnapshot(
    junctionId: string,
    pred: (s: Snap) => boolean,
    what: string,
    timeoutMs = 8000
  ): Promise<Snap> {
    const deadline = Date.now() + timeoutMs;
    let last: Snap = {};
    while (Date.now() < deadline) {
      last = (await api().get(`/api/junctions/${junctionId}`)).body;
      if (pred(last)) return last;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Timed out waiting for ${what}; last=${JSON.stringify(last).slice(0, 300)}`);
  }

  const settledGreen = (s: Snap) =>
    s.phase_state === 'GREEN' && !s.controller?.pending_command;

  beforeAll(() => {
    pool = createPool({
      connectionString: testDbUrl!,
      ssl: process.env.DATABASE_SSL_TEST === 'true', // separate from DATABASE_SSL (Supabase)
      max: 10,
    });
  });

  beforeEach(async () => {
    await pool.query('DROP SCHEMA IF EXISTS interlock CASCADE');
    await runMigrations(pool);
    await seedJunctionA(pool);
    runtime = createServerRuntime({ pool, logger: pino({ level: 'silent' }) });
    await runtime.start();
  });

  afterEach(() => {
    runtime?.shutdown();
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('controller ACK/NACK/OFFLINE/delayed flow via POST /api/controller/ack (CTL-1)', async () => {
    await waitForSnapshot('junction-a', settledGreen, 'initial GREEN');
    await api()
      .post('/api/controller/simulation')
      .send({ junction_id: 'junction-a', ack_mode: 'MANUAL' })
      .expect(200);

    // Trigger a transition so a command is pending (manual request for the other phase).
    const cmd = await api()
      .post('/api/junctions/junction-a/commands')
      .send({ type: 'MANUAL_GREEN_REQUEST', direction: 'EAST', operator_id: 'op-1' });
    expect([200, 202]).toContain(cmd.status);
    const pending = (await api().get('/api/junctions/junction-a')).body.controller.pending_command;
    expect(pending).toBeTruthy();

    // Delayed ACK is scheduled, not applied inline.
    const delayed = await api()
      .post('/api/controller/ack')
      .send({ junction_id: 'junction-a', command_id: pending.command_id, response: 'ACK', delay_ms: 300 });
    expect(delayed.status).toBe(202);
    expect(delayed.body.status).toBe('scheduled');
    const confirmed = await waitForSnapshot(
      'junction-a',
      (s) => s.controller?.pending_command?.command_id !== pending.command_id,
      'delayed ACK applied'
    );
    expect(confirmed.phase_state).toBe('YELLOW');

    // Unknown command id -> 404.
    const unknown = await api()
      .post('/api/controller/ack')
      .send({ junction_id: 'junction-a', command_id: crypto.randomUUID(), response: 'ACK' });
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe('COMMAND_NOT_FOUND');

    // NACK -> DEGRADED.
    const nack = await api()
      .post('/api/controller/ack')
      .send({ junction_id: 'junction-a', response: 'NACK', reason: 'lamp fault' });
    expect(nack.status).toBe(200);
    expect(nack.body.junction.mode).toBe('DEGRADED');

    // OFFLINE -> controller OFFLINE.
    const offline = await api()
      .post('/api/controller/ack')
      .send({ junction_id: 'junction-a', response: 'OFFLINE' });
    expect(offline.status).toBe(200);
    expect(offline.body.junction.controller.status).toBe('OFFLINE');

    // Command list endpoint reflects the history of commands.
    const list = await api().get('/api/junctions/junction-a/controller/commands?limit=50');
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBeGreaterThan(1);
  });

  it('history filters by direction and mode, and paginates with before_id', async () => {
    for (const dir of ['NORTH', 'EAST', 'EAST', 'SOUTH']) {
      await api().post('/api/telemetry/events').send(event({ direction: dir })).expect(201);
    }

    const east = await api().get('/api/junctions/junction-a/history?direction=EAST&limit=500');
    expect(east.status).toBe(200);
    expect(east.body.data.length).toBeGreaterThan(0);
    expect(east.body.data.every((r: { direction: string }) => r.direction === 'EAST')).toBe(true);

    const auto = await api().get('/api/junctions/junction-a/history?mode=AUTOMATIC&limit=500');
    expect(auto.body.data.every((r: { mode: string }) => r.mode === 'AUTOMATIC')).toBe(true);

    const typed = await api().get(
      '/api/junctions/junction-a/history?event_type=TELEMETRY_ACCEPTED,QUEUE_UPDATED&limit=500'
    );
    expect(
      typed.body.data.every((r: { event_type: string }) =>
        ['TELEMETRY_ACCEPTED', 'QUEUE_UPDATED'].includes(r.event_type)
      )
    ).toBe(true);

    // Pagination: page 1 + page 2 == the full list, newest first, no overlap.
    const all = await api().get('/api/junctions/junction-a/history?limit=500');
    const page1 = await api().get('/api/junctions/junction-a/history?limit=3');
    expect(page1.body.data).toHaveLength(3);
    expect(page1.body.meta.next_before_id).toBe(page1.body.data[2].id);
    const page2 = await api().get(
      `/api/junctions/junction-a/history?limit=3&before_id=${page1.body.meta.next_before_id}`
    );
    const ids = [...page1.body.data, ...page2.body.data].map((r: { id: number }) => r.id);
    expect(ids).toEqual(all.body.data.slice(0, ids.length).map((r: { id: number }) => r.id));
    expect(new Set(ids).size).toBe(ids.length);

    const bad = await api().get('/api/junctions/junction-a/history?direction=UP');
    expect(bad.status).toBe(400);
  });

  it('Junction B runs independently of Junction A (JUN-1)', async () => {
    await api().post('/api/junctions').send({ name: 'Junction B', id: 'junction-b' }).expect(201);
    await waitForSnapshot('junction-b', settledGreen, 'junction-b GREEN');

    // Put A into DEGRADED; B must be unaffected.
    await api()
      .post('/api/controller/ack')
      .send({ junction_id: 'junction-a', response: 'NACK' })
      .expect(200);
    const a = (await api().get('/api/junctions/junction-a')).body;
    const b = (await api().get('/api/junctions/junction-b')).body;
    expect(a.mode).toBe('DEGRADED');
    expect(b.mode).toBe('AUTOMATIC');

    // Telemetry for B only changes B's queues.
    await api()
      .post('/api/telemetry/events')
      .send(event({ junction_id: 'junction-b', direction: 'WEST' }))
      .expect(201);
    const a2 = (await api().get('/api/junctions/junction-a')).body;
    const b2 = (await api().get('/api/junctions/junction-b')).body;
    expect(b2.queues.WEST.count).toBe(1);
    expect(a2.queues.WEST.count).toBe(0);

    const list = await api().get('/api/junctions');
    expect(list.body.data.map((j: { id: string }) => j.id).sort()).toEqual(['junction-a', 'junction-b']);
  });

  it('telemetry returns 404 for unknown junctions and 422 for future timestamps', async () => {
    const r404 = await api().post('/api/telemetry/events').send(event({ junction_id: 'junction-x' }));
    expect(r404.status).toBe(404);
    expect(r404.body.error.code).toBe('JUNCTION_NOT_FOUND');

    const future = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const r422 = await api().post('/api/telemetry/events').send(event({ timestamp: future }));
    expect(r422.status).toBe(422);
    expect(r422.body.error.code).toBe('TIMESTAMP_IN_FUTURE');
  });

  it('a reused event_id / command_id on another junction is a 409, never applied twice', async () => {
    await api().post('/api/junctions').send({ name: 'Junction B', id: 'junction-b' }).expect(201);

    // Same event_id sent concurrently to two junctions: exactly one is applied.
    const shared = crypto.randomUUID();
    const [ra, rb] = await Promise.all([
      api().post('/api/telemetry/events').send(event({ event_id: shared, junction_id: 'junction-a' })),
      api().post('/api/telemetry/events').send(event({ event_id: shared, junction_id: 'junction-b' })),
    ]);
    const statuses = [ra.status, rb.status].sort();
    expect(statuses).toEqual([201, 409]);
    const rows = await pool.query('SELECT 1 FROM interlock.telemetry_events WHERE event_id = $1', [
      shared,
    ]);
    expect(rows.rowCount).toBe(1);

    // A command_id already used on A must not replay A's result on B.
    await waitForSnapshot('junction-a', settledGreen, 'junction-a GREEN');
    const cmdId = crypto.randomUUID();
    const first = await api()
      .post('/api/junctions/junction-a/commands')
      .send({ type: 'RETURN_TO_AUTOMATIC', operator_id: 'op-1', command_id: cmdId });
    expect(first.status).toBe(200);
    const onB = await api()
      .post('/api/junctions/junction-b/commands')
      .send({ type: 'RETURN_TO_AUTOMATIC', operator_id: 'op-1', command_id: cmdId });
    expect(onB.status).toBe(409);
    expect(onB.body.error.code).toBe('COMMAND_ID_CONFLICT');
  });

  it('concurrent load keeps every invariant and records each event exactly once (CON-1)', async () => {
    const events = Array.from({ length: 40 }, (_, i) =>
      event({ direction: ['NORTH', 'SOUTH', 'EAST', 'WEST'][i % 4] })
    );
    const results = await Promise.all(
      events.map((e) => api().post('/api/telemetry/events').send(e))
    );
    expect(results.every((r) => r.status === 201)).toBe(true);

    const stored = await pool.query(
      'SELECT count(*)::int AS n FROM interlock.telemetry_events WHERE event_id = ANY($1)',
      [events.map((e) => e.event_id)]
    );
    expect(stored.rows[0].n).toBe(40);
    const accepted = await pool.query(
      `SELECT count(*)::int AS n FROM interlock.audit_log
       WHERE event_type = 'TELEMETRY_ACCEPTED' AND correlation_id = ANY($1)`,
      [events.map((e) => e.event_id)]
    );
    expect(accepted.rows[0].n).toBe(40);

    const snap = (await api().get('/api/junctions/junction-a')).body;
    const total = ['NORTH', 'SOUTH', 'EAST', 'WEST'].reduce(
      (acc, d) => acc + snap.queues[d].count,
      0
    );
    expect(total).toBe(40);
    // INV-1: never both axes green in desired or actual signals.
    for (const sig of [snap.desired_signals, snap.actual_signals]) {
      const ns = sig.NORTH === 'GREEN' || sig.SOUTH === 'GREEN';
      const ew = sig.EAST === 'GREEN' || sig.WEST === 'GREEN';
      expect(ns && ew).toBe(false);
    }
  });
});
