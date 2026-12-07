export type DomainErrorCode =
  | 'SAFETY_INVARIANT_VIOLATION'
  | 'INVALID_CONFIG'
  | 'INVALID_DIRECTION'
  | 'INVALID_PHASE'
  | 'TRANSITION_IN_PROGRESS'
  | 'EMERGENCY_ACTIVE'
  | 'JUNCTION_DEGRADED'
  | 'DEGRADED_RESET_NOT_ALLOWED'
  | 'EVENT_ID_CONFLICT'
  | 'COMMAND_NOT_FOUND'
  | 'COMMAND_ALREADY_RESOLVED';

export class DomainError extends Error {
  readonly code: DomainErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: DomainErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}
