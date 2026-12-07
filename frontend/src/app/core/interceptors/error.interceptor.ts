import { HttpErrorResponse, HttpInterceptorFn, HttpResponse } from '@angular/common/http';
import { inject } from '@angular/core';
import { catchError, tap, throwError } from 'rxjs';
import { ApiErrorPayload } from '../models/api.models';
import { ConnectionService } from '../services/connection.service';

export class ApiHttpError extends Error {
  constructor(public readonly apiError: ApiErrorPayload) {
    super(apiError.message);
    this.name = 'ApiHttpError';
  }
}

export const errorInterceptor: HttpInterceptorFn = (req, next) => {
  const connection = inject(ConnectionService);
  const isHealthCheck = req.url.includes('/api/health');

  return next(req).pipe(
    tap((event) => {
      // Only a real response proves the backend is reachable; the request-sent
      // event fires before anything comes back and must not flip us online.
      if (event instanceof HttpResponse && !isHealthCheck && !connection.online()) {
        connection.markOnline();
      }
    }),
    catchError((err: unknown) => {
      if (err instanceof HttpErrorResponse) {
        // ConnectionService interprets its own health-check failures (incl. backoff).
        if (err.status === 0) {
          if (!isHealthCheck) connection.markOffline(false);
          return throwError(
            () =>
              new ApiHttpError({
                status: 0,
                code: 'BACKEND_OFFLINE',
                message: 'Backend server is unreachable',
              })
          );
        }

        if (err.status === 503 && !isHealthCheck) {
          connection.markOffline(true);
        }

        const backendErr = err.error?.error;
        const payload: ApiErrorPayload = {
          status: err.status,
          code: backendErr?.code ?? `HTTP_${err.status}`,
          message: backendErr?.message ?? err.message ?? 'Request failed',
          details: backendErr?.details,
        };
        return throwError(() => new ApiHttpError(payload));
      }
      return throwError(() => err);
    })
  );
};
