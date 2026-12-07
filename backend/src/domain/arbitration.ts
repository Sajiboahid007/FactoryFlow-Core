import {
  ALL_RED_MS,
  AuditDraft,
  DegradedReason,
  Effect,
  EmergencyEntry,
  EngineInput,
  IdGenerator,
  JunctionConfig,
  JunctionState,
  OperatorCommand,
  QueueView,
  StepResult,
  ValidatedTelemetryEvent,
  YELLOW_MS,
} from './types.js';
import {
  buildAllRedSignals,
  buildUnknownActualSignals,
  findPhaseForDirection,
  signalsEqual,
} from './signals.js';
import { decideNextPhase, pickPhaseForGreen } from './scoring.js';
import { clearanceDurationMs, issueSignalCommand } from './stateMachine.js';
import { applyPresenceToQueueView, applyTelemetryToPresence } from './telemetry.js';

/**
 * Removes a vehicle from the emergency FIFO queue. Vehicles in the phase that
 * is currently being served (the head's phase) move to the front, keeping FIFO
 * order otherwise, so same-phase vehicles are served together (§9.2) before a
 * conflicting phase gets its transition.
 */
export function removeEmergencyEntry(
  queue: EmergencyEntry[],
  vehicleId: string
): EmergencyEntry[] {
  const servedPhase = queue[0]?.phase;
  const remaining = queue.filter((e) => e.vehicle_id !== vehicleId);
  if (!servedPhase) return remaining;
  return [
    ...remaining.filter((e) => e.phase === servedPhase),
    ...remaining.filter((e) => e.phase !== servedPhase),
  ];
}

export function enterDegraded(
  state: JunctionState,
  reason: DegradedReason,
  now: Date,
  config: JunctionConfig,
  idGen: IdGenerator,
  actor = 'system',
  correlationId: string | null = null,
  extraDetails?: Record<string, unknown>
): { state: JunctionState; effects: Effect[]; audit: AuditDraft[] } {
  const nowIso = now.toISOString();
  const effects: Effect[] = [];
  const audit: AuditDraft[] = [];

  let next: JunctionState = { ...state };
  const wasDegraded = next.mode === 'DEGRADED';

  if (next.manual) {
    effects.push({ kind: 'CANCEL_TIMER', timer: 'MANUAL_EXPIRY', ref: next.manual.command_id });
    next.manual = null;
  }

  next.target_phase = null;
  next.mode = 'DEGRADED';
  next.fail_safe = true;
  next.degraded_reason = reason;
  next.updated_at = nowIso;

  if (!wasDegraded) {
    audit.push({
      event_type: 'DEGRADED_ENTERED',
      direction: null,
      mode: 'DEGRADED',
      phase_state: next.phase_state,
      from_state: { mode: state.mode, fail_safe: state.fail_safe },
      to_state: { mode: 'DEGRADED', fail_safe: true, reason },
      actor,
      correlation_id: correlationId,
      details: { reason, ...extraDetails },
    });
    audit.push({
      event_type: 'MODE_CHANGED',
      direction: null,
      mode: 'DEGRADED',
      phase_state: next.phase_state,
      from_state: { mode: state.mode },
      to_state: { mode: 'DEGRADED' },
      actor,
      correlation_id: correlationId,
      details: { reason },
    });
  }

  // Drive signals toward ALL_RED safely without violating INV-2
  if (next.pending_command_id === null) {
    if (next.phase_state === 'GREEN') {
      const cmd = issueSignalCommand(
        next,
        'YELLOW',
        next.current_phase,
        null,
        now,
        config,
        idGen,
        actor,
        correlationId
      );
      next = cmd.state;
      effects.push(...cmd.effects);
      audit.push(...cmd.audit);
    } else if (next.phase_state === 'YELLOW') {
      const confirmedElapsed =
        next.phase_confirmed_at !== null
          ? now.getTime() - Date.parse(next.phase_confirmed_at)
          : -1;
      if (confirmedElapsed >= YELLOW_MS) {
        const cmd = issueSignalCommand(
          next,
          'ALL_RED',
          null,
          null,
          now,
          config,
          idGen,
          actor,
          correlationId
        );
        next = cmd.state;
        effects.push(...cmd.effects);
        audit.push(...cmd.audit);
      } else if (next.phase_confirmed_at === null) {
        // Previous YELLOW command wasn't confirmed: retry YELLOW so hardware shows warning before ALL_RED
        const cmd = issueSignalCommand(
          next,
          'YELLOW',
          next.current_phase,
          null,
          now,
          config,
          idGen,
          actor,
          correlationId
        );
        next = cmd.state;
        effects.push(...cmd.effects);
        audit.push(...cmd.audit);
      }
    } else if (next.phase_state === 'ALL_RED') {
      const allRed = buildAllRedSignals(config);
      const needsConfirm =
        next.phase_confirmed_at === null ||
        !signalsEqual(next.actual_signals, allRed, config.directions) ||
        !signalsEqual(next.desired_signals, allRed, config.directions);
      if (needsConfirm) {
        const cmd = issueSignalCommand(
          next,
          'ALL_RED',
          null,
          null,
          now,
          config,
          idGen,
          actor,
          correlationId
        );
        next = cmd.state;
        effects.push(...cmd.effects);
        audit.push(...cmd.audit);
      }
    }
  }

  return { state: next, effects, audit };
}

function advancePhaseIfReady(
  state: JunctionState,
  queues: QueueView,
  now: Date,
  config: JunctionConfig,
  idGen: IdGenerator,
  actor = 'system'
): { state: JunctionState; effects: Effect[]; audit: AuditDraft[] } {
  const effects: Effect[] = [];
  const audit: AuditDraft[] = [];
  let next = state;

  if (next.pending_command_id !== null) {
    return { state: next, effects, audit };
  }

  if (next.phase_state === 'YELLOW' && next.phase_confirmed_at) {
    const elapsed = now.getTime() - Date.parse(next.phase_confirmed_at);
    if (elapsed >= YELLOW_MS) {
      return issueSignalCommand(
        next,
        'ALL_RED',
        null,
        next.target_phase,
        now,
        config,
        idGen,
        actor
      );
    }
  }

  if (next.phase_state === 'ALL_RED' && next.phase_confirmed_at && next.mode !== 'DEGRADED') {
    const elapsed = now.getTime() - Date.parse(next.phase_confirmed_at);
    if (elapsed >= ALL_RED_MS) {
      let chosenPhase: string;
      if (next.mode === 'EMERGENCY' && next.emergency && next.emergency.queue.length > 0) {
        chosenPhase = next.emergency.queue[0]!.phase;
      } else if (next.mode === 'MANUAL' && next.manual) {
        chosenPhase = next.manual.phase;
      } else {
        chosenPhase = pickPhaseForGreen(next, queues, now, config);
      }
      return issueSignalCommand(
        next,
        'GREEN',
        chosenPhase,
        null,
        now,
        config,
        idGen,
        actor
      );
    }
  }

  if (next.phase_state === 'GREEN') {
    if (next.mode === 'EMERGENCY' && next.emergency && next.emergency.queue.length > 0) {
      const headPhase = next.emergency.queue[0]!.phase;
      if (next.current_phase !== headPhase) {
        return issueSignalCommand(
          next,
          'YELLOW',
          next.current_phase,
          headPhase,
          now,
          config,
          idGen,
          actor
        );
      }
    } else if (next.mode === 'MANUAL' && next.manual) {
      if (next.current_phase !== next.manual.phase) {
        return issueSignalCommand(
          next,
          'YELLOW',
          next.current_phase,
          next.manual.phase,
          now,
          config,
          idGen,
          actor
        );
      }
    } else if (next.mode === 'AUTOMATIC') {
      const decision = decideNextPhase(next, queues, now, config);
      if (decision.shouldSwitch && decision.targetPhase) {
        if (decision.reason === 'STARVATION') {
          audit.push({
            event_type: 'STARVATION_PROTECTION_TRIGGERED',
            direction: null,
            mode: next.mode,
            phase_state: next.phase_state,
            from_state: null,
            to_state: { target_phase: decision.targetPhase },
            actor,
            correlation_id: null,
            details: {
              from_phase: next.current_phase,
              to_phase: decision.targetPhase,
              scores: decision.scores,
            },
          });
        }
        const cmd = issueSignalCommand(
          next,
          'YELLOW',
          next.current_phase,
          decision.targetPhase,
          now,
          config,
          idGen,
          actor
        );
        next = cmd.state;
        effects.push(...cmd.effects);
        audit.push(...cmd.audit);
      }
    }
  }

  return { state: next, effects, audit };
}

export function handleTelemetry(
  state: JunctionState,
  queues: QueueView,
  event: ValidatedTelemetryEvent,
  presence: Parameters<typeof applyTelemetryToPresence>[1],
  now: Date,
  config: JunctionConfig,
  idGen: IdGenerator
): StepResult {
  const nowIso = now.toISOString();
  const phase = findPhaseForDirection(event.direction, config);
  if (!phase) {
    return {
      state,
      effects: [],
      audit: [],
      result: {
        accepted: false,
        code: 'INVALID_DIRECTION',
        message: `Direction "${event.direction}" is not configured for junction "${config.id}"`,
        httpStatus: 422,
      },
    };
  }

  const transition = applyTelemetryToPresence(event, presence, now);
  if (transition.outcome === 'stale_ignored') {
    return {
      state,
      effects: [],
      audit: [
        {
          event_type: 'TELEMETRY_STALE_IGNORED',
          direction: event.direction,
          mode: state.mode,
          phase_state: state.phase_state,
          from_state: null,
          to_state: null,
          actor: 'sensor',
          correlation_id: event.event_id,
          details: {
            vehicle_id: event.vehicle_id,
            sequence_no: event.sequence_no,
            last_sequence_no: presence?.last_sequence_no ?? null,
          },
        },
      ],
      result: {
        accepted: false,
        code: 'STALE_IGNORED',
        message: 'Out-of-order stale sequence_no ignored',
        httpStatus: 200,
      },
    };
  }

  const effects: Effect[] = [
    { kind: 'UPSERT_PRESENCE', record: transition.nextPresence },
  ];
  const audit: AuditDraft[] = [
    {
      event_type: 'TELEMETRY_ACCEPTED',
      direction: event.direction,
      mode: state.mode,
      phase_state: state.phase_state,
      from_state: null,
      to_state: null,
      actor: 'sensor',
      correlation_id: event.event_id,
      details: {
        event_type: event.event_type,
        vehicle_id: event.vehicle_id,
        vehicle_type: event.vehicle_type,
        sequence_no: event.sequence_no,
        note: transition.note ?? null,
      },
    },
  ];

  const updatedQueues = applyPresenceToQueueView(queues, transition.nextPresence);
  if (transition.queueChanged) {
    audit.push({
      event_type: 'QUEUE_UPDATED',
      direction: event.direction,
      mode: state.mode,
      phase_state: state.phase_state,
      from_state: null,
      to_state: null,
      actor: 'sensor',
      correlation_id: event.event_id,
      details: {
        vehicle_id: event.vehicle_id,
        status: transition.nextPresence.status,
      },
    });
  }

  let next: JunctionState = { ...state, updated_at: nowIso };

  // Emergency handling
  if (event.vehicle_type === 'EMERGENCY') {
    if (event.event_type === 'VEHICLE_ARRIVED') {
      const existingQueue = next.emergency?.queue ?? [];
      const alreadyQueued = existingQueue.some((e) => e.vehicle_id === event.vehicle_id);
      const newEntry = {
        vehicle_id: event.vehicle_id,
        direction: event.direction,
        phase: phase.id,
        arrived_at: transition.nextPresence.arrived_at ?? nowIso,
      };
      const newQueue = alreadyQueued ? existingQueue : [...existingQueue, newEntry];
      const emergencyState = {
        queue: newQueue,
        started_at: next.emergency?.started_at ?? nowIso,
      };
      next.emergency = emergencyState;

      if (!alreadyQueued) {
        const expAt = new Date(
          Date.parse(newEntry.arrived_at) + config.timing.emergency_timeout_s * 1000
        ).toISOString();
        effects.push({
          kind: 'SCHEDULE_TIMER',
          timer: 'EMERGENCY_TIMEOUT',
          at: expAt,
          ref: event.vehicle_id,
        });
      }

      if (next.mode === 'DEGRADED') {
        audit.push({
          event_type: 'EMERGENCY_BLOCKED_DEGRADED',
          direction: event.direction,
          mode: next.mode,
          phase_state: next.phase_state,
          from_state: null,
          to_state: null,
          actor: 'sensor',
          correlation_id: event.event_id,
          details: { vehicle_id: event.vehicle_id, phase: phase.id },
        });
      } else {
        if (next.mode === 'MANUAL' && next.manual) {
          effects.push({
            kind: 'CANCEL_TIMER',
            timer: 'MANUAL_EXPIRY',
            ref: next.manual.command_id,
          });
          audit.push({
            event_type: 'MANUAL_OVERRIDE_PREEMPTED',
            direction: event.direction,
            mode: 'EMERGENCY',
            phase_state: next.phase_state,
            from_state: { manual: next.manual },
            to_state: { emergency_vehicle: event.vehicle_id },
            actor: 'sensor',
            correlation_id: event.event_id,
            details: {
              preempted_operator: next.manual.operator_id,
              emergency_vehicle_id: event.vehicle_id,
            },
          });
          next.manual = null;
        }

        const prevMode = next.mode;
        if (prevMode !== 'EMERGENCY') {
          next.mode = 'EMERGENCY';
          audit.push({
            event_type: 'EMERGENCY_PREEMPTION_STARTED',
            direction: event.direction,
            mode: 'EMERGENCY',
            phase_state: next.phase_state,
            from_state: { mode: prevMode },
            to_state: { mode: 'EMERGENCY', phase: phase.id },
            actor: 'sensor',
            correlation_id: event.event_id,
            details: { vehicle_id: event.vehicle_id, phase: phase.id },
          });
          audit.push({
            event_type: 'MODE_CHANGED',
            direction: event.direction,
            mode: 'EMERGENCY',
            phase_state: next.phase_state,
            from_state: { mode: prevMode },
            to_state: { mode: 'EMERGENCY' },
            actor: 'sensor',
            correlation_id: event.event_id,
            details: null,
          });
        }

        const headPhase = next.emergency.queue[0]!.phase;
        if (next.phase_state === 'YELLOW' || next.phase_state === 'ALL_RED') {
          next.target_phase = headPhase;
        } else if (next.phase_state === 'GREEN' && next.current_phase !== headPhase) {
          if (next.pending_command_id === null) {
            const cmd = issueSignalCommand(
              next,
              'YELLOW',
              next.current_phase,
              headPhase,
              now,
              config,
              idGen,
              'system',
              event.event_id
            );
            next = cmd.state;
            effects.push(...cmd.effects);
            audit.push(...cmd.audit);
          } else {
            next.target_phase = headPhase;
          }
        }
      }
    } else if (event.event_type === 'VEHICLE_CLEARED') {
      if (next.emergency) {
        const remaining = removeEmergencyEntry(next.emergency.queue, event.vehicle_id);
        effects.push({
          kind: 'CANCEL_TIMER',
          timer: 'EMERGENCY_TIMEOUT',
          ref: event.vehicle_id,
        });

        if (remaining.length === 0) {
          next.emergency = null;
          if (next.mode === 'EMERGENCY') {
            next.mode = 'AUTOMATIC';
            audit.push({
              event_type: 'EMERGENCY_CLEARED',
              direction: event.direction,
              mode: 'AUTOMATIC',
              phase_state: next.phase_state,
              from_state: { mode: 'EMERGENCY' },
              to_state: { mode: 'AUTOMATIC' },
              actor: 'sensor',
              correlation_id: event.event_id,
              details: { vehicle_id: event.vehicle_id },
            });
            audit.push({
              event_type: 'MODE_CHANGED',
              direction: event.direction,
              mode: 'AUTOMATIC',
              phase_state: next.phase_state,
              from_state: { mode: 'EMERGENCY' },
              to_state: { mode: 'AUTOMATIC' },
              actor: 'sensor',
              correlation_id: event.event_id,
              details: null,
            });
          } else {
            audit.push({
              event_type: 'EMERGENCY_CLEARED',
              direction: event.direction,
              mode: next.mode,
              phase_state: next.phase_state,
              from_state: null,
              to_state: null,
              actor: 'sensor',
              correlation_id: event.event_id,
              details: { vehicle_id: event.vehicle_id },
            });
          }
        } else {
          next.emergency = {
            ...next.emergency,
            queue: remaining,
          };
          const nextHeadPhase = remaining[0]!.phase;
          if (next.mode === 'EMERGENCY') {
            if (next.phase_state === 'YELLOW' || next.phase_state === 'ALL_RED') {
              next.target_phase = nextHeadPhase;
            } else if (
              next.phase_state === 'GREEN' &&
              next.current_phase !== nextHeadPhase &&
              next.pending_command_id === null
            ) {
              const cmd = issueSignalCommand(
                next,
                'YELLOW',
                next.current_phase,
                nextHeadPhase,
                now,
                config,
                idGen,
                'system',
                event.event_id
              );
              next = cmd.state;
              effects.push(...cmd.effects);
              audit.push(...cmd.audit);
            }
          }
        }
      }
    }
  }

  // Evaluate automatic scheduling after telemetry event (Section 7.2)
  if (next.mode === 'AUTOMATIC' && next.phase_state === 'GREEN' && next.pending_command_id === null) {
    const adv = advancePhaseIfReady(next, updatedQueues, now, config, idGen, 'system');
    next = adv.state;
    effects.push(...adv.effects);
    audit.push(...adv.audit);
  }

  return {
    state: next,
    effects,
    audit,
    result: {
      accepted: true,
      code: 'ACCEPTED',
      note: transition.note,
      httpStatus: 201,
    },
  };
}

export function handleOperatorCommand(
  state: JunctionState,
  queues: QueueView,
  command: OperatorCommand,
  now: Date,
  config: JunctionConfig,
  idGen: IdGenerator
): StepResult {
  const actor = `operator:${command.operator_id}`;
  const nowIso = now.toISOString();

  if (command.type === 'MANUAL_GREEN_REQUEST') {
    // POL-1 rule 6: every rejection is audited with a reason code.
    const rejectionAudit = (reasonCode: string): AuditDraft => ({
      event_type: 'MANUAL_OVERRIDE_REJECTED',
      direction: command.direction ?? null,
      mode: state.mode,
      phase_state: state.phase_state,
      from_state: null,
      to_state: null,
      actor,
      correlation_id: command.command_id,
      details: { reason_code: reasonCode, phase: command.phase ?? null },
    });
    let targetPhaseId: string | undefined;
    if (command.phase) {
      const found = config.phases.find((p) => p.id === command.phase);
      if (!found) {
        return {
          state,
          effects: [],
          audit: [rejectionAudit('INVALID_PHASE')],
        result: {
          accepted: false,
          code: 'INVALID_PHASE',
            message: `Phase "${command.phase}" does not exist on junction "${config.id}"`,
            httpStatus: 422,
          },
        };
      }
      targetPhaseId = found.id;
    } else if (command.direction) {
      const found = findPhaseForDirection(command.direction, config);
      if (!found) {
        return {
          state,
          effects: [],
          audit: [rejectionAudit('INVALID_DIRECTION')],
        result: {
          accepted: false,
          code: 'INVALID_DIRECTION',
            message: `Direction "${command.direction}" is not configured for junction "${config.id}"`,
            httpStatus: 422,
          },
        };
      }
      targetPhaseId = found.id;
    }

    if (!targetPhaseId) {
      return {
        state,
        effects: [],
        audit: [rejectionAudit('INVALID_PHASE')],
        result: {
          accepted: false,
          code: 'INVALID_PHASE',
          message: 'Either direction or phase is required',
          httpStatus: 422,
        },
      };
    }

    if (state.mode === 'DEGRADED') {
      return {
        state,
        effects: [],
        audit: [
          {
            event_type: 'MANUAL_OVERRIDE_REJECTED',
            direction: command.direction ?? null,
            mode: state.mode,
            phase_state: state.phase_state,
            from_state: null,
            to_state: null,
            actor,
            correlation_id: command.command_id,
            details: { reason_code: 'JUNCTION_DEGRADED', target_phase: targetPhaseId },
          },
        ],
        result: {
          accepted: false,
          code: 'JUNCTION_DEGRADED',
          message: 'Cannot grant manual override while junction is DEGRADED',
          httpStatus: 409,
        },
      };
    }

    if (state.mode === 'EMERGENCY') {
      return {
        state,
        effects: [],
        audit: [
          {
            event_type: 'MANUAL_OVERRIDE_REJECTED',
            direction: command.direction ?? null,
            mode: state.mode,
            phase_state: state.phase_state,
            from_state: null,
            to_state: null,
            actor,
            correlation_id: command.command_id,
            details: { reason_code: 'EMERGENCY_ACTIVE', target_phase: targetPhaseId },
          },
        ],
        result: {
          accepted: false,
          code: 'EMERGENCY_ACTIVE',
          message: 'Cannot grant manual override while EMERGENCY preemption is active',
          httpStatus: 409,
        },
      };
    }

    const inTransition =
      state.phase_state === 'YELLOW' ||
      state.phase_state === 'ALL_RED' ||
      state.pending_command_id !== null;
    const activeTarget =
      state.phase_state === 'GREEN' && state.pending_command_id === null
        ? state.current_phase
        : (state.target_phase ?? state.current_phase);

    if (inTransition && targetPhaseId !== activeTarget) {
      return {
        state,
        effects: [],
        audit: [
          {
            event_type: 'MANUAL_OVERRIDE_REJECTED',
            direction: command.direction ?? null,
            mode: state.mode,
            phase_state: state.phase_state,
            from_state: null,
            to_state: null,
            actor,
            correlation_id: command.command_id,
            details: {
              reason_code: 'TRANSITION_IN_PROGRESS',
              target_phase: targetPhaseId,
              active_target: activeTarget,
            },
          },
        ],
        result: {
          accepted: false,
          code: 'TRANSITION_IN_PROGRESS',
          message: 'A signal transition is already in progress toward another phase',
          httpStatus: 409,
        },
      };
    }

    const requestedDur = command.duration_s ?? config.timing.manual_default_duration_s;
    const clampedDur = Math.max(1, Math.min(requestedDur, config.timing.manual_max_duration_s));
    const expiresAt = new Date(now.getTime() + clampedDur * 1000).toISOString();

    const effects: Effect[] = [];
    const audit: AuditDraft[] = [];

    if (state.manual && state.manual.command_id !== command.command_id) {
      effects.push({
        kind: 'CANCEL_TIMER',
        timer: 'MANUAL_EXPIRY',
        ref: state.manual.command_id,
      });
    }

    const newManual = {
      phase: targetPhaseId,
      operator_id: command.operator_id,
      expires_at: expiresAt,
      command_id: command.command_id,
    };

    effects.push({
      kind: 'SCHEDULE_TIMER',
      timer: 'MANUAL_EXPIRY',
      at: expiresAt,
      ref: command.command_id,
    });

    // Case: same phase already green or targeted -> refresh
    if (targetPhaseId === activeTarget) {
      const prevMode = state.mode;
      const next: JunctionState = {
        ...state,
        mode: 'MANUAL',
        manual: newManual,
        updated_at: nowIso,
      };
      if (prevMode === 'MANUAL') {
        audit.push({
          event_type: 'MANUAL_OVERRIDE_REFRESHED',
          direction: command.direction ?? null,
          mode: 'MANUAL',
          phase_state: next.phase_state,
          from_state: { manual: state.manual },
          to_state: { manual: newManual },
          actor,
          correlation_id: command.command_id,
          details: { phase: targetPhaseId, expires_at: expiresAt, reason: command.reason ?? null },
        });
      } else {
        audit.push({
          event_type: 'MANUAL_OVERRIDE_ACCEPTED',
          direction: command.direction ?? null,
          mode: 'MANUAL',
          phase_state: next.phase_state,
          from_state: { mode: prevMode },
          to_state: { mode: 'MANUAL', manual: newManual },
          actor,
          correlation_id: command.command_id,
          details: { phase: targetPhaseId, expires_at: expiresAt, reason: command.reason ?? null },
        });
        audit.push({
          event_type: 'MODE_CHANGED',
          direction: command.direction ?? null,
          mode: 'MANUAL',
          phase_state: next.phase_state,
          from_state: { mode: prevMode },
          to_state: { mode: 'MANUAL' },
          actor,
          correlation_id: command.command_id,
          details: null,
        });
      }

      return {
        state: next,
        effects,
        audit,
        result: {
          accepted: true,
          code: 'REFRESHED',
          httpStatus: 202,
        },
      };
    }

    // Switching from GREEN(c) to YELLOW(c) toward targetPhaseId
    const prevMode = state.mode;
    const prevManual = state.manual;
    let next: JunctionState = {
      ...state,
      mode: 'MANUAL',
      manual: newManual,
      updated_at: nowIso,
    };

    if (prevMode === 'MANUAL' && prevManual) {
      audit.push({
        event_type: 'MANUAL_OVERRIDE_SUPERSEDED',
        direction: command.direction ?? null,
        mode: 'MANUAL',
        phase_state: next.phase_state,
        from_state: { manual: prevManual },
        to_state: { manual: newManual },
        actor,
        correlation_id: command.command_id,
        details: {
          previous_operator: prevManual.operator_id,
          previous_phase: prevManual.phase,
          new_operator: command.operator_id,
          new_phase: targetPhaseId,
        },
      });
    }

    audit.push({
      event_type: 'MANUAL_OVERRIDE_ACCEPTED',
      direction: command.direction ?? null,
      mode: 'MANUAL',
      phase_state: next.phase_state,
      from_state: { mode: prevMode, phase: state.current_phase },
      to_state: { mode: 'MANUAL', target_phase: targetPhaseId, expires_at: expiresAt },
      actor,
      correlation_id: command.command_id,
      details: { phase: targetPhaseId, expires_at: expiresAt, reason: command.reason ?? null },
    });

    if (prevMode !== 'MANUAL') {
      audit.push({
        event_type: 'MODE_CHANGED',
        direction: command.direction ?? null,
        mode: 'MANUAL',
        phase_state: next.phase_state,
        from_state: { mode: prevMode },
        to_state: { mode: 'MANUAL' },
        actor,
        correlation_id: command.command_id,
        details: null,
      });
    }

    const cmd = issueSignalCommand(
      next,
      'YELLOW',
      next.current_phase,
      targetPhaseId,
      now,
      config,
      idGen,
      actor,
      command.command_id
    );
    next = cmd.state;
    effects.push(...cmd.effects);
    audit.push(...cmd.audit);

    return {
      state: next,
      effects,
      audit,
      result: {
        accepted: true,
        code: 'TRANSITION_STARTED',
        httpStatus: 202,
      },
    };
  }

  // RETURN_TO_AUTOMATIC
  if (state.mode === 'AUTOMATIC') {
    return {
      state,
      effects: [],
      audit: [],
      result: {
        accepted: true,
        code: 'NO_OP',
        message: 'Junction is already in AUTOMATIC mode',
        httpStatus: 200,
      },
    };
  }

  if (state.mode === 'EMERGENCY') {
    return {
      state,
      effects: [],
      audit: [
        {
          event_type: 'MANUAL_OVERRIDE_REJECTED',
          direction: null,
          mode: state.mode,
          phase_state: state.phase_state,
          from_state: null,
          to_state: null,
          actor,
          correlation_id: command.command_id,
          details: { reason_code: 'EMERGENCY_ACTIVE', command_type: command.type },
        },
      ],
      result: {
        accepted: false,
        code: 'EMERGENCY_ACTIVE',
        message: 'Cannot return to automatic while EMERGENCY preemption is active',
        httpStatus: 409,
      },
    };
  }

  if (state.mode === 'DEGRADED') {
    const allRed = buildAllRedSignals(config);
    const failedReasons: string[] = [];
    if (state.controller_status !== 'ONLINE') {
      failedReasons.push(`controller_status is ${state.controller_status} (must be ONLINE)`);
    }
    if (state.pending_command_id !== null) {
      failedReasons.push('a controller command is still PENDING');
    }
    if (state.phase_state !== 'ALL_RED') {
      failedReasons.push(`phase_state is ${state.phase_state} (must be ALL_RED)`);
    }
    if (!signalsEqual(state.desired_signals, allRed, config.directions)) {
      failedReasons.push('desired_signals are not ALL_RED');
    }
    if (!signalsEqual(state.actual_signals, allRed, config.directions)) {
      failedReasons.push('actual_signals are not confirmed ALL_RED');
    }

    if (failedReasons.length > 0) {
      return {
        state,
        effects: [],
        audit: [
          {
            event_type: 'DEGRADED_RESET_REJECTED',
            direction: null,
            mode: state.mode,
            phase_state: state.phase_state,
            from_state: null,
            to_state: null,
            actor,
            correlation_id: command.command_id,
            details: { reasons: failedReasons },
          },
        ],
        result: {
          accepted: false,
          code: 'DEGRADED_RESET_NOT_ALLOWED',
          message: `Cannot reset from DEGRADED: ${failedReasons.join('; ')}`,
          httpStatus: 409,
        },
      };
    }

    const hasEmergency = Boolean(state.emergency && state.emergency.queue.length > 0);
    const targetMode = hasEmergency ? 'EMERGENCY' : 'AUTOMATIC';
    const next: JunctionState = {
      ...state,
      mode: targetMode,
      fail_safe: false,
      degraded_reason: null,
      target_phase: hasEmergency ? state.emergency!.queue[0]!.phase : null,
      updated_at: nowIso,
    };

    const effects: Effect[] = [];
    const audit: AuditDraft[] = [
      {
        event_type: 'DEGRADED_CLEARED',
        direction: null,
        mode: targetMode,
        phase_state: next.phase_state,
        from_state: { mode: 'DEGRADED', degraded_reason: state.degraded_reason },
        to_state: { mode: targetMode, fail_safe: false },
        actor,
        correlation_id: command.command_id,
        details: null,
      },
      {
        event_type: 'MODE_CHANGED',
        direction: null,
        mode: targetMode,
        phase_state: next.phase_state,
        from_state: { mode: 'DEGRADED' },
        to_state: { mode: targetMode },
        actor,
        correlation_id: command.command_id,
        details: null,
      },
    ];

    if (hasEmergency) {
      audit.push({
        event_type: 'EMERGENCY_PREEMPTION_STARTED',
        direction: state.emergency!.queue[0]!.direction,
        mode: 'EMERGENCY',
        phase_state: next.phase_state,
        from_state: null,
        to_state: { phase: next.target_phase },
        actor,
        correlation_id: command.command_id,
        details: { resumed_after_degraded: true },
      });
    } else {
      audit.push({
        event_type: 'RETURN_TO_AUTOMATIC',
        direction: null,
        mode: 'AUTOMATIC',
        phase_state: next.phase_state,
        from_state: { mode: 'DEGRADED' },
        to_state: { mode: 'AUTOMATIC' },
        actor,
        correlation_id: command.command_id,
        details: null,
      });
    }

    // Schedule PHASE timer to pick next green after ALL_RED clearance (normal 2s or immediate if already elapsed)
    const confirmedMs = next.phase_confirmed_at ? Date.parse(next.phase_confirmed_at) : now.getTime();
    const fireAtMs = Math.max(now.getTime(), confirmedMs + ALL_RED_MS);
    effects.push({
      kind: 'SCHEDULE_TIMER',
      timer: 'PHASE',
      at: new Date(fireAtMs).toISOString(),
    });

    return {
      state: next,
      effects,
      audit,
      result: {
        accepted: true,
        code: 'TRANSITION_STARTED',
        httpStatus: 202,
      },
    };
  }

  // state.mode === 'MANUAL' -> AUTOMATIC
  const effects: Effect[] = [];
  if (state.manual) {
    effects.push({
      kind: 'CANCEL_TIMER',
      timer: 'MANUAL_EXPIRY',
      ref: state.manual.command_id,
    });
  }
  let next: JunctionState = {
    ...state,
    mode: 'AUTOMATIC',
    manual: null,
    updated_at: nowIso,
  };
  const audit: AuditDraft[] = [
    {
      event_type: 'RETURN_TO_AUTOMATIC',
      direction: null,
      mode: 'AUTOMATIC',
      phase_state: next.phase_state,
      from_state: { mode: 'MANUAL', manual: state.manual },
      to_state: { mode: 'AUTOMATIC' },
      actor,
      correlation_id: command.command_id,
      details: null,
    },
    {
      event_type: 'MODE_CHANGED',
      direction: null,
      mode: 'AUTOMATIC',
      phase_state: next.phase_state,
      from_state: { mode: 'MANUAL' },
      to_state: { mode: 'AUTOMATIC' },
      actor,
      correlation_id: command.command_id,
      details: null,
    },
  ];

  const adv = advancePhaseIfReady(next, queues, now, config, idGen, actor);
  next = adv.state;
  effects.push(...adv.effects);
  audit.push(...adv.audit);

  return {
    state: next,
    effects,
    audit,
    result: {
      accepted: true,
      code: adv.effects.length > 0 ? 'TRANSITION_STARTED' : 'NO_OP',
      httpStatus: 202,
    },
  };
}

export function handleControllerResponse(
  state: JunctionState,
  queues: QueueView,
  input: Extract<EngineInput, { kind: 'CONTROLLER_RESPONSE' }>,
  now: Date,
  config: JunctionConfig,
  idGen: IdGenerator
): StepResult {
  const nowIso = now.toISOString();
  const effects: Effect[] = [];
  const audit: AuditDraft[] = [];

  // Late ACK for an already TIMED_OUT command (Section 10.2 step 6)
  if (input.is_late && input.command_id) {
    if (input.response === 'ACK') {
      const updatedActual =
        input.reported_signals ?? input.command_signals ?? state.actual_signals;
      const next: JunctionState = {
        ...state,
        actual_signals: updatedActual,
        controller_status: 'ONLINE',
        updated_at: nowIso,
      };
      audit.push({
        event_type: 'CONTROLLER_LATE_ACK',
        direction: null,
        mode: next.mode,
        phase_state: next.phase_state,
        from_state: { actual_signals: state.actual_signals },
        to_state: { actual_signals: updatedActual },
        actor: 'controller',
        correlation_id: input.command_id,
        details: {
          command_id: input.command_id,
          stayed_degraded: next.mode === 'DEGRADED',
        },
      });
      effects.push({
        kind: 'RESOLVE_CONTROLLER_COMMAND',
        command_id: input.command_id,
        status: 'ACKED',
        response: 'ACK',
        reported_signals: input.reported_signals,
        is_late: true,
      });
      return {
        state: next,
        effects,
        audit,
        result: { accepted: true, code: 'LATE_ACK', httpStatus: 200 },
      };
    }
    return {
      state,
      effects: [],
      audit: [],
      result: { accepted: true, code: 'LATE_RESPONSE_IGNORED', httpStatus: 200 },
    };
  }

  // Heartbeat when no command is pending and no command_id supplied (Section 10.2 step 7)
  if (input.command_id === null && state.pending_command_id === null) {
    if (input.response === 'ACK') {
      let next: JunctionState = {
        ...state,
        controller_status: 'ONLINE',
        actual_signals: input.reported_signals ?? state.actual_signals,
        updated_at: nowIso,
      };
      audit.push({
        event_type: 'CONTROLLER_HEARTBEAT',
        direction: null,
        mode: next.mode,
        phase_state: next.phase_state,
        from_state: null,
        to_state: { controller_status: 'ONLINE' },
        actor: 'controller',
        correlation_id: null,
        details: input.reason ? { reason: input.reason } : null,
      });

      if (next.mode === 'DEGRADED') {
        const deg = enterDegraded(
          next,
          next.degraded_reason ?? 'CONTROLLER_OFFLINE',
          now,
          config,
          idGen,
          'controller'
        );
        next = deg.state;
        effects.push(...deg.effects);
        audit.push(...deg.audit);
      } else if (
        input.reported_signals &&
        !signalsEqual(input.reported_signals, next.desired_signals, config.directions)
      ) {
        // INV-4: with no command in flight the reported signals must match the
        // desired ones; a heartbeat showing otherwise is a divergence.
        const deg = enterDegraded(
          next,
          'STATE_DIVERGENCE',
          now,
          config,
          idGen,
          'controller',
          undefined,
          {
            desired_signals: next.desired_signals,
            reported_signals: input.reported_signals,
          }
        );
        next = deg.state;
        effects.push(...deg.effects);
        audit.push(...deg.audit);
        return {
          state: next,
          effects,
          audit,
          result: { accepted: true, code: 'STATE_DIVERGENCE', httpStatus: 200 },
        };
      }

      return {
        state: next,
        effects,
        audit,
        result: { accepted: true, code: 'HEARTBEAT', httpStatus: 200 },
      };
    }

    if (input.response === 'NACK') {
      audit.push({
        event_type: 'CONTROLLER_NACK',
        direction: null,
        mode: state.mode,
        phase_state: state.phase_state,
        from_state: null,
        to_state: null,
        actor: 'controller',
        correlation_id: null,
        details: input.reason ? { reason: input.reason } : null,
      });
      const deg = enterDegraded(state, 'NACK', now, config, idGen, 'controller');
      return {
        state: deg.state,
        effects: deg.effects,
        audit: [...audit, ...deg.audit],
        result: { accepted: true, code: 'DEGRADED', httpStatus: 200 },
      };
    }

    // OFFLINE heartbeat
    const nextState: JunctionState = {
      ...state,
      controller_status: 'OFFLINE',
      updated_at: nowIso,
    };
    audit.push({
      event_type: 'CONTROLLER_OFFLINE',
      direction: null,
      mode: nextState.mode,
      phase_state: nextState.phase_state,
      from_state: null,
      to_state: null,
      actor: 'controller',
      correlation_id: null,
      details: input.reason ? { reason: input.reason } : null,
    });
    const deg = enterDegraded(
      nextState,
      'CONTROLLER_OFFLINE',
      now,
      config,
      idGen,
      'controller'
    );
    return {
      state: deg.state,
      effects: deg.effects,
      audit: [...audit, ...deg.audit],
      result: { accepted: true, code: 'OFFLINE', httpStatus: 200 },
    };
  }

  // Normal pending command resolution
  const activeCommandId = input.command_id ?? state.pending_command_id;
  if (!activeCommandId || activeCommandId !== state.pending_command_id) {
    return {
      state,
      effects: [],
      audit: [],
      result: {
        accepted: false,
        code: 'COMMAND_NOT_FOUND',
        message: 'No matching pending command found',
        httpStatus: 404,
      },
    };
  }

  effects.push({
    kind: 'CANCEL_TIMER',
    timer: 'COMMAND_TIMEOUT',
    ref: activeCommandId,
  });

  if (input.response === 'ACK') {
    const confirmedSignals =
      input.reported_signals ?? input.command_signals ?? state.desired_signals;
    effects.push({
      kind: 'RESOLVE_CONTROLLER_COMMAND',
      command_id: activeCommandId,
      status: 'ACKED',
      response: 'ACK',
      reported_signals: input.reported_signals,
    });

    let next: JunctionState = {
      ...state,
      pending_command_id: null,
      actual_signals: confirmedSignals,
      controller_status: 'ONLINE',
      phase_confirmed_at: nowIso,
      updated_at: nowIso,
    };

    audit.push({
      event_type: 'CONTROLLER_ACK',
      direction: null,
      mode: next.mode,
      phase_state: next.phase_state,
      from_state: { actual_signals: state.actual_signals },
      to_state: { actual_signals: confirmedSignals },
      actor: 'controller',
      correlation_id: activeCommandId,
      details: { command_id: activeCommandId },
    });

    // Check divergence (INV-4)
    if (!signalsEqual(confirmedSignals, next.desired_signals, config.directions)) {
      const deg = enterDegraded(
        next,
        'STATE_DIVERGENCE',
        now,
        config,
        idGen,
        'controller',
        activeCommandId,
        {
          desired_signals: next.desired_signals,
          reported_signals: confirmedSignals,
        }
      );
      next = deg.state;
      effects.push(...deg.effects);
      audit.push(...deg.audit);
      return {
        state: next,
        effects,
        audit,
        result: { accepted: true, code: 'STATE_DIVERGENCE', httpStatus: 200 },
      };
    }

    // Schedule clearance timer if YELLOW or ALL_RED
    const durationMs = clearanceDurationMs(next.phase_state);
    if (durationMs !== null) {
      effects.push({
        kind: 'SCHEDULE_TIMER',
        timer: 'PHASE',
        at: new Date(now.getTime() + durationMs).toISOString(),
      });
    } else if (next.phase_state === 'GREEN') {
      // If emergency or manual switch was waiting for GREEN ACK, advance right away
      const adv = advancePhaseIfReady(next, queues, now, config, idGen, 'system');
      next = adv.state;
      effects.push(...adv.effects);
      audit.push(...adv.audit);
    }

    return {
      state: next,
      effects,
      audit,
      result: { accepted: true, code: 'ACKED', httpStatus: 200 },
    };
  }

  if (input.response === 'NACK') {
    effects.push({
      kind: 'RESOLVE_CONTROLLER_COMMAND',
      command_id: activeCommandId,
      status: 'NACKED',
      response: 'NACK',
    });
    const cleared: JunctionState = {
      ...state,
      pending_command_id: null,
      updated_at: nowIso,
    };
    audit.push({
      event_type: 'CONTROLLER_NACK',
      direction: null,
      mode: cleared.mode,
      phase_state: cleared.phase_state,
      from_state: null,
      to_state: null,
      actor: 'controller',
      correlation_id: activeCommandId,
      details: { command_id: activeCommandId, reason: input.reason ?? null },
    });
    const deg = enterDegraded(
      cleared,
      'NACK',
      now,
      config,
      idGen,
      'controller',
      activeCommandId
    );
    return {
      state: deg.state,
      effects: [...effects, ...deg.effects],
      audit: [...audit, ...deg.audit],
      result: { accepted: true, code: 'NACKED', httpStatus: 200 },
    };
  }

  // OFFLINE
  effects.push({
    kind: 'RESOLVE_CONTROLLER_COMMAND',
    command_id: activeCommandId,
    status: 'FAILED_OFFLINE',
    response: 'OFFLINE',
  });
  const offlineState: JunctionState = {
    ...state,
    pending_command_id: null,
    controller_status: 'OFFLINE',
    updated_at: nowIso,
  };
  audit.push({
    event_type: 'CONTROLLER_OFFLINE',
    direction: null,
    mode: offlineState.mode,
    phase_state: offlineState.phase_state,
    from_state: null,
    to_state: null,
    actor: 'controller',
    correlation_id: activeCommandId,
    details: { command_id: activeCommandId, reason: input.reason ?? null },
  });
  const deg = enterDegraded(
    offlineState,
    'CONTROLLER_OFFLINE',
    now,
    config,
    idGen,
    'controller',
    activeCommandId
  );
  return {
    state: deg.state,
    effects: [...effects, ...deg.effects],
    audit: [...audit, ...deg.audit],
    result: { accepted: true, code: 'OFFLINE', httpStatus: 200 },
  };
}

export function handleTimerFired(
  state: JunctionState,
  queues: QueueView,
  input: Extract<EngineInput, { kind: 'TIMER_FIRED' }>,
  now: Date,
  config: JunctionConfig,
  idGen: IdGenerator
): StepResult {
  const nowIso = now.toISOString();

  if (input.timer === 'COMMAND_TIMEOUT') {
    if (!input.ref || state.pending_command_id !== input.ref) {
      return { state, effects: [], audit: [], result: { accepted: true, code: 'NO_OP' } };
    }
    const effects: Effect[] = [
      {
        kind: 'RESOLVE_CONTROLLER_COMMAND',
        command_id: input.ref,
        status: 'TIMED_OUT',
      },
    ];
    const cleared: JunctionState = {
      ...state,
      pending_command_id: null,
      updated_at: nowIso,
    };
    const audit: AuditDraft[] = [
      {
        event_type: 'CONTROLLER_TIMEOUT',
        direction: null,
        mode: cleared.mode,
        phase_state: cleared.phase_state,
        from_state: null,
        to_state: null,
        actor: 'timer',
        correlation_id: input.ref,
        details: { command_id: input.ref, timeout_ms: config.timing.command_timeout_ms },
      },
    ];
    const deg = enterDegraded(
      cleared,
      'COMMAND_TIMEOUT',
      now,
      config,
      idGen,
      'timer',
      input.ref
    );
    return {
      state: deg.state,
      effects: [...effects, ...deg.effects],
      audit: [...audit, ...deg.audit],
      result: { accepted: true, code: 'TIMED_OUT' },
    };
  }

  if (input.timer === 'MANUAL_EXPIRY') {
    if (
      state.mode !== 'MANUAL' ||
      !state.manual ||
      (input.ref && state.manual.command_id !== input.ref)
    ) {
      return { state, effects: [], audit: [], result: { accepted: true, code: 'NO_OP' } };
    }
    if (Date.parse(state.manual.expires_at) > now.getTime()) {
      return { state, effects: [], audit: [], result: { accepted: true, code: 'NOT_EXPIRED' } };
    }

    let next: JunctionState = {
      ...state,
      mode: 'AUTOMATIC',
      manual: null,
      updated_at: nowIso,
    };
    const audit: AuditDraft[] = [
      {
        event_type: 'MANUAL_OVERRIDE_EXPIRED',
        direction: null,
        mode: 'AUTOMATIC',
        phase_state: next.phase_state,
        from_state: { mode: 'MANUAL', manual: state.manual },
        to_state: { mode: 'AUTOMATIC' },
        actor: 'timer',
        correlation_id: state.manual.command_id,
        details: { operator_id: state.manual.operator_id, phase: state.manual.phase },
      },
      {
        event_type: 'MODE_CHANGED',
        direction: null,
        mode: 'AUTOMATIC',
        phase_state: next.phase_state,
        from_state: { mode: 'MANUAL' },
        to_state: { mode: 'AUTOMATIC' },
        actor: 'timer',
        correlation_id: state.manual.command_id,
        details: null,
      },
    ];
    const adv = advancePhaseIfReady(next, queues, now, config, idGen, 'timer');
    next = adv.state;
    return {
      state: next,
      effects: adv.effects,
      audit: [...audit, ...adv.audit],
      result: { accepted: true, code: 'MANUAL_EXPIRED' },
    };
  }

  if (input.timer === 'EMERGENCY_TIMEOUT') {
    if (!state.emergency) {
      return { state, effects: [], audit: [], result: { accepted: true, code: 'NO_OP' } };
    }
    const targetVehicleId = input.ref ?? state.emergency.queue[0]?.vehicle_id;
    const entry = state.emergency.queue.find((e) => e.vehicle_id === targetVehicleId);
    if (!entry) {
      return { state, effects: [], audit: [], result: { accepted: true, code: 'NO_OP' } };
    }
    const expiresMs =
      Date.parse(entry.arrived_at) + config.timing.emergency_timeout_s * 1000;
    if (expiresMs > now.getTime()) {
      return { state, effects: [], audit: [], result: { accepted: true, code: 'NOT_EXPIRED' } };
    }

    const remaining = removeEmergencyEntry(state.emergency.queue, entry.vehicle_id);
    let next: JunctionState = {
      ...state,
      emergency: remaining.length > 0 ? { ...state.emergency, queue: remaining } : null,
      updated_at: nowIso,
    };

    const audit: AuditDraft[] = [
      {
        event_type: 'EMERGENCY_TIMEOUT',
        direction: entry.direction,
        mode: remaining.length === 0 && next.mode === 'EMERGENCY' ? 'AUTOMATIC' : next.mode,
        phase_state: next.phase_state,
        from_state: null,
        to_state: null,
        actor: 'timer',
        correlation_id: entry.vehicle_id,
        details: {
          vehicle_id: entry.vehicle_id,
          emergency_timeout_s: config.timing.emergency_timeout_s,
        },
      },
    ];

    if (remaining.length === 0 && next.mode === 'EMERGENCY') {
      next.mode = 'AUTOMATIC';
      audit.push({
        event_type: 'MODE_CHANGED',
        direction: entry.direction,
        mode: 'AUTOMATIC',
        phase_state: next.phase_state,
        from_state: { mode: 'EMERGENCY' },
        to_state: { mode: 'AUTOMATIC' },
        actor: 'timer',
        correlation_id: entry.vehicle_id,
        details: null,
      });
    } else if (remaining.length > 0 && next.mode === 'EMERGENCY') {
      const headPhase = remaining[0]!.phase;
      if (next.phase_state === 'YELLOW' || next.phase_state === 'ALL_RED') {
        next.target_phase = headPhase;
      }
    }

    const adv = advancePhaseIfReady(next, queues, now, config, idGen, 'timer');
    next = adv.state;
    return {
      state: next,
      effects: adv.effects,
      audit: [...audit, ...adv.audit],
      result: { accepted: true, code: 'EMERGENCY_TIMEOUT' },
    };
  }

  // PHASE timer
  const adv = advancePhaseIfReady(state, queues, now, config, idGen, 'timer');
  return {
    state: adv.state,
    effects: adv.effects,
    audit: adv.audit,
    result: { accepted: true, code: adv.effects.length > 0 ? 'PHASE_ADVANCED' : 'NO_OP' },
  };
}

export function handleTick(
  state: JunctionState,
  queues: QueueView,
  now: Date,
  config: JunctionConfig,
  idGen: IdGenerator
): StepResult {
  let next = state;
  const effects: Effect[] = [];
  const audit: AuditDraft[] = [];

  // Command timeout fallback: if the COMMAND_TIMEOUT timer was lost (e.g. its
  // handling failed during a DB outage), the persisted deadline still applies.
  if (next.pending_command_id && next.phase_entered_at) {
    const deadline =
      Date.parse(next.phase_entered_at) + config.timing.command_timeout_ms;
    if (deadline <= now.getTime()) {
      const to = handleTimerFired(
        next,
        queues,
        { kind: 'TIMER_FIRED', timer: 'COMMAND_TIMEOUT', ref: next.pending_command_id },
        now,
        config,
        idGen
      );
      next = to.state;
      effects.push(...to.effects);
      audit.push(...to.audit);
    }
  }

  // Check manual expiry fallback
  if (
    next.mode === 'MANUAL' &&
    next.manual &&
    Date.parse(next.manual.expires_at) <= now.getTime()
  ) {
    const exp = handleTimerFired(
      next,
      queues,
      { kind: 'TIMER_FIRED', timer: 'MANUAL_EXPIRY', ref: next.manual.command_id },
      now,
      config,
      idGen
    );
    next = exp.state;
    effects.push(...exp.effects);
    audit.push(...exp.audit);
  }

  // Check emergency timeout fallback
  if (next.emergency) {
    for (const entry of next.emergency.queue) {
      const expMs =
        Date.parse(entry.arrived_at) + config.timing.emergency_timeout_s * 1000;
      if (expMs <= now.getTime()) {
        const exp = handleTimerFired(
          next,
          queues,
          { kind: 'TIMER_FIRED', timer: 'EMERGENCY_TIMEOUT', ref: entry.vehicle_id },
          now,
          config,
          idGen
        );
        next = exp.state;
        effects.push(...exp.effects);
        audit.push(...exp.audit);
      }
    }
  }

  // Advance phase if ready (clearance elapsed or AUTOMATIC scoring switch)
  const adv = advancePhaseIfReady(next, queues, now, config, idGen, 'system');
  next = adv.state;
  effects.push(...adv.effects);
  audit.push(...adv.audit);

  return {
    state: next,
    effects,
    audit,
    result: { accepted: true, code: effects.length > 0 ? 'TICK_ACTED' : 'TICK_NO_OP' },
  };
}

export function handleRecover(
  state: JunctionState,
  queues: QueueView,
  now: Date,
  config: JunctionConfig,
  idGen: IdGenerator
): StepResult {
  const nowIso = now.toISOString();
  const effects: Effect[] = [];
  const audit: AuditDraft[] = [
    {
      event_type: 'RECOVERY_STARTED',
      direction: null,
      mode: state.mode,
      phase_state: state.phase_state,
      from_state: {
        mode: state.mode,
        phase_state: state.phase_state,
        current_phase: state.current_phase,
        target_phase: state.target_phase,
        pending_command_id: state.pending_command_id,
      },
      to_state: null,
      actor: 'system',
      correlation_id: null,
      details: null,
    },
  ];

  let next: JunctionState = {
    ...state,
    actual_signals: buildUnknownActualSignals(config),
    controller_status: 'UNKNOWN',
    pending_command_id: null,
    phase_confirmed_at: null,
    updated_at: nowIso,
  };

  if (state.pending_command_id) {
    effects.push({
      kind: 'RESOLVE_CONTROLLER_COMMAND',
      command_id: state.pending_command_id,
      status: 'ABANDONED',
    });
  }

  // Mode restoration (Section 13 step 5)
  if (next.mode === 'MANUAL' && next.manual) {
    if (Date.parse(next.manual.expires_at) <= now.getTime()) {
      audit.push({
        event_type: 'MANUAL_OVERRIDE_EXPIRED',
        direction: null,
        mode: 'AUTOMATIC',
        phase_state: next.phase_state,
        from_state: { mode: 'MANUAL', manual: next.manual },
        to_state: { mode: 'AUTOMATIC' },
        actor: 'system',
        correlation_id: next.manual.command_id,
        details: { expired_during_downtime: true },
      });
      next.mode = 'AUTOMATIC';
      next.manual = null;
    } else {
      effects.push({
        kind: 'SCHEDULE_TIMER',
        timer: 'MANUAL_EXPIRY',
        at: next.manual.expires_at,
        ref: next.manual.command_id,
      });
      next.target_phase = next.manual.phase;
    }
  }

  if (next.emergency && next.emergency.queue.length > 0) {
    // Reconcile emergency queue against currently PRESENT emergency vehicles
    const presentEmergencyIds = new Set<string>();
    for (const dir of config.directions) {
      for (const rec of queues[dir] ?? []) {
        if (rec.status === 'PRESENT' && rec.vehicle_type === 'EMERGENCY') {
          presentEmergencyIds.add(rec.vehicle_id);
        }
      }
    }
    const activeEntries = next.emergency.queue.filter((e) =>
      presentEmergencyIds.has(e.vehicle_id)
    );
    if (activeEntries.length === 0) {
      next.emergency = null;
      if (next.mode === 'EMERGENCY') {
        next.mode = 'AUTOMATIC';
      }
    } else {
      next.emergency = { ...next.emergency, queue: activeEntries };
      for (const entry of activeEntries) {
        const expAt = new Date(
          Date.parse(entry.arrived_at) + config.timing.emergency_timeout_s * 1000
        ).toISOString();
        effects.push({
          kind: 'SCHEDULE_TIMER',
          timer: 'EMERGENCY_TIMEOUT',
          at: expAt,
          ref: entry.vehicle_id,
        });
      }
      if (next.mode === 'EMERGENCY') {
        next.target_phase = activeEntries[0]!.phase;
      }
    }
  }

  // Re-establish known-safe state without skipping clearance (Section 13 step 4)
  if (next.phase_state === 'GREEN') {
    const cmd = issueSignalCommand(
      next,
      'YELLOW',
      next.current_phase,
      next.mode === 'DEGRADED' ? null : (next.target_phase ?? next.current_phase),
      now,
      config,
      idGen,
      'system'
    );
    next = cmd.state;
    effects.push(...cmd.effects);
    audit.push(...cmd.audit);
  } else if (next.phase_state === 'YELLOW') {
    const cmd = issueSignalCommand(
      next,
      'YELLOW',
      next.current_phase,
      next.mode === 'DEGRADED' ? null : next.target_phase,
      now,
      config,
      idGen,
      'system'
    );
    next = cmd.state;
    effects.push(...cmd.effects);
    audit.push(...cmd.audit);
  } else {
    // ALL_RED
    const cmd = issueSignalCommand(
      next,
      'ALL_RED',
      null,
      next.mode === 'DEGRADED' ? null : next.target_phase,
      now,
      config,
      idGen,
      'system'
    );
    next = cmd.state;
    effects.push(...cmd.effects);
    audit.push(...cmd.audit);
  }

  audit.push({
    event_type: 'RECOVERY_COMPLETED',
    direction: null,
    mode: next.mode,
    phase_state: next.phase_state,
    from_state: null,
    to_state: {
      mode: next.mode,
      phase_state: next.phase_state,
      current_phase: next.current_phase,
      target_phase: next.target_phase,
    },
    actor: 'system',
    correlation_id: null,
    details: null,
  });

  return {
    state: next,
    effects,
    audit,
    result: { accepted: true, code: 'RECOVERED' },
  };
}
