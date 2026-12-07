import { computePhaseScores } from '../domain/scoring.js';
import { signalsEqual } from '../domain/signals.js';
import { buildQueueSummaries } from '../domain/telemetry.js';
import {
  ALL_RED_MS,
  ActualSignalMap,
  ControllerStatus,
  DegradedReason,
  Direction,
  EmergencyState,
  JunctionConfig,
  JunctionState,
  ManualOverrideState,
  Mode,
  PhaseScoreBreakdown,
  PhaseState,
  PresenceRecord,
  QueueDirectionSummary,
  QueueView,
  SignalMap,
  YELLOW_MS,
} from '../domain/types.js';
import { ControllerCommandRow } from '../persistence/CommandRepository.js';
import { SimConfig } from '../persistence/JunctionRepository.js';

export interface JunctionSnapshot {
  id: string;
  name: string;
  config: Omit<JunctionConfig, 'id' | 'name'>;
  mode: Mode;
  phase_state: PhaseState;
  current_phase: string | null;
  target_phase: string | null;
  desired_signals: SignalMap;
  actual_signals: ActualSignalMap;
  signals_in_sync: boolean;
  fail_safe: boolean;
  controller: {
    status: ControllerStatus;
    ack_mode: 'AUTO' | 'MANUAL';
    auto_ack_delay_ms: number;
    pending_command: ControllerCommandRow | null;
    last_response_at: string | null;
  };
  queues: Partial<Record<Direction, QueueDirectionSummary>>;
  present_vehicles: Array<{
    vehicle_id: string;
    direction: Direction;
    vehicle_type: PresenceRecord['vehicle_type'];
    last_sequence_no: number;
    arrived_at: string | null;
  }>;
  scores: Record<string, PhaseScoreBreakdown>;
  timers: {
    phase_entered_at: string | null;
    phase_confirmed_at: string | null;
    next_transition_at: string | null;
    min_green_until: string | null;
  };
  manual: ManualOverrideState | null;
  emergency: EmergencyState | null;
  degraded_reason: DegradedReason | null;
  version: number;
  updated_at: string;
  server_time: string;
}

export function buildJunctionSnapshot(params: {
  config: JunctionConfig;
  state: JunctionState;
  simConfig: SimConfig;
  queues: QueueView;
  presentVehicles: PresenceRecord[];
  pendingCommand: ControllerCommandRow | null;
  lastResponseAt: string | null;
  now: Date;
}): JunctionSnapshot {
  const { config, state, simConfig, queues, presentVehicles, pendingCommand, lastResponseAt, now } =
    params;

  let nextTransitionAt: string | null = null;
  let minGreenUntil: string | null = null;

  if (state.phase_confirmed_at) {
    const confirmedMs = Date.parse(state.phase_confirmed_at);
    if (state.phase_state === 'YELLOW') {
      nextTransitionAt = new Date(confirmedMs + YELLOW_MS).toISOString();
    } else if (state.phase_state === 'ALL_RED') {
      nextTransitionAt = new Date(confirmedMs + ALL_RED_MS).toISOString();
    } else if (state.phase_state === 'GREEN') {
      minGreenUntil = new Date(confirmedMs + config.timing.min_green_s * 1000).toISOString();
    }
  }

  return {
    id: config.id,
    name: config.name,
    config: {
      directions: config.directions,
      phases: config.phases,
      timing: config.timing,
      scoring: config.scoring,
    },
    mode: state.mode,
    phase_state: state.phase_state,
    current_phase: state.current_phase,
    target_phase: state.target_phase,
    desired_signals: state.desired_signals,
    actual_signals: state.actual_signals,
    signals_in_sync: signalsEqual(state.desired_signals, state.actual_signals, config.directions),
    fail_safe: state.fail_safe,
    controller: {
      status: state.controller_status,
      ack_mode: simConfig.ack_mode,
      auto_ack_delay_ms: simConfig.auto_ack_delay_ms,
      pending_command: pendingCommand,
      last_response_at: lastResponseAt,
    },
    queues: buildQueueSummaries(queues, now, config),
    present_vehicles: presentVehicles.map((v) => ({
      vehicle_id: v.vehicle_id,
      direction: v.direction,
      vehicle_type: v.vehicle_type,
      last_sequence_no: v.last_sequence_no,
      arrived_at: v.arrived_at,
    })),
    scores: computePhaseScores(queues, state, now, config),
    timers: {
      phase_entered_at: state.phase_entered_at,
      phase_confirmed_at: state.phase_confirmed_at,
      next_transition_at: nextTransitionAt,
      min_green_until: minGreenUntil,
    },
    manual: state.manual,
    emergency: state.emergency,
    degraded_reason: state.degraded_reason,
    version: state.version,
    updated_at: state.updated_at,
    server_time: now.toISOString(),
  };
}
