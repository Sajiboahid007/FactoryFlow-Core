import { describe, expect, it } from 'vitest';
import { buildQueueSummaries } from '../../src/domain/telemetry.js';
import { TestHarness } from './helpers.js';

describe('Telemetry Out-of-Order & Queue Floor Rules (TEL-1..6)', () => {
  it('handles CLEARED-before-ARRIVED tombstone so late ARRIVED is ignored and queue stays >= 0', () => {
    const h = new TestHarness();
    h.bootToGreen();

    // CLEARED seq 2 arrives before ARRIVED seq 1
    const c = h.clear('TRK-1', 'NORTH', 'TRUCK', 2);
    expect(c.result.accepted).toBe(true);
    expect(c.result.note).toBe('cleared_before_arrival');
    let summaries = buildQueueSummaries(h.queues, h.clock.now(), h.config);
    expect(summaries['NORTH']?.count).toBe(0);

    // Late ARRIVED seq 1 must be stale_ignored
    const a = h.arrive('TRK-1', 'NORTH', 'TRUCK', 1);
    expect(a.result.accepted).toBe(false);
    expect(a.result.code).toBe('STALE_IGNORED');
    summaries = buildQueueSummaries(h.queues, h.clock.now(), h.config);
    expect(summaries['NORTH']?.count).toBe(0);
  });

  it('handles ARRIVED -> ARRIVED(higher seq) without double counting, and returning vehicle after CLEARED', () => {
    const h = new TestHarness();
    h.bootToGreen();

    const a1 = h.arrive('FL-1', 'SOUTH', 'FORKLIFT', 1);
    expect(a1.result.accepted).toBe(true);
    const a2 = h.arrive('FL-1', 'SOUTH', 'FORKLIFT', 2);
    expect(a2.result.accepted).toBe(true);
    expect(a2.result.note).toBe('already_present');
    expect(buildQueueSummaries(h.queues, h.clock.now(), h.config)['SOUTH']?.count).toBe(1);

    // Clear at seq 3 -> count becomes 0
    h.clear('FL-1', 'SOUTH', 'FORKLIFT', 3);
    expect(buildQueueSummaries(h.queues, h.clock.now(), h.config)['SOUTH']?.count).toBe(0);

    // Stale clear seq 2 -> ignored
    const cStale = h.clear('FL-1', 'SOUTH', 'FORKLIFT', 2);
    expect(cStale.result.code).toBe('STALE_IGNORED');

    // Clear seq 4 on already cleared -> already_cleared, still 0
    const cDup = h.clear('FL-1', 'SOUTH', 'FORKLIFT', 4);
    expect(cDup.result.accepted).toBe(true);
    expect(cDup.result.note).toBe('already_cleared');
    expect(buildQueueSummaries(h.queues, h.clock.now(), h.config)['SOUTH']?.count).toBe(0);

    // Vehicle returns at seq 5 -> count becomes 1
    h.arrive('FL-1', 'SOUTH', 'FORKLIFT', 5);
    expect(buildQueueSummaries(h.queues, h.clock.now(), h.config)['SOUTH']?.count).toBe(1);
  });
});
