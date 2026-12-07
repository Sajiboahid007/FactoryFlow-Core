import { z } from 'zod';

const DirectionEnum = z.enum(['NORTH', 'SOUTH', 'EAST', 'WEST']);
const SignalColorEnum = z.enum(['GREEN', 'YELLOW', 'RED']);
const VehicleTypeEnum = z.enum(['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE']);
const TelemetryEventTypeEnum = z.enum(['VEHICLE_ARRIVED', 'VEHICLE_CLEARED']);
const ControllerResponseEnum = z.enum(['ACK', 'NACK', 'OFFLINE']);
const ModeEnum = z.enum(['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED']);
const CommandStatusEnum = z.enum([
  'PENDING',
  'ACKED',
  'NACKED',
  'TIMED_OUT',
  'FAILED_OFFLINE',
  'ABANDONED',
]);

// Require ISO-8601 with explicit timezone offset (Z or +/-HH:MM)
const isoWithTimezone = z
  .string()
  .datetime({ offset: true, message: 'Must be an ISO-8601 timestamp with timezone' });

export const TelemetryEventSchema = z
  .object({
    event_id: z.string().trim().min(1).max(100),
    junction_id: z.string().trim().min(2).max(40),
    event_type: TelemetryEventTypeEnum,
    vehicle_id: z.string().trim().min(1).max(64),
    vehicle_type: VehicleTypeEnum,
    direction: DirectionEnum,
    sequence_no: z.number().int().min(0),
    timestamp: isoWithTimezone,
  })
  .strict();

export const TelemetryPayloadSchema = z.union([
  TelemetryEventSchema,
  z.array(TelemetryEventSchema).min(1).max(100),
]);

const ManualGreenRequestSchema = z
  .object({
    type: z.literal('MANUAL_GREEN_REQUEST'),
    direction: DirectionEnum.optional(),
    phase: z.string().trim().min(1).max(32).optional(),
    operator_id: z.string().trim().min(1).max(64),
    duration_s: z.number().int().min(5).max(900).optional(),
    reason: z.string().trim().max(256).optional(),
    command_id: z.string().trim().min(1).max(100).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const hasDir = val.direction !== undefined;
    const hasPhase = val.phase !== undefined;
    if (hasDir === hasPhase) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide exactly one of "direction" or "phase"',
        path: ['direction'],
      });
    }
  });

const ReturnToAutomaticSchema = z
  .object({
    type: z.literal('RETURN_TO_AUTOMATIC'),
    operator_id: z.string().trim().min(1).max(64),
    command_id: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

export const OperatorCommandSchema = z.union([
  ManualGreenRequestSchema,
  ReturnToAutomaticSchema,
]);

export const SignalMapSchema = z
  .object({
    NORTH: SignalColorEnum.optional(),
    SOUTH: SignalColorEnum.optional(),
    EAST: SignalColorEnum.optional(),
    WEST: SignalColorEnum.optional(),
  })
  .strict();

export const ControllerAckSchema = z
  .object({
    junction_id: z.string().trim().min(2).max(40),
    command_id: z.string().trim().min(1).max(100).nullable().optional(),
    response: ControllerResponseEnum,
    delay_ms: z.number().int().min(0).max(30_000).optional(),
    reported_signals: SignalMapSchema.nullable().optional(),
    reason: z.string().trim().max(256).optional(),
  })
  .strict();

export const ControllerSimulationSchema = z
  .object({
    junction_id: z.string().trim().min(2).max(40),
    ack_mode: z.enum(['AUTO', 'MANUAL']),
    auto_ack_delay_ms: z.number().int().min(0).max(10_000).optional(),
  })
  .strict();

const TimingPartialSchema = z
  .object({
    min_green_s: z.number().int().min(5).max(120).optional(),
    max_green_s: z.number().int().min(5).max(300).optional(),
    starvation_threshold_s: z.number().int().min(30).max(600).optional(),
    command_timeout_ms: z.number().int().min(500).max(10_000).optional(),
    manual_default_duration_s: z.number().int().min(10).max(900).optional(),
    manual_max_duration_s: z.number().int().min(10).max(900).optional(),
    emergency_timeout_s: z.number().int().min(10).max(600).optional(),
  })
  .strict();

const ScoringPartialSchema = z
  .object({
    w_queue: z.number().min(0).max(1000).optional(),
    w_priority: z.number().min(0).max(1000).optional(),
    w_wait: z.number().min(0).max(1000).optional(),
    starvation_bonus: z.number().min(0).max(100000).optional(),
    hysteresis: z.number().min(0).max(1000).optional(),
  })
  .strict();

export const CreateJunctionSchema = z
  .object({
    id: z
      .string()
      .trim()
      .regex(/^[a-z0-9-]{2,40}$/, 'id must match ^[a-z0-9-]{2,40}$')
      .optional(),
    name: z.string().trim().min(1).max(80),
    directions: z.array(DirectionEnum).min(2).max(4).optional(),
    phases: z
      .array(
        z
          .object({
            id: z.string().trim().min(1).max(32),
            directions: z.array(DirectionEnum).min(1),
          })
          .strict()
      )
      .min(2)
      .optional(),
    timing: TimingPartialSchema.optional(),
    scoring: ScoringPartialSchema.optional(),
  })
  .strict();

export const UpdateJunctionSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    timing: TimingPartialSchema.optional(),
    scoring: ScoringPartialSchema.optional(),
  })
  .strict();

export const HistoryQuerySchema = z.object({
  event_type: z
    .string()
    .transform((s) =>
      s
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)
    )
    .optional(),
  direction: DirectionEnum.optional(),
  mode: ModeEnum.optional(),
  actor: z.string().trim().min(1).max(100).optional(),
  from: isoWithTimezone.optional(),
  to: isoWithTimezone.optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  before_id: z.coerce.number().int().min(1).optional(),
  order: z.enum(['asc', 'desc']).optional(),
});

export const ControllerCommandsQuerySchema = z.object({
  status: CommandStatusEnum.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
