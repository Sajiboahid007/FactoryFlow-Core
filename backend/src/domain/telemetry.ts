import {
  Direction,
  JunctionConfig,
  PresenceRecord,
  QueueDirectionSummary,
  QueueView,
  ValidatedTelemetryEvent,
  VehicleType,
} from './types.js';
import { DomainError } from './errors.js';

export type TelemetryOutcome = 'accepted' | 'stale_ignored';

export interface TelemetryTransition {
  outcome: TelemetryOutcome;
  note?: string;
  nextPresence: PresenceRecord;
  queueChanged: boolean;
}

export function clampArrivedAt(eventTimestampIso: string, serverNow: Date): string {
  const eventMs = Date.parse(eventTimestampIso);
  const nowMs = serverNow.getTime();
  if (Number.isNaN(eventMs)) {
    return serverNow.toISOString();
  }
  return new Date(Math.min(eventMs, nowMs)).toISOString();
}

export function applyTelemetryToPresence(
  event: ValidatedTelemetryEvent,
  existing: PresenceRecord | null,
  now: Date
): TelemetryTransition {
  const nowIso = now.toISOString();
  const clampedArrivedAt = clampArrivedAt(event.timestamp, now);

  if (event.event_type === 'VEHICLE_ARRIVED') {
    if (!existing) {
      return {
        outcome: 'accepted',
        queueChanged: true,
        nextPresence: {
          junction_id: event.junction_id,
          vehicle_id: event.vehicle_id,
          direction: event.direction,
          vehicle_type: event.vehicle_type,
          status: 'PRESENT',
          last_sequence_no: event.sequence_no,
          arrived_at: clampedArrivedAt,
          updated_at: nowIso,
        },
      };
    }

    if (event.sequence_no <= existing.last_sequence_no) {
      return {
        outcome: 'stale_ignored',
        note: 'stale_sequence',
        queueChanged: false,
        nextPresence: existing,
      };
    }

    if (existing.status === 'PRESENT') {
      const directionChanged = existing.direction !== event.direction;
      return {
        outcome: 'accepted',
        note: 'already_present',
        queueChanged: directionChanged,
        nextPresence: {
          ...existing,
          direction: event.direction,
          vehicle_type: event.vehicle_type,
          last_sequence_no: event.sequence_no,
          arrived_at: directionChanged
            ? clampedArrivedAt
            : (existing.arrived_at ?? clampedArrivedAt),
          updated_at: nowIso,
        },
      };
    }

    // existing.status === 'CLEARED' and seq > last_seq -> vehicle returned
    return {
      outcome: 'accepted',
      queueChanged: true,
      nextPresence: {
        ...existing,
        direction: event.direction,
        vehicle_type: event.vehicle_type,
        status: 'PRESENT',
        last_sequence_no: event.sequence_no,
        arrived_at: clampedArrivedAt,
        updated_at: nowIso,
      },
    };
  }

  // VEHICLE_CLEARED
  if (!existing) {
    return {
      outcome: 'accepted',
      note: 'cleared_before_arrival',
      queueChanged: false,
      nextPresence: {
        junction_id: event.junction_id,
        vehicle_id: event.vehicle_id,
        direction: event.direction,
        vehicle_type: event.vehicle_type,
        status: 'CLEARED',
        last_sequence_no: event.sequence_no,
        arrived_at: null,
        updated_at: nowIso,
      },
    };
  }

  if (event.sequence_no <= existing.last_sequence_no) {
    return {
      outcome: 'stale_ignored',
      note: 'stale_sequence',
      queueChanged: false,
      nextPresence: existing,
    };
  }

  if (existing.status === 'PRESENT') {
    return {
      outcome: 'accepted',
      queueChanged: true,
      nextPresence: {
        ...existing,
        status: 'CLEARED',
        last_sequence_no: event.sequence_no,
        updated_at: nowIso,
      },
    };
  }

  // existing.status === 'CLEARED' and seq > last_seq
  return {
    outcome: 'accepted',
    note: 'already_cleared',
    queueChanged: false,
    nextPresence: {
      ...existing,
      last_sequence_no: event.sequence_no,
      updated_at: nowIso,
    },
  };
}

export function applyPresenceToQueueView(
  queues: QueueView,
  updated: PresenceRecord
): QueueView {
  const next: QueueView = {};
  for (const [dir, list] of Object.entries(queues) as [Direction, PresenceRecord[]][]) {
    next[dir] = list.filter((r) => r.vehicle_id !== updated.vehicle_id);
  }
  if (updated.status === 'PRESENT') {
    const dirList = next[updated.direction] ?? [];
    next[updated.direction] = [...dirList, updated];
  }
  return next;
}

export function buildQueueViewFromRecords(records: PresenceRecord[]): QueueView {
  const view: QueueView = {};
  for (const rec of records) {
    if (rec.status !== 'PRESENT') continue;
    const arr = view[rec.direction] ?? [];
    arr.push(rec);
    view[rec.direction] = arr;
  }
  return view;
}

export function buildQueueSummaries(
  queues: QueueView,
  now: Date,
  config: Pick<JunctionConfig, 'directions'>
): Partial<Record<Direction, QueueDirectionSummary>> {
  const summaries: Partial<Record<Direction, QueueDirectionSummary>> = {};
  const nowMs = now.getTime();

  for (const dir of config.directions) {
    const records = (queues[dir] ?? []).filter((r) => r.status === 'PRESENT');
    const byType: Record<VehicleType, number> = {
      TRUCK: 0,
      FORKLIFT: 0,
      EMPLOYEE_VEHICLE: 0,
      EMERGENCY: 0,
    };

    let maxWaitS = 0;
    for (const rec of records) {
      byType[rec.vehicle_type] += 1;
      if (rec.arrived_at) {
        const waitS = Math.max(0, Math.floor((nowMs - Date.parse(rec.arrived_at)) / 1000));
        if (waitS > maxWaitS) maxWaitS = waitS;
      }
    }

    if (records.length < 0) {
      throw new DomainError('SAFETY_INVARIANT_VIOLATION', 'Queue count cannot be negative');
    }

    summaries[dir] = {
      count: records.length,
      by_type: byType,
      max_wait_s: maxWaitS,
    };
  }

  return summaries;
}
