import crypto from 'node:crypto';
import pg from 'pg';
import pino from 'pino';
import { ControllerAdapter } from '../controller/ControllerAdapter.js';
import { step } from '../domain/engine.js';
import { applyPresenceToQueueView } from '../domain/telemetry.js';
import {
  AuditDraft,
  ControllerResponse,
  Effect,
  EngineInput,
  JunctionState,
  OperatorCommand,
  PresenceRecord,
  QueueView,
  SignalMap,
  TimerKind,
  ValidatedTelemetryEvent,
} from '../domain/types.js';
import { AuditRecord, AuditRepository } from '../persistence/AuditRepository.js';
import { CommandRepository, ControllerCommandRow } from '../persistence/CommandRepository.js';
import {
  ConcurrentModificationError,
  DatabaseUnavailableError,
  DbClient,
  withTransaction,
} from '../persistence/db.js';
import { JunctionLoaded, JunctionRepository } from '../persistence/JunctionRepository.js';
import { hashPayload, TelemetryRepository } from '../persistence/TelemetryRepository.js';
import { Clock } from './Clock.js';
import { EventBus } from './EventBus.js';
import { buildJunctionSnapshot, JunctionSnapshot } from './SnapshotBuilder.js';
import { TimerService } from './TimerService.js';

export class ApplicationError extends Error {
  constructor(
    public readonly httpStatus: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApplicationError';
  }
}

export interface TelemetryOutcome {
  httpStatus: 200 | 201;
  status: 'accepted' | 'duplicate' | 'stale_ignored';
  event_id: string;
  applied: boolean;
  note?: string;
  reason?: string;
  junction?: JunctionSnapshot;
}

export interface CommandOutcome {
  httpStatus: 200 | 202;
  status: 'accepted';
  result: string;
  junction: JunctionSnapshot;
}

export interface ControllerAckOutcome {
  httpStatus: 200;
  status: 'applied';
  code: string;
  junction: JunctionSnapshot;
}

/**
 * Result that short-circuits the state machine but still commits (e.g. audit
 * rows). Audit records are published, and the error thrown, only after COMMIT.
 */
type EarlyEnvelope<T> =
  | { earlyReturn: T; postCommitAudit?: AuditRecord[] }
  | { earlyError: ApplicationError; postCommitAudit?: AuditRecord[] };

interface CommittedEnvelope<T> {
  value: T;
  rejectionError?: ApplicationError;
  snapshot: JunctionSnapshot;
  auditRecords: AuditRecord[];
  effects: Effect[];
  stateForController: JunctionState;
}

export class JunctionActor {
  private tail: Promise<void> = Promise.resolve();
  private dbDownSinceMs: number | null = null;
  /** A TICK already waiting in the mailbox; further ticks coalesce into it. */
  private queuedTick: Promise<void> | null = null;

  constructor(
    public readonly junctionId: string,
    private readonly pool: pg.Pool,
    private readonly clock: Clock,
    private readonly timerService: TimerService,
    private readonly controller: ControllerAdapter,
    private readonly eventBus: EventBus,
    private readonly junctionRepo: JunctionRepository,
    private readonly telemetryRepo: TelemetryRepository,
    private readonly commandRepo: CommandRepository,
    private readonly auditRepo: AuditRepository,
    private readonly logger: pino.Logger,
  ) {}

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async runWithOptimisticRetry<T>(
    txFn: (client: DbClient) => Promise<CommittedEnvelope<T> | EarlyEnvelope<T>>,
  ): Promise<T> {
    let attempts = 0;
    while (true) {
      attempts += 1;
      try {
        const res = await withTransaction(this.pool, async (client) => {
          return txFn(client);
        });

        if (this.dbDownSinceMs !== null) {
          const outageMs = Date.now() - this.dbDownSinceMs;
          this.dbDownSinceMs = null;
          this.recordDbRecoveryAudit(outageMs).catch((err) => {
            this.logger.warn({ err }, 'Failed to audit DATABASE_RECOVERED');
          });
        }

        if ('earlyReturn' in res || 'earlyError' in res) {
          for (const rec of res.postCommitAudit ?? []) {
            this.eventBus.publishAudit(this.junctionId, rec);
          }
          if ('earlyError' in res) {
            throw res.earlyError;
          }
          return res.earlyReturn;
        }

        // Only after COMMIT: run side effects and publish SSE events
        this.executePostCommitEffects(res.effects);
        this.eventBus.publishSnapshot(this.junctionId, res.snapshot);
        for (const rec of res.auditRecords) {
          this.eventBus.publishAudit(this.junctionId, rec);
        }
        if (res.rejectionError) {
          throw res.rejectionError;
        }
        return res.value;
      } catch (err) {
        if (err instanceof DatabaseUnavailableError && this.dbDownSinceMs === null) {
          this.dbDownSinceMs = Date.now();
        }
        if (err instanceof ConcurrentModificationError && attempts < 2) {
          continue;
        }
        throw err;
      }
    }
  }

  private async recordDbRecoveryAudit(outageMs: number): Promise<void> {
    const records = await withTransaction(this.pool, async (client) => {
      const loaded = await this.junctionRepo.getJunction(client, this.junctionId);
      if (!loaded) return [];
      return this.auditRepo.insertAuditEntries(
        client,
        this.junctionId,
        [
          {
            event_type: 'DATABASE_RECOVERED',
            direction: null,
            mode: loaded.state.mode,
            phase_state: loaded.state.phase_state,
            from_state: null,
            to_state: null,
            actor: 'system',
            correlation_id: null,
            details: { outage_ms: outageMs },
          },
        ],
        this.clock.now().toISOString(),
      );
    });
    // Only after COMMIT.
    for (const rec of records) {
      this.eventBus.publishAudit(this.junctionId, rec);
    }
  }

  private executePostCommitEffects(effects: Effect[]): void {
    for (const eff of effects) {
      if (eff.kind === 'SEND_CONTROLLER_COMMAND') {
        try {
          this.controller.send({
            command_id: eff.command_id,
            junction_id: this.junctionId,
            signals: eff.signals,
            timeout_ms: eff.timeout_ms,
          });
        } catch (err) {
          this.logger.error(
            { err, command_id: eff.command_id },
            'Controller adapter rejected command',
          );
          // Hardware monitor refused command -> feed back NACK asynchronously
          setImmediate(() => {
            void this.enqueueControllerResponse({
              command_id: eff.command_id,
              response: 'NACK',
              reason: err instanceof Error ? err.message : 'Controller rejected command',
            }).catch(() => undefined);
          });
        }
      } else if (eff.kind === 'SCHEDULE_TIMER') {
        this.timerService.schedule(this.junctionId, eff.timer, eff.at, eff.ref);
      } else if (eff.kind === 'CANCEL_TIMER') {
        this.timerService.cancel(this.junctionId, eff.timer, eff.ref);
      }
    }
  }

  private async loadContext(client: DbClient): Promise<{
    loaded: JunctionLoaded;
    presentVehicles: PresenceRecord[];
    queues: QueueView;
  }> {
    const loaded = await this.junctionRepo.getJunctionForUpdate(client, this.junctionId);
    if (!loaded) {
      throw new ApplicationError(
        404,
        'JUNCTION_NOT_FOUND',
        `Junction "${this.junctionId}" not found`,
      );
    }
    const presentVehicles = await this.telemetryRepo.getPresentVehicles(client, this.junctionId);
    const queues: QueueView = {};
    for (const rec of presentVehicles) {
      const list = queues[rec.direction] ?? [];
      list.push(rec);
      queues[rec.direction] = list;
    }
    return { loaded, presentVehicles, queues };
  }

  private async applyStepMutations(
    client: DbClient,
    loaded: JunctionLoaded,
    presentVehicles: PresenceRecord[],
    queues: QueueView,
    input: EngineInput,
    now: Date,
    extraAudit: AuditDraft[] = [],
  ): Promise<{
    stepResult: ReturnType<typeof step>;
    snapshot: JunctionSnapshot;
    auditRecords: AuditRecord[];
  }> {
    const idGen = () => crypto.randomUUID();
    const stepResult = step(loaded.state, queues, input, now, loaded.config, idGen);

    let updatedQueues = queues;
    let updatedPresent = [...presentVehicles];

    for (const eff of stepResult.effects) {
      if (eff.kind === 'UPSERT_PRESENCE') {
        await this.telemetryRepo.upsertPresence(client, eff.record);
        updatedQueues = applyPresenceToQueueView(updatedQueues, eff.record);
        updatedPresent = updatedPresent.filter((p) => p.vehicle_id !== eff.record.vehicle_id);
        if (eff.record.status === 'PRESENT') {
          updatedPresent.push(eff.record);
        }
      } else if (eff.kind === 'SEND_CONTROLLER_COMMAND') {
        await this.commandRepo.insertControllerCommand(client, {
          command_id: eff.command_id,
          junction_id: this.junctionId,
          signals: eff.signals,
          issued_at: now.toISOString(),
          timeout_at: new Date(now.getTime() + eff.timeout_ms).toISOString(),
        });
      } else if (eff.kind === 'RESOLVE_CONTROLLER_COMMAND') {
        await this.commandRepo.resolveControllerCommand(client, {
          command_id: eff.command_id,
          status: eff.status,
          resolved_at: now.toISOString(),
          response: eff.response,
          reported_signals: eff.reported_signals,
          is_late: eff.is_late,
        });
      }
    }

    // A TICK that changed nothing needs no write: skipping it keeps a slow
    // (remote) database from spending a full write transaction every second
    // and avoids bumping the version for no reason.
    const isNoopTick =
      input.kind === 'TICK' &&
      stepResult.effects.length === 0 &&
      stepResult.audit.length === 0 &&
      extraAudit.length === 0 &&
      sameStateIgnoringTimestamp(stepResult.state, loaded.state);

    if (isNoopTick) {
      stepResult.state = loaded.state;
    } else {
      const nextVersion = await this.junctionRepo.saveJunctionState(
        client,
        stepResult.state,
        loaded.state.version,
      );
      stepResult.state = { ...stepResult.state, version: nextVersion };
    }

    const allAudit = [...extraAudit, ...stepResult.audit];
    const auditRecords =
      allAudit.length > 0
        ? await this.auditRepo.insertAuditEntries(
            client,
            this.junctionId,
            allAudit,
            now.toISOString(),
          )
        : [];

    const pendingCommand: ControllerCommandRow | null = stepResult.state.pending_command_id
      ? await this.commandRepo.getControllerCommand(client, stepResult.state.pending_command_id)
      : null;

    const recentCmds = await this.commandRepo.listControllerCommands(
      client,
      this.junctionId,
      undefined,
      1,
    );
    const lastResponseAt = recentCmds[0]?.resolved_at ?? null;

    const snapshot = buildJunctionSnapshot({
      config: loaded.config,
      state: stepResult.state,
      simConfig: loaded.simConfig,
      queues: updatedQueues,
      presentVehicles: updatedPresent,
      pendingCommand,
      lastResponseAt,
      now,
    });

    return { stepResult, snapshot, auditRecords };
  }

  enqueueTelemetry(event: ValidatedTelemetryEvent, rawPayload: unknown): Promise<TelemetryOutcome> {
    return this.enqueue(() =>
      this.runWithOptimisticRetry<TelemetryOutcome>(async (client) => {
        const now = this.clock.now();
        const { loaded, presentVehicles, queues } = await this.loadContext(client);

        // Clock skew guard (> 5 minutes in the future)
        const eventMs = Date.parse(event.timestamp);
        if (eventMs - now.getTime() > 5 * 60 * 1000) {
          throw new ApplicationError(
            422,
            'TIMESTAMP_IN_FUTURE',
            'Telemetry timestamp is more than 5 minutes in the future',
          );
        }

        const payloadHash = hashPayload(rawPayload);
        const existingEvent = await this.telemetryRepo.findTelemetryEvent(client, event.event_id);
        if (existingEvent) {
          if (existingEvent.payload_hash === payloadHash) {
            const dupAudit = await this.auditRepo.insertAuditEntries(
              client,
              this.junctionId,
              [
                {
                  event_type: 'TELEMETRY_DUPLICATE',
                  direction: event.direction,
                  mode: loaded.state.mode,
                  phase_state: loaded.state.phase_state,
                  from_state: null,
                  to_state: null,
                  actor: 'sensor',
                  correlation_id: event.event_id,
                  details: {
                    vehicle_id: event.vehicle_id,
                    sequence_no: event.sequence_no,
                  },
                },
              ],
              now.toISOString(),
            );
            return {
              postCommitAudit: dupAudit,
              earlyReturn: {
                httpStatus: 200,
                status: 'duplicate',
                event_id: event.event_id,
                applied: false,
                reason: 'Duplicate event_id with identical payload',
              },
            };
          }

          const conflictAudit = await this.auditRepo.insertAuditEntries(
            client,
            this.junctionId,
            [
              {
                event_type: 'TELEMETRY_CONFLICT',
                direction: event.direction,
                mode: loaded.state.mode,
                phase_state: loaded.state.phase_state,
                from_state: null,
                to_state: null,
                actor: 'sensor',
                correlation_id: event.event_id,
                details: { vehicle_id: event.vehicle_id },
              },
            ],
            now.toISOString(),
          );
          // Returned (not thrown) so the TELEMETRY_CONFLICT audit row commits.
          return {
            postCommitAudit: conflictAudit,
            earlyError: new ApplicationError(
              409,
              'EVENT_ID_CONFLICT',
              `event_id "${event.event_id}" was already used with a different payload`,
            ),
          };
        }

        const presence = await this.telemetryRepo.getPresence(
          client,
          this.junctionId,
          event.vehicle_id,
        );

        const { stepResult, snapshot, auditRecords } = await this.applyStepMutations(
          client,
          loaded,
          presentVehicles,
          queues,
          { kind: 'TELEMETRY', event, presence },
          now,
        );

        if (!stepResult.result.accepted && stepResult.result.httpStatus === 422) {
          throw new ApplicationError(
            422,
            stepResult.result.code ?? 'INVALID_DIRECTION',
            stepResult.result.message ?? 'Invalid direction',
          );
        }

        if (stepResult.result.code === 'SAFETY_INVARIANT_VIOLATION') {
          // The safety guard rejected the step and forced DEGRADED (§5.4).
          // Commit that state + audit, but do NOT record the event as
          // processed: its presence change was dropped, so a retry of the
          // same event_id must be applied, not answered as "duplicate".
          return {
            value: undefined as unknown as TelemetryOutcome,
            rejectionError: new ApplicationError(
              stepResult.result.httpStatus ?? 500,
              stepResult.result.code ?? 'SAFETY_INVARIANT_VIOLATION',
              stepResult.result.message ?? 'Telemetry rejected by safety guard',
            ),
            snapshot,
            auditRecords,
            effects: stepResult.effects,
            stateForController: stepResult.state,
          };
        }

        const isStale = stepResult.result.code === 'STALE_IGNORED';
        const recorded = await this.telemetryRepo.tryInsertTelemetryEvent(
          client,
          event.event_id,
          this.junctionId,
          rawPayload,
          payloadHash,
          isStale ? 'STALE_IGNORED' : 'ACCEPTED',
        );
        if (!recorded) {
          // Another junction's actor committed this event_id concurrently
          // (event_id is globally unique). Throwing rolls this step back, so
          // the event is applied exactly once (TEL-4, §11.3).
          throw new ApplicationError(
            409,
            'EVENT_ID_CONFLICT',
            `event_id "${event.event_id}" was already used with a different payload`,
          );
        }

        const outcome: TelemetryOutcome = isStale
          ? {
              httpStatus: 200,
              status: 'stale_ignored',
              event_id: event.event_id,
              applied: false,
              reason: stepResult.result.message ?? 'Stale sequence_no ignored',
            }
          : {
              httpStatus: 201,
              status: 'accepted',
              event_id: event.event_id,
              applied: true,
              ...(stepResult.result.note ? { note: stepResult.result.note } : {}),
              junction: snapshot,
            };

        return {
          value: outcome,
          snapshot,
          auditRecords,
          effects: stepResult.effects,
          stateForController: stepResult.state,
        };
      }),
    );
  }

  enqueueOperatorCommand(
    command: OperatorCommand,
    rawPayload: unknown,
    clientSuppliedId: boolean,
  ): Promise<CommandOutcome> {
    return this.enqueue(() =>
      this.runWithOptimisticRetry<CommandOutcome>(async (client) => {
        const now = this.clock.now();
        const { loaded, presentVehicles, queues } = await this.loadContext(client);

        if (clientSuppliedId) {
          const existing = await this.commandRepo.findOperatorCommand(client, command.command_id);
          if (existing && existing.junction_id !== this.junctionId) {
            // command_id is globally unique; never replay another junction's result.
            throw commandIdConflict(command.command_id);
          }
          if (existing) {
            if (existing.result.httpStatus && existing.result.httpStatus >= 400) {
              throw new ApplicationError(
                existing.result.httpStatus,
                existing.result.code ?? 'CONFLICT',
                existing.result.message ?? 'Command previously rejected',
              );
            }
            const pendingCmd = loaded.state.pending_command_id
              ? await this.commandRepo.getControllerCommand(client, loaded.state.pending_command_id)
              : null;
            const snapshot = buildJunctionSnapshot({
              config: loaded.config,
              state: loaded.state,
              simConfig: loaded.simConfig,
              queues,
              presentVehicles,
              pendingCommand: pendingCmd,
              lastResponseAt: null,
              now,
            });
            return {
              earlyReturn: {
                httpStatus: (existing.result.httpStatus as 200 | 202) ?? 202,
                status: 'accepted',
                result: existing.result.result ?? 'NO_OP',
                junction: snapshot,
              },
            };
          }
        }

        const { stepResult, snapshot, auditRecords } = await this.applyStepMutations(
          client,
          loaded,
          presentVehicles,
          queues,
          { kind: 'OPERATOR_COMMAND', command },
          now,
        );

        if (!stepResult.result.accepted) {
          const status = stepResult.result.httpStatus ?? 409;
          const stored = await this.commandRepo.insertOperatorCommand(
            client,
            command.command_id,
            this.junctionId,
            command.type,
            rawPayload,
            {
              status: 'rejected',
              httpStatus: status,
              code: stepResult.result.code,
              message: stepResult.result.message,
            },
          );
          if (!stored) throw commandIdConflict(command.command_id);
          return {
            value: undefined as unknown as CommandOutcome,
            rejectionError: new ApplicationError(
              status,
              stepResult.result.code ?? 'COMMAND_REJECTED',
              stepResult.result.message ?? 'Command rejected',
            ),
            snapshot,
            auditRecords,
            effects: stepResult.effects,
            stateForController: stepResult.state,
          };
        }

        const httpStatus = (stepResult.result.httpStatus as 200 | 202) ?? 202;
        const resultLabel = stepResult.result.code ?? 'TRANSITION_STARTED';

        const storedAccepted = await this.commandRepo.insertOperatorCommand(
          client,
          command.command_id,
          this.junctionId,
          command.type,
          rawPayload,
          {
            status: 'accepted',
            result: resultLabel,
            httpStatus,
          },
        );
        if (!storedAccepted) throw commandIdConflict(command.command_id);

        return {
          value: {
            httpStatus,
            status: 'accepted',
            result: resultLabel,
            junction: snapshot,
          },
          snapshot,
          auditRecords,
          effects: stepResult.effects,
          stateForController: stepResult.state,
        };
      }),
    );
  }

  enqueueControllerResponse(input: {
    command_id: string | null;
    response: ControllerResponse;
    reported_signals?: SignalMap;
    reason?: string;
  }): Promise<ControllerAckOutcome> {
    return this.enqueue(() =>
      this.runWithOptimisticRetry<ControllerAckOutcome>(async (client) => {
        const now = this.clock.now();
        const { loaded, presentVehicles, queues } = await this.loadContext(client);

        let targetCmdId = input.command_id;
        let isLate = false;
        let commandSignals: SignalMap | undefined;

        if (targetCmdId) {
          const cmd = await this.commandRepo.getControllerCommand(client, targetCmdId);
          if (!cmd || cmd.junction_id !== this.junctionId) {
            throw new ApplicationError(
              404,
              'COMMAND_NOT_FOUND',
              `Controller command "${targetCmdId}" not found for junction "${this.junctionId}"`,
            );
          }
          commandSignals = cmd.signals;
          if (cmd.status === 'TIMED_OUT') {
            isLate = true;
          } else if (cmd.status !== 'PENDING') {
            throw new ApplicationError(
              409,
              'COMMAND_ALREADY_RESOLVED',
              `Controller command "${targetCmdId}" is already resolved with status ${cmd.status}`,
            );
          }
        } else if (loaded.state.pending_command_id) {
          targetCmdId = loaded.state.pending_command_id;
          const cmd = await this.commandRepo.getControllerCommand(client, targetCmdId);
          if (cmd) {
            commandSignals = cmd.signals;
          }
        }

        const { stepResult, snapshot, auditRecords } = await this.applyStepMutations(
          client,
          loaded,
          presentVehicles,
          queues,
          {
            kind: 'CONTROLLER_RESPONSE',
            command_id: targetCmdId,
            response: input.response,
            reported_signals: input.reported_signals,
            command_signals: commandSignals,
            is_late: isLate,
            reason: input.reason,
          },
          now,
        );

        if (!stepResult.result.accepted) {
          // Commit, then report the rejection: if the safety guard fired, its
          // forced DEGRADED state and audit must persist (§5.4) rather than be
          // rolled back by throwing inside the transaction.
          return {
            value: undefined as unknown as ControllerAckOutcome,
            rejectionError: new ApplicationError(
              stepResult.result.httpStatus ?? 404,
              stepResult.result.code ?? 'COMMAND_NOT_FOUND',
              stepResult.result.message ?? 'Controller response rejected',
            ),
            snapshot,
            auditRecords,
            effects: stepResult.effects,
            stateForController: stepResult.state,
          };
        }

        return {
          value: {
            httpStatus: 200,
            status: 'applied',
            code: stepResult.result.code ?? 'APPLIED',
            junction: snapshot,
          },
          snapshot,
          auditRecords,
          effects: stepResult.effects,
          stateForController: stepResult.state,
        };
      }),
    );
  }

  enqueueTimerFired(timer: TimerKind, ref?: string): Promise<void> {
    return this.enqueue(() =>
      this.runWithOptimisticRetry<void>(async (client) => {
        const now = this.clock.now();
        const { loaded, presentVehicles, queues } = await this.loadContext(client);
        const { stepResult, snapshot, auditRecords } = await this.applyStepMutations(
          client,
          loaded,
          presentVehicles,
          queues,
          { kind: 'TIMER_FIRED', timer, ref },
          now,
        );
        return {
          value: undefined,
          snapshot,
          auditRecords,
          effects: stepResult.effects,
          stateForController: stepResult.state,
        };
      }),
    );
  }

  enqueueTick(): Promise<void> {
    // Coalesce: the 1 Hz tick only re-checks deadlines, so one waiting tick is
    // enough. Without this, a step slower than 1 s (e.g. a high-latency DB)
    // makes ticks pile up and every request waits behind the backlog.
    if (this.queuedTick) return this.queuedTick;
    const run = this.enqueue(() => {
      this.queuedTick = null;
      return this.runTick();
    });
    this.queuedTick = run;
    return run;
  }

  private runTick(): Promise<void> {
    return this.runWithOptimisticRetry<void>(async (client) => {
      const now = this.clock.now();
      const { loaded, presentVehicles, queues } = await this.loadContext(client);
      const { stepResult, snapshot, auditRecords } = await this.applyStepMutations(
        client,
        loaded,
        presentVehicles,
        queues,
        { kind: 'TICK' },
        now,
      );
      return {
        value: undefined,
        snapshot,
        auditRecords,
        effects: stepResult.effects,
        stateForController: stepResult.state,
      };
    });
  }

  enqueueRecover(includeSystemStarted = true): Promise<JunctionSnapshot> {
    return this.enqueue(() =>
      this.runWithOptimisticRetry<JunctionSnapshot>(async (client) => {
        const now = this.clock.now();
        const { loaded, presentVehicles, queues } = await this.loadContext(client);
        await this.commandRepo.abandonPendingForJunction(
          client,
          this.junctionId,
          now.toISOString(),
        );

        const extraAudit: AuditDraft[] = includeSystemStarted
          ? [
              {
                event_type: 'SYSTEM_STARTED',
                direction: null,
                mode: loaded.state.mode,
                phase_state: loaded.state.phase_state,
                from_state: null,
                to_state: null,
                actor: 'system',
                correlation_id: null,
                details: { junction_id: this.junctionId },
              },
            ]
          : [];

        const { stepResult, snapshot, auditRecords } = await this.applyStepMutations(
          client,
          loaded,
          presentVehicles,
          queues,
          { kind: 'RECOVER' },
          now,
          extraAudit,
        );

        return {
          value: snapshot,
          snapshot,
          auditRecords,
          effects: stepResult.effects,
          stateForController: stepResult.state,
        };
      }),
    );
  }
}

function sameStateIgnoringTimestamp(a: JunctionState, b: JunctionState): boolean {
  return JSON.stringify({ ...a, updated_at: null }) === JSON.stringify({ ...b, updated_at: null });
}

/**
 * The same client command_id raced in on another junction (or was already used
 * there). Rejecting keeps idempotency per command_id unambiguous.
 */
function commandIdConflict(commandId: string): ApplicationError {
  return new ApplicationError(
    409,
    'COMMAND_ID_CONFLICT',
    `command_id "${commandId}" was already used for a different command`,
  );
}
