import request from 'supertest';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import pino from 'pino';
import { DomainError } from '../../src/domain/errors.js';
import { createServerRuntime } from '../../src/transport/http/app.js';
import { createErrorHandler } from '../../src/transport/http/errors.js';

describe('HTTP Validation & INV-3 Strict Schemas (No DB required)', () => {
  const dummyPool = {
    query: async () => {
      throw new Error('ECONNREFUSED');
    },
    connect: async () => {
      const err = new Error('connect ECONNREFUSED') as Error & { code: string };
      err.code = 'ECONNREFUSED';
      throw err;
    },
  } as unknown as pg.Pool;

  const runtime = createServerRuntime({ pool: dummyPool });

  it('rejects malformed JSON with 400 MALFORMED_JSON', async () => {
    const res = await request(runtime.app)
      .post('/api/telemetry/events')
      .set('Content-Type', 'application/json')
      .send('{ bad json');

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('MALFORMED_JSON');
  });

  it('maps raw connection errors on plain reads to 503 DATABASE_UNAVAILABLE', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const failingPool = {
      query: async () => {
        throw refused;
      },
      connect: async () => {
        throw refused;
      },
    } as unknown as pg.Pool;
    const rt = createServerRuntime({ pool: failingPool });
    const res = await request(rt.app).get('/api/junctions');
    rt.shutdown();
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('DATABASE_UNAVAILABLE');
  });

  it('returns 503 DATABASE_UNAVAILABLE / db: down when DB is unreachable', async () => {
    const res = await request(runtime.app).get('/api/health');
    expect(res.status).toBe(503);
    expect(res.body.status).toBe('ok'); // §14.1: process up, DB down
    expect(res.body.db).toBe('down');
  });

  it('maps a domain SAFETY_INVARIANT_VIOLATION to 500, not 409', () => {
    const handler = createErrorHandler(pino({ level: 'silent' }));
    let status = 0;
    let body: { error?: { code?: string } } = {};
    const res = {
      headersSent: false,
      status(code: number) {
        status = code;
        return this;
      },
      json(b: typeof body) {
        body = b;
        return this;
      },
    };
    handler(
      new DomainError('SAFETY_INVARIANT_VIOLATION', 'Queue count cannot be negative'),
      {} as never,
      res as never,
      () => {}
    );
    expect(status).toBe(500);
    expect(body.error?.code).toBe('SAFETY_INVARIANT_VIOLATION');
  });

  it('rejects unknown junction on commands with 404 JUNCTION_NOT_FOUND', async () => {
    const res = await request(runtime.app)
      .post('/api/junctions/unknown-j/commands')
      .send({
        type: 'MANUAL_GREEN_REQUEST',
        direction: 'NORTH',
        operator_id: 'op-1',
        signals: { NORTH: 'GREEN' },
      });

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('JUNCTION_NOT_FOUND');
  });

  it('rejects telemetry payload with extra unknown keys (e.g. signals) via strict zod schema', async () => {
    // Register a mock actor so route proceeds to schema validation
    runtime.registry.registerActor(
      'test-j',
      {
        id: 'test-j',
        name: 'Test J',
        directions: ['NORTH', 'SOUTH', 'EAST', 'WEST'],
        phases: [
          { id: 'NS', directions: ['NORTH', 'SOUTH'] },
          { id: 'EW', directions: ['EAST', 'WEST'] },
        ],
        timing: {
          min_green_s: 10,
          max_green_s: 60,
          starvation_threshold_s: 90,
          command_timeout_ms: 3000,
          manual_default_duration_s: 300,
          manual_max_duration_s: 900,
          emergency_timeout_s: 180,
        },
        scoring: {
          w_queue: 10,
          w_priority: 5,
          w_wait: 1,
          starvation_bonus: 1000,
          hysteresis: 10,
        },
      },
      { ack_mode: 'AUTO', auto_ack_delay_ms: 200 }
    );

    const telRes = await request(runtime.app)
      .post('/api/telemetry/events')
      .send({
        event_id: 'ev-1',
        junction_id: 'test-j',
        event_type: 'VEHICLE_ARRIVED',
        vehicle_id: 'TRK-1',
        vehicle_type: 'TRUCK',
        direction: 'NORTH',
        sequence_no: 1,
        timestamp: '2026-12-07T08:00:00.000Z',
        signals: { NORTH: 'GREEN' },
      });
    expect(telRes.status).toBe(400);
    expect(telRes.body.error.code).toBe('VALIDATION_ERROR');

    // INV-3: Rejects raw signals key in operator command body
    const cmdRes = await request(runtime.app)
      .post('/api/junctions/test-j/commands')
      .send({
        type: 'MANUAL_GREEN_REQUEST',
        direction: 'NORTH',
        operator_id: 'op-1',
        signals: { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED', WEST: 'RED' },
      });
    expect(cmdRes.status).toBe(400);
    expect(cmdRes.body.error.code).toBe('VALIDATION_ERROR');
  });
});
