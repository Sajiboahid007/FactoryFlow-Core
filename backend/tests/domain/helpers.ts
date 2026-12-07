import {
  DEFAULT_SCORING,
  DEFAULT_TIMING,
  Direction,
  EngineInput,
  JunctionConfig,
  JunctionState,
  PresenceRecord,
  QueueView,
  StepResult,
  VehicleType,
} from '../../src/domain/types.js';
import { createInitialState } from '../../src/domain/stateMachine.js';
import { step } from '../../src/domain/engine.js';
import { applyPresenceToQueueView } from '../../src/domain/telemetry.js';

export const TEST_CONFIG: JunctionConfig = {
  id: 'test-junction-1',
  name: 'Test Junction 1',
  directions: ['NORTH', 'SOUTH', 'EAST', 'WEST'],
  phases: [
    { id: 'NS', directions: ['NORTH', 'SOUTH'] },
    { id: 'EW', directions: ['EAST', 'WEST'] },
  ],
  timing: { ...DEFAULT_TIMING },
  scoring: { ...DEFAULT_SCORING },
};

export class FakeClock {
  private currentMs: number;

  constructor(initialIso = '2026-12-07T08:00:00.000Z') {
    this.currentMs = Date.parse(initialIso);
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  advance(ms: number): Date {
    this.currentMs += ms;
    return this.now();
  }
}

export class TestHarness {
  clock: FakeClock;
  config: JunctionConfig;
  state: JunctionState;
  queues: QueueView = {};
  presenceByVehicle = new Map<string, PresenceRecord>();
  private idCounter = 0;

  constructor(config: JunctionConfig = TEST_CONFIG, initialIso = '2026-12-07T08:00:00.000Z') {
    this.clock = new FakeClock(initialIso);
    this.config = config;
    this.state = createInitialState(config, this.clock.now());
  }

  nextId = (): string => {
    this.idCounter += 1;
    return `cmd-${this.idCounter}`;
  };

  dispatch(input: EngineInput): StepResult {
    const res = step(this.state, this.queues, input, this.clock.now(), this.config, this.nextId);
    this.state = res.state;
    for (const eff of res.effects) {
      if (eff.kind === 'UPSERT_PRESENCE') {
        this.presenceByVehicle.set(eff.record.vehicle_id, eff.record);
        this.queues = applyPresenceToQueueView(this.queues, eff.record);
      }
    }
    return res;
  }

  ackPending(reportedSignals?: Partial<Record<Direction, 'GREEN' | 'YELLOW' | 'RED'>>): StepResult {
    if (!this.state.pending_command_id) {
      throw new Error('No pending command to ACK');
    }
    return this.dispatch({
      kind: 'CONTROLLER_RESPONSE',
      command_id: this.state.pending_command_id,
      response: 'ACK',
      reported_signals: reportedSignals,
    });
  }

  bootToGreen(): void {
    // Send initial ALL_RED via RECOVER, ACK it, advance 2s, fire PHASE -> GREEN(NS), ACK it
    this.dispatch({ kind: 'RECOVER' });
    this.ackPending();
    this.clock.advance(2000);
    this.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' });
    this.ackPending();
  }

  arrive(
    vehicleId: string,
    direction: Direction,
    vehicleType: VehicleType,
    seq = 1,
    eventId?: string
  ): StepResult {
    return this.dispatch({
      kind: 'TELEMETRY',
      event: {
        event_id: eventId ?? `ev-${vehicleId}-${seq}`,
        junction_id: this.config.id,
        event_type: 'VEHICLE_ARRIVED',
        vehicle_id: vehicleId,
        vehicle_type: vehicleType,
        direction,
        sequence_no: seq,
        timestamp: this.clock.now().toISOString(),
      },
      presence: this.presenceByVehicle.get(vehicleId) ?? null,
    });
  }

  clear(
    vehicleId: string,
    direction: Direction,
    vehicleType: VehicleType,
    seq = 2,
    eventId?: string
  ): StepResult {
    return this.dispatch({
      kind: 'TELEMETRY',
      event: {
        event_id: eventId ?? `ev-${vehicleId}-${seq}`,
        junction_id: this.config.id,
        event_type: 'VEHICLE_CLEARED',
        vehicle_id: vehicleId,
        vehicle_type: vehicleType,
        direction,
        sequence_no: seq,
        timestamp: this.clock.now().toISOString(),
      },
      presence: this.presenceByVehicle.get(vehicleId) ?? null,
    });
  }
}
