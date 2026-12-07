import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { hasConflictingGreens } from '../../src/domain/invariants.js';
import { ALL_RED_MS, Direction, VehicleType, YELLOW_MS } from '../../src/domain/types.js';
import { TestHarness } from './helpers.js';

describe('Property-Based Safety Invariants (fast-check)', () => {
  it('never produces conflicting greens and always respects YELLOW>=5s and ALL_RED>=2s across random sequences', () => {
    const directions: Direction[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
    const vehicleTypes: VehicleType[] = ['TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE', 'EMERGENCY'];

    const actionArb = fc.oneof(
      fc.record({
        type: fc.constant('ARRIVE' as const),
        veh: fc.integer({ min: 1, max: 8 }),
        dir: fc.constantFrom(...directions),
        vtype: fc.constantFrom(...vehicleTypes),
      }),
      fc.record({
        type: fc.constant('CLEAR' as const),
        veh: fc.integer({ min: 1, max: 8 }),
        dir: fc.constantFrom(...directions),
        vtype: fc.constantFrom(...vehicleTypes),
      }),
      fc.record({
        type: fc.constant('ACK' as const),
      }),
      fc.record({
        type: fc.constant('NACK' as const),
      }),
      fc.record({
        type: fc.constant('ADVANCE_TICK' as const),
        ms: fc.constantFrom(500, 1000, 2000, 5000),
      }),
      fc.record({
        type: fc.constant('MANUAL' as const),
        dir: fc.constantFrom(...directions),
      }),
      fc.record({
        type: fc.constant('RETURN_AUTO' as const),
      })
    );

    fc.assert(
      fc.property(fc.array(actionArb, { minLength: 20, maxLength: 80 }), (actions) => {
        const h = new TestHarness();
        h.dispatch({ kind: 'RECOVER' });
        const seqByVeh = new Map<number, number>();
        let yellowConfirmedAt: number | null = null;
        let allRedConfirmedAt: number | null = null;

        for (let i = 0; i < actions.length; i += 1) {
          const act = actions[i]!;
          const prevPhase = h.state.phase_state;

          if (act.type === 'ARRIVE') {
            const seq = (seqByVeh.get(act.veh) ?? 0) + 1;
            seqByVeh.set(act.veh, seq);
            h.arrive(`V-${act.veh}`, act.dir, act.vtype, seq, `ev-${i}`);
          } else if (act.type === 'CLEAR') {
            const seq = (seqByVeh.get(act.veh) ?? 0) + 1;
            seqByVeh.set(act.veh, seq);
            h.clear(`V-${act.veh}`, act.dir, act.vtype, seq, `ev-${i}`);
          } else if (act.type === 'ACK') {
            if (h.state.pending_command_id) {
              h.ackPending();
              if (h.state.phase_state === 'YELLOW') {
                yellowConfirmedAt = h.clock.now().getTime();
              } else if (h.state.phase_state === 'ALL_RED') {
                allRedConfirmedAt = h.clock.now().getTime();
              }
            }
          } else if (act.type === 'NACK') {
            if (h.state.pending_command_id) {
              h.dispatch({
                kind: 'CONTROLLER_RESPONSE',
                command_id: h.state.pending_command_id,
                response: 'NACK',
              });
            }
          } else if (act.type === 'ADVANCE_TICK') {
            h.clock.advance(act.ms);
            h.dispatch({ kind: 'TIMER_FIRED', timer: 'PHASE' });
            h.dispatch({ kind: 'TICK' });
          } else if (act.type === 'MANUAL') {
            h.dispatch({
              kind: 'OPERATOR_COMMAND',
              command: {
                type: 'MANUAL_GREEN_REQUEST',
                command_id: `op-${i}`,
                junction_id: h.config.id,
                operator_id: 'op-prop',
                direction: act.dir,
              },
            });
          } else if (act.type === 'RETURN_AUTO') {
            h.dispatch({
              kind: 'OPERATOR_COMMAND',
              command: {
                type: 'RETURN_TO_AUTOMATIC',
                command_id: `ret-${i}`,
                junction_id: h.config.id,
                operator_id: 'op-prop',
              },
            });
          }

          // INV-1: Never conflicting greens
          expect(hasConflictingGreens(h.state.desired_signals, h.config)).toBe(false);
          expect(hasConflictingGreens(h.state.actual_signals, h.config)).toBe(false);

          // INV-2: Check clearance timing when transitioning out of YELLOW or ALL_RED
          if (prevPhase === 'YELLOW' && h.state.phase_state === 'ALL_RED') {
            expect(yellowConfirmedAt).not.toBeNull();
            expect(h.clock.now().getTime() - yellowConfirmedAt!).toBeGreaterThanOrEqual(YELLOW_MS);
          }
          if (prevPhase === 'ALL_RED' && h.state.phase_state === 'GREEN') {
            expect(allRedConfirmedAt).not.toBeNull();
            expect(h.clock.now().getTime() - allRedConfirmedAt!).toBeGreaterThanOrEqual(ALL_RED_MS);
          }
          expect(prevPhase === 'GREEN' && h.state.phase_state === 'ALL_RED').toBe(false);
          expect(prevPhase === 'YELLOW' && h.state.phase_state === 'GREEN').toBe(false);
        }
      }),
      { numRuns: 200 }
    );
  });
});
