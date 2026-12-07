import mqtt, { IClientOptions, MqttClient } from 'mqtt';
import pino from 'pino';
import { ZodError } from 'zod';
import { EventBus } from '../../application/EventBus.js';
import { JunctionRegistry } from '../../application/JunctionRegistry.js';
import { DatabaseUnavailableError } from '../../persistence/db.js';
import { TelemetryPayloadSchema } from '../http/schemas.js';
import { IngestResult, ingestTelemetryEvent } from '../telemetryIngest.js';

/**
 * MQTT transport (ARCH-1B, bonus). A second, optional transport next to REST:
 *
 *   in   {prefix}/junctions/{junctionId}/telemetry         one event or an array (QoS 1)
 *   out  {prefix}/junctions/{junctionId}/telemetry/result  per-event result (QoS 1)
 *   out  {prefix}/junctions/{junctionId}/state             latest snapshot (retained, QoS 1)
 *   out  {prefix}/junctions/{junctionId}/audit             each new audit record (QoS 0)
 *
 * Inbound events go through exactly the same validation + actor mailbox as
 * `POST /api/telemetry/events`, so INV/TEL rules cannot be bypassed. QoS 1 is
 * at-least-once: a redelivered message is absorbed by event_id dedupe (TEL-4).
 * Like REST, the adapter only carries vehicle telemetry; it never accepts
 * signal states (INV-3).
 */
export interface MqttAdapterOptions {
  url: string;
  topicPrefix?: string;
  clientId?: string;
  username?: string;
  password?: string;
  /** Publish snapshots and audit records. Default true. */
  publishState?: boolean;
}

export interface MqttResultMessage {
  status_code: number;
  event_id: string | null;
  [key: string]: unknown;
}

const JUNCTION_ID_RE = /^[a-z0-9-]{2,40}$/;

export class MqttAdapter {
  private client: MqttClient | null = null;
  private unsubscribeBus: (() => void) | null = null;
  private readonly prefix: string;

  constructor(
    private readonly registry: JunctionRegistry,
    private readonly eventBus: EventBus,
    private readonly options: MqttAdapterOptions,
    private readonly logger: pino.Logger
  ) {
    this.prefix = (options.topicPrefix ?? 'factoryflow').replace(/\/+$/, '');
  }

  get telemetryTopicFilter(): string {
    return `${this.prefix}/junctions/+/telemetry`;
  }

  topic(junctionId: string, kind: 'telemetry' | 'telemetry/result' | 'state' | 'audit'): string {
    return `${this.prefix}/junctions/${junctionId}/${kind}`;
  }

  /** Connects, subscribes, and starts publishing. Resolves once subscribed. */
  async start(): Promise<void> {
    const clientOptions: IClientOptions = {
      clientId: this.options.clientId ?? `factoryflow-core-${process.pid}`,
      username: this.options.username,
      password: this.options.password,
      // Persistent session: QoS 1 telemetry published while we were briefly
      // disconnected is delivered on reconnect.
      clean: false,
      reconnectPeriod: 2000,
      connectTimeout: 10_000,
    };

    const client = mqtt.connect(this.options.url, clientOptions);
    this.client = client;

    client.on('message', (topic, payload) => {
      void this.handleMessage(topic, payload).catch((err) => {
        this.logger.error({ err, topic }, 'MQTT message handling failed');
      });
    });
    client.on('reconnect', () => this.logger.warn('MQTT reconnecting'));
    client.on('error', (err) => this.logger.error({ err }, 'MQTT client error'));

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        client.removeListener('connect', onConnect);
        reject(err);
      };
      const onConnect = () => {
        client.removeListener('error', onError);
        resolve();
      };
      client.once('connect', onConnect);
      client.once('error', onError);
    });

    await client.subscribeAsync(this.telemetryTopicFilter, { qos: 1 });

    if (this.options.publishState !== false) {
      this.unsubscribeBus = this.eventBus.subscribeAll((junctionId, event) => {
        if (event.type === 'snapshot') {
          this.publishJson(this.topic(junctionId, 'state'), event.data, { qos: 1, retain: true });
        } else {
          this.publishJson(this.topic(junctionId, 'audit'), event.data, { qos: 0 });
        }
      });
    }

    this.logger.info(
      { url: redactUrl(this.options.url), subscribe: this.telemetryTopicFilter },
      'MQTT adapter connected'
    );
  }

  async stop(): Promise<void> {
    this.unsubscribeBus?.();
    this.unsubscribeBus = null;
    const client = this.client;
    this.client = null;
    if (client) await client.endAsync();
  }

  /** Handles one inbound telemetry message. Exposed for tests. */
  async handleMessage(topic: string, payload: Buffer): Promise<void> {
    const junctionId = this.junctionIdFromTopic(topic);
    if (!junctionId) {
      this.logger.warn({ topic }, 'Ignoring MQTT message on unexpected topic');
      return;
    }
    const resultTopic = this.topic(junctionId, 'telemetry/result');
    const reply = (msg: MqttResultMessage) => this.publishJson(resultTopic, msg, { qos: 1 });

    let raw: unknown;
    try {
      raw = JSON.parse(payload.toString('utf8'));
    } catch {
      reply(errorMessage(400, null, 'MALFORMED_JSON', 'Malformed JSON payload'));
      return;
    }

    const parsed = TelemetryPayloadSchema.safeParse(raw);
    if (!parsed.success) {
      reply(
        errorMessage(400, eventIdOf(raw), 'VALIDATION_ERROR', 'Telemetry validation failed', {
          issues: formatIssues(parsed.error),
        })
      );
      return;
    }

    const events = Array.isArray(parsed.data) ? parsed.data : [parsed.data];
    const rawEvents = Array.isArray(raw) ? (raw as unknown[]) : [raw];

    for (let i = 0; i < events.length; i += 1) {
      const event = events[i]!;
      // The topic names the junction; a payload for another junction is
      // rejected rather than silently routed elsewhere.
      if (event.junction_id !== junctionId) {
        reply(
          errorMessage(
            400,
            event.event_id,
            'JUNCTION_MISMATCH',
            `Payload junction_id "${event.junction_id}" does not match topic junction "${junctionId}"`
          )
        );
        continue;
      }
      try {
        reply(toResultMessage(await ingestTelemetryEvent(this.registry, event, rawEvents[i])));
      } catch (err) {
        if (err instanceof DatabaseUnavailableError) {
          // Nothing was committed; the sensor should resend the same event_id
          // (dedupe makes that safe), exactly as for REST 503.
          reply(
            errorMessage(503, event.event_id, 'DATABASE_UNAVAILABLE', err.message, {
              retryable: true,
            })
          );
          continue;
        }
        this.logger.error({ err, event_id: event.event_id }, 'MQTT telemetry ingestion failed');
        reply(
          errorMessage(500, event.event_id, 'INTERNAL_ERROR', 'An unexpected internal error occurred')
        );
      }
    }
  }

  private junctionIdFromTopic(topic: string): string | null {
    const head = `${this.prefix}/junctions/`;
    if (!topic.startsWith(head) || !topic.endsWith('/telemetry')) return null;
    const id = topic.slice(head.length, -'/telemetry'.length);
    return JUNCTION_ID_RE.test(id) ? id : null;
  }

  private publishJson(topic: string, body: unknown, opts: { qos: 0 | 1; retain?: boolean }): void {
    const client = this.client;
    if (!client) return;
    client.publish(topic, JSON.stringify(body), opts, (err) => {
      if (err) this.logger.warn({ err, topic }, 'MQTT publish failed');
    });
  }
}

function toResultMessage(result: IngestResult): MqttResultMessage {
  const { httpStatus, ...body } = result;
  // The snapshot is published on the state topic; keep results small.
  if ('junction' in body) delete (body as { junction?: unknown }).junction;
  return { status_code: httpStatus, ...body };
}

function errorMessage(
  statusCode: number,
  eventId: string | null,
  code: string,
  message: string,
  details?: Record<string, unknown>
): MqttResultMessage {
  return { status_code: statusCode, event_id: eventId, error: { code, message, details } };
}

function eventIdOf(raw: unknown): string | null {
  if (raw && typeof raw === 'object' && 'event_id' in raw) {
    const id = (raw as { event_id: unknown }).event_id;
    return typeof id === 'string' ? id : null;
  }
  return null;
}

function formatIssues(err: ZodError) {
  return err.issues.map((i) => ({ path: i.path.join('.'), code: i.code, message: i.message }));
}

function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return url;
  }
}
