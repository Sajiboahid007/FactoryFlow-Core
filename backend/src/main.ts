import dotenv from 'dotenv';
import pino from 'pino';
import { createPool } from './persistence/db.js';
import { createServerRuntime } from './transport/http/app.js';
import { MqttAdapter } from './transport/mqtt/MqttAdapter.js';

dotenv.config();

const logger = pino({ level: process.env.LOG_LEVEL ?? 'info' });

async function main() {
  const port = Number(process.env.PORT ?? 4000);
  const databaseUrl = process.env.DATABASE_URL;

  if (!databaseUrl) {
    logger.error('DATABASE_URL environment variable is required');
    process.exit(1);
  }

  const ssl = process.env.DATABASE_SSL !== 'false';
  const poolMax = Number(process.env.DB_POOL_MAX ?? 10);
  const pool = createPool({ connectionString: databaseUrl, ssl, max: poolMax });

  const runtime = createServerRuntime({
    pool,
    corsOrigin: process.env.CORS_ORIGIN ?? 'http://localhost:4200',
    logger,
  });

  await runtime.start();

  const server = runtime.app.listen(port, () => {
    logger.info({ port }, 'FactoryFlow Core backend listening');
  });

  // Optional MQTT transport (ARCH-1B). Enabled only when MQTT_URL is set.
  // Started in the background: an unreachable broker must not stop REST.
  let mqttAdapter: MqttAdapter | null = null;
  if (process.env.MQTT_URL) {
    mqttAdapter = new MqttAdapter(
      runtime.registry,
      runtime.eventBus,
      {
        url: process.env.MQTT_URL,
        topicPrefix: process.env.MQTT_TOPIC_PREFIX,
        clientId: process.env.MQTT_CLIENT_ID,
        username: process.env.MQTT_USERNAME,
        password: process.env.MQTT_PASSWORD,
      },
      logger
    );
    mqttAdapter.start().catch((err) => {
      logger.error({ err }, 'MQTT adapter failed to start; REST API continues without MQTT');
    });
  }

  const gracefulShutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutting down backend...');
    runtime.shutdown();
    await mqttAdapter?.stop().catch(() => undefined);
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  };

  process.on('SIGINT', () => void gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
}

main().catch((err) => {
  logger.error({ err }, 'Fatal error during backend startup');
  process.exit(1);
});
