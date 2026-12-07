import { Injectable, inject, signal } from '@angular/core';
import { catchError, forkJoin, map, of } from 'rxjs';
import { ApiHttpError } from '../interceptors/error.interceptor';
import { ApiService } from './api.service';
import { LiveJunctionService } from './live-junction.service';

export interface StressTestItemResult {
  index: number;
  label: string;
  sentAt: string;
  httpStatus: number;
  outcome: string;
  ok: boolean;
}

@Injectable({ providedIn: 'root' })
export class StressTestService {
  private readonly api = inject(ApiService);
  private readonly live = inject(LiveJunctionService);

  private readonly _running = signal(false);
  private readonly _results = signal<StressTestItemResult[]>([]);
  readonly running = this._running.asReadonly();
  readonly results = this._results.asReadonly();

  run(junctionId: string): void {
    if (this._running()) return;
    this._running.set(true);
    this._results.set([]);

    const nowIso = new Date().toISOString();
    const truckEventId = crypto.randomUUID();
    const forkEventId = crypto.randomUUID();
    const emgEventId = crypto.randomUUID();
    const suffix = Math.floor(Math.random() * 900 + 100);

    const truckPayload = {
      event_id: truckEventId,
      junction_id: junctionId,
      event_type: 'VEHICLE_ARRIVED' as const,
      vehicle_id: `TRK-STRESS-${suffix}`,
      vehicle_type: 'TRUCK' as const,
      direction: 'EAST' as const,
      sequence_no: 1,
      timestamp: nowIso,
    };

    const requests = [
      {
        index: 1,
        label: 'TRUCK arrival EAST',
        sentAt: new Date().toISOString(),
        obs: this.api.sendTelemetry(truckPayload).pipe(
          map((res) => ({
            httpStatus: res.applied ? 201 : 200,
            outcome: res.status,
            ok: true,
          }))
        ),
      },
      {
        index: 2,
        label: 'FORKLIFT arrival SOUTH',
        sentAt: new Date().toISOString(),
        obs: this.api
          .sendTelemetry({
            event_id: forkEventId,
            junction_id: junctionId,
            event_type: 'VEHICLE_ARRIVED',
            vehicle_id: `FL-STRESS-${suffix}`,
            vehicle_type: 'FORKLIFT',
            direction: 'SOUTH',
            sequence_no: 1,
            timestamp: nowIso,
          })
          .pipe(
            map((res) => ({
              httpStatus: res.applied ? 201 : 200,
              outcome: res.status,
              ok: true,
            }))
          ),
      },
      {
        index: 3,
        label: 'EMERGENCY arrival NORTH',
        sentAt: new Date().toISOString(),
        obs: this.api
          .sendTelemetry({
            event_id: emgEventId,
            junction_id: junctionId,
            event_type: 'VEHICLE_ARRIVED',
            vehicle_id: `AMB-STRESS-${suffix}`,
            vehicle_type: 'EMERGENCY',
            direction: 'NORTH',
            sequence_no: 1,
            timestamp: nowIso,
          })
          .pipe(
            map((res) => ({
              httpStatus: res.applied ? 201 : 200,
              outcome: res.status,
              ok: true,
            }))
          ),
      },
      {
        index: 4,
        label: 'MANUAL_GREEN_REQUEST WEST',
        sentAt: new Date().toISOString(),
        obs: this.api
          .sendManualGreenRequestWithResponse(junctionId, {
            direction: 'WEST',
            operator_id: 'stress-tester',
            reason: 'Concurrent stress test',
          })
          .pipe(
            map((res) => ({
              httpStatus: res.status,
              outcome: res.body?.result ?? res.statusText,
              ok: true,
            }))
          ),
      },
      {
        index: 5,
        label: 'Duplicate of #1 (same event_id)',
        sentAt: new Date().toISOString(),
        obs: this.api.sendTelemetry(truckPayload).pipe(
          map((res) => ({
            httpStatus: res.applied ? 201 : 200,
            outcome: res.status,
            ok: true,
          }))
        ),
      },
    ];

    forkJoin(
      requests.map((r) =>
        r.obs.pipe(
          catchError((err: unknown) => {
            if (err instanceof ApiHttpError) {
              return of({
                httpStatus: err.apiError.status,
                outcome: err.apiError.code,
                ok: false,
              });
            }
            return of({
              httpStatus: 500,
              outcome: 'ERROR',
              ok: false,
            });
          }),
          map(
            (res): StressTestItemResult => ({
              index: r.index,
              label: r.label,
              sentAt: r.sentAt,
              httpStatus: res.httpStatus,
              outcome: res.outcome,
              ok: res.ok,
            })
          )
        )
      )
    ).subscribe({
      next: (results) => {
        this._results.set(results);
        this._running.set(false);
        this.api.getJunction(junctionId).subscribe({
          next: (snap) => this.live.applySnapshot(snap),
          error: () => undefined,
        });
      },
      error: () => {
        this._running.set(false);
      },
    });
  }
}
