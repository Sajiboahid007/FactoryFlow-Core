import { Router } from 'express';
import { EventBus } from '../../../application/EventBus.js';
import { ApplicationError } from '../../../application/JunctionActor.js';
import { JunctionRegistry } from '../../../application/JunctionRegistry.js';

export function createStreamRouter(
  registry: JunctionRegistry,
  eventBus: EventBus
): Router {
  const router = Router({ mergeParams: true });

  router.get('/:id/stream', async (req, res, next) => {
    try {
      const junctionId = req.params.id;
      const snapshot = await registry.getSnapshot(junctionId);
      if (!snapshot) {
        throw new ApplicationError(
          404,
          'JUNCTION_NOT_FOUND',
          `Junction "${junctionId}" not found`
        );
      }

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      const writeEvent = (event: string, data: unknown) => {
        res.write(`event: ${event}\n`);
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      };

      writeEvent('snapshot', snapshot);

      const unsubscribe = eventBus.subscribe(junctionId, (ev) => {
        writeEvent(ev.type, ev.data);
      });

      const heartbeat = setInterval(() => {
        res.write(': heartbeat\n\n');
      }, 15_000);

      req.on('close', () => {
        clearInterval(heartbeat);
        unsubscribe();
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
