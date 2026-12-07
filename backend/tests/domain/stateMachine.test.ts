import { describe, expect, it } from 'vitest';
import { TestHarness } from './helpers.js';

describe('State Machine Clearance Timing (INV-2, SCH-4)', () => {
  it('completes full GREEN(NS) -> YELLOW(5s from ACK) -> ALL_RED(2s from ACK) -> GREEN(EW)', () => {
    const h = new TestHarness();
    h.bootToGreen();
    expect(h.state.phase_state).toBe('GREEN');
    expect(h.state.current_phase).toBe('NS');

    // Request EW via manual command to trigger switch immediately
    const cmdRes = h.dispatch({
      kind: 'OPERATOR_COMMAND',
      command: {
        type: 'MANUAL_GREEN_REQUEST',
        command_id: 'op-1',
        junction_id: h.config.id,
        operator_id: 'op-test',
        phase: 'EW',
      },
    });
    expect(cmdRes.result.accepted).toBe(true);
    expect(h.state.phase_state).toBe('YELLOW');
    expect(h.state.current_phase).toBe('NS');
    expect(h.state.pending_command_id).not.toBeNull();

    // Advance 6s BEFORE controller ACKs YELLOW -> must NOT progress to ALL_RED
    h.clock.advance(6000);
    h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' });
    expect(h.state.phase_state).toBe('YELLOW');

    // Now controller ACKs YELLOW -> timer starts at ACK!
    h.ackPending();
    expect(h.state.phase_confirmed_at).toBe(h.clock.now().toISOString());

    // 4999ms after ACK -> still YELLOW
    h.clock.advance(4999);
    h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' });
    expect(h.state.phase_state).toBe('YELLOW');

    // 1ms more (total 5000ms from ACK) -> transitions to ALL_RED
    h.clock.advance(1);
    h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' });
    expect(h.state.phase_state).toBe('ALL_RED');
    expect(h.state.current_phase).toBeNull();

    // Advance 3s BEFORE ALL_RED ACK -> must NOT go GREEN
    h.clock.advance(3000);
    h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' });
    expect(h.state.phase_state).toBe('ALL_RED');

    // Controller ACKs ALL_RED -> 2s timer starts from ACK
    h.ackPending();
    h.clock.advance(1999);
    h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' });
    expect(h.state.phase_state).toBe('ALL_RED');

    h.clock.advance(1);
    h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' });
    expect(h.state.phase_state).toBe('GREEN');
    expect(h.state.current_phase).toBe('EW');

    h.ackPending();
    expect(h.state.actual_signals).toEqual({
      NORTH: 'RED',
      SOUTH: 'RED',
      EAST: 'GREEN',
      WEST: 'GREEN',
    });
  });
});
