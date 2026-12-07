import pg from 'pg';
import pino from 'pino';
import { JunctionRepository } from '../persistence/JunctionRepository.js';
import { JunctionRegistry } from './JunctionRegistry.js';
import { TimerService } from './TimerService.js';

export async function recoverAllJunctions(
  pool: pg.Pool,
  registry: JunctionRegistry,
  junctionRepo: JunctionRepository,
  timerService: TimerService,
  logger: pino.Logger
): Promise<void> {
  const summaries = await junctionRepo.listJunctions(pool);

  for (const summary of summaries) {
    const loaded = await junctionRepo.getJunction(pool, summary.id);
    if (!loaded) continue;

    const actor = registry.registerActor(
      loaded.config.id,
      loaded.config,
      loaded.simConfig,
      loaded.state.phase_state === 'ALL_RED' && loaded.state.phase_confirmed_at !== null
    );
    await actor.enqueueRecover(true);
    logger.info({ junction_id: loaded.config.id }, 'Recovered junction on startup');
  }

  timerService.startTick(() => {
    for (const actor of registry.getAllActors()) {
      void actor.enqueueTick().catch((err) => {
        logger.warn({ err, junction_id: actor.junctionId }, 'Tick skipped or failed');
      });
    }
  }, 1000);
}
