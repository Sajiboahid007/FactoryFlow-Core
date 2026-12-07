import { ChangeDetectionStrategy, Component, OnDestroy, OnInit, computed, input, signal } from '@angular/core';
import { JunctionSnapshot } from '../../core/models/api.models';
import { SkeletonComponent } from '../../shared/skeleton.component';

@Component({
  selector: 'app-mode-badge',
  standalone: true,
  imports: [SkeletonComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (snapshot(); as s) {
      <div class="mode-pill" [class]="'mode-' + s.mode.toLowerCase()">
        <span class="mode-label">
          @switch (s.mode) {
            @case ('DEGRADED') { DEGRADED — FAIL_SAFE (ALL RED) }
            @default { {{ s.mode }} }
          }
        </span>
        @if (s.mode === 'MANUAL' && s.manual) {
          <span class="mode-meta">op: {{ s.manual.operator_id }} · {{ manualRemainingLabel() }}</span>
        }
        @if (s.mode === 'EMERGENCY' && s.emergency) {
          <span class="mode-meta">{{ emergencyIds() }}</span>
        }
        @if (s.mode === 'DEGRADED' && s.degraded_reason) {
          <span class="mode-meta">{{ s.degraded_reason }}</span>
        }
      </div>
    } @else {
      <app-skeleton width="9rem" height="1.9rem" radius="999px" />
    }
  `,
  styles: `
    .mode-pill {
      display: inline-flex;
      align-items: center;
      gap: 0.5rem;
      padding: 0.35rem 0.75rem;
      border-radius: 999px;
      font-size: 0.8rem;
      font-weight: 600;
      letter-spacing: 0.02em;
    }
    .mode-automatic { background: rgba(59, 130, 246, 0.2); border: 1px solid #3b82f6; color: #93c5fd; }
    .mode-manual { background: rgba(168, 85, 247, 0.22); border: 1px solid #a855f7; color: #d8b4fe; }
    .mode-emergency {
      background: rgba(239, 68, 68, 0.28);
      border: 1px solid #ef4444;
      color: #fecaca;
      animation: pulse-emg 1.1s ease-in-out infinite;
    }
    .mode-degraded { background: rgba(245, 158, 11, 0.25); border: 1px solid #f59e0b; color: #fde68a; }
    .mode-meta { font-weight: 400; opacity: 0.9; font-size: 0.75rem; }
    @keyframes pulse-emg {
      0%, 100% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.55); }
      50% { box-shadow: 0 0 0 6px rgba(239, 68, 68, 0); }
    }
  `,
})
export class ModeBadgeComponent implements OnInit, OnDestroy {
  readonly snapshot = input<JunctionSnapshot | null>(null);
  readonly serverOffsetMs = input(0);

  private readonly nowMs = signal(Date.now());
  private ticker: ReturnType<typeof setInterval> | null = null;

  readonly emergencyIds = computed(() => {
    const q = this.snapshot()?.emergency?.queue ?? [];
    return q.map((e) => `${e.vehicle_id} (${e.direction})`).join(', ');
  });

  readonly manualRemainingLabel = computed(() => {
    const m = this.snapshot()?.manual;
    if (!m) return '';
    const remS = Math.max(
      0,
      Math.ceil((Date.parse(m.expires_at) - (this.nowMs() + this.serverOffsetMs())) / 1000)
    );
    return `${remS}s left`;
  });

  ngOnInit(): void {
    this.ticker = setInterval(() => this.nowMs.set(Date.now()), 1000);
  }

  ngOnDestroy(): void {
    if (this.ticker) clearInterval(this.ticker);
  }
}
