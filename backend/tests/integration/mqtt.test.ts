import crypto from 'node:crypto';
import net from 'node:net';
import { AddressInfo } from 'node:net';
import aedesFactory from 'aedes';
import mqtt, { MqttClient } from 'mqtt';
import pg from 'pg';
import pino from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPool } from '../../src/persistence/db.js';
import { runMigrations } from '../../src/persistence/migrate.js';
import { seedJunctionA } from '../../src/seed.js';
import { createServerRuntime, ServerRuntime } from '../../src/transport/http/app.js';
import { MqttAdapter } from '../../src/transport/mqtt/MqttAdapter.js';

const testDbUrl = process.env.DATABASE_URL_TEST;

if (testDbUrl && /supabase\.co|pooler\.supabase/i.test(testDbUrl)) {
  throw new Error('Refusing to run destructive integration tests against a Supabase host!');
}

type Received = { topic: string; body: Record<string, unknown> };

describe.skipIf(!testDbUrl)('MQTT transport (ARCH-1B)', () => {
  let pool: pg.Pool;
  let runtime: ServerRuntime;
  let adapter: MqttAdapter;
  let broker: ReturnType<typeof aedesFactory>;
  let brokerServer: net.Server;
  let brokerUrl: string;
  let sensor: MqttClient;
  let received: Received[];

  const PREFIX = 'factoryflow';
  const telemetryTopic = (id: string) => `${PREFIX}/junctions/${id}/telemetry`;

  async function waitFor<T>(
    pick: () => T | undefined,
    what: string,
    timeoutMs = 5000
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const v = pick();
      if (v !== undefined) return v;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for ${what}`);
  }

  const resultFor = (eventId: string) =>
    waitFor(
      () =>
        received.find((m) => m.topic.endsWith('/telemetry/result') && m.body.event_id === eventId)
          ?.body,
      `result for ${eventId}`
    );

  function arrival(overrides: Record<string, unknown> = {}) {
    return {
      event_id: crypto.randomUUID(),
      junction_id: 'junction-a',
      event_type: 'VEHICLE_ARRIVED',
      vehicle_id: `TRK-${crypto.randomUUID().slice(0, 6)}`,
      vehicle_type: 'TRUCK',
      direction: 'EAST',
      sequence_no: 1,
      timestamp: new Date().toISOString(),
      ...overrides,
    };
  }

  beforeAll(async () => {
    pool = createPool({
      connectionString: testDbUrl!,
      ssl: process.env.DATABASE_SSL_TEST === 'true', // separate from DATABASE_SSL (Supabase)
      max: 10,
    });
    broker = aedesFactory();
    brokerServer = net.createServer(broker.handle);
    await new Promise<void>((r) => brokerServer.listen(0, '127.0.0.1', r));
    brokerUrl = `mqtt://127.0.0.1:${(brokerServer.address() as AddressInfo).port}`;
  });

  beforeEach(async () => {
    await pool.query('DROP SCHEMA IF EXISTS interlock CASCADE');
    await runMigrations(pool);
    await seedJunctionA(pool);
    runtime = createServerRuntime({ pool, logger: pino({ level: 'silent' }) });
    await runtime.start();

    adapter = new MqttAdapter(
      runtime.registry,
      runtime.eventBus,
      { url: brokerUrl, topicPrefix: PREFIX, clientId: `core-${crypto.randomUUID()}` },
      pino({ level: 'silent' })
    );
    await adapter.start();

    received = [];
    sensor = await mqtt.connectAsync(brokerUrl, { clientId: `sensor-${crypto.randomUUID()}` });
    sensor.on('message', (topic, payload) => {
      received.push({ topic, body: JSON.parse(payload.toString()) });
    });
    await sensor.subscribeAsync(`${PREFIX}/junctions/+/telemetry/result`, { qos: 1 });
    await sensor.subscribeAsync(`${PREFIX}/junctions/+/state`, { qos: 1 });
  });

  afterEach(async () => {
    await sensor?.endAsync();
    await adapter?.stop();
    runtime?.shutdown();
  });

  afterAll(async () => {
    await new Promise<void>((r) => broker.close(() => r()));
    await new Promise<void>((r) => brokerServer.close(() => r()));
    await pool?.end();
  });

  it('ingests telemetry through the same pipeline as REST and publishes state', async () => {
    const ev = arrival();
    await sensor.publishAsync(telemetryTopic('junction-a'), JSON.stringify(ev), { qos: 1 });

    const result = await resultFor(ev.event_id);
    expect(result.status_code).toBe(201);
    expect(result.status).toBe('accepted');

    // The snapshot on the state topic reflects the new vehicle.
    const state = await waitFor(
      () =>
        received.find(
          (m) =>
            m.topic === `${PREFIX}/junctions/junction-a/state` &&
            ((m.body.queues as Record<string, { count: number }>)?.EAST?.count ?? 0) >= 1
        ),
      'state snapshot with EAST queue'
    );
    expect(state.body.id).toBe('junction-a');

    // Same row is visible through REST: one source of truth.
    const rows = await pool.query(
      `SELECT status FROM interlock.telemetry_events WHERE event_id = $1`,
      [ev.event_id]
    );
    expect(rows.rowCount).toBe(1);
  });

  it('absorbs QoS 1 redelivery via event_id dedupe (TEL-4)', async () => {
    const ev = arrival();
    await sensor.publishAsync(telemetryTopic('junction-a'), JSON.stringify(ev), { qos: 1 });
    await resultFor(ev.event_id);
    received = [];
    await sensor.publishAsync(telemetryTopic('junction-a'), JSON.stringify(ev), { qos: 1 });
    const second = await resultFor(ev.event_id);
    expect(second.status_code).toBe(200);
    expect(second.status).toBe('duplicate');
  });

  it('rejects invalid payloads, raw signal states and junction mismatches', async () => {
    const withSignals = { ...arrival(), signals: { EAST: 'GREEN' } };
    await sensor.publishAsync(telemetryTopic('junction-a'), JSON.stringify(withSignals), {
      qos: 1,
    });
    const r1 = await resultFor(withSignals.event_id);
    expect(r1.status_code).toBe(400);
    expect((r1.error as { code: string }).code).toBe('VALIDATION_ERROR');

    const otherJunction = arrival({ junction_id: 'junction-z' });
    await sensor.publishAsync(telemetryTopic('junction-a'), JSON.stringify(otherJunction), {
      qos: 1,
    });
    const r2 = await resultFor(otherJunction.event_id);
    expect(r2.status_code).toBe(400);
    expect((r2.error as { code: string }).code).toBe('JUNCTION_MISMATCH');

    await sensor.publishAsync(telemetryTopic('junction-a'), '{not json', { qos: 1 });
    const r3 = await waitFor(
      () =>
        received.find(
          (m) =>
            m.topic.endsWith('/telemetry/result') &&
            (m.body.error as { code?: string } | undefined)?.code === 'MALFORMED_JSON'
        )?.body,
      'MALFORMED_JSON result'
    );
    expect(r3.status_code).toBe(400);
  });

  it('reports unknown junctions with 404', async () => {
    const ev = arrival({ junction_id: 'junction-x' });
    await sensor.publishAsync(telemetryTopic('junction-x'), JSON.stringify(ev), { qos: 1 });
    const r = await resultFor(ev.event_id);
    expect(r.status_code).toBe(404);
    expect((r.error as { code: string }).code).toBe('JUNCTION_NOT_FOUND');
  });
});
