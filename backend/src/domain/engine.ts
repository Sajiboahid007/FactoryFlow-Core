import {
  EngineInput,
  IdGenerator,
  JunctionConfig,
  JunctionState,
  QueueView,
  StepResult,
} from './types.js';
import { assertSafe } from './invariants.js';
import {
  enterDegraded,
  handleControllerResponse,
  handleOperatorCommand,
  handleRecover,
  handleTelemetry,
  handleTick,
  handleTimerFired,
} from './arbitration.js';

let fallbackCounter = 0;
export const defaultIdGen: IdGenerator = () => {
  fallbackCounter += 1;
  return `cmd-${fallbackCounter}`;
};

export function step(
  state: JunctionState,
  queues: QueueView,
  input: EngineInput,
  now: Date,
  config: JunctionConfig,
  idGen: IdGenerator = defaultIdGen
): StepResult {
  let stepResult: StepResult;

  switch (input.kind) {
    case 'TELEMETRY':
      stepResult = handleTelemetry(
        state,
        queues,
        input.event,
        input.presence,
        now,
        config,
        idGen
      );
      break;
    case 'OPERATOR_COMMAND':
      stepResult = handleOperatorCommand(
        state,
        queues,
        input.command,
        now,
        config,
        idGen
      );
      break;
    case 'CONTROLLER_RESPONSE':
      stepResult = handleControllerResponse(
        state,
        queues,
        input,
        now,
        config,
        idGen
      );
      break;
    case 'TIMER_FIRED':
      stepResult = handleTimerFired(state, queues, input, now, config, idGen);
      break;
    case 'TICK':
      stepResult = handleTick(state, queues, now, config, idGen);
      break;
    case 'RECOVER':
      stepResult = handleRecover(state, queues, now, config, idGen);
      break;
  }

  // Defense-in-depth safety invariant guard (Section 5.4).
  // The "one in-flight command" gate (§6.3) blocks a new transition while the
  // previous command is unanswered. A step that itself resolves that command
  // (ACK, NACK or timeout) may legitimately issue the next one, e.g. a timeout
  // on an unconfirmed GREEN driving YELLOW -> ALL_RED for DEGRADED.
  const resolvedPrevPending =
    state.pending_command_id !== null &&
    stepResult.effects.some(
      (e) => e.kind === 'RESOLVE_CONTROLLER_COMMAND' && e.command_id === state.pending_command_id
    );
  try {
    assertSafe(stepResult.state, state, now, config, {
      allowPendingOverride: input.kind === 'RECOVER' || resolvedPrevPending,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Safety invariant violation';
    const guarded = enterDegraded(
      state,
      'INVARIANT_GUARD',
      now,
      config,
      idGen,
      'system',
      null,
      { prevented_error: message }
    );
    return {
      state: guarded.state,
      effects: guarded.effects,
      audit: [
        {
          event_type: 'SAFETY_INVARIANT_VIOLATION_PREVENTED',
          direction: null,
          mode: guarded.state.mode,
          phase_state: guarded.state.phase_state,
          from_state: {
            phase_state: state.phase_state,
            current_phase: state.current_phase,
            desired_signals: state.desired_signals,
          },
          to_state: {
            phase_state: stepResult.state.phase_state,
            current_phase: stepResult.state.current_phase,
            desired_signals: stepResult.state.desired_signals,
          },
          actor: 'system',
          correlation_id: null,
          details: { error: message, input_kind: input.kind },
        },
        ...guarded.audit,
      ],
      result: {
        accepted: false,
        code: 'SAFETY_INVARIANT_VIOLATION',
        message,
        httpStatus: 500,
      },
    };
  }

  return stepResult;
}
