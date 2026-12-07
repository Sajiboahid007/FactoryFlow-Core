import { ChangeDetectionStrategy, Component, computed, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Direction, Mode } from '../../core/models/api.models';
import { HistoryFilterParams } from '../../core/services/api.service';

/** Audit event types (PROJECT_SPEC §12.1), grouped for the multi-select. */
export const AUDIT_EVENT_GROUPS: ReadonlyArray<{ label: string; types: readonly string[] }> = [
  {
    label: 'Signals & scheduling',
    types: ['PHASE_TRANSITION', 'SIGNAL_COMMAND_SENT', 'MODE_CHANGED', 'STARVATION_PROTECTION_TRIGGERED'],
  },
  {
    label: 'Telemetry',
    types: [
      'TELEMETRY_ACCEPTED',
      'TELEMETRY_DUPLICATE',
      'TELEMETRY_CONFLICT',
      'TELEMETRY_STALE_IGNORED',
      'QUEUE_UPDATED',
    ],
  },
  {
    label: 'Emergency',
    types: [
      'EMERGENCY_PREEMPTION_STARTED',
      'EMERGENCY_CLEARED',
      'EMERGENCY_TIMEOUT',
      'EMERGENCY_BLOCKED_DEGRADED',
    ],
  },
  {
    label: 'Manual override',
    types: [
      'MANUAL_OVERRIDE_ACCEPTED',
      'MANUAL_OVERRIDE_REFRESHED',
      'MANUAL_OVERRIDE_SUPERSEDED',
      'MANUAL_OVERRIDE_REJECTED',
      'MANUAL_OVERRIDE_EXPIRED',
      'MANUAL_OVERRIDE_PREEMPTED',
      'RETURN_TO_AUTOMATIC',
    ],
  },
  {
    label: 'Controller',
    types: [
      'CONTROLLER_ACK',
      'CONTROLLER_NACK',
      'CONTROLLER_OFFLINE',
      'CONTROLLER_TIMEOUT',
      'CONTROLLER_LATE_ACK',
      'CONTROLLER_HEARTBEAT',
      'CONTROLLER_SIM_CONFIG_CHANGED',
    ],
  },
  {
    label: 'Safety & degraded',
    types: [
      'DEGRADED_ENTERED',
      'DEGRADED_CLEARED',
      'DEGRADED_RESET_REJECTED',
      'SAFETY_INVARIANT_VIOLATION_PREVENTED',
    ],
  },
  {
    label: 'System',
    types: [
      'SYSTEM_STARTED',
      'RECOVERY_STARTED',
      'RECOVERY_COMPLETED',
      'JUNCTION_CREATED',
      'JUNCTION_CONFIG_UPDATED',
      'DATABASE_RECOVERED',
    ],
  },
];

/** Converts a `datetime-local` value (local time, no zone) to an ISO string with zone. */
export function localInputToIso(value: string): string | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

@Component({
  selector: 'app-audit-filters',
  standalone: true,
  imports: [FormsModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="filters">
      <details class="f-item multi" #typesMenu>
        <summary>
          <span class="lbl">Event types</span>
          <span class="value">{{ typesSummary() }}</span>
        </summary>
        <div class="menu" role="group" aria-label="Event types">
          <div class="menu-actions">
            <button type="button" (click)="clearTypes()">All types</button>
            <button type="button" (click)="typesMenu.open = false">Done</button>
          </div>
          @for (group of groups; track group.label) {
            <fieldset>
              <legend>
                <label>
                  <input
                    type="checkbox"
                    [checked]="groupState(group.types) === 'all'"
                    [indeterminate]="groupState(group.types) === 'some'"
                    (change)="toggleGroup(group.types)"
                  />
                  {{ group.label }}
                </label>
              </legend>
              @for (t of group.types; track t) {
                <label class="opt">
                  <input type="checkbox" [checked]="selectedTypes().has(t)" (change)="toggleType(t)" />
                  {{ t }}
                </label>
              }
            </fieldset>
          }
        </div>
      </details>

      <label class="f-item">
        <span class="lbl">Direction</span>
        <select [ngModel]="direction()" (ngModelChange)="direction.set($event); emitFilters()">
          <option value="">All directions</option>
          <option value="NORTH">NORTH</option>
          <option value="SOUTH">SOUTH</option>
          <option value="EAST">EAST</option>
          <option value="WEST">WEST</option>
        </select>
      </label>

      <label class="f-item">
        <span class="lbl">Mode</span>
        <select [ngModel]="mode()" (ngModelChange)="mode.set($event); emitFilters()">
          <option value="">All modes</option>
          <option value="AUTOMATIC">AUTOMATIC</option>
          <option value="MANUAL">MANUAL</option>
          <option value="EMERGENCY">EMERGENCY</option>
          <option value="DEGRADED">DEGRADED</option>
        </select>
      </label>

      <label class="f-item">
        <span class="lbl">From</span>
        <input
          type="datetime-local"
          step="1"
          [max]="to() || null"
          [ngModel]="from()"
          (ngModelChange)="from.set($event); emitFilters()"
        />
      </label>

      <label class="f-item">
        <span class="lbl">To</span>
        <input
          type="datetime-local"
          step="1"
          [min]="from() || null"
          [ngModel]="to()"
          (ngModelChange)="to.set($event); emitFilters()"
        />
      </label>

      <button type="button" class="btn-clear" (click)="reset()" [disabled]="!hasFilters()">
        Clear filters
      </button>
    </div>
    @if (rangeInvalid()) {
      <p class="range-error" role="alert">"From" must be before "To".</p>
    }
  `,
  styles: `
    .filters { display: flex; flex-wrap: wrap; gap: 0.55rem; align-items: flex-end; }
    .f-item { display: flex; flex-direction: column; gap: 0.2rem; font-size: 0.74rem; color: #94a3b8; }
    .f-item input, .f-item select {
      background: #0f172a;
      border: 1px solid #334155;
      border-radius: 6px;
      padding: 0.35rem 0.5rem;
      color: #f8fafc;
      font-size: 0.8rem;
      color-scheme: dark;
    }
    .multi { position: relative; }
    .multi summary {
      list-style: none;
      cursor: pointer;
      display: flex;
      flex-direction: column;
      gap: 0.2rem;
    }
    .multi summary::-webkit-details-marker { display: none; }
    .multi .value {
      min-width: 200px;
      background: #0f172a;
      border: 1px solid #334155;
      border-radius: 6px;
      padding: 0.35rem 0.5rem;
      color: #f8fafc;
      font-size: 0.8rem;
    }
    .multi .value::after { content: ' ▾'; color: #64748b; }
    .menu {
      position: absolute;
      z-index: 20;
      top: calc(100% + 4px);
      left: 0;
      width: min(340px, 90vw);
      max-height: 340px;
      overflow-y: auto;
      background: #0f172a;
      border: 1px solid #334155;
      border-radius: 8px;
      padding: 0.5rem;
      box-shadow: 0 10px 24px rgba(0, 0, 0, 0.45);
    }
    .menu-actions { display: flex; justify-content: space-between; margin-bottom: 0.35rem; }
    .menu-actions button {
      background: none;
      border: none;
      color: #60a5fa;
      cursor: pointer;
      font-size: 0.75rem;
      padding: 0.1rem 0.2rem;
    }
    fieldset { border: none; margin: 0 0 0.4rem; padding: 0; }
    legend { font-weight: 600; color: #e2e8f0; font-size: 0.76rem; padding: 0; }
    label.opt {
      display: flex;
      gap: 0.4rem;
      align-items: center;
      padding: 0.12rem 0 0.12rem 1.1rem;
      color: #cbd5e1;
      font-family: ui-monospace, monospace;
      font-size: 0.72rem;
      cursor: pointer;
    }
    .btn-clear {
      background: #1e293b;
      color: #e2e8f0;
      border: 1px solid #475569;
      border-radius: 6px;
      padding: 0.36rem 0.65rem;
      font-size: 0.78rem;
      cursor: pointer;
    }
    .btn-clear:disabled { opacity: 0.5; cursor: not-allowed; }
    .range-error { color: #f87171; font-size: 0.75rem; margin: 0.35rem 0 0; }
  `,
})
export class AuditFiltersComponent {
  readonly filtersChanged = output<HistoryFilterParams>();

  readonly groups = AUDIT_EVENT_GROUPS;
  readonly selectedTypes = signal<ReadonlySet<string>>(new Set());
  readonly direction = signal<Direction | ''>('');
  readonly mode = signal<Mode | ''>('');
  /** `datetime-local` values (local time). */
  readonly from = signal('');
  readonly to = signal('');

  readonly typesSummary = computed(() => {
    const sel = this.selectedTypes();
    if (sel.size === 0) return 'All types';
    if (sel.size === 1) return [...sel][0]!;
    return `${sel.size} types selected`;
  });

  readonly rangeInvalid = computed(() => {
    const f = localInputToIso(this.from());
    const t = localInputToIso(this.to());
    return !!f && !!t && f > t;
  });

  readonly hasFilters = computed(
    () =>
      this.selectedTypes().size > 0 || !!this.direction() || !!this.mode() || !!this.from() || !!this.to()
  );

  groupState(types: readonly string[]): 'none' | 'some' | 'all' {
    const sel = this.selectedTypes();
    const n = types.filter((t) => sel.has(t)).length;
    return n === 0 ? 'none' : n === types.length ? 'all' : 'some';
  }

  toggleType(type: string): void {
    const next = new Set(this.selectedTypes());
    if (next.has(type)) next.delete(type);
    else next.add(type);
    this.selectedTypes.set(next);
    this.emitFilters();
  }

  toggleGroup(types: readonly string[]): void {
    const next = new Set(this.selectedTypes());
    if (this.groupState(types) === 'all') types.forEach((t) => next.delete(t));
    else types.forEach((t) => next.add(t));
    this.selectedTypes.set(next);
    this.emitFilters();
  }

  clearTypes(): void {
    this.selectedTypes.set(new Set());
    this.emitFilters();
  }

  emitFilters(): void {
    // Don't send an impossible range; keep the last valid query until fixed.
    if (this.rangeInvalid()) return;
    const types = [...this.selectedTypes()];
    this.filtersChanged.emit({
      event_type: types.length > 0 ? types : undefined,
      direction: this.direction() || undefined,
      mode: this.mode() || undefined,
      from: localInputToIso(this.from()),
      to: localInputToIso(this.to()),
    });
  }

  reset(): void {
    this.selectedTypes.set(new Set());
    this.direction.set('');
    this.mode.set('');
    this.from.set('');
    this.to.set('');
    this.emitFilters();
  }
}
