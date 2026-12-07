import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { ConnectionService } from '../../core/services/connection.service';
import { LiveJunctionService } from '../../core/services/live-junction.service';
import { StressTestService } from '../../core/services/stress-test.service';
import { SpinnerComponent } from '../../shared/spinner.component';

@Component({
  selector: 'app-stress-test',
  standalone: true,
  imports: [SpinnerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="panel">
      <div class="row">
        <div>
          <h3>Concurrent Race-Condition Stress Test</h3>
          <small>Fires 5 simultaneous requests via RxJS forkJoin (Truck + Forklift + Emergency + Manual + Duplicate)</small>
        </div>
        <button
          type="button"
          class="btn-stress"
          [disabled]="!connection.online() || stress.running() || !live.snapshot()"
          (click)="run()"
        >
          @if (stress.running()) { <app-spinner /> }
          ⚡ Run Stress Test
        </button>
      </div>

      @if (stress.results().length > 0) {
        <table class="results-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Request</th>
              <th>Status</th>
              <th>Outcome</th>
            </tr>
          </thead>
          <tbody>
            @for (r of stress.results(); track r.index) {
              <tr>
                <td>{{ r.index }}</td>
                <td>{{ r.label }}</td>
                <td [class.ok]="r.ok" [class.err]="!r.ok">{{ r.httpStatus }}</td>
                <td class="mono">{{ r.outcome }}</td>
              </tr>
            }
          </tbody>
        </table>
      }
    </section>
  `,
  styles: `
    .panel { display: flex; flex-direction: column; gap: 0.6rem; border-top: 1px solid #1f2937; padding-top: 0.7rem; }
    .row { display: flex; justify-content: space-between; align-items: center; gap: 0.6rem; flex-wrap: wrap; }
    h3 { margin: 0; font-size: 0.9rem; color: #f8fafc; }
    small { display: block; font-size: 0.72rem; color: #94a3b8; }
    .btn-stress {
      background: linear-gradient(135deg, #f59e0b, #ea580c);
      color: #fff;
      border: none;
      border-radius: 6px;
      padding: 0.45rem 0.75rem;
      font-size: 0.8rem;
      font-weight: 700;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
    }
    .btn-stress:disabled { opacity: 0.5; cursor: not-allowed; }
    .results-table { width: 100%; border-collapse: collapse; font-size: 0.76rem; }
    .results-table th, .results-table td {
      text-align: left;
      padding: 0.32rem 0.4rem;
      border-bottom: 1px solid #1f2937;
    }
    .results-table th { color: #94a3b8; }
    .ok { color: #4ade80; font-weight: 700; }
    .err { color: #f87171; font-weight: 700; }
    .mono { font-family: monospace; color: #cbd5e1; }
  `,
})
export class StressTestComponent {
  protected readonly stress = inject(StressTestService);
  protected readonly live = inject(LiveJunctionService);
  protected readonly connection = inject(ConnectionService);

  run(): void {
    const id = this.live.snapshot()?.id;
    if (id) {
      this.stress.run(id);
    }
  }
}
