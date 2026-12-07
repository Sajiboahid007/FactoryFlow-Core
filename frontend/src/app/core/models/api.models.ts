export type Direction = 'NORTH' | 'SOUTH' | 'EAST' | 'WEST';
export type SignalColor = 'GREEN' | 'YELLOW' | 'RED';
export type ActualSignalColor = SignalColor | 'UNKNOWN';
export type PhaseState = 'GREEN' | 'YELLOW' | 'ALL_RED';
export type Mode = 'AUTOMATIC' | 'MANUAL' | 'EMERGENCY' | 'DEGRADED';
export type ControllerStatus = 'ONLINE' | 'OFFLINE' | 'UNKNOWN';
export type VehicleType = 'EMERGENCY' | 'TRUCK' | 'FORKLIFT' | 'EMPLOYEE_VEHICLE';
export type TelemetryEventType = 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED';
export type ControllerResponse = 'ACK' | 'NACK' | 'OFFLINE';

export interface ApiErrorPayload {
  status: number;
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface JunctionSummary {
  id: string;
  name: string;
  mode: Mode;
  controller_status: ControllerStatus;
}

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

export interface QueueDirectionSummary {
  count: number;
  by_type: Record<VehicleType, number>;
  max_wait_s: number;
}

export interface PresentVehicle {
  vehicle_id: string;
  direction: Direction;
  vehicle_type: VehicleType;
  last_sequence_no: number;
  arrived_at: string | null;
}

export interface PhaseScoreBreakdown {
  Q: number;
  P: number;
  W: number;
  S: number;
  total: number;
}

export interface ControllerCommand {
  command_id: string;
  junction_id: string;
  signals: Partial<Record<Direction, SignalColor>>;
  status: string;
  issued_at: string;
  timeout_at: string;
  resolved_at: string | null;
  response: ControllerResponse | null;
  reported_signals: Partial<Record<Direction, SignalColor>> | null;
  late_ack_at: string | null;
}

export interface JunctionSnapshot {
  id: string;
  name: string;
  config: {
    directions: Direction[];
    phases: PhaseConfig[];
    timing: TimingConfig;
    scoring: ScoringConfig;
  };
  mode: Mode;
  phase_state: PhaseState;
  current_phase: string | null;
  target_phase: string | null;
  desired_signals: Partial<Record<Direction, SignalColor>>;
  actual_signals: Partial<Record<Direction, ActualSignalColor>>;
  signals_in_sync: boolean;
  fail_safe: boolean;
  controller: {
    status: ControllerStatus;
    ack_mode: 'AUTO' | 'MANUAL';
    auto_ack_delay_ms: number;
    pending_command: ControllerCommand | null;
    last_response_at: string | null;
  };
  queues: Partial<Record<Direction, QueueDirectionSummary>>;
  present_vehicles: PresentVehicle[];
  scores: Record<string, PhaseScoreBreakdown>;
  timers: {
    phase_entered_at: string | null;
    phase_confirmed_at: string | null;
    next_transition_at: string | null;
    min_green_until: string | null;
  };
  manual: {
    phase: string;
    operator_id: string;
    expires_at: string;
    command_id: string;
  } | null;
  emergency: {
    queue: Array<{
      vehicle_id: string;
      direction: Direction;
      phase: string;
      arrived_at: string;
    }>;
    started_at: string;
  } | null;
  degraded_reason: string | null;
  version: number;
  updated_at: string;
  server_time: string;
}

export interface AuditRecord {
  id: number;
  ts: string;
  junction_id: string;
  event_type: string;
  direction: Direction | null;
  mode: Mode;
  phase_state: PhaseState | null;
  from: Record<string, unknown> | null;
  to: Record<string, unknown> | null;
  actor: string;
  correlation_id: string | null;
  details: Record<string, unknown> | null;
}

export interface AuditHistoryResponse {
  data: AuditRecord[];
  meta: {
    count: number;
    next_before_id: number | null;
    filters: Record<string, unknown>;
  };
}

export interface TelemetryEventPayload {
  event_id: string;
  junction_id: string;
  event_type: TelemetryEventType;
  vehicle_id: string;
  vehicle_type: VehicleType;
  direction: Direction;
  sequence_no: number;
  timestamp: string;
}

export interface HealthResponse {
  status: 'ok';
  db: 'ok' | 'down';
  db_latency_ms: number;
  uptime_s: number;
  junctions: string[];
}
