import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { environment } from '../../../environments/environment';
import { HealthResponse } from '../models/api.models';

/**
 * HTTP status of a failed request: either a raw HttpErrorResponse or the interceptor's
 * ApiHttpError (duck-typed to avoid a circular import with the interceptor).
 */
function errorStatus(err: unknown): number | undefined {
  if (err instanceof HttpErrorResponse) return err.status;
  const apiStatus = (err as { apiError?: { status?: unknown } } | null)?.apiError?.status;
  return typeof apiStatus === 'number' ? apiStatus : undefined;
}

@Injectable({ providedIn: 'root' })
export class ConnectionService {
  private readonly http = inject(HttpClient);
  private readonly _online = signal(true);
  private readonly _dbStatus = signal<'ok' | 'down'>('ok');
  readonly online = this._online.asReadonly();
  readonly dbStatus = this._dbStatus.asReadonly();

  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDelayMs = 5000;

  /**
   * Marks the backend as unusable. `dbDown` = the server answered but reported its
   * database down (HTTP 503); otherwise the server itself is unreachable.
   */
  markOffline(dbDown = false): void {
    this._online.set(false);
    this._dbStatus.set(dbDown ? 'down' : 'ok');
    this.scheduleHealthCheck();
  }

  markOnline(): void {
    this._online.set(true);
    this._dbStatus.set('ok');
    this.retryDelayMs = 5000;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private scheduleHealthCheck(): void {
    if (this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.http.get<HealthResponse>(`${environment.apiBaseUrl}/api/health`).subscribe({
        next: (res) => {
          if (res.db === 'ok') {
            this.markOnline();
          } else {
            this.retryDelayMs = Math.min(30_000, this.retryDelayMs * 1.5);
            this.markOffline(true);
          }
        },
        error: (err: unknown) => {
          this.retryDelayMs = Math.min(30_000, this.retryDelayMs * 1.5);
          // /api/health answers 503 when the DB is down: the server is reachable.
          this.markOffline(errorStatus(err) === 503);
        },
      });
    }, this.retryDelayMs);
  }
}
