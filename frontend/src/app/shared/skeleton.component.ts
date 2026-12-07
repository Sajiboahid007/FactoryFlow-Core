import { ChangeDetectionStrategy, Component, input } from '@angular/core';

/** Shimmering placeholder block shown while data loads (UI-4c). */
@Component({
  selector: 'app-skeleton',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { 'aria-hidden': 'true' },
  template: `<span
    class="sk"
    [style.width]="width()"
    [style.height]="height()"
    [style.border-radius]="radius()"
  ></span>`,
  styles: `
    :host { display: inline-block; line-height: 0; }
    .sk {
      display: block;
      background: linear-gradient(90deg, #1e293b 0%, #334155 50%, #1e293b 100%);
      background-size: 200% 100%;
      animation: shimmer 1.3s ease-in-out infinite;
    }
    @keyframes shimmer {
      from { background-position: 200% 0; }
      to { background-position: -200% 0; }
    }
    @media (prefers-reduced-motion: reduce) {
      .sk { animation: none; }
    }
  `,
})
export class SkeletonComponent {
  readonly width = input('100%');
  readonly height = input('1rem');
  readonly radius = input('6px');
}
