import { describe, expect, it } from 'vitest';
import { computePhaseScores, decideNextPhase } from '../../src/domain/scoring.js';
import { TestHarness } from './helpers.js';

describe('Deterministic Phase Scoring (SCH-1..3)', () => {
  it('computes exact Q, P, W, S formula values', () => {
    const h = new TestHarness();
    h.bootToGreen();

    // Arrive 1 truck (P=3) and 1 forklift (P=2) on EAST
    h.arrive('TRK-1', 'EAST', 'TRUCK', 1);
    h.clock.advance(20_000);
    h.arrive('FL-1', 'EAST', 'FORKLIFT', 2);
    h.clock.advance(10_000); // TRK-1 waited 30s, FL-1 waited 10s -> W=30

    const scores = computePhaseScores(h.queues, h.state, h.clock.now(), h.config);
    expect(scores['EW']).toEqual({
      Q: 2,
      P: 5, // 3 + 2
      W: 30,
      S: 0,
      total: 10 * 2 + 5 * 5 + 1 * 30 + 0, // 20 + 25 + 30 = 75
    });
  });

  it('respects min_green_s before allowing a switch', () => {
    const h = new TestHarness();
    h.bootToGreen(); // NS is green
    h.arrive('TRK-1', 'EAST', 'TRUCK', 1);

    h.clock.advance(9000); // < 10s min_green_s
    const decisionBefore = decideNextPhase(h.state, h.queues, h.clock.now(), h.config);
    expect(decisionBefore.shouldSwitch).toBe(false);

    h.clock.advance(1000); // == 10s min_green_s, NS has Q=0, EW has Q=1 -> gap-out
    const decisionAfter = decideNextPhase(h.state, h.queues, h.clock.now(), h.config);
    expect(decisionAfter.shouldSwitch).toBe(true);
    expect(decisionAfter.targetPhase).toBe('EW');
    expect(decisionAfter.reason).toBe('GAP_OUT');
  });

  it('prevents flapping with hysteresis when both phases have vehicles', () => {
    const h = new TestHarness();
    h.bootToGreen(); // NS green
    h.arrive('EMP-N', 'NORTH', 'EMPLOYEE_VEHICLE', 1); // Q=1, P=1 -> 15
    h.arrive('EMP-E', 'EAST', 'EMPLOYEE_VEHICLE', 1);  // Q=1, P=1 -> 15
    h.clock.advance(15_000); // W=15 for both -> total=30 each

    const d = decideNextPhase(h.state, h.queues, h.clock.now(), h.config);
    expect(d.shouldSwitch).toBe(false);

    // Add a TRUCK on EAST: EW now gets Q=2,P=4 -> +10+15 = +25 > hysteresis(10)
    // Note: h.arrive() immediately evaluates automatic switching and starts GREEN->YELLOW!
    const arriveRes = h.arrive('TRK-E', 'EAST', 'TRUCK', 1);
    expect(arriveRes.result.accepted).toBe(true);
    expect(h.state.phase_state).toBe('YELLOW');
    expect(h.state.target_phase).toBe('EW');
  });

  it('triggers starvation protection when waiting phase reaches starvation_threshold_s', () => {
    const h = new TestHarness();
    h.bootToGreen(); // NS green
    // Keep NS busy with trucks so EW loses on normal score
    h.arrive('TRK-N1', 'NORTH', 'TRUCK', 1);
    h.arrive('TRK-N2', 'SOUTH', 'TRUCK', 1);
    h.arrive('EMP-E1', 'EAST', 'EMPLOYEE_VEHICLE', 1);

    h.clock.advance(90_000); // reaches default 90s starvation_threshold_s
    const d = decideNextPhase(h.state, h.queues, h.clock.now(), h.config);
    expect(d.shouldSwitch).toBe(true);
    expect(d.targetPhase).toBe('EW');
    expect(d.reason).toBe('STARVATION');
    expect(d.scores['EW']?.S).toBe(1000);
  });

  it('is strictly deterministic for identical inputs', () => {
    const h1 = new TestHarness();
    const h2 = new TestHarness();
    h1.bootToGreen();
    h2.bootToGreen();
    h1.arrive('TRK-1', 'EAST', 'TRUCK', 1);
    h2.arrive('TRK-1', 'EAST', 'TRUCK', 1);
    h1.clock.advance(15_000);
    h2.clock.advance(15_000);

    const d1 = decideNextPhase(h1.state, h1.queues, h1.clock.now(), h1.config);
    const d2 = decideNextPhase(h2.state, h2.queues, h2.clock.now(), h2.config);
    expect(d1).toEqual(d2);
  });
});
