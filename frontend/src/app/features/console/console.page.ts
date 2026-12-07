import { ChangeDetectionStrategy, Component, OnInit, inject, signal } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { JunctionSummary } from '../../core/models/api.models';
import { ApiService } from '../../core/services/api.service';
import { ConnectionService } from '../../core/services/connection.service';
import { LiveJunctionService } from '../../core/services/live-junction.service';
import { ErrorBannerComponent } from '../../shared/error-banner.component';
import { ToastContainerComponent } from '../../shared/toast-container.component';
import { AuditLogComponent } from '../audit/audit-log.component';
import { ControllerPanelComponent } from '../controls/controller-panel.component';
import { ManualOverridePanelComponent } from '../controls/manual-override-panel.component';
import { SimulationPanelComponent } from '../controls/simulation-panel.component';
import { StressTestComponent } from '../controls/stress-test.component';
import { IntersectionViewComponent } from '../intersection/intersection-view.component';
import { CreateJunctionDialogComponent } from '../junctions/create-junction-dialog.component';
import { JunctionSelectorComponent } from '../junctions/junction-selector.component';
import { ControllerStatusComponent } from '../status/controller-status.component';
import { ModeBadgeComponent } from '../status/mode-badge.component';

@Component({
  selector: 'app-console-page',
  standalone: true,
  imports: [
    ErrorBannerComponent,
    ToastContainerComponent,
    JunctionSelectorComponent,
    CreateJunctionDialogComponent,
    ModeBadgeComponent,
    ControllerStatusComponent,
    IntersectionViewComponent,
    SimulationPanelComponent,
    ManualOverridePanelComponent,
    ControllerPanelComponent,
    StressTestComponent,
    AuditLogComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-toast-container />

    <header class="top-bar">
      <div class="brand">
        <span class="logo">FF</span>
        <div>
          <h1>FactoryFlow Interlock Console</h1>
          <small>Industrial Bay & Corridor Traffic Control</small>
        </div>
      </div>

      <div class="header-controls">
        <app-junction-selector
          [junctions]="junctions()"
          [selectedId]="live.selectedId()"
          (newClicked)="showCreateDialog.set(true)"
        />
        <app-mode-badge [snapshot]="live.snapshot()" [serverOffsetMs]="live.serverOffsetMs()" />
        <app-controller-status [snapshot]="live.snapshot()" />
        <span class="conn-pill" [class]="'conn-' + live.connection()">
          {{ live.connection().toUpperCase() }}
        </span>
      </div>
    </header>

    <main class="console-container">
      <app-error-banner />

      @if (!live.selectedId() && junctions().length === 0 && !loadingList()) {
        <div class="empty-state">
          <h2>No Junctions Configured</h2>
          <p>Run backend seed or click "+ New Junction" to create your first intersection.</p>
          <button type="button" class="btn-primary" (click)="showCreateDialog.set(true)">
            + Create First Junction
          </button>
        </div>
      } @else {
        <div class="dashboard-grid">
          <div class="col-intersection">
            <app-intersection-view />
          </div>

          <div class="col-controls card">
            <app-simulation-panel />
            <app-manual-override-panel />
            <app-stress-test />
          </div>

          <div class="col-controller">
            <app-controller-panel />
          </div>
        </div>

        <div class="audit-row">
          <app-audit-log />
        </div>
      }
    </main>

    @if (showCreateDialog()) {
      <app-create-junction-dialog
        (closed)="showCreateDialog.set(false)"
        (created)="onJunctionCreated()"
      />
    }
  `,
  styles: `
    .top-bar {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 0.75rem;
      padding: 0.75rem 1.25rem;
      background: #0b1120;
      border-bottom: 1px solid #1e293b;
    }
    .brand { display: flex; align-items: center; gap: 0.65rem; }
    .logo {
      width: 34px;
      height: 34px;
      border-radius: 8px;
      background: linear-gradient(135deg, #2563eb, #0ea5e9);
      color: #fff;
      font-weight: 800;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 0.9rem;
    }
    .brand h1 { margin: 0; font-size: 1rem; color: #f8fafc; }
    .brand small { color: #94a3b8; font-size: 0.74rem; }
    .header-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 0.55rem; }
    .conn-pill {
      font-size: 0.68rem;
      font-weight: 700;
      padding: 0.2rem 0.5rem;
      border-radius: 4px;
      background: #1e293b;
      color: #94a3b8;
    }
    .conn-sse { background: rgba(34, 197, 94, 0.18); color: #86efac; }
    .conn-polling { background: rgba(245, 158, 11, 0.2); color: #fde68a; }
    .conn-offline { background: rgba(239, 68, 68, 0.2); color: #fca5a5; }
    .console-container { max-width: 1520px; margin: 0 auto; padding: 1rem 1.25rem; }
    .dashboard-grid {
      display: grid;
      grid-template-columns: 1.15fr 1fr 0.85fr;
      gap: 0.9rem;
      align-items: start;
    }
    .card {
      background: #111827;
      border: 1px solid #1f2937;
      border-radius: 10px;
      padding: 1rem;
    }
    .audit-row { margin-top: 0.9rem; }
    .empty-state {
      text-align: center;
      padding: 3rem 1rem;
      background: #111827;
      border: 1px dashed #334155;
      border-radius: 10px;
      color: #cbd5e1;
    }
    .btn-primary {
      background: #2563eb;
      color: #fff;
      border: none;
      border-radius: 6px;
      padding: 0.5rem 1rem;
      cursor: pointer;
    }
    @media (max-width: 1120px) {
      .dashboard-grid { grid-template-columns: 1fr 1fr; }
      .col-controller { grid-column: span 2; }
    }
    @media (max-width: 720px) {
      .dashboard-grid { grid-template-columns: 1fr; }
      .col-controller { grid-column: span 1; }
    }
  `,
})
export class ConsolePage implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly api = inject(ApiService);
  protected readonly live = inject(LiveJunctionService);
  protected readonly connection = inject(ConnectionService);

  readonly junctions = signal<JunctionSummary[]>([]);
  readonly loadingList = signal(true);
  readonly showCreateDialog = signal(false);

  constructor() {
    this.route.paramMap.pipe(takeUntilDestroyed()).subscribe((params) => {
      const id = params.get('junctionId');
      if (id) {
        this.live.select(id);
      } else {
        this.loadJunctionsAndRedirectIfEmpty();
      }
    });
  }

  ngOnInit(): void {
    this.refreshJunctionList();
  }

  refreshJunctionList(): void {
    this.loadingList.set(true);
    this.api.listJunctions().subscribe({
      next: (res) => {
        this.loadingList.set(false);
        this.junctions.set(res.data);
        if (!this.route.snapshot.paramMap.get('junctionId') && res.data[0]) {
          void this.router.navigate(['/', res.data[0].id], { replaceUrl: true });
        }
      },
      error: () => {
        this.loadingList.set(false);
      },
    });
  }

  private loadJunctionsAndRedirectIfEmpty(): void {
    this.api.listJunctions().subscribe({
      next: (res) => {
        this.junctions.set(res.data);
        if (res.data[0]) {
          void this.router.navigate(['/', res.data[0].id], { replaceUrl: true });
        }
      },
      error: () => undefined,
    });
  }

  onJunctionCreated(): void {
    this.showCreateDialog.set(false);
    this.refreshJunctionList();
  }
}
