import { describe, expect, it } from 'vitest';
import { TestHarness } from './helpers.js';

describe('Manual Override & Policies POL-1/POL-3 (MAN-1, MAN-2)', () => {
  it('supports MANUAL_GREEN_REQUEST, refresh, supersede, and RETURN_TO_AUTOMATIC', () => {
    const h = new TestHarness();
    h.bootToGreen(); // NS green

    // Switch to EW
    const r1 = h.dispatch({
      kind: 'OPERATOR_COMMAND',
      command: {
        type: 'MANUAL_GREEN_REQUEST',
        command_id: 'cmd-m1',
        junction_id: h.config.id,
        operator_id: 'op-1',
        direction: 'EAST',
        duration_s: 60,
      },
    });
    expect(r1.result.accepted).toBe(true);
    expect(r1.result.code).toBe('TRANSITION_STARTED');
    expect(h.state.mode).toBe('MANUAL');

    // Conflicting request for NS while YELLOW is in progress -> 409 TRANSITION_IN_PROGRESS
    const conflict = h.dispatch({
      kind: 'OPERATOR_COMMAND',
      command: {
        type: 'MANUAL_GREEN_REQUEST',
        command_id: 'cmd-m2',
        junction_id: h.config.id,
        operator_id: 'op-2',
        direction: 'NORTH',
      },
    });
    expect(conflict.result.accepted).toBe(false);
    expect(conflict.result.code).toBe('TRANSITION_IN_PROGRESS');
    expect(conflict.result.httpStatus).toBe(409);

    // Finish clearance to GREEN(EW)
    h.ackPending();
    h.clock.advance(5000);
    h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' });
    h.ackPending();
    h.clock.advance(2000);
    h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' });
    h.ackPending();
    expect(h.state.phase_state).toBe('GREEN');
    expect(h.state.current_phase).toBe('EW');

    // Same phase EW -> REFRESHED
    const refresh = h.dispatch({
      kind: 'OPERATOR_COMMAND',
      command: {
        type: 'MANUAL_GREEN_REQUEST',
        command_id: 'cmd-m3',
        junction_id: h.config.id,
        operator_id: 'op-1',
        phase: 'EW',
        duration_s: 120,
      },
    });
    expect(refresh.result.accepted).toBe(true);
    expect(refresh.result.code).toBe('REFRESHED');

    // Different operator requests NS while stable in MANUAL(EW) -> latest valid wins (superseded)
    const supersede = h.dispatch({
      kind: 'OPERATOR_COMMAND',
      command: {
        type: 'MANUAL_GREEN_REQUEST',
        command_id: 'cmd-m4',
        junction_id: h.config.id,
        operator_id: 'op-2',
        phase: 'NS',
      },
    });
    expect(supersede.result.accepted).toBe(true);
    expect(supersede.audit.some((a) => a.event_type === 'MANUAL_OVERRIDE_SUPERSEDED')).toBe(true);

    // Return to automatic
    const ret = h.dispatch({
      kind: 'OPERATOR_COMMAND',
      command: {
        type: 'RETURN_TO_AUTOMATIC',
        command_id: 'cmd-ret',
        junction_id: h.config.id,
        operator_id: 'op-2',
      },
    });
    expect(ret.result.accepted).toBe(true);
    expect(h.state.mode).toBe('AUTOMATIC');
    expect(h.state.manual).toBeNull();
  });

  it('expires manual override via MANUAL_EXPIRY timer (POL-3)', () => {
    const h = new TestHarness();
    h.bootToGreen();

    h.dispatch({
      kind: 'OPERATOR_COMMAND',
      command: {
        type: 'MANUAL_GREEN_REQUEST',
        command_id: 'cmd-exp',
        junction_id: h.config.id,
        operator_id: 'op-1',
        phase: 'NS',
        duration_s: 30,
      },
    });
    expect(h.state.mode).toBe('MANUAL');

    h.clock.advance(30_000);
    const expRes = h.dispatch({
      kind: 'TIMER_FIRED',
      timer: 'MANUAL_EXPIRY',
      ref: 'cmd-exp',
    });
    expect(h.state.mode).toBe('AUTOMATIC');
    expect(h.state.manual).toBeNull();
    expect(expRes.audit.some((a) => a.event_type === 'MANUAL_OVERRIDE_EXPIRED')).toBe(true);
  });
});
