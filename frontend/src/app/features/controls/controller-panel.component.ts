import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import {
  EMPTY,
  catchError,
  debounceTime,
  distinctUntilChanged,
  map,
  of,
  switchMap,
  timer,
} from 'rxjs';
import { ApiHttpError } from '../../core/interceptors/error.interceptor';
import { ControllerCommand, ControllerResponse } from '../../core/models/api.models';
import { ApiService } from '../../core/services/api.service';
import { ConnectionService } from '../../core/services/connection.service';
import { LiveJunctionService } from '../../core/services/live-junction.service';
import { NotificationService } from '../../core/services/notification.service';
import { RelativeTimePipe } from '../../shared/pipes/relative-time.pipe';
import { SpinnerComponent } from '../../shared/spinner.component';
import { BusyKeys } from '../../shared/busy-keys';

/** How many recent controller commands the panel lists. */
const RECENT_COMMANDS_LIMIT = 5;
/** Upper bound between refreshes of the command list while nothing changes. */
const COMMANDS_REFRESH_MS = 5000;

@Component({
  selector: 'app-controller-panel',
  standalone: true,
  imports: [SpinnerComponent, RelativeTimePipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="card panel">
      <div class="header-row">
        <h3>PLC Controller Simulator</h3>
        @if (live.snapshot(); as s) {
          <div class="mode-toggle">
            <button
              type="button"
              class="pill-btn"
              [class.active]="s.controller.ack_mode === 'AUTO'"
              [disabled]="!connection.online() || busy.has('mode')"
              (click)="setAckMode('AUTO')"
            >AUTO</button>
            <button
              type="button"
              class="pill-btn"
              [class.active]="s.controller.ack_mode === 'MANUAL'"
              [disabled]="!connection.online() || busy.has('mode')"
              (click)="setAckMode('MANUAL')"
            >MANUAL</button>
          </div>
        }
      </div>

      <div class="btn-grid">
        <button
          type="button"
          class="btn btn-green"
          [disabled]="!connection.online() || busy.has('ACK-0')"
          (click)="sendAck('ACK', 0)"
        >
          @if (busy.has('ACK-0')) { <app-spinner /> } ACK
        </button>

        <button
          type="button"
          class="btn btn-amber"
          [disabled]="!connection.online() || busy.has('NACK-0')"
          (click)="sendAck('NACK', 0)"
        >@if (busy.has('NACK-0')) { <app-spinner /> } NACK</button>

        <button
          type="button"
          class="btn btn-red"
          [disabled]="!connection.online() || busy.has('OFFLINE-0')"
          (click)="sendAck('OFFLINE', 0)"
        >@if (busy.has('OFFLINE-0')) { <app-spinner /> } OFFLINE</button>

        <button
          type="button"
          class="btn btn-secondary"
          [disabled]="!connection.online() || busy.has('ACK-1000')"
          (click)="sendAck('ACK', 1000)"
        >@if (busy.has('ACK-1000')) { <app-spinner /> } Delayed ACK (1s)</button>

        <button
          type="button"
          class="btn btn-secondary span-2"
          [disabled]="!connection.online() || busy.has('ACK-5000')"
          (click)="sendAck('ACK', 5000)"
        >@if (busy.has('ACK-5000')) { <app-spinner /> } Delayed ACK (5s — Exceeds Timeout)</button>

        <button
          type="button"
          class="btn btn-secondary span-2"
          [disabled]="!connection.online() || busy.has('divergence')"
          (click)="simulateDivergence()"
        >@if (busy.has('divergence')) { <app-spinner /> } Simulate State Divergence (Wrong Signals)</button>
      </div>

      @if (live.snapshot()?.controller?.pending_command; as pending) {
        <div class="pending-box">
          <div class="pending-title">Pending Command</div>
          <div class="mono">{{ pending.command_id }}</div>
          <div class="pending-meta">Timeout: {{ pending.timeout_at }}</div>
        </div>
      } @else {
        <div class="no-pending">No command currently pending.</div>
      }

      <div class="cmd-list">
        <div class="cmd-list-title">Recent Commands</div>
        @if (visibleCommands(); as cmds) {
          @if (cmds.length === 0) {
            <div class="no-pending">No commands yet.</div>
          } @else {
            <table>
              <tbody>
                @for (cmd of cmds; track cmd.command_id) {
                  <tr>
                    <td class="mono" [title]="cmd.command_id">{{ cmd.command_id.slice(0, 8) }}</td>
                    <td>
                      <span class="cmd-status" [attr.data-status]="cmd.status">{{ cmd.status }}</span>
                    </td>
                    <td class="age">{{ cmd.issued_at | relativeTime }}</td>
                  </tr>
                }
              </tbody>
            </table>
          }
        } @else {
          <div class="no-pending">Loading…</div>
        }
      </div>
    </section>
  `,
  styles: `
    .card { background: #111827; border: 1px solid #1f2937; border-radius: 10px; padding: 1rem; }
    .panel { display: flex; flex-direction: column; gap: 0.7rem; }
    .header-row { display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; }
    h3 { margin: 0; font-size: 0.92rem; color: #f8fafc; }
    .mode-toggle { display: inline-flex; border: 1px solid #334155; border-radius: 6px; overflow: hidden; }
    .pill-btn {
      background: #0f172a;
      color: #94a3b8;
      border: none;
      padding: 0.25rem 0.55rem;
      font-size: 0.74rem;
      cursor: pointer;
    }
    .pill-btn.active { background: #2563eb; color: #fff; font-weight: 600; }
    .btn-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0.45rem; }
    .span-2 { grid-column: span 2; }
    .btn {
      padding: 0.44rem 0.55rem;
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
    .btn-green { background: #16a34a; color: #fff; }
    .btn-amber { background: #d97706; color: #fff; }
    .btn-red { background: #dc2626; color: #fff; }
    .btn-secondary { background: #1e293b; color: #e2e8f0; border-color: #475569; }
    .pending-box { background: #0f172a; border: 1px solid #f59e0b; border-radius: 6px; padding: 0.5rem; font-size: 0.75rem; }
    .pending-title { font-weight: 700; color: #fbbf24; }
    .mono { font-family: monospace; color: #e2e8f0; word-break: break-all; }
    .pending-meta, .no-pending { font-size: 0.73rem; color: #94a3b8; }
    .cmd-list { font-size: 0.74rem; }
    .cmd-list-title { font-weight: 700; color: #cbd5e1; margin-bottom: 0.25rem; }
    .cmd-list table { width: 100%; border-collapse: collapse; }
    .cmd-list td { padding: 0.15rem 0.25rem; border-top: 1px solid #1f2937; }
    .cmd-list .age { color: #94a3b8; text-align: right; }
    .cmd-status { font-weight: 600; color: #94a3b8; }
    .cmd-status[data-status='PENDING'] { color: #fbbf24; }
    .cmd-status[data-status='ACKED'] { color: #4ade80; }
    .cmd-status[data-status='NACKED'],
    .cmd-status[data-status='TIMED_OUT'],
    .cmd-status[data-status='FAILED_OFFLINE'] { color: #f87171; }
  `,
})
export class ControllerPanelComponent {
  private readonly api = inject(ApiService);
  protected readonly live = inject(LiveJunctionService);
  protected readonly connection = inject(ConnectionService);
  private readonly notifications = inject(NotificationService);

  readonly busy = new BusyKeys();

  /**
   * Refresh key for the command list: junction + pending command id (+ online). It only
   * changes when a command is issued or resolved, not on every SSE snapshot.
   */
  private readonly commandsKey = computed(() => {
    const s = this.live.snapshot();
    return {
      junctionId: s?.id ?? null,
      pendingId: s?.controller.pending_command?.command_id ?? null,
      online: this.connection.online(),
    };
  });

  /** Last few controller commands for the selected junction (null while loading). */
  private readonly recentCommands = toSignal(
    toObservable(this.commandsKey).pipe(
      distinctUntilChanged(
        (a, b) =>
          a.junctionId === b.junctionId && a.pendingId === b.pendingId && a.online === b.online
      ),
      debounceTime(250),
      switchMap(({ junctionId, online }) => {
        if (!junctionId) return of(null);
        if (!online) return EMPTY; // keep the last list; requests would fail anyway
        return timer(0, COMMANDS_REFRESH_MS).pipe(
          switchMap(() =>
            this.api.getControllerCommands(junctionId, undefined, RECENT_COMMANDS_LIMIT).pipe(
              map((res): ControllerCommand[] => res.data.slice(0, RECENT_COMMANDS_LIMIT)),
              catchError(() => EMPTY)
            )
          )
        );
      })
    ),
    { initialValue: null }
  );

  /** Hides the previous junction's list right after switching, until the new one loads. */
  readonly visibleCommands = computed(() => {
    const cmds = this.recentCommands();
    const id = this.live.snapshot()?.id;
    if (!cmds || !id) return null;
    return cmds.every((c) => c.junction_id === id) ? cmds : null;
  });

  setAckMode(ackMode: 'AUTO' | 'MANUAL'): void {
    const jId = this.live.snapshot()?.id;
    if (!jId) return;
    this.busy.start('mode');
    this.api.setControllerSimulation({ junction_id: jId, ack_mode: ackMode }).subscribe({
      next: (snap) => {
        this.busy.end('mode');
        this.live.applySnapshot(snap);
        this.notifications.show('info', 'PLC Mode', `ack_mode set to ${ackMode}`);
      },
      error: (err: unknown) => {
        this.busy.end('mode');
        this.toastError(err);
      },
    });
  }

  sendAck(response: ControllerResponse, delayMs: number): void {
    const snap = this.live.snapshot();
    if (!snap) return;
    const key = `${response}-${delayMs}`;
    this.busy.start(key);
    this.api
      .sendControllerAck({
        junction_id: snap.id,
        command_id: snap.controller.pending_command?.command_id ?? null,
        response,
        delay_ms: delayMs,
      })
      .subscribe({
        next: (res) => {
          this.busy.end(key);
          if (res.junction) this.live.applySnapshot(res.junction);
          this.notifications.show(
            res.status === 'scheduled' ? 'info' : 'success',
            `PLC ${response}`,
            res.status === 'scheduled'
              ? `Scheduled delayed ${response} (${delayMs}ms)`
              : `Applied (${res.code ?? 'OK'})`
          );
        },
        error: (err: unknown) => {
          this.busy.end(key);
          this.toastError(err);
        },
      });
  }

  simulateDivergence(): void {
    const snap = this.live.snapshot();
    if (!snap) return;
    const wrongSignals: Partial<Record<'NORTH' | 'SOUTH' | 'EAST' | 'WEST', 'GREEN' | 'YELLOW' | 'RED'>> = {};
    for (const dir of snap.config.directions) {
      wrongSignals[dir] = snap.desired_signals[dir] === 'GREEN' ? 'RED' : 'GREEN';
    }
    // Keep reported signals valid (only one direction flipped) to specifically test desired != actual divergence
    const firstDir = snap.config.directions[0]!;
    const reported = { ...snap.desired_signals, [firstDir]: snap.desired_signals[firstDir] === 'RED' ? 'YELLOW' : 'RED' };

    this.busy.start('divergence');
    this.api
      .sendControllerAck({
        junction_id: snap.id,
        command_id: snap.controller.pending_command?.command_id ?? null,
        response: 'ACK',
        reported_signals: reported,
        reason: 'Simulated hardware divergence',
      })
      .subscribe({
        next: (res) => {
          this.busy.end('divergence');
          if (res.junction) this.live.applySnapshot(res.junction);
        },
        error: (err: unknown) => {
          this.busy.end('divergence');
          this.toastError(err);
        },
      });
  }

  private toastError(err: unknown): void {
    if (err instanceof ApiHttpError) {
      this.notifications.show('error', err.apiError.code, err.apiError.message);
    }
  }
}
