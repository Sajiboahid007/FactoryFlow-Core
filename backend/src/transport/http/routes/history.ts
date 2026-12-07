import { Router } from 'express';
import pg from 'pg';
import { ApplicationError } from '../../../application/JunctionActor.js';
import { JunctionRegistry } from '../../../application/JunctionRegistry.js';
import { AuditRepository } from '../../../persistence/AuditRepository.js';
import { HistoryQuerySchema } from '../schemas.js';

export function createHistoryRouter(
  registry: JunctionRegistry,
  auditRepo: AuditRepository,
  pool: pg.Pool
): Router {
  const router = Router({ mergeParams: true });

  router.get('/:id/history', async (req, res, next) => {
    try {
      const junctionId = req.params.id;
      const snap = await registry.getSnapshot(junctionId);
      if (!snap) {
        throw new ApplicationError(
          404,
          'JUNCTION_NOT_FOUND',
          `Junction "${junctionId}" not found`
        );
      }

      const filters = HistoryQuerySchema.parse(req.query);
      const result = await auditRepo.queryHistory(pool, junctionId, filters);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
