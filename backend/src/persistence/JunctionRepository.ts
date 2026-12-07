import pg from 'pg';
import {
  ActualSignalMap,
  ControllerStatus,
  DegradedReason,
  EmergencyState,
  JunctionConfig,
  JunctionState,
  ManualOverrideState,
  Mode,
  PhaseState,
  SignalMap,
} from '../domain/types.js';
import { ConcurrentModificationError, DbClient } from './db.js';

export interface SimConfig {
  ack_mode: 'AUTO' | 'MANUAL';
  auto_ack_delay_ms: number;
}

export interface JunctionSummaryRow {
  id: string;
  name: string;
  mode: Mode;
  controller_status: ControllerStatus;
}

export interface JunctionLoaded {
  config: JunctionConfig;
  state: JunctionState;
  simConfig: SimConfig;
}

interface JoinedRow {
  id: string;
  name: string;
  config: JunctionConfig;
  mode: Mode;
  phase_state: PhaseState;
  current_phase: string | null;
  target_phase: string | null;
  desired_signals: SignalMap;
  actual_signals: ActualSignalMap;
  fail_safe: boolean;
  phase_entered_at: Date | string | null;
  phase_confirmed_at: Date | string | null;
  last_green_end: Record<string, string | null>;
  pending_command_id: string | null;
  controller_status: ControllerStatus;
  manual: ManualOverrideState | null;
  emergency: EmergencyState | null;
  degraded_reason: DegradedReason | null;
  sim_ack_mode: 'AUTO' | 'MANUAL';
  sim_auto_ack_delay_ms: number;
  version: string | number;
  updated_at: Date | string;
}

function toIso(val: Date | string | null): string | null {
  if (val === null) return null;
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function mapRow(row: JoinedRow): JunctionLoaded {
  return {
    config: {
      ...row.config,
      id: row.id,
      name: row.name,
    },
    state: {
      junction_id: row.id,
      mode: row.mode,
      phase_state: row.phase_state,
      current_phase: row.current_phase,
      target_phase: row.target_phase,
      desired_signals: row.desired_signals,
      actual_signals: row.actual_signals,
      fail_safe: row.fail_safe,
      phase_entered_at: toIso(row.phase_entered_at),
      phase_confirmed_at: toIso(row.phase_confirmed_at),
      last_green_end_at: row.last_green_end ?? {},
      pending_command_id: row.pending_command_id,
      controller_status: row.controller_status,
      manual: row.manual,
      emergency: row.emergency,
      degraded_reason: row.degraded_reason,
      version: Number(row.version),
      updated_at: toIso(row.updated_at) ?? new Date().toISOString(),
    },
    simConfig: {
      ack_mode: row.sim_ack_mode,
      auto_ack_delay_ms: row.sim_auto_ack_delay_ms,
    },
  };
}

export class JunctionRepository {
  async listJunctions(db: pg.Pool | DbClient): Promise<JunctionSummaryRow[]> {
    const res = await db.query<JunctionSummaryRow>(
      `SELECT j.id, j.name, s.mode, s.controller_status
       FROM interlock.junctions j
       JOIN interlock.junction_state s ON s.junction_id = j.id
       ORDER BY j.created_at ASC, j.id ASC`
    );
    return res.rows;
  }

  async createJunction(
    client: DbClient,
    config: JunctionConfig,
    initialState: JunctionState,
    simConfig: SimConfig = { ack_mode: 'AUTO', auto_ack_delay_ms: 200 }
  ): Promise<void> {
    await client.query(
      `INSERT INTO interlock.junctions (id, name, config, created_at, updated_at)
       VALUES ($1, $2, $3::jsonb, $4, $4)`,
      [config.id, config.name, JSON.stringify(config), initialState.updated_at]
    );

    await client.query(
      `INSERT INTO interlock.junction_state (
        junction_id, mode, phase_state, current_phase, target_phase,
        desired_signals, actual_signals, fail_safe, phase_entered_at, phase_confirmed_at,
        last_green_end, pending_command_id, controller_status, manual, emergency,
        degraded_reason, sim_ack_mode, sim_auto_ack_delay_ms, version, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5,
        $6::jsonb, $7::jsonb, $8, $9, $10,
        $11::jsonb, $12, $13, $14::jsonb, $15::jsonb,
        $16, $17, $18, $19, $20
      )`,
      [
        initialState.junction_id,
        initialState.mode,
        initialState.phase_state,
        initialState.current_phase,
        initialState.target_phase,
        JSON.stringify(initialState.desired_signals),
        JSON.stringify(initialState.actual_signals),
        initialState.fail_safe,
        initialState.phase_entered_at,
        initialState.phase_confirmed_at,
        JSON.stringify(initialState.last_green_end_at),
        initialState.pending_command_id,
        initialState.controller_status,
        initialState.manual ? JSON.stringify(initialState.manual) : null,
        initialState.emergency ? JSON.stringify(initialState.emergency) : null,
        initialState.degraded_reason,
        simConfig.ack_mode,
        simConfig.auto_ack_delay_ms,
        initialState.version,
        initialState.updated_at,
      ]
    );
  }

  async getJunctionForUpdate(
    client: DbClient,
    junctionId: string
  ): Promise<JunctionLoaded | null> {
    const res = await client.query<JoinedRow>(
      `SELECT j.id, j.name, j.config,
              s.mode, s.phase_state, s.current_phase, s.target_phase,
              s.desired_signals, s.actual_signals, s.fail_safe,
              s.phase_entered_at, s.phase_confirmed_at, s.last_green_end,
              s.pending_command_id, s.controller_status, s.manual, s.emergency,
              s.degraded_reason, s.sim_ack_mode, s.sim_auto_ack_delay_ms,
              s.version, s.updated_at
       FROM interlock.junction_state s
       JOIN interlock.junctions j ON j.id = s.junction_id
       WHERE s.junction_id = $1
       FOR UPDATE OF s`,
      [junctionId]
    );
    const row = res.rows[0];
    return row ? mapRow(row) : null;
  }

  async getJunction(
    db: pg.Pool | DbClient,
    junctionId: string
  ): Promise<JunctionLoaded | null> {
    const res = await db.query<JoinedRow>(
      `SELECT j.id, j.name, j.config,
              s.mode, s.phase_state, s.current_phase, s.target_phase,
              s.desired_signals, s.actual_signals, s.fail_safe,
              s.phase_entered_at, s.phase_confirmed_at, s.last_green_end,
              s.pending_command_id, s.controller_status, s.manual, s.emergency,
              s.degraded_reason, s.sim_ack_mode, s.sim_auto_ack_delay_ms,
              s.version, s.updated_at
       FROM interlock.junction_state s
       JOIN interlock.junctions j ON j.id = s.junction_id
       WHERE s.junction_id = $1`,
      [junctionId]
    );
    const row = res.rows[0];
    return row ? mapRow(row) : null;
  }

  async saveJunctionState(
    client: DbClient,
    state: JunctionState,
    expectedVersion: number
  ): Promise<number> {
    const res = await client.query<{ version: string | number }>(
      `UPDATE interlock.junction_state
       SET mode = $2,
           phase_state = $3,
           current_phase = $4,
           target_phase = $5,
           desired_signals = $6::jsonb,
           actual_signals = $7::jsonb,
           fail_safe = $8,
           phase_entered_at = $9,
           phase_confirmed_at = $10,
           last_green_end = $11::jsonb,
           pending_command_id = $12,
           controller_status = $13,
           manual = $14::jsonb,
           emergency = $15::jsonb,
           degraded_reason = $16,
           version = version + 1,
           updated_at = $17
       WHERE junction_id = $1 AND version = $18
       RETURNING version`,
      [
        state.junction_id,
        state.mode,
        state.phase_state,
        state.current_phase,
        state.target_phase,
        JSON.stringify(state.desired_signals),
        JSON.stringify(state.actual_signals),
        state.fail_safe,
        state.phase_entered_at,
        state.phase_confirmed_at,
        JSON.stringify(state.last_green_end_at),
        state.pending_command_id,
        state.controller_status,
        state.manual ? JSON.stringify(state.manual) : null,
        state.emergency ? JSON.stringify(state.emergency) : null,
        state.degraded_reason,
        state.updated_at,
        expectedVersion,
      ]
    );

    if (!res.rows[0]) {
      throw new ConcurrentModificationError(
        `Optimistic lock failed for junction ${state.junction_id} at version ${expectedVersion}`
      );
    }

    return Number(res.rows[0].version);
  }

  async updateJunctionConfig(
    client: DbClient,
    config: JunctionConfig,
    nowIso: string
  ): Promise<void> {
    await client.query(
      `UPDATE interlock.junctions
       SET name = $2, config = $3::jsonb, updated_at = $4
       WHERE id = $1`,
      [config.id, config.name, JSON.stringify(config), nowIso]
    );
  }

  async updateSimConfig(
    client: DbClient,
    junctionId: string,
    simConfig: SimConfig,
    nowIso: string
  ): Promise<void> {
    await client.query(
      `UPDATE interlock.junction_state
       SET sim_ack_mode = $2, sim_auto_ack_delay_ms = $3, updated_at = $4
       WHERE junction_id = $1`,
      [junctionId, simConfig.ack_mode, simConfig.auto_ack_delay_ms, nowIso]
    );
  }
}
