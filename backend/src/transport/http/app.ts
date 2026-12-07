import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express, { Express } from 'express';
import yaml from 'js-yaml';
import pg from 'pg';
import pino from 'pino';
import swaggerUi from 'swagger-ui-express';
import { Clock, SystemClock } from '../../application/Clock.js';
import { EventBus } from '../../application/EventBus.js';
import { JunctionRegistry } from '../../application/JunctionRegistry.js';
import { recoverAllJunctions } from '../../application/recovery.js';
import { TimerService } from '../../application/TimerService.js';
import { SimulatedPlcController } from '../../controller/SimulatedPlcController.js';
import { AuditRepository } from '../../persistence/AuditRepository.js';
import { CommandRepository } from '../../persistence/CommandRepository.js';
import {
  checkHealth,
  ConcurrentModificationError,
  DatabaseUnavailableError,
  isDbConnectionError,
} from '../../persistence/db.js';
import { JunctionRepository } from '../../persistence/JunctionRepository.js';
import { TelemetryRepository } from '../../persistence/TelemetryRepository.js';
import { createErrorHandler, sendError } from './errors.js';
import { createCommandsRouter } from './routes/commands.js';
import { createControllerRouter } from './routes/controller.js';
import { createHistoryRouter } from './routes/history.js';
import { createJunctionsRouter } from './routes/junctions.js';
import { createStreamRouter } from './routes/stream.js';
import { createTelemetryRouter } from './routes/telemetry.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface AppDependencies {
  pool: pg.Pool;
  clock?: Clock;
  corsOrigin?: string;
  logger?: pino.Logger;
}

export interface ServerRuntime {
  app: Express;
  registry: JunctionRegistry;
  controller: SimulatedPlcController;
  timerService: TimerService;
  eventBus: EventBus;
  clock: Clock;
  start: () => Promise<void>;
  shutdown: () => void;
}

export function createServerRuntime(deps: AppDependencies): ServerRuntime {
  const clock = deps.clock ?? new SystemClock();
  const logger = deps.logger ?? pino({ level: process.env.LOG_LEVEL ?? 'info' });
  const startedAtMs = Date.now();

  const junctionRepo = new JunctionRepository();
  const telemetryRepo = new TelemetryRepository();
  const commandRepo = new CommandRepository();
  const auditRepo = new AuditRepository();

  const eventBus = new EventBus();
  const controller = new SimulatedPlcController();

  const registryHolder: { current?: JunctionRegistry } = {};

  let stopped = false;
  const TIMER_MAX_ATTEMPTS = 5;
  const TIMER_RETRY_BASE_MS = 500;
  const timerService = new TimerService(clock, (junctionId, timer, ref) => {
    const attempt = (n: number): void => {
      if (stopped) return;
      const actor = registryHolder.current?.getActor(junctionId);
      if (!actor) return;
      void actor.enqueueTimerFired(timer, ref).catch((err) => {
        // Only transient database failures are worth retrying; a domain or
        // application error (e.g. junction gone) would fail the same way again.
        if (stopped || !isRetryableTimerError(err)) {
          logger.warn({ err, junctionId, timer, ref }, 'Timer handling failed');
          return;
        }
        if (n >= TIMER_MAX_ATTEMPTS) {
          // The 1 Hz TICK fallback still enforces persisted deadlines.
          logger.error({ err, junctionId, timer, ref }, 'Timer handling failed; giving up');
          return;
        }
        const delay = TIMER_RETRY_BASE_MS * 2 ** (n - 1);
        logger.warn(
          { err, junctionId, timer, ref, attempt: n, retry_in_ms: delay },
          'Timer handling failed; retrying',
        );
        setTimeout(() => attempt(n + 1), delay).unref?.();
      });
    };
    attempt(1);
  });

  const registry = new JunctionRegistry(
    deps.pool,
    clock,
    timerService,
    controller,
    eventBus,
    junctionRepo,
    telemetryRepo,
    commandRepo,
    auditRepo,
    logger,
  );
  registryHolder.current = registry;

  controller.onResponse((ev) => {
    const actor = registry.getActor(ev.junction_id);
    if (!actor) return;
    void actor
      .enqueueControllerResponse({
        command_id: ev.command_id,
        response: ev.response,
        reported_signals: ev.reported_signals,
        reason: ev.reason,
      })
      .then(() => {
        // Only an accepted response changes what the simulated hardware shows.
        controller.recordExternalResponse(
          ev.junction_id,
          ev.response,
          ev.reported_signals ?? ev.command_signals,
        );
      })
      .catch((err) => {
        logger.warn({ err, ev }, 'Async controller response handling failed');
      });
  });

  const app = express();
  app.use(
    cors({
      origin: deps.corsOrigin ?? process.env.CORS_ORIGIN ?? 'http://localhost:4200',
    }),
  );
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', async (_req, res) => {
    const health = await checkHealth(deps.pool);
    const uptimeS = Math.floor((Date.now() - startedAtMs) / 1000);
    const junctions = registry.getAllActors().map((a) => a.junctionId);
    if (!health.ok) {
      res.status(503).json({
        // §14.1: the process itself is up (`status:"ok"`); the DB is not (`db:"down"`, 503).
        status: 'ok',
        db: 'down',
        db_latency_ms: health.latencyMs,
        uptime_s: uptimeS,
        junctions,
      });
      return;
    }
    res.status(200).json({
      status: 'ok',
      db: 'ok',
      db_latency_ms: health.latencyMs,
      uptime_s: uptimeS,
      junctions,
    });
  });

  app.use('/api/telemetry', createTelemetryRouter(registry));
  app.use('/api/junctions', createJunctionsRouter(registry));
  app.use('/api/junctions', createCommandsRouter(registry));
  app.use('/api/junctions', createHistoryRouter(registry, auditRepo, deps.pool));
  app.use('/api/junctions', createStreamRouter(registry, eventBus));
  app.use('/api', createControllerRouter(registry, controller, commandRepo, deps.pool));

  // Optional Swagger UI if docs/openapi.yaml exists
  const openApiPath = path.resolve(__dirname, '../../../../docs/openapi.yaml');
  if (fs.existsSync(openApiPath)) {
    try {
      const spec = yaml.load(fs.readFileSync(openApiPath, 'utf8')) as Record<string, unknown>;
      app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(spec));
    } catch (err) {
      logger.warn({ err }, 'Failed to load docs/openapi.yaml for Swagger UI');
    }
  }

  app.use((_req, res) => {
    sendError(res, 404, 'NOT_FOUND', 'Endpoint not found');
  });

  app.use(createErrorHandler(logger));

  return {
    app,
    registry,
    controller,
    timerService,
    eventBus,
    clock,
    start: async () => {
      await recoverAllJunctions(deps.pool, registry, junctionRepo, timerService, logger);
    },
    shutdown: () => {
      stopped = true;
      timerService.stopAll();
      controller.dispose();
    },
  };
}

function isRetryableTimerError(err: unknown): boolean {
  return (
    err instanceof DatabaseUnavailableError ||
    err instanceof ConcurrentModificationError ||
    isDbConnectionError(err)
  );
}
