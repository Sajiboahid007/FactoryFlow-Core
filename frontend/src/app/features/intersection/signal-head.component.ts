import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { ActualSignalColor, Direction, SignalColor } from '../../core/models/api.models';

@Component({
  selector: 'app-signal-head',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="signal-head" [class.out-of-sync]="outOfSync()">
      <div class="dir-label">{{ direction() }}</div>
      <div class="lamps">
        <div class="lamp-col">
          <span class="lamp-caption">Desired</span>
          <span class="lamp" [class]="'lamp-' + desired().toLowerCase()">
            {{ desired().slice(0, 1) }}
          </span>
        </div>
        <div class="lamp-col">
          <span class="lamp-caption">Actual</span>
          <span class="lamp" [class]="'lamp-' + actual().toLowerCase()">
            {{ actual() === 'UNKNOWN' ? '?' : actual().slice(0, 1) }}
          </span>
        </div>
      </div>
      @if (outOfSync()) {
        <div class="sync-badge">OUT OF SYNC</div>
      }
    </div>
  `,
  styles: `
    .signal-head {
      background: #0f172a;
      border: 1px solid #334155;
      border-radius: 8px;
      padding: 0.45rem 0.6rem;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 0.3rem;
      min-width: 96px;
    }
    .signal-head.out-of-sync {
      border-color: #ef4444;
      box-shadow: 0 0 0 2px rgba(239, 68, 68, 0.35);
    }
    .dir-label { font-size: 0.72rem; font-weight: 700; color: #94a3b8; letter-spacing: 0.05em; }
    .lamps { display: flex; gap: 0.55rem; }
    .lamp-col { display: flex; flex-direction: column; align-items: center; gap: 0.15rem; }
    .lamp-caption { font-size: 0.65rem; color: #64748b; }
    .lamp {
      width: 24px;
      height: 24px;
      border-radius: 50%;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 0.72rem;
      font-weight: 700;
      color: #0b1120;
    }
    .lamp-green { background: #22c55e; box-shadow: 0 0 10px rgba(34, 197, 94, 0.7); }
    .lamp-yellow { background: #eab308; box-shadow: 0 0 10px rgba(234, 179, 8, 0.7); }
    .lamp-red { background: #ef4444; box-shadow: 0 0 10px rgba(239, 68, 68, 0.6); color: #fff; }
    .lamp-unknown { background: #475569; color: #f8fafc; }
    .sync-badge {
      font-size: 0.62rem;
      font-weight: 700;
      color: #fecaca;
      background: #991b1b;
      padding: 0.1rem 0.35rem;
      border-radius: 4px;
    }
  `,
})
export class SignalHeadComponent {
  readonly direction = input.required<Direction>();
  readonly desired = input<SignalColor>('RED');
  readonly actual = input<ActualSignalColor>('UNKNOWN');
  readonly outOfSync = computed(() => this.desired() !== this.actual());
}
