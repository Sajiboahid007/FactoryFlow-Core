import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { NotificationService } from '../core/services/notification.service';

@Component({
  selector: 'app-toast-container',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="toast-stack" aria-live="polite">
      @for (toast of notifications.toasts(); track toast.id) {
        <div class="toast" [class]="'toast toast-' + toast.level">
          <div class="toast-body">
            <strong>{{ toast.title }}</strong>
            <span>{{ toast.message }}</span>
          </div>
          <button type="button" class="toast-close" (click)="notifications.dismiss(toast.id)" aria-label="Dismiss">×</button>
        </div>
      }
    </div>
  `,
  styles: `
    .toast-stack {
      position: fixed;
      top: 1rem;
      right: 1rem;
      z-index: 1200;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      max-width: 380px;
    }
    .toast {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 0.75rem;
      padding: 0.75rem 1rem;
      border-radius: 8px;
      background: #1e293b;
      color: #f8fafc;
      border-left: 4px solid #38bdf8;
      box-shadow: 0 10px 25px rgba(0, 0, 0, 0.35);
      font-size: 0.85rem;
    }
    .toast-error { border-left-color: #ef4444; background: #2b1518; }
    .toast-warning { border-left-color: #f59e0b; background: #292012; }
    .toast-success { border-left-color: #22c55e; background: #13251a; }
    .toast-body { display: flex; flex-direction: column; gap: 0.2rem; }
    .toast-close {
      background: transparent;
      border: none;
      color: #94a3b8;
      font-size: 1.1rem;
      cursor: pointer;
      line-height: 1;
    }
  `,
})
export class ToastContainerComponent {
  protected readonly notifications = inject(NotificationService);
}
