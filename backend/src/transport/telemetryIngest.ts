import { ApplicationError, TelemetryOutcome } from '../application/JunctionActor.js';
import { JunctionRegistry } from '../application/JunctionRegistry.js';
import { ValidatedTelemetryEvent } from '../domain/types.js';

/** Per-event result shared by REST batch ingestion and the MQTT adapter. */
export interface IngestError {
  httpStatus: number;
  event_id: string;
  error: { code: string; message: string; details?: Record<string, unknown> };
}

export type IngestResult = TelemetryOutcome | IngestError;

/**
 * Feeds one validated telemetry event into its junction's actor mailbox.
 * Transport-independent: REST and MQTT both go through here, so validation,
 * dedupe, ordering and auditing are identical whichever way an event arrives.
 * Application errors (404, 409, 422) become a result; anything else (e.g. the
 * database being unavailable) is rethrown for the transport to handle.
 */
export async function ingestTelemetryEvent(
  registry: JunctionRegistry,
  event: ValidatedTelemetryEvent,
  rawPayload: unknown
): Promise<IngestResult> {
  const actor = registry.getActor(event.junction_id);
  if (!actor) {
    return {
      httpStatus: 404,
      event_id: event.event_id,
      error: {
        code: 'JUNCTION_NOT_FOUND',
        message: `Junction "${event.junction_id}" not found`,
      },
    };
  }
  try {
    return await actor.enqueueTelemetry(event, rawPayload);
  } catch (err) {
    if (err instanceof ApplicationError) {
      return {
        httpStatus: err.httpStatus,
        event_id: event.event_id,
        error: { code: err.code, message: err.message, details: err.details ?? undefined },
      };
    }
    throw err;
  }
}
