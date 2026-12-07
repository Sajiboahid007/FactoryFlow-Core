import pg from 'pg';
import { CommandStatus, ControllerResponse, SignalMap } from '../domain/types.js';
import { DbClient } from './db.js';

export interface OperatorCommandRow {
  command_id: string;
  junction_id: string;
  type: string;
  payload: unknown;
  result: {
    status: string;
    result?: string;
    httpStatus?: number;
    code?: string;
    message?: string;
  };
  received_at: string;
}

export interface ControllerCommandRow {
  command_id: string;
  junction_id: string;
  signals: SignalMap;
  status: CommandStatus;
  issued_at: string;
  timeout_at: string;
  resolved_at: string | null;
  response: ControllerResponse | null;
  reported_signals: SignalMap | null;
  late_ack_at: string | null;
}

interface RawCtrlRow {
  command_id: string;
  junction_id: string;
  signals: SignalMap;
  status: CommandStatus;
  issued_at: Date | string;
  timeout_at: Date | string;
  resolved_at: Date | string | null;
  response: ControllerResponse | null;
  reported_signals: SignalMap | null;
  late_ack_at: Date | string | null;
}

function toIso(val: Date | string | null): string | null {
  if (val === null) return null;
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function mapControllerCommand(row: RawCtrlRow): ControllerCommandRow {
  return {
    command_id: row.command_id,
    junction_id: row.junction_id,
    signals: row.signals,
    status: row.status,
    issued_at: toIso(row.issued_at)!,
    timeout_at: toIso(row.timeout_at)!,
    resolved_at: toIso(row.resolved_at),
    response: row.response,
    reported_signals: row.reported_signals,
    late_ack_at: toIso(row.late_ack_at),
  };
}

export class CommandRepository {
  async findOperatorCommand(
    client: DbClient,
    commandId: string
  ): Promise<OperatorCommandRow | null> {
    const res = await client.query<{
      command_id: string;
      junction_id: string;
      type: string;
      payload: unknown;
      result: OperatorCommandRow['result'];
      received_at: Date | string;
    }>(
      `SELECT command_id, junction_id, type, payload, result, received_at
       FROM interlock.operator_commands
       WHERE command_id = $1`,
      [commandId]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      ...row,
      received_at: toIso(row.received_at)!,
    };
  }

  async insertOperatorCommand(
    client: DbClient,
    commandId: string,
    junctionId: string,
    type: string,
    payload: unknown,
    result: OperatorCommandRow['result']
  ): Promise<boolean> {
    const res = await client.query<{ command_id: string }>(
      `INSERT INTO interlock.operator_commands (command_id, junction_id, type, payload, result)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb)
       ON CONFLICT (command_id) DO NOTHING
       RETURNING command_id`,
      [commandId, junctionId, type, JSON.stringify(payload), JSON.stringify(result)]
    );
    return Boolean(res.rows[0]);
  }

  async insertControllerCommand(
    client: DbClient,
    cmd: {
      command_id: string;
      junction_id: string;
      signals: SignalMap;
      issued_at: string;
      timeout_at: string;
    }
  ): Promise<void> {
    await client.query(
      `INSERT INTO interlock.controller_commands (
         command_id, junction_id, signals, status, issued_at, timeout_at
       ) VALUES ($1, $2, $3::jsonb, 'PENDING', $4, $5)`,
      [
        cmd.command_id,
        cmd.junction_id,
        JSON.stringify(cmd.signals),
        cmd.issued_at,
        cmd.timeout_at,
      ]
    );
  }

  async getControllerCommand(
    db: pg.Pool | DbClient,
    commandId: string
  ): Promise<ControllerCommandRow | null> {
    const res = await db.query<RawCtrlRow>(
      `SELECT command_id, junction_id, signals, status, issued_at, timeout_at, resolved_at, response, reported_signals, late_ack_at
       FROM interlock.controller_commands
       WHERE command_id = $1`,
      [commandId]
    );
    return res.rows[0] ? mapControllerCommand(res.rows[0]) : null;
  }

  async resolveControllerCommand(
    client: DbClient,
    params: {
      command_id: string;
      status: CommandStatus;
      resolved_at: string;
      response?: ControllerResponse;
      reported_signals?: SignalMap;
      is_late?: boolean;
    }
  ): Promise<void> {
    if (params.is_late) {
      await client.query(
        `UPDATE interlock.controller_commands
         SET late_ack_at = $2,
             response = COALESCE($3, response),
             reported_signals = COALESCE($4::jsonb, reported_signals)
         WHERE command_id = $1`,
        [
          params.command_id,
          params.resolved_at,
          params.response ?? null,
          params.reported_signals ? JSON.stringify(params.reported_signals) : null,
        ]
      );
      return;
    }

    await client.query(
      `UPDATE interlock.controller_commands
       SET status = $2,
           resolved_at = $3,
           response = COALESCE($4, response),
           reported_signals = COALESCE($5::jsonb, reported_signals)
       WHERE command_id = $1`,
      [
        params.command_id,
        params.status,
        params.resolved_at,
        params.response ?? null,
        params.reported_signals ? JSON.stringify(params.reported_signals) : null,
      ]
    );
  }

  async abandonPendingForJunction(
    client: DbClient,
    junctionId: string,
    resolvedAt: string
  ): Promise<number> {
    const res = await client.query(
      `UPDATE interlock.controller_commands
       SET status = 'ABANDONED', resolved_at = $2
       WHERE junction_id = $1 AND status = 'PENDING'`,
      [junctionId, resolvedAt]
    );
    return res.rowCount ?? 0;
  }

  async listControllerCommands(
    db: pg.Pool | DbClient,
    junctionId: string,
    status?: CommandStatus,
    limit = 20
  ): Promise<ControllerCommandRow[]> {
    const capped = Math.max(1, Math.min(limit, 100));
    if (status) {
      const res = await db.query<RawCtrlRow>(
        `SELECT command_id, junction_id, signals, status, issued_at, timeout_at, resolved_at, response, reported_signals, late_ack_at
         FROM interlock.controller_commands
         WHERE junction_id = $1 AND status = $2
         ORDER BY issued_at DESC
         LIMIT $3`,
        [junctionId, status, capped]
      );
      return res.rows.map(mapControllerCommand);
    }

    const res = await db.query<RawCtrlRow>(
      `SELECT command_id, junction_id, signals, status, issued_at, timeout_at, resolved_at, response, reported_signals, late_ack_at
       FROM interlock.controller_commands
       WHERE junction_id = $1
       ORDER BY issued_at DESC
       LIMIT $2`,
      [junctionId, capped]
    );
    return res.rows.map(mapControllerCommand);
  }
}
