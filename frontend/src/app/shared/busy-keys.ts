import { signal } from '@angular/core';

/**
 * Per-button in-flight tracking (UI-4d, PROJECT_SPEC §16.3): only the button
 * whose request is in flight shows a spinner and is disabled.
 */
export class BusyKeys {
  private readonly keys = signal<ReadonlySet<string>>(new Set());

  has(key: string): boolean {
    return this.keys().has(key);
  }

  start(key: string): void {
    this.keys.update((s) => new Set(s).add(key));
  }

  end(key: string): void {
    this.keys.update((s) => {
      const next = new Set(s);
      next.delete(key);
      return next;
    });
  }
}
