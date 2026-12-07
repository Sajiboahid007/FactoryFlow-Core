import { JsonPipe } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  effect,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { EMPTY, catchError, debounceTime, switchMap } from 'rxjs';
import { AuditRecord } from '../../core/models/api.models';
import { ApiService, HistoryFilterParams } from '../../core/services/api.service';
import { LiveJunctionService } from '../../core/services/live-junction.service';
import { SpinnerComponent } from '../../shared/spinner.component';
import { AuditFiltersComponent } from './audit-filters.component';
import { SkeletonComponent } from '../../shared/skeleton.component';

/** Cap on rows kept in memory while live SSE entries are prepended. */
const MAX_LIVE_ROWS = 200;

@Component({
  selector: 'app-audit-log',
  standalone: true,
  imports: [AuditFiltersComponent, SpinnerComponent, SkeletonComponent, JsonPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="card audit-card">
      <div class="audit-header">
        <div>
          <h3>Immutable Audit & Event History</h3>
          <small>Append-only PostgreSQL log (DB trigger protected) · Live SSE prepends matching events</small>
        </div>
        @if (loading()) { <app-spinner /> }
      </div>

      <app-audit-filters (filtersChanged)="onFiltersChanged($event)" />

      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Time</th>
              <th>Event Type</th>
              <th>Dir</th>
              <th>Mode</th>
              <th>Phase</th>
              <th>Actor</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            @for (row of rows(); track row.id) {
              <tr>
                <td class="mono">{{ row.id }}</td>
                <td class="mono">{{ row.ts.slice(11, 23) }}</td>
                <td class="ev-type">{{ row.event_type }}</td>
                <td>{{ row.direction ?? '—' }}</td>
                <td>{{ row.mode }}</td>
                <td>{{ row.phase_state ?? '—' }}</td>
                <td>{{ row.actor }}</td>
                <td>
                  @if (row.details || row.to) {
                    <details>
                      <summary>JSON</summary>
                      <pre>{{ (row.details ?? row.to) | json }}</pre>
                    </details>
                  } @else {
                    —
                  }
                </td>
              </tr>
            } @empty {
              @if (loading()) {
                @for (i of skeletonRows; track i) {
                  <tr aria-hidden="true">
                    <td colspan="8"><app-skeleton height="0.9rem" /></td>
                  </tr>
                }
              } @else {
                <tr>
                  <td colspan="8" class="empty">No audit records match current filters.</td>
                </tr>
              }
            }
          </tbody>
        </table>
      </div>

      @if (nextBeforeId()) {
        <div class="load-more">
          <button type="button" class="btn-secondary" [disabled]="loadingMore()" (click)="loadMore()">
            @if (loadingMore()) { <app-spinner /> } Load Older Entries
          </button>
        </div>
      }
    </section>
  `,
  styles: `
    .card { background: #111827; border: 1px solid #1f2937; border-radius: 10px; padding: 1rem; }
    .audit-card { display: flex; flex-direction: column; gap: 0.75rem; }
    .audit-header { display: flex; justify-content: space-between; align-items: center; }
    .audit-header h3 { margin: 0; font-size: 0.95rem; color: #f8fafc; }
    .audit-header small { color: #94a3b8; font-size: 0.74rem; }
    .table-wrap { overflow-x: auto; max-height: 360px; overflow-y: auto; border: 1px solid #1f2937; border-radius: 6px; }
    table { width: 100%; border-collapse: collapse; font-size: 0.78rem; }
    th, td { text-align: left; padding: 0.42rem 0.55rem; border-bottom: 1px solid #1e293b; vertical-align: top; }
    th { position: sticky; top: 0; background: #0f172a; color: #94a3b8; z-index: 1; }
    .mono { font-family: monospace; color: #cbd5e1; white-space: nowrap; }
    .ev-type { font-weight: 600; color: #7dd3fc; }
    details summary { cursor: pointer; color: #94a3b8; }
    pre { margin: 0.25rem 0 0; font-size: 0.7rem; color: #cbd5e1; white-space: pre-wrap; max-width: 340px; }
    .empty { text-align: center; color: #64748b; padding: 1.5rem; }
    .load-more { display: flex; justify-content: center; }
    .btn-secondary { background: #1e293b; color: #e2e8f0; border: 1px solid #475569; border-radius: 6px; padding: 0.38rem 0.85rem; font-size: 0.8rem; cursor: pointer; }
  `,
})
export class AuditLogComponent {
  private readonly api = inject(ApiService);
  private readonly live = inject(LiveJunctionService);
  private readonly destroyRef = inject(DestroyRef);

  private readonly filters = signal<HistoryFilterParams>({ limit: 50 });
  readonly rows = signal<AuditRecord[]>([]);
  readonly nextBeforeId = signal<number | null>(null);
  readonly loading = signal(false);
  readonly loadingMore = signal(false);
  readonly skeletonRows = [0, 1, 2, 3, 4, 5];

  private readonly queryTrigger = signal<{ id: string; filters: HistoryFilterParams } | null>(null);

  constructor() {
    effect(() => {
      const id = this.live.selectedId();
      const f = this.filters();
      if (id) {
        this.queryTrigger.set({ id, filters: f });
      }
    });

    toObservable(this.queryTrigger)
      .pipe(
        debounceTime(200),
        switchMap((q) => {
          if (!q) return EMPTY;
          this.loading.set(true);
          return this.api.getHistory(q.id, { ...q.filters, limit: 50 }).pipe(
            catchError(() => {
              this.loading.set(false);
              return EMPTY;
            })
          );
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe((res) => {
        this.loading.set(false);
        this.rows.set(res.data);
        this.nextBeforeId.set(res.meta.next_before_id);
      });

    this.live.liveAudits$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((record) => {
        if (!this.matchesFilters(record, this.filters())) return;
        const curr = this.rows();
        if (curr.some((r) => r.id === record.id)) return;
        const next = [record, ...curr];
        if (next.length > MAX_LIVE_ROWS) {
          // Drop the oldest rows, then move the "Load more" cursor to the last row we
          // keep (backend pages with `id < before_id`), so no gap opens between pages.
          const kept = next.slice(0, MAX_LIVE_ROWS);
          this.rows.set(kept);
          this.nextBeforeId.set(kept[kept.length - 1]!.id);
        } else {
          this.rows.set(next);
        }
      });
  }

  onFiltersChanged(nextFilters: HistoryFilterParams): void {
    this.filters.set({ ...nextFilters, limit: 50 });
  }

  loadMore(): void {
    const id = this.live.selectedId();
    const beforeId = this.nextBeforeId();
    if (!id || !beforeId || this.loadingMore()) return;

    this.loadingMore.set(true);
    this.api
      .getHistory(id, { ...this.filters(), before_id: beforeId, limit: 50 })
      .subscribe({
        next: (res) => {
          this.loadingMore.set(false);
          // Live truncation moved the cursor while this page was in flight; appending
          // it now would leave a gap, so drop it and let the user load from the new cursor.
          if (this.nextBeforeId() !== beforeId) return;
          this.rows.update((curr) => [...curr, ...res.data]);
          this.nextBeforeId.set(res.meta.next_before_id);
        },
        error: () => {
          this.loadingMore.set(false);
        },
      });
  }

  private matchesFilters(rec: AuditRecord, f: HistoryFilterParams): boolean {
    if (f.event_type && f.event_type.length > 0 && !f.event_type.includes(rec.event_type)) {
      return false;
    }
    if (f.direction && rec.direction !== f.direction) {
      return false;
    }
    if (f.mode && rec.mode !== f.mode) {
      return false;
    }
    const ts = Date.parse(rec.ts);
    if (f.from && ts < Date.parse(f.from)) {
      return false;
    }
    if (f.to && ts > Date.parse(f.to)) {
      return false;
    }
    return true;
  }
}
