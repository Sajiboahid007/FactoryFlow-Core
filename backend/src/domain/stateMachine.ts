import {
  ALL_RED_MS,
  AuditDraft,
  Effect,
  IdGenerator,
  JunctionConfig,
  JunctionState,
  PhaseState,
  YELLOW_MS,
} from './types.js';
import {
  buildAllRedSignals,
  buildSignalsForPhase,
  buildUnknownActualSignals,
} from './signals.js';

export function createInitialState(
  config: JunctionConfig,
  now: Date
): JunctionState {
  const nowIso = now.toISOString();
  const lastGreenEndAt: Record<string, string | null> = {};
  for (const phase of config.phases) {
    lastGreenEndAt[phase.id] = nowIso;
  }

  return {
    junction_id: config.id,
    mode: 'AUTOMATIC',
    phase_state: 'ALL_RED',
    current_phase: null,
    target_phase: config.phases[0]?.id ?? null,
    desired_signals: buildAllRedSignals(config),
    actual_signals: buildUnknownActualSignals(config),
    fail_safe: false,
    phase_entered_at: nowIso,
    phase_confirmed_at: null,
    last_green_end_at: lastGreenEndAt,
    pending_command_id: null,
    controller_status: 'UNKNOWN',
    manual: null,
    emergency: null,
    degraded_reason: null,
    version: 0,
    updated_at: nowIso,
  };
}

export function issueSignalCommand(
  state: JunctionState,
  nextPhaseState: PhaseState,
  nextCurrentPhase: string | null,
  nextTargetPhase: string | null,
  now: Date,
  config: JunctionConfig,
  idGen: IdGenerator,
  actor = 'system',
  correlationId: string | null = null
): { state: JunctionState; effects: Effect[]; audit: AuditDraft[] } {
  const nowIso = now.toISOString();
  const commandId = idGen();
  const desiredSignals = buildSignalsForPhase(nextPhaseState, nextCurrentPhase, config);

  const lastGreenEndAt = { ...state.last_green_end_at };
  if (state.phase_state === 'GREEN' && nextPhaseState === 'YELLOW' && state.current_phase) {
    lastGreenEndAt[state.current_phase] = nowIso;
  }

  const prevSnapshot = {
    phase_state: state.phase_state,
    current_phase: state.current_phase,
    target_phase: state.target_phase,
    desired_signals: state.desired_signals,
  };

  const nextState: JunctionState = {
    ...state,
    phase_state: nextPhaseState,
    current_phase: nextCurrentPhase,
    target_phase: nextTargetPhase,
    desired_signals: desiredSignals,
    phase_entered_at: nowIso,
    phase_confirmed_at: null,
    last_green_end_at: lastGreenEndAt,
    pending_command_id: commandId,
    updated_at: nowIso,
  };

  const timeoutAt = new Date(now.getTime() + config.timing.command_timeout_ms).toISOString();
  const effects: Effect[] = [
    {
      kind: 'SEND_CONTROLLER_COMMAND',
      command_id: commandId,
      signals: desiredSignals,
      timeout_ms: config.timing.command_timeout_ms,
    },
    {
      kind: 'SCHEDULE_TIMER',
      timer: 'COMMAND_TIMEOUT',
      at: timeoutAt,
      ref: commandId,
    },
  ];

  const audit: AuditDraft[] = [];
  if (
    state.phase_state !== nextPhaseState ||
    state.current_phase !== nextCurrentPhase
  ) {
    audit.push({
      event_type: 'PHASE_TRANSITION',
      direction: null,
      mode: nextState.mode,
      phase_state: nextPhaseState,
      from_state: prevSnapshot,
      to_state: {
        phase_state: nextPhaseState,
        current_phase: nextCurrentPhase,
        target_phase: nextTargetPhase,
        desired_signals: desiredSignals,
      },
      actor,
      correlation_id: correlationId ?? commandId,
      details: { command_id: commandId },
    });
  }

  audit.push({
    event_type: 'SIGNAL_COMMAND_SENT',
    direction: null,
    mode: nextState.mode,
    phase_state: nextPhaseState,
    from_state: null,
    to_state: { desired_signals: desiredSignals },
    actor,
    correlation_id: commandId,
    details: {
      command_id: commandId,
      timeout_ms: config.timing.command_timeout_ms,
    },
  });

  return { state: nextState, effects, audit };
}

export function clearanceDurationMs(phaseState: PhaseState): number | null {
  if (phaseState === 'YELLOW') return YELLOW_MS;
  if (phaseState === 'ALL_RED') return ALL_RED_MS;
  return null;
}
