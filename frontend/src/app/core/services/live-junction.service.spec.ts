import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { errorInterceptor } from '../interceptors/error.interceptor';
import { TestBed } from '@angular/core/testing';
import { JunctionSnapshot } from '../models/api.models';
import { LiveJunctionService } from './live-junction.service';

function makeSnapshot(overrides: Partial<JunctionSnapshot> = {}): JunctionSnapshot {
  return {
    id: 'j-1',
    name: 'Test J',
    config: {
      directions: ['NORTH', 'SOUTH', 'EAST', 'WEST'],
      phases: [
        { id: 'NS', directions: ['NORTH', 'SOUTH'] },
        { id: 'EW', directions: ['EAST', 'WEST'] },
      ],
      timing: {
        min_green_s: 10,
        max_green_s: 60,
        starvation_threshold_s: 90,
        command_timeout_ms: 3000,
        manual_default_duration_s: 300,
        manual_max_duration_s: 900,
        emergency_timeout_s: 180,
      },
      scoring: {
        w_queue: 10,
        w_priority: 5,
        w_wait: 1,
        starvation_bonus: 1000,
        hysteresis: 10,
      },
    },
    mode: 'AUTOMATIC',
    phase_state: 'GREEN',
    current_phase: 'NS',
    target_phase: null,
    desired_signals: { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED', WEST: 'RED' },
    actual_signals: { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED', WEST: 'RED' },
    signals_in_sync: true,
    fail_safe: false,
    controller: {
      status: 'ONLINE',
      ack_mode: 'AUTO',
      auto_ack_delay_ms: 200,
      pending_command: null,
      last_response_at: null,
    },
    queues: {
      NORTH: { count: 1, by_type: { TRUCK: 1, FORKLIFT: 0, EMPLOYEE_VEHICLE: 0, EMERGENCY: 0 }, max_wait_s: 5 },
      SOUTH: { count: 0, by_type: { TRUCK: 0, FORKLIFT: 0, EMPLOYEE_VEHICLE: 0, EMERGENCY: 0 }, max_wait_s: 0 },
      EAST: { count: 0, by_type: { TRUCK: 0, FORKLIFT: 0, EMPLOYEE_VEHICLE: 0, EMERGENCY: 0 }, max_wait_s: 0 },
      WEST: { count: 0, by_type: { TRUCK: 0, FORKLIFT: 0, EMPLOYEE_VEHICLE: 0, EMERGENCY: 0 }, max_wait_s: 0 },
    },
    present_vehicles: [],
    scores: {},
    timers: {
      phase_entered_at: null,
      phase_confirmed_at: null,
      next_transition_at: null,
      min_green_until: null,
    },
    manual: null,
    emergency: null,
    degraded_reason: null,
    version: 1,
    updated_at: new Date().toISOString(),
    server_time: new Date().toISOString(),
    ...overrides,
  };
}

describe('LiveJunctionService', () => {
  let service: LiveJunctionService;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(withInterceptors([errorInterceptor])), provideHttpClientTesting()],
    });
    service = TestBed.inject(LiveJunctionService);
  });

  it('computes isTransitioning and canManualOverride from snapshot mode and phase_state', () => {
    service.applySnapshot(makeSnapshot({ mode: 'AUTOMATIC', phase_state: 'GREEN' }));
    expect(service.isTransitioning()).toBe(false);
    expect(service.canManualOverride()).toBe(true);

    service.applySnapshot(makeSnapshot({ mode: 'AUTOMATIC', phase_state: 'YELLOW' }));
    expect(service.isTransitioning()).toBe(true);
    expect(service.canManualOverride()).toBe(false);

    service.applySnapshot(makeSnapshot({ mode: 'EMERGENCY', phase_state: 'GREEN' }));
    expect(service.canManualOverride()).toBe(false);
  });

  it('increments and rolls back optimistic queue counts cleanly', () => {
    service.applySnapshot(makeSnapshot());
    expect(service.displayQueues().NORTH.count).toBe(1);

    service.incrementOptimisticArrival('NORTH');
    expect(service.displayQueues().NORTH.count).toBe(2);
    expect(service.displayQueues().NORTH.pending).toBe(1);

    service.decrementOptimisticArrival('NORTH');
    expect(service.displayQueues().NORTH.count).toBe(1);
    expect(service.displayQueues().NORTH.pending).toBe(0);
  });

  it('resets optimistic queue counts when switching junctions', () => {
    class FakeEventSource {
      onerror: (() => void) | null = null;
      addEventListener(): void {}
      close(): void {}
    }
    const original = (globalThis as { EventSource?: unknown }).EventSource;
    (globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;
    try {
      service.applySnapshot(makeSnapshot());
      service.incrementOptimisticArrival('NORTH');
      service.incrementOptimisticArrival('EAST');
      expect(service.displayQueues().NORTH.pending).toBe(1);

      service.select('j-2');
      const q = service.displayQueues();
      expect(q.NORTH.pending).toBe(0);
      expect(q.EAST.pending).toBe(0);
    } finally {
      (globalThis as { EventSource?: unknown }).EventSource = original;
    }
  });

  it('ignores a late reply for the previously selected junction', () => {
    class FakeEventSource {
      onerror: (() => void) | null = null;
      addEventListener(): void {}
      close(): void {}
    }
    const original = (globalThis as { EventSource?: unknown }).EventSource;
    (globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;
    try {
      service.select('j-1');
      service.incrementOptimisticArrival('NORTH', 'j-1');
      service.select('j-2');
      service.incrementOptimisticArrival('NORTH', 'j-2');
      service.decrementOptimisticArrival('NORTH', 'j-1'); // late reply for j-1
      expect(service.displayQueues().NORTH.pending).toBe(1);
    } finally {
      (globalThis as { EventSource?: unknown }).EventSource = original;
    }
  });

  it('ignores snapshots older than the current version for the same junction', () => {
    service.applySnapshot(makeSnapshot({ version: 5, current_phase: 'EW' }));
    service.applySnapshot(makeSnapshot({ version: 4, current_phase: 'NS' }));
    expect(service.snapshot()?.version).toBe(5);
    expect(service.snapshot()?.current_phase).toBe('EW');

    service.applySnapshot(makeSnapshot({ version: 6, current_phase: 'NS' }));
    expect(service.snapshot()?.version).toBe(6);
  });

  it('accepts a lower version for a different junction', () => {
    service.applySnapshot(makeSnapshot({ id: 'j-1', version: 9 }));
    service.applySnapshot(makeSnapshot({ id: 'j-2', version: 1 }));
    expect(service.snapshot()?.id).toBe('j-2');
  });

  it('surfaces a not-found error state when the junction does not exist', () => {
    class FakeEventSource {
      onerror: (() => void) | null = null;
      addEventListener(): void {}
      close(): void {}
    }
    const original = (globalThis as { EventSource?: unknown }).EventSource;
    (globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;
    try {
      const httpMock = TestBed.inject(HttpTestingController);
      service.select('missing');
      expect(service.loading()).toBe(true);

      httpMock.expectOne((r) => r.url.endsWith('/api/junctions/missing')).flush(
        { error: { code: 'JUNCTION_NOT_FOUND', message: 'Junction "missing" not found', details: {} } },
        { status: 404, statusText: 'Not Found' }
      );

      expect(service.loading()).toBe(false);
      expect(service.loadError()?.kind).toBe('not-found');
      expect(service.loadError()?.junctionId).toBe('missing');
      httpMock.verify();
    } finally {
      (globalThis as { EventSource?: unknown }).EventSource = original;
    }
  });
});
