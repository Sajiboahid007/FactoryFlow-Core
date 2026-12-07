import { Router } from 'express';
import { ApplicationError } from '../../../application/JunctionActor.js';
import { JunctionRegistry } from '../../../application/JunctionRegistry.js';
import { CreateJunctionSchema, UpdateJunctionSchema } from '../schemas.js';

export function createJunctionsRouter(registry: JunctionRegistry): Router {
  const router = Router();

  router.get('/', async (_req, res, next) => {
    try {
      const junctions = await registry.listJunctions();
      res.status(200).json({
        data: junctions,
        meta: { count: junctions.length },
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/', async (req, res, next) => {
    try {
      const parsed = CreateJunctionSchema.parse(req.body);
      const snapshot = await registry.createJunction(parsed);
      res.status(201).json(snapshot);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', async (req, res, next) => {
    try {
      const snapshot = await registry.getSnapshot(req.params.id);
      if (!snapshot) {
        throw new ApplicationError(
          404,
          'JUNCTION_NOT_FOUND',
          `Junction "${req.params.id}" not found`
        );
      }
      res.status(200).json(snapshot);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/:id', async (req, res, next) => {
    try {
      const parsed = UpdateJunctionSchema.parse(req.body);
      const snapshot = await registry.updateJunctionConfig(req.params.id, parsed);
      res.status(200).json(snapshot);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
