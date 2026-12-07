import { TestBed } from '@angular/core/testing';
import { HistoryFilterParams } from '../../core/services/api.service';
import { BusyKeys } from '../../shared/busy-keys';
import { AUDIT_EVENT_GROUPS, AuditFiltersComponent, localInputToIso } from './audit-filters.component';

describe('AuditFiltersComponent (UI-3)', () => {
  function setup() {
    const fixture = TestBed.createComponent(AuditFiltersComponent);
    const cmp = fixture.componentInstance;
    const emitted: HistoryFilterParams[] = [];
    cmp.filtersChanged.subscribe((f) => emitted.push(f));
    return { cmp, emitted };
  }

  it('emits a multi-select of event types', () => {
    const { cmp, emitted } = setup();
    cmp.toggleType('PHASE_TRANSITION');
    cmp.toggleType('DEGRADED_ENTERED');
    expect(emitted.at(-1)?.event_type).toEqual(['PHASE_TRANSITION', 'DEGRADED_ENTERED']);
    expect(cmp.typesSummary()).toBe('2 types selected');

    cmp.toggleType('PHASE_TRANSITION');
    expect(emitted.at(-1)?.event_type).toEqual(['DEGRADED_ENTERED']);
  });

  it('toggles a whole group and reports partial selection', () => {
    const { cmp } = setup();
    const group = AUDIT_EVENT_GROUPS.find((g) => g.label === 'Emergency')!;
    cmp.toggleType(group.types[0]!);
    expect(cmp.groupState(group.types)).toBe('some');
    cmp.toggleGroup(group.types);
    expect(cmp.groupState(group.types)).toBe('all');
    cmp.toggleGroup(group.types);
    expect(cmp.groupState(group.types)).toBe('none');
  });

  it('sends from/to as ISO timestamps', () => {
    const { cmp, emitted } = setup();
    cmp.from.set('2026-12-07T08:00:00');
    cmp.to.set('2026-12-07T09:30:00');
    cmp.emitFilters();
    const last = emitted.at(-1)!;
    expect(last.from).toBe(localInputToIso('2026-12-07T08:00:00'));
    expect(last.to).toBe(localInputToIso('2026-12-07T09:30:00'));
    expect(last.from).toMatch(/Z$/);
  });

  it('does not send an impossible range', () => {
    const { cmp, emitted } = setup();
    cmp.from.set('2026-12-07T10:00:00');
    cmp.to.set('2026-12-07T09:00:00');
    cmp.emitFilters();
    expect(cmp.rangeInvalid()).toBe(true);
    expect(emitted.length).toBe(0);
  });

  it('reset clears every filter', () => {
    const { cmp, emitted } = setup();
    cmp.toggleType('PHASE_TRANSITION');
    cmp.mode.set('MANUAL');
    cmp.from.set('2026-12-07T08:00:00');
    cmp.reset();
    expect(cmp.hasFilters()).toBe(false);
    expect(emitted.at(-1)).toEqual({
      event_type: undefined,
      direction: undefined,
      mode: undefined,
      from: undefined,
      to: undefined,
    });
  });
});

describe('BusyKeys (UI-4d)', () => {
  it('tracks each button independently', () => {
    const busy = new BusyKeys();
    busy.start('ACK-0');
    expect(busy.has('ACK-0')).toBe(true);
    expect(busy.has('NACK-0')).toBe(false);
    busy.start('NACK-0');
    busy.end('ACK-0');
    expect(busy.has('ACK-0')).toBe(false);
    expect(busy.has('NACK-0')).toBe(true);
  });
});
