import { describe, expect, it } from 'vitest';
import {
  assertNoConflictingGreens,
  hasConflictingGreens,
  isLegalTransition,
} from '../../src/domain/invariants.js';
import { ALL_RED_MS, PhaseState, YELLOW_MS } from '../../src/domain/types.js';
import { TEST_CONFIG } from './helpers.js';

describe('Domain Invariants (INV-1 & INV-2)', () => {
  it('rejects conflicting greens across phases (NS and EW both GREEN)', () => {
    const badSignals = {
      NORTH: 'GREEN' as const,
      SOUTH: 'RED' as const,
      EAST: 'GREEN' as const,
      WEST: 'RED' as const,
    };
    expect(hasConflictingGreens(badSignals, TEST_CONFIG)).toBe(true);
    expect(() => assertNoConflictingGreens(badSignals, TEST_CONFIG)).toThrow();
  });

  it('allows NORTH and SOUTH GREEN together when EAST and WEST are RED', () => {
    const okSignals = {
      NORTH: 'GREEN' as const,
      SOUTH: 'GREEN' as const,
      EAST: 'RED' as const,
      WEST: 'RED' as const,
    };
    expect(hasConflictingGreens(okSignals, TEST_CONFIG)).toBe(false);
    expect(() => assertNoConflictingGreens(okSignals, TEST_CONFIG)).not.toThrow();
  });

  it('rejects GREEN in one phase while another phase is YELLOW', () => {
    const badSignals = {
      NORTH: 'GREEN' as const,
      SOUTH: 'GREEN' as const,
      EAST: 'YELLOW' as const,
      WEST: 'RED' as const,
    };
    expect(hasConflictingGreens(badSignals, TEST_CONFIG)).toBe(true);
  });

  it('enforces full transition matrix under INV-2', () => {
    const t0 = new Date('2026-12-07T08:00:00.000Z');
    const tYellowDone = new Date(t0.getTime() + YELLOW_MS);
    const tAllRedDone = new Date(t0.getTime() + ALL_RED_MS);

    const states: PhaseState[] = ['GREEN', 'YELLOW', 'ALL_RED'];
    for (const from of states) {
      for (const to of states) {
        const prev = {
          phase_state: from,
          current_phase: from === 'ALL_RED' ? null : 'NS',
          phase_confirmed_at: t0.toISOString(),
          pending_command_id: null,
          mode: 'AUTOMATIC' as const,
        };
        const nextSame = {
          phase_state: to,
          current_phase: to === 'ALL_RED' ? null : 'NS',
          mode: 'AUTOMATIC' as const,
        };
        const nextOther = {
          phase_state: to,
          current_phase: to === 'ALL_RED' ? null : 'EW',
          mode: 'AUTOMATIC' as const,
        };

        if (from === 'GREEN' && to === 'GREEN') {
          expect(isLegalTransition(prev, nextSame, tYellowDone).legal).toBe(true);
          expect(isLegalTransition(prev, nextOther, tYellowDone).legal).toBe(false);
        } else if (from === 'GREEN' && to === 'YELLOW') {
          expect(isLegalTransition(prev, nextSame, t0).legal).toBe(true);
          expect(isLegalTransition(prev, nextOther, t0).legal).toBe(false);
        } else if (from === 'GREEN' && to === 'ALL_RED') {
          expect(isLegalTransition(prev, nextSame, tYellowDone).legal).toBe(false);
        } else if (from === 'YELLOW' && to === 'GREEN') {
          expect(isLegalTransition(prev, nextSame, tYellowDone).legal).toBe(false);
          expect(isLegalTransition(prev, nextOther, tYellowDone).legal).toBe(false);
        } else if (from === 'YELLOW' && to === 'ALL_RED') {
          expect(isLegalTransition(prev, nextSame, t0).legal).toBe(false); // < 5s
          expect(isLegalTransition(prev, nextSame, tYellowDone).legal).toBe(true); // >= 5s
        } else if (from === 'ALL_RED' && to === 'GREEN') {
          expect(isLegalTransition(prev, nextOther, t0).legal).toBe(false); // < 2s
          expect(isLegalTransition(prev, nextOther, tAllRedDone).legal).toBe(true); // >= 2s
        } else if (from === 'ALL_RED' && to === 'YELLOW') {
          expect(isLegalTransition(prev, nextSame, tAllRedDone).legal).toBe(false);
        }
      }
    }
  });

  it('forbids ALL_RED -> GREEN when in DEGRADED mode or pending command exists', () => {
    const t0 = new Date('2026-12-07T08:00:00.000Z');
    const tDone = new Date(t0.getTime() + ALL_RED_MS);

    expect(
      isLegalTransition(
        {
          phase_state: 'ALL_RED',
          current_phase: null,
          phase_confirmed_at: t0.toISOString(),
          pending_command_id: null,
          mode: 'DEGRADED',
        },
        { phase_state: 'GREEN', current_phase: 'NS', mode: 'DEGRADED' },
        tDone
      ).legal
    ).toBe(false);

    expect(
      isLegalTransition(
        {
          phase_state: 'ALL_RED',
          current_phase: null,
          phase_confirmed_at: t0.toISOString(),
          pending_command_id: 'cmd-1',
          mode: 'AUTOMATIC',
        },
        { phase_state: 'GREEN', current_phase: 'NS', mode: 'AUTOMATIC' },
        tDone
      ).legal
    ).toBe(false);
  });
});
