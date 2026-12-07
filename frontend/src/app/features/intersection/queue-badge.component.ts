import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { Direction, QueueDirectionSummary } from '../../core/models/api.models';

@Component({
  selector: 'app-queue-badge',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="q-badge" [title]="tooltipText()">
      <span class="q-count">{{ count() }}</span>
      <span class="q-label">queued</span>
      @if (pending() > 0) {
        <span class="q-pending">(+{{ pending() }} pending)</span>
      }
      @if ((summary()?.max_wait_s ?? 0) > 0) {
        <span class="q-wait">{{ summary()?.max_wait_s }}s</span>
      }
    </div>
  `,
  styles: `
    .q-badge {
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
      padding: 0.2rem 0.45rem;
      border-radius: 6px;
      background: #1e293b;
      border: 1px solid #334155;
      font-size: 0.72rem;
      color: #e2e8f0;
      cursor: help;
    }
    .q-count { font-weight: 700; color: #38bdf8; }
    .q-pending { color: #fbbf24; font-size: 0.68rem; }
    .q-wait { color: #94a3b8; font-family: monospace; }
  `,
})
export class QueueBadgeComponent {
  readonly direction = input.required<Direction>();
  readonly count = input(0);
  readonly pending = input(0);
  readonly summary = input<QueueDirectionSummary | undefined>(undefined);

  readonly tooltipText = computed(() => {
    const s = this.summary();
    if (!s) return `${this.direction()}: 0 vehicles`;
    return `${this.direction()}: Truck=${s.by_type.TRUCK}, Forklift=${s.by_type.FORKLIFT}, Employee=${s.by_type.EMPLOYEE_VEHICLE}, Emergency=${s.by_type.EMERGENCY}`;
  });
}
