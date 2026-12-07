import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { JunctionSnapshot } from '../../core/models/api.models';
import { SkeletonComponent } from '../../shared/skeleton.component';
import { RelativeTimePipe } from '../../shared/pipes/relative-time.pipe';

@Component({
  selector: 'app-controller-status',
  standalone: true,
  imports: [RelativeTimePipe, SkeletonComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (snapshot(); as s) {
      <div class="ctrl-chip" [class]="'ctrl-' + s.controller.status.toLowerCase()">
        <span class="dot"></span>
        <span>PLC: {{ s.controller.status }}</span>
        <span class="sep">·</span>
        <span>{{ s.controller.ack_mode }}</span>
        @if (s.controller.pending_command; as cmd) {
          <span class="sep">·</span>
          <span class="pending">Pending {{ cmd.command_id.slice(0, 8) }} ({{ cmd.issued_at | relativeTime }})</span>
        }
      </div>
    } @else {
      <app-skeleton width="9rem" height="1.9rem" radius="999px" />
    }
  `,
  styles: `
    .ctrl-chip {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      padding: 0.35rem 0.7rem;
      border-radius: 999px;
      font-size: 0.78rem;
      background: #0f172a;
      border: 1px solid #334155;
      color: #cbd5e1;
    }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #64748b; }
    .ctrl-online .dot { background: #22c55e; }
    .ctrl-offline .dot { background: #ef4444; }
    .ctrl-unknown .dot { background: #eab308; }
    .sep { opacity: 0.5; }
    .pending { color: #fbbf24; }
  `,
})
export class ControllerStatusComponent {
  readonly snapshot = input<JunctionSnapshot | null>(null);
}
