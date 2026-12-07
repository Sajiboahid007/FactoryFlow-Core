import crypto from 'node:crypto';
import { Router } from 'express';
import { ApplicationError } from '../../../application/JunctionActor.js';
import { JunctionRegistry } from '../../../application/JunctionRegistry.js';
import { OperatorCommand } from '../../../domain/types.js';
import { OperatorCommandSchema } from '../schemas.js';

export function createCommandsRouter(registry: JunctionRegistry): Router {
  const router = Router({ mergeParams: true });

  router.post('/:id/commands', async (req, res, next) => {
    try {
      const junctionId = req.params.id;
      const actor = registry.getActor(junctionId);
      if (!actor) {
        throw new ApplicationError(
          404,
          'JUNCTION_NOT_FOUND',
          `Junction "${junctionId}" not found`
        );
      }

      const parsed = OperatorCommandSchema.parse(req.body);
      const clientSuppliedId = Boolean(parsed.command_id);
      const commandId = parsed.command_id ?? crypto.randomUUID();

      const command: OperatorCommand =
        parsed.type === 'MANUAL_GREEN_REQUEST'
          ? {
              type: 'MANUAL_GREEN_REQUEST',
              command_id: commandId,
              junction_id: junctionId,
              operator_id: parsed.operator_id,
              direction: parsed.direction,
              phase: parsed.phase,
              duration_s: parsed.duration_s,
              reason: parsed.reason,
            }
          : {
              type: 'RETURN_TO_AUTOMATIC',
              command_id: commandId,
              junction_id: junctionId,
              operator_id: parsed.operator_id,
            };

      const outcome = await actor.enqueueOperatorCommand(command, req.body, clientSuppliedId);
      const { httpStatus, ...body } = outcome;
      res.status(httpStatus).json(body);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
