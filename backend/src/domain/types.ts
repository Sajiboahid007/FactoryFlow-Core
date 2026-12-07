export type Direction = 'NORTH' | 'SOUTH' | 'EAST' | 'WEST';
export type SignalColor = 'GREEN' | 'YELLOW' | 'RED';
export type ActualSignalColor = SignalColor | 'UNKNOWN';
export type PhaseState = 'GREEN' | 'YELLOW' | 'ALL_RED';
export type Mode = 'AUTOMATIC' | 'MANUAL' | 'EMERGENCY' | 'DEGRADED';
export type ControllerStatus = 'ONLINE' | 'OFFLINE' | 'UNKNOWN';
export type VehicleType = 'EMERGENCY' | 'TRUCK' | 'FORKLIFT' | 'EMPLOYEE_VEHICLE';
export type TelemetryEventType = 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED';
export type OperatorCommandType = 'MANUAL_GREEN_REQUEST' | 'RETURN_TO_AUTOMATIC';
export type ControllerResponse = 'ACK' | 'NACK' | 'OFFLINE';
export type CommandStatus =
  | 'PENDING'
  | 'ACKED'
  | 'NACKED'
  | 'TIMED_OUT'
  | 'FAILED_OFFLINE'
  | 'ABANDONED';

export type DegradedReason =
  | 'NACK'
  | 'COMMAND_TIMEOUT'
  | 'CONTROLLER_OFFLINE'
  | 'STATE_DIVERGENCE'
  | 'INVARIANT_GUARD';

export type AuditEventType =
  | 'SYSTEM_STARTED'
  | 'RECOVERY_STARTED'
  | 'RECOVERY_COMPLETED'
  | 'JUNCTION_CREATED'
  | 'JUNCTION_CONFIG_UPDATED'
  | 'TELEMETRY_ACCEPTED'
  | 'TELEMETRY_DUPLICATE'
  | 'TELEMETRY_CONFLICT'
  | 'TELEMETRY_STALE_IGNORED'
  | 'QUEUE_UPDATED'
  | 'PHASE_TRANSITION'
  | 'SIGNAL_COMMAND_SENT'
  | 'CONTROLLER_ACK'
  | 'CONTROLLER_NACK'
  | 'CONTROLLER_OFFLINE'
  | 'CONTROLLER_TIMEOUT'
  | 'CONTROLLER_LATE_ACK'
  | 'CONTROLLER_HEARTBEAT'
  | 'CONTROLLER_SIM_CONFIG_CHANGED'
  | 'MODE_CHANGED'
  | 'STARVATION_PROTECTION_TRIGGERED'
  | 'EMERGENCY_PREEMPTION_STARTED'
  | 'EMERGENCY_CLEARED'
  | 'EMERGENCY_TIMEOUT'
  | 'EMERGENCY_BLOCKED_DEGRADED'
  | 'MANUAL_OVERRIDE_ACCEPTED'
  | 'MANUAL_OVERRIDE_REFRESHED'
  | 'MANUAL_OVERRIDE_SUPERSEDED'
  | 'MANUAL_OVERRIDE_REJECTED'
  | 'MANUAL_OVERRIDE_EXPIRED'
  | 'MANUAL_OVERRIDE_PREEMPTED'
  | 'RETURN_TO_AUTOMATIC'
  | 'DEGRADED_ENTERED'
  | 'DEGRADED_CLEARED'
  | 'DEGRADED_RESET_REJECTED'
  | 'SAFETY_INVARIANT_VIOLATION_PREVENTED'
  | 'DATABASE_RECOVERED';

export const ALL_DIRECTIONS: readonly Direction[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
export const YELLOW_MS = 5000;
export const ALL_RED_MS = 2000;
export const MAX_WAIT_CAP_S = 300;

export const VEHICLE_PRIORITY_WEIGHTS: Record<Exclude<VehicleType, 'EMERGENCY'>, number> = {
  TRUCK: 3,
  FORKLIFT: 2,
  EMPLOYEE_VEHICLE: 1,
};

export type SignalMap = Partial<Record<Direction, SignalColor>>;
export type ActualSignalMap = Partial<Record<Direction, ActualSignalColor>>;

export interface PhaseConfig {
  id: string;
  directions: Direction[];
}

export interface TimingConfig {
  min_green_s: number;
  max_green_s: number;
  starvation_threshold_s: number;
  command_timeout_ms: number;
  manual_default_duration_s: number;
  manual_max_duration_s: number;
  emergency_timeout_s: number;
}

export interface ScoringConfig {
  w_queue: number;
  w_priority: number;
  w_wait: number;
  starvation_bonus: number;
  hysteresis: number;
}

export interface JunctionConfig {
  id: string;
  name: string;
  directions: Direction[];
  phases: PhaseConfig[];
  timing: TimingConfig;
  scoring: ScoringConfig;
}

export const DEFAULT_TIMING: TimingConfig = {
  min_green_s: 10,
  max_green_s: 60,
  starvation_threshold_s: 90,
  command_timeout_ms: 3000,
  manual_default_duration_s: 300,
  manual_max_duration_s: 900,
  emergency_timeout_s: 180,
};

export const DEFAULT_SCORING: ScoringConfig = {
  w_queue: 10,
  w_priority: 5,
  w_wait: 1,
  starvation_bonus: 1000,
  hysteresis: 10,
};

export interface ManualOverrideState {
  phase: string;
  operator_id: string;
  expires_at: string;
  command_id: string;
}

export interface EmergencyEntry {
  vehicle_id: string;
  direction: Direction;
  phase: string;
  arrived_at: string;
}

export interface EmergencyState {
  queue: EmergencyEntry[];
  started_at: string;
}

export interface JunctionState {
  junction_id: string;
  mode: Mode;
  phase_state: PhaseState;
  current_phase: string | null;
  target_phase: string | null;
  desired_signals: SignalMap;
  actual_signals: ActualSignalMap;
  fail_safe: boolean;
  phase_entered_at: string | null;
  phase_confirmed_at: string | null;
  last_green_end_at: Record<string, string | null>;
  pending_command_id: string | null;
  controller_status: ControllerStatus;
  manual: ManualOverrideState | null;
  emergency: EmergencyState | null;
  degraded_reason: DegradedReason | null;
  version: number;
  updated_at: string;
}

export interface PresenceRecord {
  junction_id: string;
  vehicle_id: string;
  direction: Direction;
  vehicle_type: VehicleType;
  status: 'PRESENT' | 'CLEARED';
  last_sequence_no: number;
  arrived_at: string | null;
  updated_at: string;
}

export interface QueueDirectionSummary {
  count: number;
  by_type: Record<VehicleType, number>;
  max_wait_s: number;
}

export type QueueView = Partial<Record<Direction, PresenceRecord[]>>;

export interface PhaseScoreBreakdown {
  Q: number;
  P: number;
  W: number;
  S: number;
  total: number;
}

export interface ValidatedTelemetryEvent {
  event_id: string;
  junction_id: string;
  event_type: TelemetryEventType;
  vehicle_id: string;
  vehicle_type: VehicleType;
  direction: Direction;
  sequence_no: number;
  timestamp: string;
}

export type OperatorCommand =
  | {
      type: 'MANUAL_GREEN_REQUEST';
      command_id: string;
      junction_id: string;
      operator_id: string;
      direction?: Direction;
      phase?: string;
      duration_s?: number;
      reason?: string;
    }
  | {
      type: 'RETURN_TO_AUTOMATIC';
      command_id: string;
      junction_id: string;
      operator_id: string;
    };

export type TimerKind =
  | 'PHASE'
  | 'COMMAND_TIMEOUT'
  | 'MANUAL_EXPIRY'
  | 'EMERGENCY_TIMEOUT';

export type EngineInput =
  | {
      kind: 'TELEMETRY';
      event: ValidatedTelemetryEvent;
      presence: PresenceRecord | null;
    }
  | {
      kind: 'OPERATOR_COMMAND';
      command: OperatorCommand;
    }
  | {
      kind: 'CONTROLLER_RESPONSE';
      command_id: string | null;
      response: ControllerResponse;
      reported_signals?: SignalMap;
      command_signals?: SignalMap;
      is_late?: boolean;
      reason?: string;
    }
  | {
      kind: 'TIMER_FIRED';
      timer: TimerKind;
      ref?: string;
    }
  | {
      kind: 'TICK';
    }
  | {
      kind: 'RECOVER';
    };

export type Effect =
  | {
      kind: 'SEND_CONTROLLER_COMMAND';
      command_id: string;
      signals: SignalMap;
      timeout_ms: number;
    }
  | {
      kind: 'SCHEDULE_TIMER';
      timer: TimerKind;
      at: string;
      ref?: string;
    }
  | {
      kind: 'CANCEL_TIMER';
      timer: TimerKind;
      ref?: string;
    }
  | {
      kind: 'UPSERT_PRESENCE';
      record: PresenceRecord;
    }
  | {
      kind: 'RESOLVE_CONTROLLER_COMMAND';
      command_id: string;
      status: CommandStatus;
      response?: ControllerResponse;
      reported_signals?: SignalMap;
      is_late?: boolean;
    };

export interface AuditDraft {
  event_type: AuditEventType;
  direction: Direction | null;
  mode: Mode;
  phase_state: PhaseState | null;
  from_state: Record<string, unknown> | null;
  to_state: Record<string, unknown> | null;
  actor: string;
  correlation_id: string | null;
  details: Record<string, unknown> | null;
}

export interface StepResult {
  state: JunctionState;
  effects: Effect[];
  audit: AuditDraft[];
  result: {
    accepted: boolean;
    code?: string;
    message?: string;
    note?: string;
    httpStatus?: number;
  };
}

export type IdGenerator = () => string;
