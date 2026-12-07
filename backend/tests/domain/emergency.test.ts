import { describe, expect, it } from 'vitest';
import { TestHarness } from './helpers.js';

describe('Emergency Preemption (EMG-1, POL-2)', () => {
  it('immediately preempts GREEN(other) through YELLOW -> ALL_RED -> GREEN(emergency)', () => {
    const h = new TestHarness();
    h.bootToGreen(); // NS green

    const res = h.arrive('AMB-1', 'EAST', 'EMERGENCY', 1);
    expect(res.result.accepted).toBe(true);
    expect(h.state.mode).toBe('EMERGENCY');
    expect(h.state.phase_state).toBe('YELLOW');
    expect(h.state.current_phase).toBe('NS');
    expect(h.state.target_phase).toBe('EW');

    // Complete YELLOW(5s) -> ALL_RED(2s) -> GREEN(EW)
    h.ackPending();
    h.clock.advance(5000);
    h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' });
    expect(h.state.phase_state).toBe('ALL_RED');
    h.ackPending();
    h.clock.advance(2000);
    h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' });
    expect(h.state.phase_state).toBe('GREEN');
    expect(h.state.current_phase).toBe('EW');
    h.ackPending();

    // Clear emergency -> returns to AUTOMATIC
    h.clear('AMB-1', 'EAST', 'EMERGENCY', 2);
    expect(h.state.mode).toBe('AUTOMATIC');
    expect(h.state.emergency).toBeNull();
  });

  it('serves multiple emergencies in FIFO order across phases', () => {
    const h = new TestHarness();
    h.bootToGreen(); // NS green

    // First emergency on EW, second on NS
    h.arrive('AMB-E', 'EAST', 'EMERGENCY', 1);
    h.arrive('AMB-N', 'NORTH', 'EMERGENCY', 1);
    expect(h.state.emergency?.queue.map((e) => e.vehicle_id)).toEqual(['AMB-E', 'AMB-N']);

    // Transitions to EW first
    h.ackPending();
    h.clock.advance(5000);
    h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' });
    h.ackPending();
    h.clock.advance(2000);
    h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' });
    h.ackPending();
    expect(h.state.current_phase).toBe('EW');

    // Clear AMB-E -> stays EMERGENCY and switches to NS for AMB-N
    h.clear('AMB-E', 'EAST', 'EMERGENCY', 2);
    expect(h.state.mode).toBe('EMERGENCY');
    expect(h.state.phase_state).toBe('YELLOW');
    expect(h.state.target_phase).toBe('NS');
  });

  it('preempts MANUAL mode and returns to AUTOMATIC after emergency clears (POL-2)', () => {
    const h = new TestHarness();
    h.bootToGreen(); // NS green
    h.dispatch({
      kind: 'OPERATOR_COMMAND',
      command: {
        type: 'MANUAL_GREEN_REQUEST',
        command_id: 'm-1',
        junction_id: h.config.id,
        operator_id: 'op-1',
        phase: 'NS',
      },
    });
    expect(h.state.mode).toBe('MANUAL');

    const emRes = h.arrive('AMB-1', 'NORTH', 'EMERGENCY', 1);
    expect(h.state.mode).toBe('EMERGENCY');
    expect(h.state.manual).toBeNull();
    expect(emRes.audit.some((a) => a.event_type === 'MANUAL_OVERRIDE_PREEMPTED')).toBe(true);

    h.clear('AMB-1', 'NORTH', 'EMERGENCY', 2);
    expect(h.state.mode).toBe('AUTOMATIC');
  });

  it('blocks green in DEGRADED mode and clears emergency on timeout', () => {
    const h = new TestHarness();
    h.bootToGreen();

    // Timeout emergency after 180s
    h.arrive('AMB-LOST', 'NORTH', 'EMERGENCY', 1);
    expect(h.state.mode).toBe('EMERGENCY');
    h.clock.advance(180_000);
    h.dispatch({ kind: 'TIMER_FIRED', timer: 'EMERGENCY_TIMEOUT', ref: 'AMB-LOST' });
    expect(h.state.mode).toBe('AUTOMATIC');
    expect(h.state.emergency).toBeNull();

    // Force DEGRADED via NACK on a transition
    h.dispatch({
      kind: 'OPERATOR_COMMAND',
      command: {
        type: 'MANUAL_GREEN_REQUEST',
        command_id: 'm-2',
        junction_id: h.config.id,
        operator_id: 'op-1',
        phase: 'EW',
      },
    });
    h.dispatch({
      kind: 'CONTROLLER_RESPONSE',
      command_id: h.state.pending_command_id,
      response: 'NACK',
    });
    expect(h.state.mode).toBe('DEGRADED');

    const blocked = h.arrive('AMB-2', 'EAST', 'EMERGENCY', 1);
    expect(blocked.audit.some((a) => a.event_type === 'EMERGENCY_BLOCKED_DEGRADED')).toBe(true);
    expect(h.state.mode).toBe('DEGRADED');
    expect(h.state.desired_signals['EAST']).not.toBe('GREEN');
  });
});
