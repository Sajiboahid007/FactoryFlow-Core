import {
  JunctionConfig,
  JunctionState,
  MAX_WAIT_CAP_S,
  PhaseScoreBreakdown,
  PresenceRecord,
  QueueView,
  VEHICLE_PRIORITY_WEIGHTS,
} from './types.js';

export function getNonEmergencyPresentForPhase(
  phaseId: string,
  queues: QueueView,
  config: Pick<JunctionConfig, 'phases'>
): PresenceRecord[] {
  const phase = config.phases.find((p) => p.id === phaseId);
  if (!phase) return [];
  const result: PresenceRecord[] = [];
  for (const dir of phase.directions) {
    const records = queues[dir] ?? [];
    for (const rec of records) {
      if (rec.status === 'PRESENT' && rec.vehicle_type !== 'EMERGENCY') {
        result.push(rec);
      }
    }
  }
  return result;
}

export function computePhaseScores(
  queues: QueueView,
  state: Pick<JunctionState, 'last_green_end_at'>,
  now: Date,
  config: Pick<JunctionConfig, 'phases' | 'timing' | 'scoring'>
): Record<string, PhaseScoreBreakdown> {
  const result: Record<string, PhaseScoreBreakdown> = {};
  const nowMs = now.getTime();

  for (const phase of config.phases) {
    const vehicles = getNonEmergencyPresentForPhase(phase.id, queues, config);
    const Q = vehicles.length;

    let P = 0;
    let maxWaitS = 0;

    for (const v of vehicles) {
      if (v.vehicle_type !== 'EMERGENCY') {
        P += VEHICLE_PRIORITY_WEIGHTS[v.vehicle_type];
      }
      if (v.arrived_at) {
        const waitS = Math.max(0, (nowMs - Date.parse(v.arrived_at)) / 1000);
        if (waitS > maxWaitS) {
          maxWaitS = waitS;
        }
      }
    }

    const W = Q === 0 ? 0 : Math.min(MAX_WAIT_CAP_S, Math.floor(maxWaitS));

    const lastEndIso = state.last_green_end_at[phase.id];
    let S = 0;
    if (Q > 0 && lastEndIso) {
      const sinceGreenEndS = Math.max(0, (nowMs - Date.parse(lastEndIso)) / 1000);
      if (sinceGreenEndS >= config.timing.starvation_threshold_s) {
        S = config.scoring.starvation_bonus;
      }
    }

    const total =
      config.scoring.w_queue * Q +
      config.scoring.w_priority * P +
      config.scoring.w_wait * W +
      S;

    result[phase.id] = { Q, P, W, S, total };
  }

  return result;
}

export interface PhaseDecision {
  shouldSwitch: boolean;
  targetPhase: string | null;
  reason: 'HOLD' | 'STARVATION' | 'MAX_GREEN' | 'GAP_OUT' | 'SCORE_ADVANTAGE';
  scores: Record<string, PhaseScoreBreakdown>;
}

/**
 * Pure deterministic switch evaluation for AUTOMATIC mode when phase_state === 'GREEN'.
 */
export function decideNextPhase(
  state: Pick<
    JunctionState,
    | 'mode'
    | 'phase_state'
    | 'current_phase'
    | 'pending_command_id'
    | 'phase_confirmed_at'
    | 'last_green_end_at'
  >,
  queues: QueueView,
  now: Date,
  config: Pick<JunctionConfig, 'phases' | 'timing' | 'scoring'>
): PhaseDecision {
  const scores = computePhaseScores(queues, state, now, config);

  if (
    state.mode !== 'AUTOMATIC' ||
    state.phase_state !== 'GREEN' ||
    !state.current_phase ||
    state.pending_command_id !== null ||
    !state.phase_confirmed_at
  ) {
    return { shouldSwitch: false, targetPhase: null, reason: 'HOLD', scores };
  }

  const elapsedS = (now.getTime() - Date.parse(state.phase_confirmed_at)) / 1000;
  if (elapsedS < config.timing.min_green_s) {
    return { shouldSwitch: false, targetPhase: null, reason: 'HOLD', scores };
  }

  const currentScore = scores[state.current_phase];
  if (!currentScore) {
    return { shouldSwitch: false, targetPhase: null, reason: 'HOLD', scores };
  }

  // Find highest-scoring other phase; deterministic tie-break by config.phases order
  let bestOtherId: string | null = null;
  let bestOtherScore: PhaseScoreBreakdown | null = null;
  let bestStarvingId: string | null = null;
  let bestStarvingScore: PhaseScoreBreakdown | null = null;

  for (const phase of config.phases) {
    if (phase.id === state.current_phase) continue;
    const s = scores[phase.id]!;
    if (!bestOtherScore || s.total > bestOtherScore.total) {
      bestOtherId = phase.id;
      bestOtherScore = s;
    }
    if (s.S > 0 && (!bestStarvingScore || s.total > bestStarvingScore.total)) {
      bestStarvingId = phase.id;
      bestStarvingScore = s;
    }
  }

  if (!bestOtherId || !bestOtherScore || bestOtherScore.total === 0) {
    return { shouldSwitch: false, targetPhase: null, reason: 'HOLD', scores };
  }

  // Rule 4: Starvation protection
  if (bestStarvingId && bestStarvingScore && bestStarvingScore.S > 0) {
    return {
      shouldSwitch: true,
      targetPhase: bestStarvingId,
      reason: 'STARVATION',
      scores,
    };
  }

  // Rule 5: Max green
  if (elapsedS >= config.timing.max_green_s && bestOtherScore.Q > 0) {
    return {
      shouldSwitch: true,
      targetPhase: bestOtherId,
      reason: 'MAX_GREEN',
      scores,
    };
  }

  // Rule 6: Gap-out (current empty, competing demand present)
  if (currentScore.Q === 0 && bestOtherScore.Q > 0) {
    return {
      shouldSwitch: true,
      targetPhase: bestOtherId,
      reason: 'GAP_OUT',
      scores,
    };
  }

  // Rule 7: Score advantage over hysteresis
  if (bestOtherScore.total > currentScore.total + config.scoring.hysteresis) {
    return {
      shouldSwitch: true,
      targetPhase: bestOtherId,
      reason: 'SCORE_ADVANTAGE',
      scores,
    };
  }

  return { shouldSwitch: false, targetPhase: null, reason: 'HOLD', scores };
}

/**
 * Picks which phase should go GREEN after ALL_RED completes in AUTOMATIC mode.
 * Falls back to first configured phase ("rest in green") when all queues are empty.
 */
export function pickPhaseForGreen(
  state: Pick<JunctionState, 'target_phase' | 'last_green_end_at'>,
  queues: QueueView,
  now: Date,
  config: Pick<JunctionConfig, 'phases' | 'timing' | 'scoring'>
): string {
  // The scheduler already chose target_phase when it started the switch (§7.2).
  // Commit that choice; re-scoring here would let a just-ended phase win again
  // and defeat max-green / starvation protection.
  if (state.target_phase && config.phases.some((p) => p.id === state.target_phase)) {
    return state.target_phase;
  }

  const scores = computePhaseScores(queues, state, now, config);

  let bestId: string | null = null;
  let bestTotal = -1;
  for (const phase of config.phases) {
    const s = scores[phase.id]!;
    if (s.total > bestTotal) {
      bestTotal = s.total;
      bestId = phase.id;
    }
  }

  if (bestId && bestTotal > 0) {
    return bestId;
  }

  return config.phases[0]!.id;
}
