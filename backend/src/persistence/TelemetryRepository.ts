import crypto from 'node:crypto';
import pg from 'pg';
import { Direction, PresenceRecord, VehicleType } from '../domain/types.js';
import { DbClient } from './db.js';

export interface StoredTelemetryEvent {
  event_id: string;
  junction_id: string;
  payload: unknown;
  payload_hash: string;
  status: 'ACCEPTED' | 'STALE_IGNORED';
  received_at: string;
}

interface PresenceRow {
  junction_id: string;
  vehicle_id: string;
  direction: Direction;
  vehicle_type: VehicleType;
  status: 'PRESENT' | 'CLEARED';
  last_sequence_no: string | number;
  arrived_at: Date | string | null;
  updated_at: Date | string;
}

function mapPresence(row: PresenceRow): PresenceRecord {
  return {
    junction_id: row.junction_id,
    vehicle_id: row.vehicle_id,
    direction: row.direction,
    vehicle_type: row.vehicle_type,
    status: row.status,
    last_sequence_no: Number(row.last_sequence_no),
    arrived_at:
      row.arrived_at === null
        ? null
        : row.arrived_at instanceof Date
          ? row.arrived_at.toISOString()
          : new Date(row.arrived_at).toISOString(),
    updated_at:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : new Date(row.updated_at).toISOString(),
  };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      sorted[key] = canonicalize(obj[key]);
    }
    return sorted;
  }
  return value;
}

export function hashPayload(payload: unknown): string {
  const canonical = JSON.stringify(canonicalize(payload));
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export class TelemetryRepository {
  async findTelemetryEvent(
    client: DbClient,
    eventId: string
  ): Promise<StoredTelemetryEvent | null> {
    const res = await client.query<{
      event_id: string;
      junction_id: string;
      payload: unknown;
      payload_hash: string;
      status: 'ACCEPTED' | 'STALE_IGNORED';
      received_at: Date | string;
    }>(
      `SELECT event_id, junction_id, payload, payload_hash, status, received_at
       FROM interlock.telemetry_events
       WHERE event_id = $1`,
      [eventId]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      ...row,
      received_at:
        row.received_at instanceof Date
          ? row.received_at.toISOString()
          : new Date(row.received_at).toISOString(),
    };
  }

  async tryInsertTelemetryEvent(
    client: DbClient,
    eventId: string,
    junctionId: string,
    payload: unknown,
    payloadHash: string,
    status: 'ACCEPTED' | 'STALE_IGNORED'
  ): Promise<boolean> {
    const res = await client.query<{ event_id: string }>(
      `INSERT INTO interlock.telemetry_events (event_id, junction_id, payload, payload_hash, status)
       VALUES ($1, $2, $3::jsonb, $4, $5)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [eventId, junctionId, JSON.stringify(payload), payloadHash, status]
    );
    return Boolean(res.rows[0]);
  }

  async getPresence(
    client: DbClient,
    junctionId: string,
    vehicleId: string
  ): Promise<PresenceRecord | null> {
    const res = await client.query<PresenceRow>(
      `SELECT junction_id, vehicle_id, direction, vehicle_type, status, last_sequence_no, arrived_at, updated_at
       FROM interlock.vehicle_presence
       WHERE junction_id = $1 AND vehicle_id = $2`,
      [junctionId, vehicleId]
    );
    return res.rows[0] ? mapPresence(res.rows[0]) : null;
  }

  async getPresentVehicles(
    db: pg.Pool | DbClient,
    junctionId: string
  ): Promise<PresenceRecord[]> {
    const res = await db.query<PresenceRow>(
      `SELECT junction_id, vehicle_id, direction, vehicle_type, status, last_sequence_no, arrived_at, updated_at
       FROM interlock.vehicle_presence
       WHERE junction_id = $1 AND status = 'PRESENT'
       ORDER BY arrived_at ASC, vehicle_id ASC`,
      [junctionId]
    );
    return res.rows.map(mapPresence);
  }

  async upsertPresence(client: DbClient, record: PresenceRecord): Promise<void> {
    await client.query(
      `INSERT INTO interlock.vehicle_presence (
         junction_id, vehicle_id, direction, vehicle_type, status, last_sequence_no, arrived_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (junction_id, vehicle_id) DO UPDATE SET
         direction = EXCLUDED.direction,
         vehicle_type = EXCLUDED.vehicle_type,
         status = EXCLUDED.status,
         last_sequence_no = EXCLUDED.last_sequence_no,
         arrived_at = EXCLUDED.arrived_at,
         updated_at = EXCLUDED.updated_at`,
      [
        record.junction_id,
        record.vehicle_id,
        record.direction,
        record.vehicle_type,
        record.status,
        record.last_sequence_no,
        record.arrived_at,
        record.updated_at,
      ]
    );
  }
}
