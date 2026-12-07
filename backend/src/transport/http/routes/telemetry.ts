import { Router } from 'express';
import { ApplicationError } from '../../../application/JunctionActor.js';
import { JunctionRegistry } from '../../../application/JunctionRegistry.js';
import { TelemetryPayloadSchema } from '../schemas.js';
import { ingestTelemetryEvent } from '../../telemetryIngest.js';

export function createTelemetryRouter(registry: JunctionRegistry): Router {
  const router = Router();

  router.post('/events', async (req, res, next) => {
    try {
      const parsed = TelemetryPayloadSchema.parse(req.body);

      if (!Array.isArray(parsed)) {
        const actor = registry.getActor(parsed.junction_id);
        if (!actor) {
          throw new ApplicationError(
            404,
            'JUNCTION_NOT_FOUND',
            `Junction "${parsed.junction_id}" not found`
          );
        }
        const outcome = await actor.enqueueTelemetry(parsed, req.body);
        const { httpStatus, ...body } = outcome;
        res.status(httpStatus).json(body);
        return;
      }

      const rawArray = req.body as unknown[];
      const results = [];
      for (let i = 0; i < parsed.length; i += 1) {
        results.push(await ingestTelemetryEvent(registry, parsed[i]!, rawArray[i]));
      }

      res.status(200).json({ results });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
