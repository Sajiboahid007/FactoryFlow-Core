import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiHttpError } from '../../core/interceptors/error.interceptor';
import { Direction } from '../../core/models/api.models';
import { ApiService } from '../../core/services/api.service';
import { ConnectionService } from '../../core/services/connection.service';
import { LiveJunctionService } from '../../core/services/live-junction.service';
import { NotificationService } from '../../core/services/notification.service';
import { SpinnerComponent } from '../../shared/spinner.component';
import { BusyKeys } from '../../shared/busy-keys';

@Component({
  selector: 'app-manual-override-panel',
  standalone: true,
  imports: [FormsModule, SpinnerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="panel">
      <h3>Manual Override Arbitration</h3>

      <div class="grid-3">
        <label class="field">
          <span>Direction</span>
          <select [(ngModel)]="direction">
            @for (dir of live.snapshot()?.config?.directions ?? ['NORTH','SOUTH','EAST','WEST']; track dir) {
              <option [value]="dir">{{ dir }}</option>
            }
          </select>
        </label>

        <label class="field">
          <span>Duration (s)</span>
          <input type="number" [(ngModel)]="durationS" min="10" max="900" />
        </label>

        <label class="field">
          <span>Operator ID</span>
          <input type="text" [(ngModel)]="operatorId" />
        </label>
      </div>

      <div class="btn-row">
        <button
          type="button"
          class="btn btn-purple"
          [disabled]="!live.canManualOverride() || busy.has('manual')"
          [title]="manualDisabledReason()"
          (click)="requestManualGreen()"
        >
          @if (busy.has('manual')) { <app-spinner /> } Manual Green Request
        </button>

        <button
          type="button"
          class="btn"
          [class.btn-amber]="live.mode() === 'DEGRADED'"
          [class.btn-secondary]="live.mode() !== 'DEGRADED'"
          [disabled]="!connection.online() || busy.has('auto') || live.mode() === 'EMERGENCY'"
          [title]="live.mode() === 'EMERGENCY' ? 'Disabled during EMERGENCY preemption' : ''"
          (click)="returnToAutomatic()"
        >
          @if (busy.has('auto')) { <app-spinner /> }
          {{ live.mode() === 'DEGRADED' ? 'Reset from DEGRADED' : 'Return to Automatic' }}
        </button>
      </div>

      @if (!live.canManualOverride() && live.snapshot()) {
        <div class="hint">{{ manualDisabledReason() }}</div>
      }
    </section>
  `,
  styles: `
    .panel { display: flex; flex-direction: column; gap: 0.55rem; border-top: 1px solid #1f2937; padding-top: 0.7rem; }
    h3 { margin: 0; font-size: 0.9rem; color: #f8fafc; }
    .grid-3 { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 0.45rem; }
    .field { display: flex; flex-direction: column; gap: 0.2rem; font-size: 0.74rem; color: #94a3b8; }
    select, input {
      background: #0f172a;
      border: 1px solid #334155;
      border-radius: 6px;
      padding: 0.36rem 0.45rem;
      color: #f8fafc;
      font-size: 0.8rem;
      width: 100%;
      box-sizing: border-box;
    }
    .btn-row { display: grid; grid-template-columns: 1fr 1fr; gap: 0.45rem; }
    .btn {
      padding: 0.42rem 0.55rem;
      border-radius: 6px;
      border: 1px solid transparent;
      font-size: 0.78rem;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.35rem;
    }
    .btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .btn-purple { background: #7e22ce; color: #fff; }
    .btn-amber { background: #d97706; color: #fff; }
    .btn-secondary { background: #1e293b; color: #e2e8f0; border-color: #475569; }
    .hint { font-size: 0.74rem; color: #fbbf24; }
  `,
})
export class ManualOverridePanelComponent {
  private readonly api = inject(ApiService);
  protected readonly live = inject(LiveJunctionService);
  protected readonly connection = inject(ConnectionService);
  private readonly notifications = inject(NotificationService);

  direction: Direction = 'EAST';
  durationS = 120;
  operatorId = 'op-console';
  readonly busy = new BusyKeys();

  readonly manualDisabledReason = computed(() => {
    const s = this.live.snapshot();
    if (!this.connection.online()) return 'Backend is offline';
    if (!s) return 'Loading junction…';
    if (s.mode === 'EMERGENCY') return 'Disabled during EMERGENCY preemption';
    if (s.mode === 'DEGRADED') return 'Disabled in DEGRADED mode (reset required)';
    if (this.live.isTransitioning()) return 'Transition in progress…';
    return '';
  });

  requestManualGreen(): void {
    const jId = this.live.snapshot()?.id;
    if (!jId) return;
    this.busy.start('manual');
    this.api
      .sendManualGreenRequest(jId, {
        direction: this.direction,
        operator_id: this.operatorId.trim() || 'op-console',
        duration_s: this.durationS,
        reason: 'Operator console override',
      })
      .subscribe({
        next: (res) => {
          this.busy.end('manual');
          this.live.applySnapshot(res.junction);
          this.notifications.show('success', 'Manual Override', res.result);
        },
        error: (err: unknown) => {
          this.busy.end('manual');
          if (err instanceof ApiHttpError) {
            this.notifications.show('error', err.apiError.code, err.apiError.message);
          }
        },
      });
  }

  returnToAutomatic(): void {
    const jId = this.live.snapshot()?.id;
    if (!jId) return;
    this.busy.start('auto');
    this.api
      .sendReturnToAutomatic(jId, this.operatorId.trim() || 'op-console')
      .subscribe({
        next: (res) => {
          this.busy.end('auto');
          this.live.applySnapshot(res.junction);
          this.notifications.show('success', 'Mode Updated', res.result);
        },
        error: (err: unknown) => {
          this.busy.end('auto');
          if (err instanceof ApiHttpError) {
            this.notifications.show('error', err.apiError.code, err.apiError.message);
          }
        },
      });
  }
}
