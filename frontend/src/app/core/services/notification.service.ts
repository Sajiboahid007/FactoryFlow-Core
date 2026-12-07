import { Injectable, signal } from '@angular/core';

export interface ToastMessage {
  id: string;
  level: 'info' | 'success' | 'warning' | 'error';
  title: string;
  message: string;
}

@Injectable({ providedIn: 'root' })
export class NotificationService {
  private readonly _toasts = signal<ToastMessage[]>([]);
  readonly toasts = this._toasts.asReadonly();

  show(
    level: ToastMessage['level'],
    title: string,
    message: string,
    durationMs = 5000
  ): void {
    const id = crypto.randomUUID();
    this._toasts.update((list) => [...list, { id, level, title, message }]);
    if (durationMs > 0) {
      setTimeout(() => this.dismiss(id), durationMs);
    }
  }

  dismiss(id: string): void {
    this._toasts.update((list) => list.filter((t) => t.id !== id));
  }
}
