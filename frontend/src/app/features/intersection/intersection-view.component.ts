import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { Direction, SignalColor } from '../../core/models/api.models';
import { LiveJunctionService } from '../../core/services/live-junction.service';
import { TransitionCountdownComponent } from '../status/transition-countdown.component';
import { QueueBadgeComponent } from './queue-badge.component';
import { SignalHeadComponent } from './signal-head.component';
import { SkeletonComponent } from '../../shared/skeleton.component';

@Component({
  selector: 'app-intersection-view',
  standalone: true,
  imports: [SignalHeadComponent, QueueBadgeComponent, TransitionCountdownComponent, SkeletonComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (live.loadError(); as err) {
      <div class="card skeleton not-found" role="alert">
        <strong>Junction not found</strong>
        <span>{{ err.message }}</span>
        <small>Pick another junction from the selector or create a new one.</small>
      </div>
    } @else if (live.loading() && !live.snapshot()) {
      <section class="card intersection-card" aria-busy="true" aria-label="Loading junction">
        <div class="card-header">
          <app-skeleton width="45%" height="1.2rem" />
          <app-skeleton width="2.5rem" height="0.9rem" />
        </div>
        <app-skeleton width="60%" height="0.9rem" />
        <div class="sk-cross">
          <app-skeleton class="sk-n" width="64px" height="64px" radius="10px" />
          <app-skeleton class="sk-w" width="64px" height="64px" radius="10px" />
          <app-skeleton class="sk-c" width="100%" height="100%" radius="12px" />
          <app-skeleton class="sk-e" width="64px" height="64px" radius="10px" />
          <app-skeleton class="sk-s" width="64px" height="64px" radius="10px" />
        </div>
        <div class="sk-scores">
          <app-skeleton height="2.2rem" />
          <app-skeleton height="2.2rem" />
        </div>
        <span class="sr-only">Loading junction telemetry…</span>
      </section>
    } @else if (live.snapshot(); as s) {
      <section class="card intersection-card">
        <div class="card-header">
          <h2>{{ s.name }}</h2>
          <span class="ver-tag">v{{ s.version }}</span>
        </div>

        <app-transition-countdown [snapshot]="s" [serverOffsetMs]="live.serverOffsetMs()" />

        <div class="crossroads-grid">
          <div class="arm arm-north">
            @if (hasDir('NORTH')) {
              <app-signal-head
                direction="NORTH"
                [desired]="s.desired_signals.NORTH ?? 'RED'"
                [actual]="s.actual_signals.NORTH ?? 'UNKNOWN'"
              />
              <app-queue-badge
                direction="NORTH"
                [count]="live.displayQueues().NORTH.count"
                [pending]="live.displayQueues().NORTH.pending"
                [summary]="s.queues.NORTH"
              />
            }
          </div>

          <div class="arm arm-west">
            @if (hasDir('WEST')) {
              <app-signal-head
                direction="WEST"
                [desired]="s.desired_signals.WEST ?? 'RED'"
                [actual]="s.actual_signals.WEST ?? 'UNKNOWN'"
              />
              <app-queue-badge
                direction="WEST"
                [count]="live.displayQueues().WEST.count"
                [pending]="live.displayQueues().WEST.pending"
                [summary]="s.queues.WEST"
              />
            }
          </div>

          <div class="svg-center">
            <svg viewBox="0 0 220 220" class="intersection-svg" role="img" aria-label="Intersection schematic">
              <!-- Asphalt corridors -->
              <rect x="75" y="0" width="70" height="220" fill="#1e293b" />
              <rect x="0" y="75" width="220" height="70" fill="#1e293b" />
              <rect x="75" y="75" width="70" height="70" fill="#0f172a" stroke="#334155" stroke-width="1.5" />

              <!-- Center lane markings -->
              <line x1="110" y1="5" x2="110" y2="70" stroke="#475569" stroke-dasharray="6 6" stroke-width="2" />
              <line x1="110" y1="150" x2="110" y2="215" stroke="#475569" stroke-dasharray="6 6" stroke-width="2" />
              <line x1="5" y1="110" x2="70" y2="110" stroke="#475569" stroke-dasharray="6 6" stroke-width="2" />
              <line x1="150" y1="110" x2="215" y2="110" stroke="#475569" stroke-dasharray="6 6" stroke-width="2" />

              <!-- Stop bars showing desired colors -->
              @if (hasDir('NORTH')) {
                <rect x="78" y="68" width="64" height="6" rx="2" [attr.fill]="colorHex(s.desired_signals.NORTH)" />
              }
              @if (hasDir('SOUTH')) {
                <rect x="78" y="146" width="64" height="6" rx="2" [attr.fill]="colorHex(s.desired_signals.SOUTH)" />
              }
              @if (hasDir('WEST')) {
                <rect x="68" y="78" width="6" height="64" rx="2" [attr.fill]="colorHex(s.desired_signals.WEST)" />
              }
              @if (hasDir('EAST')) {
                <rect x="146" y="78" width="6" height="64" rx="2" [attr.fill]="colorHex(s.desired_signals.EAST)" />
              }

              <text x="110" y="106" text-anchor="middle" fill="#cbd5e1" font-size="11" font-weight="700">
                {{ s.current_phase ?? 'ALL RED' }}
              </text>
              <text x="110" y="122" text-anchor="middle" fill="#94a3b8" font-size="9">
                {{ s.signals_in_sync ? 'SYNCED' : 'DIVERGED' }}
              </text>
            </svg>
          </div>

          <div class="arm arm-east">
            @if (hasDir('EAST')) {
              <app-signal-head
                direction="EAST"
                [desired]="s.desired_signals.EAST ?? 'RED'"
                [actual]="s.actual_signals.EAST ?? 'UNKNOWN'"
              />
              <app-queue-badge
                direction="EAST"
                [count]="live.displayQueues().EAST.count"
                [pending]="live.displayQueues().EAST.pending"
                [summary]="s.queues.EAST"
              />
            }
          </div>

          <div class="arm arm-south">
            @if (hasDir('SOUTH')) {
              <app-signal-head
                direction="SOUTH"
                [desired]="s.desired_signals.SOUTH ?? 'RED'"
                [actual]="s.actual_signals.SOUTH ?? 'UNKNOWN'"
              />
              <app-queue-badge
                direction="SOUTH"
                [count]="live.displayQueues().SOUTH.count"
                [pending]="live.displayQueues().SOUTH.pending"
                [summary]="s.queues.SOUTH"
              />
            }
          </div>
        </div>

        <div class="scores-section">
          <h3>Phase Priority Scores (Deterministic Scheduler)</h3>
          <div class="scores-grid">
            @for (entry of scoreEntries(); track entry.phaseId) {
              <div class="score-card" [class.active-phase]="s.current_phase === entry.phaseId">
                <div class="score-title">
                  <span>Phase {{ entry.phaseId }}</span>
                  <strong>{{ entry.score.total }}</strong>
                </div>
                <div class="score-meta">
                  Q={{ entry.score.Q }} · P={{ entry.score.P }} · W={{ entry.score.W }}s · S={{ entry.score.S }}
                </div>
              </div>
            }
          </div>
        </div>
      </section>
    }
  `,
  styles: `
    .card {
      background: #111827;
      border: 1px solid #1f2937;
      border-radius: 10px;
      padding: 1rem;
      display: flex;
      flex-direction: column;
      gap: 0.85rem;
    }
    .sk-cross {
      display: grid;
      grid-template-columns: 1fr minmax(140px, 220px) 1fr;
      grid-template-rows: auto minmax(140px, 220px) auto;
      grid-template-areas: '. n .' 'w c e' '. s .';
      gap: 0.6rem;
      justify-items: center;
      align-items: center;
      margin: 0.5rem 0;
    }
    .sk-n { grid-area: n; }
    .sk-w { grid-area: w; }
    .sk-c { grid-area: c; width: 100%; height: 100%; }
    .sk-e { grid-area: e; }
    .sk-s { grid-area: s; }
    .sk-scores { display: grid; grid-template-columns: 1fr 1fr; gap: 0.5rem; }
    .sr-only {
      position: absolute; width: 1px; height: 1px; overflow: hidden;
      clip: rect(0 0 0 0); white-space: nowrap;
    }
    .skeleton { min-height: 320px; align-items: center; justify-content: center; color: #94a3b8; }
    .not-found { gap: 0.4rem; text-align: center; }
    .not-found strong { color: #fca5a5; font-size: 1rem; }
    .card-header { display: flex; justify-content: space-between; align-items: center; }
    .card-header h2 { margin: 0; font-size: 1.05rem; color: #f8fafc; }
    .ver-tag { font-size: 0.75rem; color: #94a3b8; font-family: monospace; }
    .crossroads-grid {
      display: grid;
      grid-template-columns: 1fr auto 1fr;
      grid-template-rows: auto auto auto;
      gap: 0.5rem;
      align-items: center;
      justify-items: center;
    }
    .arm { display: flex; flex-direction: column; align-items: center; gap: 0.35rem; }
    .arm-north { grid-column: 2; grid-row: 1; }
    .arm-west  { grid-column: 1; grid-row: 2; }
    .svg-center { grid-column: 2; grid-row: 2; }
    .arm-east  { grid-column: 3; grid-row: 2; }
    .arm-south { grid-column: 2; grid-row: 3; }
    .intersection-svg { width: 175px; height: 175px; border-radius: 8px; border: 1px solid #1e293b; }
    .scores-section h3 { margin: 0 0 0.45rem 0; font-size: 0.82rem; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.04em; }
    .scores-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 0.5rem; }
    .score-card {
      background: #0f172a;
      border: 1px solid #334155;
      border-radius: 6px;
      padding: 0.5rem 0.65rem;
    }
    .score-card.active-phase { border-color: #22c55e; }
    .score-title { display: flex; justify-content: space-between; font-size: 0.84rem; color: #f1f5f9; }
    .score-meta { font-size: 0.72rem; color: #94a3b8; font-family: monospace; margin-top: 0.2rem; }
  `,
})
export class IntersectionViewComponent {
  protected readonly live = inject(LiveJunctionService);

  readonly scoreEntries = computed(() => {
    const s = this.live.snapshot();
    if (!s) return [];
    return Object.entries(s.scores).map(([phaseId, score]) => ({ phaseId, score }));
  });

  hasDir(dir: Direction): boolean {
    return this.live.snapshot()?.config.directions.includes(dir) ?? false;
  }

  colorHex(color: SignalColor | undefined): string {
    if (color === 'GREEN') return '#22c55e';
    if (color === 'YELLOW') return '#eab308';
    return '#ef4444';
  }
}
