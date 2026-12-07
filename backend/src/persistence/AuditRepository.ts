import pg from 'pg';
import { AuditDraft, Direction, Mode, PhaseState } from '../domain/types.js';
import { DbClient } from './db.js';

export interface AuditRecord {
  id: number;
  ts: string;
  junction_id: string;
  event_type: string;
  direction: Direction | null;
  mode: Mode;
  phase_state: PhaseState | null;
  from: Record<string, unknown> | null;
  to: Record<string, unknown> | null;
  actor: string;
  correlation_id: string | null;
  details: Record<string, unknown> | null;
}

export interface AuditQueryFilters {
  event_type?: string[];
  direction?: Direction;
  mode?: Mode;
  actor?: string;
  from?: string;
  to?: string;
  limit?: number;
  before_id?: number;
  order?: 'asc' | 'desc';
}

interface RawAuditRow {
  id: string | number;
  ts: Date | string;
  junction_id: string;
  event_type: string;
  direction: Direction | null;
  mode: Mode;
  phase_state: PhaseState | null;
  from_state: Record<string, unknown> | null;
  to_state: Record<string, unknown> | null;
  actor: string;
  correlation_id: string | null;
  details: Record<string, unknown> | null;
}

function mapAuditRow(row: RawAuditRow): AuditRecord {
  return {
    id: Number(row.id),
    ts: row.ts instanceof Date ? row.ts.toISOString() : new Date(row.ts).toISOString(),
    junction_id: row.junction_id,
    event_type: row.event_type,
    direction: row.direction,
    mode: row.mode,
    phase_state: row.phase_state,
    from: row.from_state,
    to: row.to_state,
    actor: row.actor,
    correlation_id: row.correlation_id,
    details: row.details,
  };
}

export class AuditRepository {
  async insertAuditEntries(
    client: DbClient,
    junctionId: string,
    drafts: AuditDraft[],
    tsIso?: string
  ): Promise<AuditRecord[]> {
    const inserted: AuditRecord[] = [];
    for (const draft of drafts) {
      const res = await client.query<RawAuditRow>(
        `INSERT INTO interlock.audit_log (
           junction_id, ts, event_type, direction, mode, phase_state,
           from_state, to_state, actor, correlation_id, details
         ) VALUES (
           $1, COALESCE($2::timestamptz, now()), $3, $4, $5, $6,
           $7::jsonb, $8::jsonb, $9, $10, $11::jsonb
         )
         RETURNING id, ts, junction_id, event_type, direction, mode, phase_state,
                   from_state, to_state, actor, correlation_id, details`,
        [
          junctionId,
          tsIso ?? null,
          draft.event_type,
          draft.direction,
          draft.mode,
          draft.phase_state,
          draft.from_state ? JSON.stringify(draft.from_state) : null,
          draft.to_state ? JSON.stringify(draft.to_state) : null,
          draft.actor,
          draft.correlation_id,
          draft.details ? JSON.stringify(draft.details) : null,
        ]
      );
      if (res.rows[0]) {
        inserted.push(mapAuditRow(res.rows[0]));
      }
    }
    return inserted;
  }

  async queryHistory(
    db: pg.Pool | DbClient,
    junctionId: string,
    filters: AuditQueryFilters
  ): Promise<{
    data: AuditRecord[];
    meta: { count: number; next_before_id: number | null; filters: AuditQueryFilters };
  }> {
    const conditions: string[] = ['junction_id = $1'];
    const params: unknown[] = [junctionId];

    if (filters.event_type && filters.event_type.length > 0) {
      params.push(filters.event_type);
      conditions.push(`event_type = ANY($${params.length}::text[])`);
    }
    if (filters.direction) {
      params.push(filters.direction);
      conditions.push(`direction = $${params.length}`);
    }
    if (filters.mode) {
      params.push(filters.mode);
      conditions.push(`mode = $${params.length}`);
    }
    if (filters.actor) {
      params.push(filters.actor);
      conditions.push(`actor = $${params.length}`);
    }
    if (filters.from) {
      params.push(filters.from);
      conditions.push(`ts >= $${params.length}::timestamptz`);
    }
    if (filters.to) {
      params.push(filters.to);
      conditions.push(`ts <= $${params.length}::timestamptz`);
    }
    if (filters.before_id !== undefined) {
      params.push(filters.before_id);
      conditions.push(`id < $${params.length}`);
    }

    const limit = Math.max(1, Math.min(filters.limit ?? 100, 500));
    const order = filters.order === 'asc' ? 'ASC' : 'DESC';
    params.push(limit);

    const sql = `
      SELECT id, ts, junction_id, event_type, direction, mode, phase_state,
             from_state, to_state, actor, correlation_id, details
      FROM interlock.audit_log
      WHERE ${conditions.join(' AND ')}
      ORDER BY id ${order}
      LIMIT $${params.length}
    `;

    const res = await db.query<RawAuditRow>(sql, params);
    const data = res.rows.map(mapAuditRow);
    const nextBeforeId =
      data.length === limit && order === 'DESC' ? data[data.length - 1]!.id : null;

    return {
      data,
      meta: {
        count: data.length,
        next_before_id: nextBeforeId,
        filters,
      },
    };
  }
}
