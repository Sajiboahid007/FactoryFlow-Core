import {
  ALL_RED_MS,
  ActualSignalMap,
  JunctionConfig,
  JunctionState,
  SignalMap,
  YELLOW_MS,
} from './types.js';
import { DomainError } from './errors.js';

export function findActiveGreenOrYellowPhases(
  signals: SignalMap | ActualSignalMap,
  config: Pick<JunctionConfig, 'phases'>
): { greenPhases: string[]; yellowPhases: string[] } {
  const greenPhases: string[] = [];
  const yellowPhases: string[] = [];

  for (const phase of config.phases) {
    let hasGreen = false;
    let hasYellow = false;
    for (const dir of phase.directions) {
      const color = signals[dir];
      if (color === 'GREEN') hasGreen = true;
      if (color === 'YELLOW') hasYellow = true;
    }
    if (hasGreen) greenPhases.push(phase.id);
    if (hasYellow) yellowPhases.push(phase.id);
  }

  return { greenPhases, yellowPhases };
}

export function hasConflictingGreens(
  signals: SignalMap | ActualSignalMap,
  config: Pick<JunctionConfig, 'phases'>
): boolean {
  const { greenPhases, yellowPhases } = findActiveGreenOrYellowPhases(signals, config);
  if (greenPhases.length > 1) return true;
  // A phase showing GREEN while another shows YELLOW is also a conflicting movement
  if (greenPhases.length === 1 && yellowPhases.some((p) => p !== greenPhases[0])) {
    return true;
  }
  if (yellowPhases.length > 1) return true;
  return false;
}

export function assertNoConflictingGreens(
  signals: SignalMap | ActualSignalMap,
  config: Pick<JunctionConfig, 'phases'>
): void {
  if (hasConflictingGreens(signals, config)) {
    throw new DomainError(
      'SAFETY_INVARIANT_VIOLATION',
      'Conflicting phases cannot be GREEN/YELLOW simultaneously',
      { signals }
    );
  }
}

export interface TransitionCheckOptions {
  allowPendingOverride?: boolean; // used only during boot recovery when abandoning prior in-flight cmds
}

export function isLegalTransition(
  prev: Pick<
    JunctionState,
    'phase_state' | 'current_phase' | 'phase_confirmed_at' | 'pending_command_id' | 'mode'
  >,
  next: Pick<JunctionState, 'phase_state' | 'current_phase' | 'mode'>,
  now: Date,
  options?: TransitionCheckOptions
): { legal: boolean; reason?: string } {
  const fromState = prev.phase_state;
  const toState = next.phase_state;
  const pendingBlocked = !options?.allowPendingOverride && prev.pending_command_id !== null;

  // Same phase_state hold / re-command
  if (fromState === toState) {
    if (fromState === 'GREEN' && prev.current_phase !== next.current_phase) {
      return {
        legal: false,
        reason: `Direct GREEN(${prev.current_phase}) -> GREEN(${next.current_phase}) is forbidden`,
      };
    }
    if (fromState === 'YELLOW' && prev.current_phase !== next.current_phase) {
      return {
        legal: false,
        reason: `Direct YELLOW(${prev.current_phase}) -> YELLOW(${next.current_phase}) is forbidden`,
      };
    }
    return { legal: true };
  }

  // GREEN(c) -> YELLOW(c)
  if (fromState === 'GREEN' && toState === 'YELLOW') {
    if (pendingBlocked) {
      return { legal: false, reason: 'Cannot start GREEN -> YELLOW while a command is pending' };
    }
    if (!prev.current_phase || prev.current_phase !== next.current_phase) {
      return {
        legal: false,
        reason: `GREEN(${prev.current_phase}) -> YELLOW(${next.current_phase}) must preserve current_phase`,
      };
    }
    return { legal: true };
  }

  // YELLOW(c) -> ALL_RED
  if (fromState === 'YELLOW' && toState === 'ALL_RED') {
    if (pendingBlocked) {
      return { legal: false, reason: 'YELLOW command must be ACKed before transitioning to ALL_RED' };
    }
    if (!prev.phase_confirmed_at) {
      return { legal: false, reason: 'YELLOW has not been confirmed by controller yet' };
    }
    const elapsedMs = now.getTime() - Date.parse(prev.phase_confirmed_at);
    if (elapsedMs < YELLOW_MS) {
      return {
        legal: false,
        reason: `YELLOW duration ${elapsedMs}ms < mandatory ${YELLOW_MS}ms`,
      };
    }
    if (next.current_phase !== null) {
      return { legal: false, reason: 'ALL_RED must have current_phase = null' };
    }
    return { legal: true };
  }

  // ALL_RED -> GREEN(t)
  if (fromState === 'ALL_RED' && toState === 'GREEN') {
    if (pendingBlocked) {
      return { legal: false, reason: 'ALL_RED command must be ACKed before transitioning to GREEN' };
    }
    if (next.mode === 'DEGRADED' || prev.mode === 'DEGRADED') {
      return { legal: false, reason: 'Cannot transition to GREEN while in DEGRADED mode' };
    }
    if (!prev.phase_confirmed_at) {
      return { legal: false, reason: 'ALL_RED has not been confirmed by controller yet' };
    }
    const elapsedMs = now.getTime() - Date.parse(prev.phase_confirmed_at);
    if (elapsedMs < ALL_RED_MS) {
      return {
        legal: false,
        reason: `ALL_RED duration ${elapsedMs}ms < mandatory ${ALL_RED_MS}ms`,
      };
    }
    if (!next.current_phase) {
      return { legal: false, reason: 'Transitioning to GREEN requires a non-null current_phase' };
    }
    return { legal: true };
  }

  // GREEN -> ALL_RED, YELLOW -> GREEN, ALL_RED -> YELLOW are all forbidden
  return {
    legal: false,
    reason: `Forbidden transition ${fromState} -> ${toState}`,
  };
}

export function assertSafe(
  next: JunctionState,
  prev: JunctionState,
  now: Date,
  config: Pick<JunctionConfig, 'directions' | 'phases'>,
  options?: TransitionCheckOptions
): void {
  assertNoConflictingGreens(next.desired_signals, config);
  assertNoConflictingGreens(next.actual_signals, config);

  if (next.mode === 'DEGRADED') {
    for (const dir of config.directions) {
      if (next.desired_signals[dir] === 'GREEN') {
        throw new DomainError(
          'SAFETY_INVARIANT_VIOLATION',
          'GREEN cannot be desired while in DEGRADED mode'
        );
      }
    }
    if (next.phase_state === 'GREEN') {
      throw new DomainError(
        'SAFETY_INVARIANT_VIOLATION',
        'phase_state cannot be GREEN in DEGRADED mode'
      );
    }
  }

  const transition = isLegalTransition(prev, next, now, options);
  if (!transition.legal) {
    throw new DomainError(
      'SAFETY_INVARIANT_VIOLATION',
      transition.reason ?? 'Illegal state transition'
    );
  }
}
