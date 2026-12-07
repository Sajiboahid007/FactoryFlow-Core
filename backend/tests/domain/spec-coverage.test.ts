import { describe, expect, it } from 'vitest';
import { decideNextPhase } from '../../src/domain/scoring.js';
import { JunctionConfig } from '../../src/domain/types.js';
import { TEST_CONFIG, TestHarness } from './helpers.js';

/** Covers the §17.1 cases not exercised by the original domain suites. */

function manualRequest(h: TestHarness, id: string, extra: Record<string, unknown>) {
  return h.dispatch({
    kind: 'OPERATOR_COMMAND',
    command: {
      type: 'MANUAL_GREEN_REQUEST',
      command_id: id,
      junction_id: h.config.id,
      operator_id: 'op-1',
      ...extra,
    },
  });
}

/** NS green, EAST truck queued, min_green passed -> GREEN(NS) -> YELLOW(NS) target EW. */
function startSwitchToEw(h: TestHarness): void {
  h.bootToGreen();
  h.arrive('TRK-E', 'EAST', 'TRUCK', 1);
  h.clock.advance(10_000);
  h.dispatch({ kind: 'TICK' });
  expect(h.state.phase_state).toBe('YELLOW');
  expect(h.state.target_phase).toBe('EW');
}

describe('Scoring edge cases (SCH-1..3)', () => {
  it('switches on max-green when the competing phase cannot win on score', () => {
    const h = new TestHarness();
    h.bootToGreen(); // NS green
    for (let i = 0; i < 8; i++) h.arrive(`TRK-N${i}`, 'NORTH', 'TRUCK', 1);
    h.arrive('CAR-E', 'EAST', 'FORKLIFT', 1);

    h.clock.advance(59_000);
    expect(decideNextPhase(h.state, h.queues, h.clock.now(), h.config).shouldSwitch).toBe(false);

    h.clock.advance(1_000); // elapsed == max_green_s (60)
    const d = decideNextPhase(h.state, h.queues, h.clock.now(), h.config);
    expect(d.shouldSwitch).toBe(true);
    expect(d.reason).toBe('MAX_GREEN');
    expect(d.targetPhase).toBe('EW');
  });

  it('breaks ties deterministically by config phase order', () => {
    const fourPhase: JunctionConfig = {
      ...TEST_CONFIG,
      id: 'tie-junction',
      phases: [
        { id: 'N', directions: ['NORTH'] },
        { id: 'E', directions: ['EAST'] },
        { id: 'S', directions: ['SOUTH'] },
        { id: 'W', directions: ['WEST'] },
      ],
    };
    const h = new TestHarness(fourPhase);
    h.bootToGreen(); // first phase N is green
    expect(h.state.current_phase).toBe('N');
    // Identical demand on W and E (W arrives first in time, E second).
    h.arrive('TRK-W', 'WEST', 'TRUCK', 1);
    h.arrive('TRK-E', 'EAST', 'TRUCK', 1);
    h.clock.advance(10_000);
    const d = decideNextPhase(h.state, h.queues, h.clock.now(), h.config);
    expect(d.scores['E']!.total).toBe(d.scores['W']!.total);
    expect(d.targetPhase).toBe('E'); // E precedes W in `phases`
  });
});

describe('Emergency preemption by current state (EMG-1, §9.2 table)', () => {
  it('GREEN(emergency phase): holds green, no transition', () => {
    const h = new TestHarness();
    h.bootToGreen(); // NS green
    const res = h.arrive('AMB-1', 'NORTH', 'EMERGENCY', 1);
    expect(h.state.mode).toBe('EMERGENCY');
    expect(h.state.phase_state).toBe('GREEN');
    expect(h.state.current_phase).toBe('NS');
    expect(h.state.pending_command_id).toBeNull();
    expect(res.effects.some((e) => e.kind === 'SEND_CONTROLLER_COMMAND')).toBe(false);
  });

  it('YELLOW: lets yellow finish and retargets to the emergency phase', () => {
    const h = new TestHarness();
    startSwitchToEw(h); // YELLOW(NS) -> target EW
    h.ackPending();
    h.arrive('AMB-1', 'SOUTH', 'EMERGENCY', 1);
    expect(h.state.phase_state).toBe('YELLOW'); // clearance never bypassed
    expect(h.state.target_phase).toBe('NS');

    h.clock.advance(5000);
    h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' });
    expect(h.state.phase_state).toBe('ALL_RED');
    h.ackPending();
    h.clock.advance(2000);
    h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' });
    expect(h.state.phase_state).toBe('GREEN');
    expect(h.state.current_phase).toBe('NS');
  });

  it('ALL_RED: goes GREEN on the emergency phase after the 2 s', () => {
    const h = new TestHarness();
    startSwitchToEw(h);
    h.ackPending();
    h.clock.advance(5000);
    h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' });
    h.ackPending();
    expect(h.state.phase_state).toBe('ALL_RED');

    h.arrive('AMB-1', 'NORTH', 'EMERGENCY', 1);
    expect(h.state.target_phase).toBe('NS');
    h.clock.advance(1000);
    h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' });
    expect(h.state.phase_state).toBe('ALL_RED'); // 2 s not elapsed yet
    h.clock.advance(1000);
    h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' });
    expect(h.state.phase_state).toBe('GREEN');
    expect(h.state.current_phase).toBe('NS');
  });

  it('command pending: waits for the ACK, then transitions', () => {
    const h = new TestHarness();
    h.dispatch({ kind: 'RECOVER' });
    h.ackPending();
    h.clock.advance(2000);
    h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' }); // GREEN(NS) command pending
    const pending = h.state.pending_command_id;
    expect(pending).not.toBeNull();

    h.arrive('AMB-1', 'EAST', 'EMERGENCY', 1);
    expect(h.state.mode).toBe('EMERGENCY');
    expect(h.state.pending_command_id).toBe(pending); // no second command in flight
    expect(h.state.target_phase).toBe('EW');

    h.ackPending(); // GREEN(NS) confirmed -> immediately YELLOW(NS) toward EW
    expect(h.state.phase_state).toBe('YELLOW');
    expect(h.state.current_phase).toBe('NS');
    expect(h.state.target_phase).toBe('EW');
  });
});

describe('Manual override rejections are audited (POL-1 rules 4-6)', () => {
  it('rejects during EMERGENCY with 409 EMERGENCY_ACTIVE', () => {
    const h = new TestHarness();
    h.bootToGreen();
    h.arrive('AMB-1', 'NORTH', 'EMERGENCY', 1);
    const res = manualRequest(h, 'm-1', { direction: 'EAST' });
    expect(res.result.accepted).toBe(false);
    expect(res.result.code).toBe('EMERGENCY_ACTIVE');
    expect(res.result.httpStatus).toBe(409);
    expect(res.audit.map((a) => a.event_type)).toContain('MANUAL_OVERRIDE_REJECTED');
  });

  it('rejects during DEGRADED with 409 JUNCTION_DEGRADED', () => {
    const h = new TestHarness();
    h.bootToGreen();
    h.dispatch({ kind: 'CONTROLLER_RESPONSE', command_id: null, response: 'NACK' });
    expect(h.state.mode).toBe('DEGRADED');
    const res = manualRequest(h, 'm-1', { direction: 'EAST' });
    expect(res.result.code).toBe('JUNCTION_DEGRADED');
    expect(res.result.httpStatus).toBe(409);
    expect(res.audit.map((a) => a.event_type)).toContain('MANUAL_OVERRIDE_REJECTED');
  });

  it('audits an unknown phase as MANUAL_OVERRIDE_REJECTED with a reason code', () => {
    const h = new TestHarness();
    h.bootToGreen();
    const res = manualRequest(h, 'm-1', { phase: 'NO_SUCH_PHASE' });
    expect(res.result.code).toBe('INVALID_PHASE');
    expect(res.result.httpStatus).toBe(422);
    const rejected = res.audit.find((a) => a.event_type === 'MANUAL_OVERRIDE_REJECTED');
    expect(rejected?.details).toMatchObject({ reason_code: 'INVALID_PHASE' });
  });
});

describe('Controller responses (CTL-1, INV-4)', () => {
  it('NACK of the pending command enters DEGRADED with reason NACK', () => {
    const h = new TestHarness();
    startSwitchToEw(h); // YELLOW command pending
    const res = h.dispatch({
      kind: 'CONTROLLER_RESPONSE',
      command_id: h.state.pending_command_id,
      response: 'NACK',
      reason: 'lamp fault',
    });
    expect(h.state.mode).toBe('DEGRADED');
    expect(h.state.degraded_reason).toBe('NACK');
    expect(res.audit.map((a) => a.event_type)).toEqual(
      expect.arrayContaining(['CONTROLLER_NACK', 'DEGRADED_ENTERED'])
    );
    expect(Object.values(h.state.desired_signals)).not.toContain('GREEN');
  });

  it('an ACK heartbeat in DEGRADED marks the controller ONLINE but stays DEGRADED', () => {
    const h = new TestHarness();
    h.bootToGreen();
    h.dispatch({ kind: 'CONTROLLER_RESPONSE', command_id: null, response: 'OFFLINE' });
    expect(h.state.mode).toBe('DEGRADED');
    expect(h.state.controller_status).toBe('OFFLINE');
    // Drain any pending fail-safe command so the next response is a heartbeat.
    while (h.state.pending_command_id) h.ackPending();

    const res = h.dispatch({ kind: 'CONTROLLER_RESPONSE', command_id: null, response: 'ACK' });
    expect(res.result.code).toBe('HEARTBEAT');
    expect(h.state.controller_status).toBe('ONLINE');
    expect(h.state.mode).toBe('DEGRADED'); // only an operator reset leaves DEGRADED
  });
});
