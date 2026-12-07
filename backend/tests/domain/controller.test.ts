import { describe, expect, it } from 'vitest';
import { TestHarness } from './helpers.js';

describe('Controller Adapter, Desired vs Actual & DEGRADED Mode (INV-4, CTL-1)', () => {
  it('enters DEGRADED on command timeout and handles late ACK without leaving DEGRADED', () => {
    const h = new TestHarness();
    h.bootToGreen(); // NS green

    h.dispatch({
      kind: 'OPERATOR_COMMAND',
      command: {
        type: 'MANUAL_GREEN_REQUEST',
        command_id: 'op-1',
        junction_id: h.config.id,
        operator_id: 'op-1',
        phase: 'EW',
      },
    });
    const yellowCmdId = h.state.pending_command_id!;
    expect(h.state.phase_state).toBe('YELLOW');

    // Timeout after 3000ms -> DEGRADED
    h.clock.advance(3000);
    const timeoutRes = h.dispatch({
      kind: 'TIMER_FIRED',
      timer: 'COMMAND_TIMEOUT',
      ref: yellowCmdId,
    });
    expect(h.state.mode).toBe('DEGRADED');
    expect(h.state.fail_safe).toBe(true);
    expect(h.state.degraded_reason).toBe('COMMAND_TIMEOUT');
    expect(timeoutRes.audit.some((a) => a.event_type === 'CONTROLLER_TIMEOUT')).toBe(true);

    // Late ACK for timed out command updates actual_signals & controller_status, stays DEGRADED
    const lateRes = h.dispatch({
      kind: 'CONTROLLER_RESPONSE',
      command_id: yellowCmdId,
      response: 'ACK',
      is_late: true,
      command_signals: { NORTH: 'YELLOW', SOUTH: 'YELLOW', EAST: 'RED', WEST: 'RED' },
    });
    expect(h.state.mode).toBe('DEGRADED');
    expect(h.state.controller_status).toBe('ONLINE');
    expect(h.state.actual_signals).toEqual({
      NORTH: 'YELLOW',
      SOUTH: 'YELLOW',
      EAST: 'RED',
      WEST: 'RED',
    });
    expect(lateRes.audit.some((a) => a.event_type === 'CONTROLLER_LATE_ACK')).toBe(true);
  });

  it('detects state divergence when reported_signals != desired_signals', () => {
    const h = new TestHarness();
    h.bootToGreen();

    h.dispatch({
      kind: 'OPERATOR_COMMAND',
      command: {
        type: 'MANUAL_GREEN_REQUEST',
        command_id: 'op-div',
        junction_id: h.config.id,
        operator_id: 'op-1',
        phase: 'EW',
      },
    });

    // Controller ACKs with wrong physical signals
    h.ackPending({ NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED', WEST: 'RED' });
    expect(h.state.mode).toBe('DEGRADED');
    expect(h.state.degraded_reason).toBe('STATE_DIVERGENCE');
  });

  it('requires ONLINE + confirmed ALL_RED to reset from DEGRADED', () => {
    const h = new TestHarness();
    h.bootToGreen(); // NS green

    h.dispatch({
      kind: 'OPERATOR_COMMAND',
      command_id: 'dummy',
      command: {
        type: 'MANUAL_GREEN_REQUEST',
        command_id: 'op-off',
        junction_id: h.config.id,
        operator_id: 'op-1',
        phase: 'EW',
      },
    } as never);

    // Trigger OFFLINE
    h.dispatch({
      kind: 'CONTROLLER_RESPONSE',
      command_id: h.state.pending_command_id,
      response: 'OFFLINE',
    });
    expect(h.state.mode).toBe('DEGRADED');
    expect(h.state.controller_status).toBe('OFFLINE');

    // Reset must fail while OFFLINE & YELLOW
    const failReset = h.dispatch({
      kind: 'OPERATOR_COMMAND',
      command: {
        type: 'RETURN_TO_AUTOMATIC',
        command_id: 'reset-1',
        junction_id: h.config.id,
        operator_id: 'op-1',
      },
    });
    expect(failReset.result.accepted).toBe(false);
    expect(failReset.result.code).toBe('DEGRADED_RESET_NOT_ALLOWED');

    // Controller comes back online and ACKs YELLOW -> wait 5s -> ALL_RED -> ACK ALL_RED
    h.ackPending();
    h.clock.advance(5000);
    h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' });
    expect(h.state.phase_state).toBe('ALL_RED');
    h.ackPending();

    // Still DEGRADED until explicit operator reset
    expect(h.state.mode).toBe('DEGRADED');
    h.clock.advance(2000);

    const okReset = h.dispatch({
      kind: 'OPERATOR_COMMAND',
      command: {
        type: 'RETURN_TO_AUTOMATIC',
        command_id: 'reset-2',
        junction_id: h.config.id,
        operator_id: 'op-1',
      },
    });
    expect(okReset.result.accepted).toBe(true);
    expect(h.state.mode).toBe('AUTOMATIC');
    expect(h.state.fail_safe).toBe(false);
  });
});
