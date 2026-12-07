import { ChangeDetectionStrategy, Component, inject, input, output } from '@angular/core';
import { LiveJunctionService } from '../../core/services/live-junction.service';
import { Router } from '@angular/router';
import { JunctionSummary } from '../../core/models/api.models';

@Component({
  selector: 'app-junction-selector',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="selector-wrap">
      <label for="junction-select" class="sr-only">Select Junction</label>
      <select
        id="junction-select"
        [value]="selectedId() ?? ''"
        (change)="onSelect($event)"
      >
        @for (j of junctions(); track j.id) {
          <option [value]="j.id">{{ j.name }} ({{ modeOf(j) }})</option>
        }
      </select>
      <button type="button" class="btn-secondary" (click)="newClicked.emit()">
        + New Junction
      </button>
    </div>
  `,
  styles: `
    .selector-wrap { display: flex; align-items: center; gap: 0.5rem; }
    select {
      background: #0f172a;
      color: #f8fafc;
      border: 1px solid #334155;
      border-radius: 6px;
      padding: 0.4rem 0.65rem;
      font-size: 0.86rem;
    }
    .btn-secondary {
      background: #1e293b;
      color: #e2e8f0;
      border: 1px solid #475569;
      border-radius: 6px;
      padding: 0.4rem 0.7rem;
      font-size: 0.82rem;
      cursor: pointer;
    }
    .btn-secondary:hover { background: #334155; }
    .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0,0,0,0); }
  `,
})
export class JunctionSelectorComponent {
  private readonly router = inject(Router);
  private readonly live = inject(LiveJunctionService);

  readonly junctions = input<JunctionSummary[]>([]);
  readonly selectedId = input<string | null>(null);
  readonly newClicked = output<void>();

  /**
   * The junction list is fetched once; for the junction being watched use the
   * live (SSE) mode so the label never contradicts the mode badge.
   */
  modeOf(j: JunctionSummary): string {
    const snap = this.live.snapshot();
    return snap && snap.id === j.id ? snap.mode : j.mode;
  }

  onSelect(event: Event): void {
    const id = (event.target as HTMLSelectElement).value;
    if (id) {
      void this.router.navigate(['/', id]);
    }
  }
}
