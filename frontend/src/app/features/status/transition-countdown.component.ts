import { ChangeDetectionStrategy, Component, OnDestroy, OnInit, computed, input, signal } from '@angular/core';
import { JunctionSnapshot } from '../../core/models/api.models';

@Component({
  selector: 'app-transition-countdown',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (snapshot(); as s) {
      <div class="countdown-bar">
        <span>
          State: <strong>{{ s.phase_state }}</strong>
          @if (s.current_phase) { ({{ s.current_phase }}) }
          @if (s.target_phase) { → {{ s.target_phase }} }
        </span>
        @if (countdownText(); as cd) {
          <span class="cd-pill">{{ cd }}</span>
        }
      </div>
    }
  `,
  styles: `
    .countdown-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 0.5rem 0.75rem;
      background: #0f172a;
      border: 1px solid #334155;
      border-radius: 6px;
      font-size: 0.82rem;
      color: #e2e8f0;
    }
    .cd-pill {
      padding: 0.15rem 0.5rem;
      border-radius: 4px;
      background: rgba(56, 189, 248, 0.15);
      color: #7dd3fc;
      font-family: monospace;
    }
  `,
})
export class TransitionCountdownComponent implements OnInit, OnDestroy {
  readonly snapshot = input<JunctionSnapshot | null>(null);
  readonly serverOffsetMs = input(0);

  private readonly nowMs = signal(Date.now());
  private ticker: ReturnType<typeof setInterval> | null = null;

  readonly countdownText = computed(() => {
    const s = this.snapshot();
    if (!s) return null;
    const serverNow = this.nowMs() + this.serverOffsetMs();

    if (s.controller.pending_command) {
      return 'Awaiting PLC ACK…';
    }
    if (s.timers.next_transition_at) {
      const remMs = Math.max(0, Date.parse(s.timers.next_transition_at) - serverNow);
      return `${s.phase_state} clearance: ${(remMs / 1000).toFixed(1)}s`;
    }
    if (s.phase_state === 'GREEN' && s.timers.min_green_until) {
      const remMs = Date.parse(s.timers.min_green_until) - serverNow;
      if (remMs > 0) {
        return `Min green lock: ${(remMs / 1000).toFixed(1)}s`;
      }
      return 'Min green satisfied';
    }
    return null;
  });

  ngOnInit(): void {
    this.ticker = setInterval(() => this.nowMs.set(Date.now()), 200);
  }

  ngOnDestroy(): void {
    if (this.ticker) clearInterval(this.ticker);
  }
}
