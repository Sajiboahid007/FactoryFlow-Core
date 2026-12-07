import { NextFunction, Request, Response } from 'express';
import pino from 'pino';
import { ZodError } from 'zod';
import { ApplicationError } from '../../application/JunctionActor.js';
import { DomainError } from '../../domain/errors.js';
import {
  ConcurrentModificationError,
  DatabaseUnavailableError,
  isDbConnectionError,
} from '../../persistence/db.js';

export function sendError(
  res: Response,
  status: number,
  code: string,
  message: string,
  details: Record<string, unknown> = {}
): void {
  res.status(status).json({
    error: {
      code,
      message,
      details,
    },
  });
}

export function createErrorHandler(logger: pino.Logger) {
  return (err: unknown, _req: Request, res: Response, _next: NextFunction): void => {
    if (err instanceof SyntaxError && 'body' in err) {
      sendError(res, 400, 'MALFORMED_JSON', 'Malformed JSON request body');
      return;
    }

    if (err instanceof ZodError) {
      sendError(res, 400, 'VALIDATION_ERROR', 'Request validation failed', {
        issues: err.issues.map((i) => ({
          path: i.path.join('.'),
          code: i.code,
          message: i.message,
        })),
      });
      return;
    }

    if (err instanceof ApplicationError) {
      sendError(res, err.httpStatus, err.code, err.message, err.details ?? {});
      return;
    }

    if (err instanceof DomainError) {
      // A safety-invariant violation is an internal fault, never a client conflict.
      const status =
        err.code === 'SAFETY_INVARIANT_VIOLATION'
          ? 500
          : err.code === 'INVALID_DIRECTION' || err.code === 'INVALID_PHASE'
            ? 422
            : err.code === 'INVALID_CONFIG'
              ? 400
              : 409;
      sendError(res, status, err.code, err.message, err.details ?? {});
      return;
    }

    if (err instanceof ConcurrentModificationError) {
      sendError(res, 409, 'CONCURRENT_MODIFICATION', err.message);
      return;
    }

    // Reads that go straight to the pool (not via withTransaction) surface raw
    // connection errors; they mean the same thing (§14.6: 503).
    if (err instanceof DatabaseUnavailableError || isDbConnectionError(err)) {
      sendError(
        res,
        503,
        'DATABASE_UNAVAILABLE',
        err instanceof DatabaseUnavailableError ? err.message : 'Database is unavailable',
      );
      return;
    }

    logger.error({ err }, 'Unhandled HTTP error');
    sendError(res, 500, 'INTERNAL_ERROR', 'An unexpected internal error occurred');
  };
}
