import { Router } from 'express';
import pg from 'pg';
import { ApplicationError } from '../../../application/JunctionActor.js';
import { JunctionRegistry } from '../../../application/JunctionRegistry.js';
import { SimulatedPlcController } from '../../../controller/SimulatedPlcController.js';
import { CommandRepository } from '../../../persistence/CommandRepository.js';
import {
  ControllerAckSchema,
  ControllerCommandsQuerySchema,
  ControllerSimulationSchema,
} from '../schemas.js';

export function createControllerRouter(
  registry: JunctionRegistry,
  controller: SimulatedPlcController,
  commandRepo: CommandRepository,
  pool: pg.Pool
): Router {
  const router = Router();

  router.post('/controller/ack', async (req, res, next) => {
    try {
      const parsed = ControllerAckSchema.parse(req.body);
      const actor = registry.getActor(parsed.junction_id);
      if (!actor) {
        throw new ApplicationError(
          404,
          'JUNCTION_NOT_FOUND',
          `Junction "${parsed.junction_id}" not found`
        );
      }

      let cmdId = parsed.command_id ?? null;
      const reportedSignals = parsed.reported_signals ?? undefined;

      if (parsed.delay_ms && parsed.delay_ms > 0) {
        // A delayed response without command_id answers the command pending
        // *now*. Bind it here; otherwise it would ACK whatever happens to be
        // pending when it fires (e.g. the DEGRADED fail-safe retry) and a late
        // ACK would never be detected.
        if (!cmdId) {
          const snap = await registry.getSnapshot(parsed.junction_id);
          cmdId = snap?.controller.pending_command?.command_id ?? null;
        }
        let cmdSignals;
        if (cmdId) {
          const cmd = await commandRepo.getControllerCommand(pool, cmdId);
          if (!cmd || cmd.junction_id !== parsed.junction_id) {
            throw new ApplicationError(
              404,
              'COMMAND_NOT_FOUND',
              `Controller command "${cmdId}" not found for junction "${parsed.junction_id}"`
            );
          }
          if (cmd.status !== 'PENDING' && cmd.status !== 'TIMED_OUT') {
            throw new ApplicationError(
              409,
              'COMMAND_ALREADY_RESOLVED',
              `Controller command "${cmdId}" is already resolved (${cmd.status})`
            );
          }
          cmdSignals = cmd.signals;
        }

        const fireAt = controller.scheduleManualResponse(
          {
            junction_id: parsed.junction_id,
            command_id: cmdId,
            response: parsed.response,
            reported_signals: reportedSignals,
            reason: parsed.reason,
          },
          parsed.delay_ms,
          cmdSignals
        );

        res.status(202).json({
          status: 'scheduled',
          fire_at: fireAt,
        });
        return;
      }

      const outcome = await actor.enqueueControllerResponse({
        command_id: cmdId,
        response: parsed.response,
        reported_signals: reportedSignals,
        reason: parsed.reason,
      });

      controller.recordExternalResponse(
        parsed.junction_id,
        parsed.response,
        reportedSignals ?? outcome.junction.actual_signals as Record<string, 'GREEN' | 'YELLOW' | 'RED'>
      );

      res.status(200).json({
        status: outcome.status,
        code: outcome.code,
        junction: outcome.junction,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/controller/simulation', async (req, res, next) => {
    try {
      const parsed = ControllerSimulationSchema.parse(req.body);
      const current = await registry.getSnapshot(parsed.junction_id);
      if (!current) {
        throw new ApplicationError(
          404,
          'JUNCTION_NOT_FOUND',
          `Junction "${parsed.junction_id}" not found`
        );
      }

      const snapshot = await registry.updateSimulationConfig(parsed.junction_id, {
        ack_mode: parsed.ack_mode,
        auto_ack_delay_ms: parsed.auto_ack_delay_ms ?? current.controller.auto_ack_delay_ms,
      });

      res.status(200).json(snapshot);
    } catch (err) {
      next(err);
    }
  });

  router.get('/junctions/:id/controller/commands', async (req, res, next) => {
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

      const query = ControllerCommandsQuerySchema.parse(req.query);
      const commands = await commandRepo.listControllerCommands(
        pool,
        junctionId,
        query.status,
        query.limit ?? 20
      );

      res.status(200).json({
        data: commands,
        meta: { count: commands.length },
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
