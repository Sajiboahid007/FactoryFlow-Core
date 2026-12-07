import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiHttpError } from '../../core/interceptors/error.interceptor';
import {
  Direction,
  PresentVehicle,
  TelemetryEventPayload,
  VehicleType,
} from '../../core/models/api.models';
import { ApiService } from '../../core/services/api.service';
import { ConnectionService } from '../../core/services/connection.service';
import { LiveJunctionService } from '../../core/services/live-junction.service';
import { NotificationService } from '../../core/services/notification.service';
import { SpinnerComponent } from '../../shared/spinner.component';

@Component({
  selector: 'app-simulation-panel',
  standalone: true,
  imports: [FormsModule, SpinnerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="panel">
      <h3>Telemetry & Vehicle Simulation</h3>

      <div class="grid-2">
        <label class="field">
          <span>Direction</span>
          <select [(ngModel)]="direction">
            @for (dir of live.snapshot()?.config?.directions ?? ['NORTH','SOUTH','EAST','WEST']; track dir) {
              <option [value]="dir">{{ dir }}</option>
            }
          </select>
        </label>

        <label class="field">
          <span>Vehicle Type</span>
          <select [(ngModel)]="vehicleType">
            <option value="TRUCK">TRUCK (w=3)</option>
            <option value="FORKLIFT">FORKLIFT / AGV (w=2)</option>
            <option value="EMPLOYEE_VEHICLE">EMPLOYEE_VEHICLE (w=1)</option>
            <option value="EMERGENCY">EMERGENCY (Preempt)</option>
          </select>
        </label>
      </div>

      <label class="field">
        <span>Vehicle ID (optional)</span>
        <input type="text" [(ngModel)]="vehicleId" placeholder="Auto-generated if blank" />
      </label>

      <div class="btn-row">
        <button
          type="button"
          class="btn btn-primary"
          [disabled]="!connection.online() || isBusy('arrive')"
          (click)="arrive()"
        >
          @if (isBusy('arrive')) { <app-spinner /> } Vehicle Arrived
        </button>

        <button
          type="button"
          class="btn btn-danger"
          [disabled]="!connection.online() || isBusy('emergency')"
          (click)="arriveEmergency()"
        >
          @if (isBusy('emergency')) { <app-spinner /> } Emergency Arrival
        </button>
      </div>

      <div class="btn-row">
        <button
          type="button"
          class="btn btn-secondary"
          [disabled]="!connection.online() || !lastPayload() || isBusy('duplicate')"
          (click)="sendDuplicateLast()"
        >
          @if (isBusy('duplicate')) { <app-spinner /> } Duplicate Last Event
        </button>

        <button
          type="button"
          class="btn btn-secondary"
          [disabled]="!connection.online() || isBusy('ooo')"
          (click)="sendOutOfOrderClear()"
        >
          @if (isBusy('ooo')) { <app-spinner /> } Out-of-Order Clear
        </button>
      </div>

      @if ((live.snapshot()?.present_vehicles?.length ?? 0) > 0) {
        <div class="present-list">
          <div class="subhead">Present Vehicles (click to clear)</div>
          @for (v of live.snapshot()!.present_vehicles; track v.vehicle_id) {
            <div class="veh-row">
              <span>
                <strong>{{ v.vehicle_id }}</strong>
                <small>{{ v.vehicle_type }} · {{ v.direction }}</small>
              </span>
              <button
                type="button"
                class="btn-xs"
                [disabled]="!connection.online() || isBusy('clear-' + v.vehicle_id)"
                (click)="clearVehicle(v)"
              >
                @if (isBusy('clear-' + v.vehicle_id)) { <app-spinner [size]="11" /> } Clear
              </button>
            </div>
          }
        </div>
      }
    </section>
  `,
  styles: `
    .panel { display: flex; flex-direction: column; gap: 0.6rem; }
    h3 { margin: 0; font-size: 0.9rem; color: #f8fafc; }
    .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 0.5rem; }
    .field { display: flex; flex-direction: column; gap: 0.2rem; font-size: 0.76rem; color: #94a3b8; }
    select, input {
      background: #0f172a;
      border: 1px solid #334155;
      border-radius: 6px;
      padding: 0.38rem 0.5rem;
      color: #f8fafc;
      font-size: 0.82rem;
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
    .btn-primary { background: #2563eb; color: #fff; }
    .btn-danger { background: #dc2626; color: #fff; }
    .btn-secondary { background: #1e293b; color: #e2e8f0; border-color: #475569; }
    .present-list { border-top: 1px solid #1f2937; padding-top: 0.5rem; display: flex; flex-direction: column; gap: 0.3rem; max-height: 150px; overflow-y: auto; }
    .subhead { font-size: 0.74rem; color: #94a3b8; }
    .veh-row { display: flex; justify-content: space-between; align-items: center; font-size: 0.78rem; padding: 0.25rem 0.4rem; background: #0f172a; border-radius: 4px; }
    .veh-row small { color: #94a3b8; margin-left: 0.35rem; }
    .btn-xs { background: #334155; color: #f8fafc; border: none; border-radius: 4px; padding: 0.2rem 0.5rem; font-size: 0.72rem; cursor: pointer; }
  `,
})
export class SimulationPanelComponent {
  private readonly api = inject(ApiService);
  protected readonly live = inject(LiveJunctionService);
  protected readonly connection = inject(ConnectionService);
  private readonly notifications = inject(NotificationService);

  direction: Direction = 'NORTH';
  vehicleType: VehicleType = 'TRUCK';
  vehicleId = '';

  private readonly busyKeys = signal(new Set<string>());
  private readonly seqByVehicle = new Map<string, number>();
  readonly lastPayload = signal<TelemetryEventPayload | null>(null);

  isBusy(key: string): boolean {
    return this.busyKeys().has(key);
  }

  private setBusy(key: string, busy: boolean): void {
    this.busyKeys.update((s) => {
      const next = new Set(s);
      if (busy) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  private nextSeq(vid: string): number {
    const seq = (this.seqByVehicle.get(vid) ?? 0) + 1;
    this.seqByVehicle.set(vid, seq);
    return seq;
  }

  arrive(): void {
    this.sendArrival(this.vehicleType, 'arrive');
  }

  arriveEmergency(): void {
    this.sendArrival('EMERGENCY', 'emergency');
  }

  private sendArrival(vType: VehicleType, busyKey: string): void {
    const jId = this.live.snapshot()?.id;
    if (!jId) return;

    const vid =
      this.vehicleId.trim() ||
      `${vType === 'EMERGENCY' ? 'AMB' : vType.slice(0, 3)}-${Math.floor(Math.random() * 900 + 100)}`;
    const dir = this.direction;

    const payload: TelemetryEventPayload = {
      event_id: crypto.randomUUID(),
      junction_id: jId,
      event_type: 'VEHICLE_ARRIVED',
      vehicle_id: vid,
      vehicle_type: vType,
      direction: dir,
      sequence_no: this.nextSeq(vid),
      timestamp: new Date().toISOString(),
    };

    this.lastPayload.set(payload);
    this.setBusy(busyKey, true);
    const sentFor = payload.junction_id;
    this.live.incrementOptimisticArrival(dir, sentFor);

    this.api.sendTelemetry(payload).subscribe({
      next: (res) => {
        this.live.decrementOptimisticArrival(dir, sentFor);
        this.setBusy(busyKey, false);
        if (res.junction) this.live.applySnapshot(res.junction);
        this.vehicleId = '';
      },
      error: (err: unknown) => {
        this.live.decrementOptimisticArrival(dir, sentFor);
        this.setBusy(busyKey, false);
        this.toastError(err);
      },
    });
  }

  clearVehicle(v: PresentVehicle): void {
    const jId = this.live.snapshot()?.id;
    if (!jId) return;
    const key = `clear-${v.vehicle_id}`;
    this.setBusy(key, true);

    const payload: TelemetryEventPayload = {
      event_id: crypto.randomUUID(),
      junction_id: jId,
      event_type: 'VEHICLE_CLEARED',
      vehicle_id: v.vehicle_id,
      vehicle_type: v.vehicle_type,
      direction: v.direction,
      sequence_no: Math.max(this.nextSeq(v.vehicle_id), v.last_sequence_no + 1),
      timestamp: new Date().toISOString(),
    };
    this.lastPayload.set(payload);

    this.api.sendTelemetry(payload).subscribe({
      next: (res) => {
        this.setBusy(key, false);
        if (res.junction) this.live.applySnapshot(res.junction);
      },
      error: (err: unknown) => {
        this.setBusy(key, false);
        this.toastError(err);
      },
    });
  }

  sendDuplicateLast(): void {
    const last = this.lastPayload();
    if (!last) return;
    this.setBusy('duplicate', true);
    this.api.sendTelemetry(last).subscribe({
      next: (res) => {
        this.setBusy('duplicate', false);
        this.notifications.show(
          'info',
          'Duplicate Telemetry',
          `status=${res.status}, applied=${res.applied}`
        );
      },
      error: (err: unknown) => {
        this.setBusy('duplicate', false);
        this.toastError(err);
      },
    });
  }

  sendOutOfOrderClear(): void {
    const jId = this.live.snapshot()?.id;
    if (!jId) return;
    this.setBusy('ooo', true);
    const vid = `OOO-${Math.floor(Math.random() * 900 + 100)}`;

    // Send CLEARED(seq 2) first, then late ARRIVED(seq 1)
    this.api
      .sendTelemetry({
        event_id: crypto.randomUUID(),
        junction_id: jId,
        event_type: 'VEHICLE_CLEARED',
        vehicle_id: vid,
        vehicle_type: 'TRUCK',
        direction: this.direction,
        sequence_no: 2,
        timestamp: new Date().toISOString(),
      })
      .subscribe({
        next: (cRes) => {
          this.api
            .sendTelemetry({
              event_id: crypto.randomUUID(),
              junction_id: jId,
              event_type: 'VEHICLE_ARRIVED',
              vehicle_id: vid,
              vehicle_type: 'TRUCK',
              direction: this.direction,
              sequence_no: 1,
              timestamp: new Date().toISOString(),
            })
            .subscribe({
              next: (aRes) => {
                this.setBusy('ooo', false);
                if (cRes.junction) this.live.applySnapshot(cRes.junction);
                this.notifications.show(
                  'success',
                  'Out-of-Order Safe',
                  `Clear(seq 2): ${cRes.note ?? cRes.status}; Late Arrive(seq 1): ${aRes.status}`
                );
              },
              error: (err: unknown) => {
                this.setBusy('ooo', false);
                this.toastError(err);
              },
            });
        },
        error: (err: unknown) => {
          this.setBusy('ooo', false);
          this.toastError(err);
        },
      });
  }

  private toastError(err: unknown): void {
    if (err instanceof ApiHttpError) {
      this.notifications.show('error', err.apiError.code, err.apiError.message);
    } else {
      this.notifications.show('error', 'Error', 'Telemetry request failed');
    }
  }
}
