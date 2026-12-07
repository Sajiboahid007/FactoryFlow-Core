import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Observable, Subject, EMPTY, catchError, switchMap, timer } from 'rxjs';
import { environment } from '../../../environments/environment';
import {
  AuditRecord,
  Direction,
  JunctionSnapshot,
} from '../models/api.models';
import { ApiHttpError } from '../interceptors/error.interceptor';
import { ApiService } from './api.service';
import { ConnectionService } from './connection.service';

export type LiveConnectionState = 'connecting' | 'sse' | 'polling' | 'offline';

export interface LiveLoadError {
  kind: 'not-found';
  junctionId: string;
  message: string;
}

const SSE_RETRY_INITIAL_MS = 15_000;
const SSE_RETRY_MAX_MS = 120_000;

@Injectable({ providedIn: 'root' })
export class LiveJunctionService {
  private readonly api = inject(ApiService);
  private readonly connectionService = inject(ConnectionService);
  private readonly destroyRef = inject(DestroyRef);

  private readonly _selectedId = signal<string | null>(null);
  private readonly _snapshot = signal<JunctionSnapshot | null>(null);
  private readonly _connection = signal<LiveConnectionState>('connecting');
  private readonly _loading = signal(false);
  private readonly _loadError = signal<LiveLoadError | null>(null);
  private readonly _pendingArrivals = signal<Record<Direction, number>>({
    NORTH: 0,
    SOUTH: 0,
    EAST: 0,
    WEST: 0,
  });
  private readonly _serverOffsetMs = signal(0);
  private readonly _liveAudits$ = new Subject<AuditRecord>();

  readonly selectedId = this._selectedId.asReadonly();
  readonly snapshot = this._snapshot.asReadonly();
  readonly connection = this._connection.asReadonly();
  readonly loading = this._loading.asReadonly();
  readonly loadError = this._loadError.asReadonly();
  readonly serverOffsetMs = this._serverOffsetMs.asReadonly();
  readonly liveAudits$ = this._liveAudits$.asObservable();

  readonly mode = computed(() => this._snapshot()?.mode ?? 'AUTOMATIC');

  readonly isTransitioning = computed(() => {
    const s = this._snapshot();
    if (!s) return false;
    return s.phase_state !== 'GREEN' || s.controller.pending_command !== null;
  });

  readonly canManualOverride = computed(() => {
    const s = this._snapshot();
    if (!s || !this.connectionService.online()) return false;
    if (s.mode === 'EMERGENCY' || s.mode === 'DEGRADED') return false;
    return !this.isTransitioning();
  });

  readonly displayQueues = computed(() => {
    const s = this._snapshot();
    const pending = this._pendingArrivals();
    const result: Record<Direction, { count: number; pending: number; maxWaitS: number }> = {
      NORTH: { count: 0, pending: pending.NORTH, maxWaitS: 0 },
      SOUTH: { count: 0, pending: pending.SOUTH, maxWaitS: 0 },
      EAST: { count: 0, pending: pending.EAST, maxWaitS: 0 },
      WEST: { count: 0, pending: pending.WEST, maxWaitS: 0 },
    };
    if (!s) return result;
    for (const dir of s.config.directions) {
      const q = s.queues[dir];
      result[dir] = {
        count: (q?.count ?? 0) + (pending[dir] ?? 0),
        pending: pending[dir] ?? 0,
        maxWaitS: q?.max_wait_s ?? 0,
      };
    }
    return result;
  });

  readonly outOfSyncDirections = computed(() => {
    const s = this._snapshot();
    if (!s) return new Set<Direction>();
    const set = new Set<Direction>();
    for (const dir of s.config.directions) {
      if (s.desired_signals[dir] !== s.actual_signals[dir]) {
        set.add(dir);
      }
    }
    return set;
  });

  private readonly selectTrigger$ = new Subject<string>();
  private pollingFallbackActive = false;

  constructor() {
    this.selectTrigger$
      .pipe(
        switchMap((id) => this.connectStreamWithFallback(id)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe();
  }

  select(junctionId: string): void {
    if (this._selectedId() === junctionId && this._snapshot()?.id === junctionId) {
      return;
    }
    this._selectedId.set(junctionId);
    this._snapshot.set(null);
    this._loading.set(true);
    this._loadError.set(null);
    this._connection.set('connecting');
    // Optimistic arrival counts belong to the previous junction; don't carry them over.
    this._pendingArrivals.set({ NORTH: 0, SOUTH: 0, EAST: 0, WEST: 0 });
    this.pollingFallbackActive = false;
    this.selectTrigger$.next(junctionId);
  }

  applySnapshot(snap: JunctionSnapshot): void {
    if (this._selectedId() && snap.id !== this._selectedId()) return;
    const current = this._snapshot();
    // Snapshots arrive from both SSE and HTTP; a slow HTTP response must not
    // overwrite a newer state we already have for the same junction.
    if (current && current.id === snap.id && snap.version < current.version) return;
    this._snapshot.set(snap);
    this._loadError.set(null);
    this._loading.set(false);
    this._serverOffsetMs.set(Date.parse(snap.server_time) - Date.now());
  }

  /**
   * Optimistic counts are tagged with the junction they were sent for: a reply
   * that lands after the operator switched junctions must not touch the counts
   * of the newly selected one.
   */
  incrementOptimisticArrival(direction: Direction, junctionId = this._selectedId()): void {
    if (junctionId !== this._selectedId()) return;
    this._pendingArrivals.update((prev) => ({
      ...prev,
      [direction]: (prev[direction] ?? 0) + 1,
    }));
  }

  decrementOptimisticArrival(direction: Direction, junctionId = this._selectedId()): void {
    if (junctionId !== this._selectedId()) return;
    this._pendingArrivals.update((prev) => ({
      ...prev,
      [direction]: Math.max(0, (prev[direction] ?? 0) - 1),
    }));
  }

  private markNotFound(id: string, message?: string): void {
    if (this._selectedId() !== id) return;
    this._snapshot.set(null);
    this._loading.set(false);
    this._connection.set('offline');
    this._loadError.set({
      kind: 'not-found',
      junctionId: id,
      message: message ?? `Junction "${id}" not found`,
    });
  }

  private connectStreamWithFallback(id: string): Observable<unknown> {
    return new Observable<void>((observer) => {
      let eventSource: EventSource | null = null;
      let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
      let retrySseTimer: ReturnType<typeof setTimeout> | null = null;
      let pollingSub: { unsubscribe: () => void } | null = null;
      let initialSub: { unsubscribe: () => void } | null = null;
      let sseRetryDelayMs = SSE_RETRY_INITIAL_MS;
      let closed = false;

      const isNotFound = (err: unknown): err is ApiHttpError =>
        err instanceof ApiHttpError && err.apiError.status === 404;

      const closeSse = () => {
        if (eventSource) {
          eventSource.close();
          eventSource = null;
        }
      };

      const clearTimers = () => {
        if (fallbackTimer) {
          clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
        if (retrySseTimer) {
          clearTimeout(retrySseTimer);
          retrySseTimer = null;
        }
      };

      const stopPolling = () => {
        if (pollingSub) {
          pollingSub.unsubscribe();
          pollingSub = null;
        }
        this.pollingFallbackActive = false;
      };

      // Unknown junction: no point in streaming or polling any further.
      const stopAllNotFound = (err: ApiHttpError) => {
        clearTimers();
        stopPolling();
        closeSse();
        this.markNotFound(id, err.apiError.message);
      };

      // While in polling fallback, keep trying to get back onto SSE with
      // exponential backoff. Each failed attempt schedules the next one.
      const scheduleSseRetry = () => {
        if (closed || retrySseTimer) return;
        const delay = sseRetryDelayMs;
        sseRetryDelayMs = Math.min(SSE_RETRY_MAX_MS, sseRetryDelayMs * 2);
        retrySseTimer = setTimeout(() => {
          retrySseTimer = null;
          if (!closed && this.pollingFallbackActive) {
            openSse();
          }
        }, delay);
      };

      const startPolling = () => {
        if (closed || this.pollingFallbackActive) return;
        this.pollingFallbackActive = true;
        this._connection.set('polling');
        pollingSub = timer(0, 2000)
          .pipe(
            switchMap(() =>
              this.api.getJunction(id).pipe(
                catchError((err: unknown) => {
                  if (isNotFound(err)) {
                    stopAllNotFound(err);
                  } else {
                    this._connection.set('offline');
                  }
                  return EMPTY;
                })
              )
            )
          )
          .subscribe((snap) => {
            this.connectionService.markOnline();
            this._connection.set('polling');
            this.applySnapshot(snap);
          });

        scheduleSseRetry();
      };

      const openSse = () => {
        if (closed) return;
        closeSse();

        const url = `${environment.apiBaseUrl}/api/junctions/${encodeURIComponent(id)}/stream`;
        const es = new EventSource(url);
        eventSource = es;

        es.addEventListener('open', () => {
          if (fallbackTimer) {
            clearTimeout(fallbackTimer);
            fallbackTimer = null;
          }
          if (retrySseTimer) {
            clearTimeout(retrySseTimer);
            retrySseTimer = null;
          }
          // Successful reconnect: reset backoff so the next outage starts fresh.
          sseRetryDelayMs = SSE_RETRY_INITIAL_MS;
          stopPolling();
          this.connectionService.markOnline();
          this._connection.set('sse');
        });

        es.addEventListener('snapshot', (ev: MessageEvent) => {
          try {
            const snap = JSON.parse(ev.data) as JunctionSnapshot;
            this.connectionService.markOnline();
            this._connection.set('sse');
            this.applySnapshot(snap);
          } catch {
            // ignore parse errors
          }
        });

        es.addEventListener('audit', (ev: MessageEvent) => {
          try {
            const record = JSON.parse(ev.data) as AuditRecord;
            this._liveAudits$.next(record);
          } catch {
            // ignore parse errors
          }
        });

        es.onerror = () => {
          if (eventSource !== es) return;
          if (this.pollingFallbackActive) {
            // A reconnect attempt made during polling fallback failed: drop it
            // (stop the browser's own auto-retry) and back off before the next.
            closeSse();
            scheduleSseRetry();
            return;
          }
          if (!fallbackTimer) {
            fallbackTimer = setTimeout(() => {
              fallbackTimer = null;
              closeSse();
              startPolling();
            }, 5000);
          }
        };
      };

      // Initial fast fetch in parallel so UI paints immediately
      initialSub = this.api
        .getJunction(id)
        .pipe(
          catchError((err: unknown) => {
            if (isNotFound(err)) stopAllNotFound(err);
            return EMPTY;
          })
        )
        .subscribe((snap) => this.applySnapshot(snap));

      if (!closed && !this._loadError()) {
        openSse();
      }

      return () => {
        closed = true;
        clearTimers();
        stopPolling();
        initialSub?.unsubscribe();
        closeSse();
        observer.complete();
      };
    });
  }
}
