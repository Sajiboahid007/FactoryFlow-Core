import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { ConnectionService } from '../core/services/connection.service';
import { LiveJunctionService } from '../core/services/live-junction.service';

/** Plain-language explanation for each DEGRADED reason code. */
const REASON_TEXT: Record<string, string> = {
  COMMAND_TIMEOUT: 'The light controller (PLC) did not answer in time.',
  NACK: 'The light controller (PLC) reported it could not change the lights.',
  CONTROLLER_OFFLINE: 'The light controller (PLC) is offline.',
  STATE_DIVERGENCE: 'The lights the PLC reported do not match what the system asked for.',
  INVARIANT_GUARD: 'A safety check blocked an unsafe light change.',
};

@Component({
  selector: 'app-error-banner',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (!connectionService.online()) {
      <div class="banner banner-danger" role="alert">
        @if (connectionService.dbStatus() === 'down') {
          <strong>Database not responding — trying again…</strong>
          <span>
            The server is up but its database is not responding. Buttons are turned off until it is
            back. The lights keep their last confirmed state.
          </span>
        } @else {
          <strong>Can't reach the server — trying again…</strong>
          <span>The backend server is not responding. Buttons are turned off until it is back.</span>
        }
      </div>
    }
    @if (live.connection() === 'polling' && connectionService.online()) {
      <div class="banner banner-warn" role="status">
        <strong>Live updates paused</strong>
        <span>The screen now refreshes every 2 seconds and will switch back to live updates by itself.</span>
      </div>
    }
    @if (live.snapshot(); as s) {
      @if (s.mode === 'DEGRADED') {
        <div class="banner banner-degraded" role="alert">
          <strong>Safety stop — all lights red</strong>
          <span class="why">{{ reasonText(s.degraded_reason) }}</span>
          <span class="next"><b>Next step:</b> {{ nextStep() }}</span>
          <small class="code">Reason code: {{ s.degraded_reason ?? 'UNKNOWN' }}</small>
        </div>
        @if ((s.emergency?.queue?.length ?? 0) > 0) {
          <div class="banner banner-danger" role="alert">
            <strong>🚑 Emergency vehicle is waiting</strong>
            <span>
              It can't get a green light during the safety stop. Guide it through by hand. After you
              reset, it gets priority automatically.
            </span>
          </div>
        }
      }
    }
  `,
  styles: `
    .banner {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.65rem;
      padding: 0.65rem 1rem;
      border-radius: 8px;
      font-size: 0.875rem;
      margin-bottom: 0.75rem;
    }
    .banner-danger { background: rgba(220, 38, 38, 0.2); border: 1px solid #ef4444; color: #fecaca; }
    .banner-warn { background: rgba(245, 158, 11, 0.18); border: 1px solid #f59e0b; color: #fde68a; }
    .banner-degraded { background: rgba(234, 88, 12, 0.22); border: 1px solid #fb923c; color: #fed7aa; }
    .banner .next b { color: #fff; }
    .banner .code { opacity: 0.7; font-family: ui-monospace, monospace; font-size: 0.72rem; }
  `,
})
export class ErrorBannerComponent {
  protected readonly connectionService = inject(ConnectionService);
  protected readonly live = inject(LiveJunctionService);

  reasonText(reason: string | null | undefined): string {
    return (reason && REASON_TEXT[reason]) || 'The system could not confirm the lights are safe.';
  }

  /**
   * What the operator should do now, following the reset rule (spec §10.4):
   * PLC online, ALL_RED confirmed, nothing pending, then "Reset from DEGRADED".
   */
  readonly nextStep = computed(() => {
    const s = this.live.snapshot();
    if (!s) return '';
    const c = s.controller;
    if (c.status !== 'ONLINE') {
      return c.ack_mode === 'MANUAL'
        ? 'In the PLC panel, click AUTO (or click ACK) to bring the controller back online.'
        : 'In the PLC panel, click ACK to bring the controller back online.';
    }
    if (c.pending_command) {
      return c.ack_mode === 'MANUAL'
        ? 'The PLC is waiting for you — click ACK in the PLC panel.'
        : 'Wait a few seconds while the lights finish turning red.';
    }
    if (s.phase_state !== 'ALL_RED') {
      return 'Wait a few seconds while the lights finish turning red.';
    }
    if (c.ack_mode === 'MANUAL') {
      // In MANUAL ack mode every light change needs a manual ACK; resetting
      // without it just leads to another timeout.
      return 'Everything is safe now. Click AUTO in the PLC panel first (so the lights keep working on their own), then click "Reset from DEGRADED".';
    }
    return 'Everything is safe now — click "Reset from DEGRADED".';
  });
}
