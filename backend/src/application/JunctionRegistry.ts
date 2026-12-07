import pg from 'pg';
import pino from 'pino';
import { SimulatedPlcController } from '../controller/SimulatedPlcController.js';
import { validateJunctionConfig } from '../domain/signals.js';
import { createInitialState } from '../domain/stateMachine.js';
import {
  DEFAULT_SCORING,
  DEFAULT_TIMING,
  Direction,
  JunctionConfig,
  PhaseConfig,
} from '../domain/types.js';
import { AuditRepository } from '../persistence/AuditRepository.js';
import { CommandRepository } from '../persistence/CommandRepository.js';
import { withTransaction } from '../persistence/db.js';
import {
  JunctionRepository,
  JunctionSummaryRow,
  SimConfig,
} from '../persistence/JunctionRepository.js';
import { TelemetryRepository } from '../persistence/TelemetryRepository.js';
import { Clock } from './Clock.js';
import { EventBus } from './EventBus.js';
import { ApplicationError, JunctionActor } from './JunctionActor.js';
import { buildJunctionSnapshot, JunctionSnapshot } from './SnapshotBuilder.js';
import { TimerService } from './TimerService.js';

export interface CreateJunctionInput {
  id?: string;
  name: string;
  directions?: Direction[];
  phases?: PhaseConfig[];
  timing?: Partial<JunctionConfig['timing']>;
  scoring?: Partial<JunctionConfig['scoring']>;
}

export interface UpdateJunctionInput {
  name?: string;
  timing?: Partial<JunctionConfig['timing']>;
  scoring?: Partial<JunctionConfig['scoring']>;
}

export function slugifyJunctionName(name: string): string {
  const slug = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug.length >= 2 ? slug : `j-${slug || 'unit'}`;
}

export class JunctionRegistry {
  private actors = new Map<string, JunctionActor>();

  constructor(
    private readonly pool: pg.Pool,
    private readonly clock: Clock,
    private readonly timerService: TimerService,
    private readonly controller: SimulatedPlcController,
    private readonly eventBus: EventBus,
    private readonly junctionRepo: JunctionRepository,
    private readonly telemetryRepo: TelemetryRepository,
    private readonly commandRepo: CommandRepository,
    private readonly auditRepo: AuditRepository,
    private readonly logger: pino.Logger,
  ) {}

  getActor(junctionId: string): JunctionActor | undefined {
    return this.actors.get(junctionId);
  }

  getAllActors(): JunctionActor[] {
    return Array.from(this.actors.values());
  }

  registerActor(
    junctionId: string,
    config: JunctionConfig,
    simConfig: SimConfig,
    lastConfirmedWasAllRed = false,
  ): JunctionActor {
    this.controller.registerJunction(junctionId, config, simConfig, lastConfirmedWasAllRed);
    let actor = this.actors.get(junctionId);
    if (!actor) {
      actor = new JunctionActor(
        junctionId,
        this.pool,
        this.clock,
        this.timerService,
        this.controller,
        this.eventBus,
        this.junctionRepo,
        this.telemetryRepo,
        this.commandRepo,
        this.auditRepo,
        this.logger,
      );
      this.actors.set(junctionId, actor);
    }
    return actor;
  }

  async listJunctions(): Promise<JunctionSummaryRow[]> {
    return this.junctionRepo.listJunctions(this.pool);
  }

  async getSnapshot(junctionId: string): Promise<JunctionSnapshot | null> {
    const loaded = await this.junctionRepo.getJunction(this.pool, junctionId);
    if (!loaded) return null;

    const presentVehicles = await this.telemetryRepo.getPresentVehicles(this.pool, junctionId);
    const queues: Record<string, typeof presentVehicles> = {};
    for (const v of presentVehicles) {
      const arr = queues[v.direction] ?? [];
      arr.push(v);
      queues[v.direction] = arr;
    }

    const pendingCommand = loaded.state.pending_command_id
      ? await this.commandRepo.getControllerCommand(this.pool, loaded.state.pending_command_id)
      : null;

    const recent = await this.commandRepo.listControllerCommands(
      this.pool,
      junctionId,
      undefined,
      1,
    );

    return buildJunctionSnapshot({
      config: loaded.config,
      state: loaded.state,
      simConfig: loaded.simConfig,
      queues,
      presentVehicles,
      pendingCommand,
      lastResponseAt: recent[0]?.resolved_at ?? null,
      now: this.clock.now(),
    });
  }

  async createJunction(input: CreateJunctionInput): Promise<JunctionSnapshot> {
    const id = input.id ?? slugifyJunctionName(input.name);
    const directions: Direction[] = input.directions ?? ['NORTH', 'SOUTH', 'EAST', 'WEST'];
    const phases: PhaseConfig[] = input.phases ?? [
      {
        id: 'NS',
        directions: directions.filter((d) => d === 'NORTH' || d === 'SOUTH'),
      },
      {
        id: 'EW',
        directions: directions.filter((d) => d === 'EAST' || d === 'WEST'),
      },
    ];

    const config: JunctionConfig = {
      id,
      name: input.name.trim(),
      directions,
      phases: phases.filter((p) => p.directions.length > 0),
      timing: { ...DEFAULT_TIMING, ...input.timing },
      scoring: { ...DEFAULT_SCORING, ...input.scoring },
    };

    try {
      validateJunctionConfig(config);
    } catch (err) {
      throw new ApplicationError(
        400,
        'VALIDATION_ERROR',
        err instanceof Error ? err.message : 'Invalid junction configuration',
      );
    }

    const now = this.clock.now();
    const initialState = createInitialState(config, now);
    const simConfig: SimConfig = { ack_mode: 'AUTO', auto_ack_delay_ms: 200 };

    const alreadyExists = () =>
      new ApplicationError(409, 'JUNCTION_ALREADY_EXISTS', `Junction "${id}" already exists`);

    try {
      await withTransaction(this.pool, async (client) => {
        const existing = await this.junctionRepo.getJunction(client, id);
        if (existing) {
          throw alreadyExists();
        }

        await this.junctionRepo.createJunction(client, config, initialState, simConfig);
        await this.auditRepo.insertAuditEntries(
          client,
          id,
          [
            {
              event_type: 'JUNCTION_CREATED',
              direction: null,
              mode: initialState.mode,
              phase_state: initialState.phase_state,
              from_state: null,
              to_state: { config },
              actor: 'operator:system',
              correlation_id: null,
              details: { name: config.name },
            },
          ],
          now.toISOString(),
        );
      });
    } catch (err) {
      // Two concurrent creates both pass the existence check; the loser hits
      // the primary key. Report it as the same 409, not a 500.
      if (isUniqueViolation(err)) throw alreadyExists();
      throw err;
    }

    const actor = this.registerActor(id, config, simConfig, true);
    return actor.enqueueRecover(false);
  }

  async updateJunctionConfig(
    junctionId: string,
    input: UpdateJunctionInput,
  ): Promise<JunctionSnapshot> {
    const now = this.clock.now();
    const committed = await withTransaction(this.pool, async (client) => {
      const loaded = await this.junctionRepo.getJunctionForUpdate(client, junctionId);
      if (!loaded) {
        throw new ApplicationError(404, 'JUNCTION_NOT_FOUND', `Junction "${junctionId}" not found`);
      }

      const updatedConfig: JunctionConfig = {
        ...loaded.config,
        name: input.name ? input.name.trim() : loaded.config.name,
        timing: { ...loaded.config.timing, ...input.timing },
        scoring: { ...loaded.config.scoring, ...input.scoring },
      };

      try {
        validateJunctionConfig(updatedConfig);
      } catch (err) {
        throw new ApplicationError(
          400,
          'VALIDATION_ERROR',
          err instanceof Error ? err.message : 'Invalid junction configuration',
        );
      }

      await this.junctionRepo.updateJunctionConfig(client, updatedConfig, now.toISOString());

      const records = await this.auditRepo.insertAuditEntries(
        client,
        junctionId,
        [
          {
            event_type: 'JUNCTION_CONFIG_UPDATED',
            direction: null,
            mode: loaded.state.mode,
            phase_state: loaded.state.phase_state,
            from_state: { config: loaded.config },
            to_state: { config: updatedConfig },
            actor: 'operator:system',
            correlation_id: null,
            details: null,
          },
        ],
        now.toISOString(),
      );
      return { records, updatedConfig, simConfig: loaded.simConfig };
    });

    // Only after COMMIT: reconfigure the controller and publish.
    this.controller.registerJunction(junctionId, committed.updatedConfig, committed.simConfig);
    for (const rec of committed.records) {
      this.eventBus.publishAudit(junctionId, rec);
    }

    const snap = await this.getSnapshot(junctionId);
    if (!snap) {
      throw new ApplicationError(404, 'JUNCTION_NOT_FOUND', `Junction "${junctionId}" not found`);
    }
    this.eventBus.publishSnapshot(junctionId, snap);
    return snap;
  }

  async updateSimulationConfig(
    junctionId: string,
    simConfig: SimConfig,
  ): Promise<JunctionSnapshot> {
    const now = this.clock.now();
    const records = await withTransaction(this.pool, async (client) => {
      const loaded = await this.junctionRepo.getJunctionForUpdate(client, junctionId);
      if (!loaded) {
        throw new ApplicationError(404, 'JUNCTION_NOT_FOUND', `Junction "${junctionId}" not found`);
      }

      await this.junctionRepo.updateSimConfig(client, junctionId, simConfig, now.toISOString());

      const records = await this.auditRepo.insertAuditEntries(
        client,
        junctionId,
        [
          {
            event_type: 'CONTROLLER_SIM_CONFIG_CHANGED',
            direction: null,
            mode: loaded.state.mode,
            phase_state: loaded.state.phase_state,
            from_state: { ...loaded.simConfig },
            to_state: { ...simConfig },
            actor: 'operator:system',
            correlation_id: null,
            details: null,
          },
        ],
        now.toISOString(),
      );
      return records;
    });

    // Only after COMMIT: reconfigure the controller and publish.
    this.controller.updateSimConfig(junctionId, simConfig);
    for (const rec of records) {
      this.eventBus.publishAudit(junctionId, rec);
    }

    const snap = await this.getSnapshot(junctionId);
    if (!snap) {
      throw new ApplicationError(404, 'JUNCTION_NOT_FOUND', `Junction "${junctionId}" not found`);
    }
    this.eventBus.publishSnapshot(junctionId, snap);
    return snap;
  }
}

function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; causeError?: { code?: unknown } };
  return e.code === '23505' || e.causeError?.code === '23505';
}
