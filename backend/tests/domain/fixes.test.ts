import { describe, expect, it } from 'vitest';
import { TestHarness } from './helpers.js';

/** Drives YELLOW(5s) -> ALL_RED(2s) -> GREEN, ACKing each command. */
function completeTransition(h: TestHarness): void {
  if (h.state.pending_command_id) h.ackPending();
  h.clock.advance(5000);
  h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' });
  h.ackPending();
  h.clock.advance(2000);
  h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' });
  h.ackPending();
}

describe('Regression: scheduler commits the decided target phase (SCH-1, §7.2)', () => {
  it('after a max-green switch, goes GREEN on the target instead of bouncing back', () => {
    const h = new TestHarness();
    h.bootToGreen(); // NS green

    // Heavy demand on the current phase, a single vehicle on the other.
    for (let i = 0; i < 8; i++) h.arrive(`TRK-N${i}`, 'NORTH', 'TRUCK', 1);
    h.arrive('CAR-E1', 'EAST', 'CAR', 1);

    let ticks = 0;
    while (h.state.phase_state === 'GREEN' && ticks < 120) {
      h.clock.advance(1000);
      h.dispatch({ kind: 'TICK' });
      ticks++;
    }
    expect(h.state.phase_state).toBe('YELLOW');
    expect(h.state.target_phase).toBe('EW');

    completeTransition(h);
    expect(h.state.phase_state).toBe('GREEN');
    expect(h.state.current_phase).toBe('EW');
  });
});

describe('Regression: same-phase emergencies are served together (EMG-1, §9.2)', () => {
  it('keeps serving NS for a later NS vehicle queued behind a conflicting EW vehicle', () => {
    const h = new TestHarness();
    h.bootToGreen(); // NS green

    h.arrive('AMB-A', 'NORTH', 'EMERGENCY', 1); // served now (NS already green)
    h.arrive('AMB-B', 'EAST', 'EMERGENCY', 1); // conflicting phase, waits
    h.arrive('AMB-C', 'SOUTH', 'EMERGENCY', 1); // same phase as A
    expect(h.state.current_phase).toBe('NS');

    h.clear('AMB-A', 'NORTH', 'EMERGENCY', 2);
    expect(h.state.mode).toBe('EMERGENCY');
    expect(h.state.phase_state).toBe('GREEN');
    expect(h.state.current_phase).toBe('NS');
    expect(h.state.emergency?.queue.map((e) => e.vehicle_id)).toEqual(['AMB-C', 'AMB-B']);

    // Only once every NS vehicle has cleared does EW get its transition.
    h.clear('AMB-C', 'SOUTH', 'EMERGENCY', 2);
    expect(h.state.phase_state).toBe('YELLOW');
    expect(h.state.target_phase).toBe('EW');
  });
});

describe('Regression: lost COMMAND_TIMEOUT timer still degrades (INV-4)', () => {
  it('TICK enforces the persisted command deadline', () => {
    const h = new TestHarness();
    h.bootToGreen();
    h.dispatch({
      kind: 'OPERATOR_COMMAND',
      command: {
        type: 'MANUAL_GREEN_REQUEST',
        command_id: 'm-1',
        junction_id: h.config.id,
        operator_id: 'op-1',
        phase: 'EW',
      },
    });
    const pending = h.state.pending_command_id;
    expect(pending).not.toBeNull();

    // The COMMAND_TIMEOUT timer never fires (simulating a failed handler).
    h.clock.advance(h.config.timing.command_timeout_ms - 1);
    h.dispatch({ kind: 'TICK' });
    expect(h.state.mode).not.toBe('DEGRADED');

    h.clock.advance(1);
    const res = h.dispatch({ kind: 'TICK' });
    expect(h.state.mode).toBe('DEGRADED');
    expect(h.state.degraded_reason).toBe('COMMAND_TIMEOUT');
    expect(res.audit.some((a) => a.event_type === 'CONTROLLER_TIMEOUT')).toBe(true);
    expect(h.state.pending_command_id).not.toBe(pending);
  });
});

describe('Regression: heartbeat divergence (INV-4)', () => {
  it('a heartbeat reporting signals that differ from desired enters DEGRADED', () => {
    const h = new TestHarness();
    h.bootToGreen(); // NS green, confirmed, nothing pending
    expect(h.state.pending_command_id).toBeNull();

    const res = h.dispatch({
      kind: 'CONTROLLER_RESPONSE',
      command_id: null,
      response: 'ACK',
      reported_signals: { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' },
    });
    expect(res.result.code).toBe('STATE_DIVERGENCE');
    expect(h.state.mode).toBe('DEGRADED');
    expect(h.state.degraded_reason).toBe('STATE_DIVERGENCE');
  });

  it('a matching heartbeat stays healthy', () => {
    const h = new TestHarness();
    h.bootToGreen();
    const res = h.dispatch({
      kind: 'CONTROLLER_RESPONSE',
      command_id: null,
      response: 'ACK',
      reported_signals: { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED', WEST: 'RED' },
    });
    expect(res.result.code).toBe('HEARTBEAT');
    expect(h.state.mode).toBe('AUTOMATIC');
  });
});

describe('Regression: timeout of an unconfirmed GREEN degrades cleanly (INV-4)', () => {
  function greenPendingThenTimeout(): TestHarness {
    const h = new TestHarness();
    h.dispatch({ kind: 'RECOVER' });
    h.ackPending();
    h.clock.advance(2000);
    h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' }); // GREEN command, never ACKed
    expect(h.state.phase_state).toBe('GREEN');
    expect(h.state.pending_command_id).not.toBeNull();
    h.clock.advance(h.config.timing.command_timeout_ms);
    return h;
  }

  for (const via of ['timer', 'tick'] as const) {
    it(`drives YELLOW -> ALL_RED instead of tripping the invariant guard (${via})`, () => {
      const h = greenPendingThenTimeout();
      const res =
        via === 'timer'
          ? h.dispatch({
              kind: 'TIMER_FIRED',
              timer: 'COMMAND_TIMEOUT',
              ref: h.state.pending_command_id!,
            })
          : h.dispatch({ kind: 'TICK' });

      const types = res.audit.map((a) => a.event_type);
      expect(types).not.toContain('SAFETY_INVARIANT_VIOLATION_PREVENTED');
      expect(types).toContain('CONTROLLER_TIMEOUT');
      expect(h.state.mode).toBe('DEGRADED');
      expect(h.state.degraded_reason).toBe('COMMAND_TIMEOUT');
      // Never GREEN while DEGRADED: the unconfirmed green is cleared via YELLOW.
      expect(h.state.phase_state).toBe('YELLOW');
      expect(Object.values(h.state.desired_signals)).not.toContain('GREEN');
    });
  }
});
