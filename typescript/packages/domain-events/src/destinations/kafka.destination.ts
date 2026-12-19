import { DomainEvent } from '../domain-event.entity';
import { DeliveryDestination } from './delivery-destination';

const KAFKA_AUTH_MODES = ['none', 'msk-iam'] as const;
type KafkaAuthMode = (typeof KAFKA_AUTH_MODES)[number];

const MSK_IAM_SIGNER = 'aws-msk-iam-sasl-signer-js';
const MSK_IAM_SIGNER_NOT_FOUND =
  /^Cannot find module ['"]aws-msk-iam-sasl-signer-js['"](\s|$)/;

/**
 * The Kafka message value: the event fields a consumer needs, with
 * `created_at` as an ISO 8601 string. Relay bookkeeping (`status`,
 * `attempts`, `publishedAt`) is never published.
 */
export interface KafkaEventEnvelope {
  id: string;
  type: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface KafkaDestinationOptions {
  /**
   * Returns the Kafka message key for an event, so events with the same key go
   * to the same partition. It must return a non-empty string. A throw fails
   * the send, and the relay retries the event.
   */
  key?: (event: DomainEvent) => string;
}

/**
 * KafkaDestination emits each domain event onto a Kafka topic using the
 * idiomatic `@nestjs/microservices` ClientProxy.
 *
 * The message value is a {@link KafkaEventEnvelope} (`id`, `type`,
 * `payload`, `created_at`), never the stored row. When
 * `options.key` is set, its result is the message key; otherwise the message
 * has no key.
 *
 * `@nestjs/microservices`, `kafkajs` and `rxjs` are loaded LAZILY (require) so
 * they are only needed when this destination is actually activated at runtime
 * (EVENTS_DESTINATION=kafka). Install them in the deploying service:
 * `npm install @nestjs/microservices kafkajs rxjs`.
 *
 * Env:
 *   EVENTS_KAFKA_BROKERS — comma-separated broker list (required)
 *   EVENTS_KAFKA_TOPIC   — topic to emit to (required)
 *   EVENTS_KAFKA_AUTH    — `none` or `msk-iam` (optional, default `none`).
 *                          `msk-iam` connects to Amazon MSK with TLS and SASL
 *                          OAUTHBEARER, using a fresh IAM token on every
 *                          authentication.
 *   AWS_REGION           — region for the MSK IAM token (required for msk-iam)
 *
 * `msk-iam` also needs the signer, loaded lazily:
 * `npm install aws-msk-iam-sasl-signer-js`.
 */
export class KafkaDestination implements DeliveryDestination {
  readonly name = 'kafka';

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private client?: any;
  private connected = false;

  constructor(private readonly options: KafkaDestinationOptions = {}) {}

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private loadDep(pkg: string): any {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
      return require(pkg);
    } catch {
      throw new Error(
        "EVENTS_DESTINATION=kafka requires '@nestjs/microservices', 'kafkajs' " +
          "and 'rxjs' — run `npm install @nestjs/microservices kafkajs rxjs`",
      );
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private getClient(): any {
    if (!this.client) {
      const brokers = (process.env.EVENTS_KAFKA_BROKERS ?? '')
        .split(',')
        .map((broker) => broker.trim())
        .filter(Boolean);
      if (brokers.length === 0) {
        throw new Error('EVENTS_KAFKA_BROKERS is not set');
      }
      const auth = readAuthMode();
      if (auth === 'msk-iam') {
        const region = (process.env.AWS_REGION ?? '').trim();
        if (!region) {
          throw new Error(
            'EVENTS_KAFKA_AUTH=msk-iam requires AWS_REGION to be set',
          );
        }
        const { generateAuthToken } = loadMskIamSigner();
        const { ClientProxyFactory, Transport } = this.loadDep(
          '@nestjs/microservices',
        );
        this.client = ClientProxyFactory.create({
          transport: Transport.KAFKA,
          options: {
            client: {
              brokers,
              ssl: true,
              sasl: {
                mechanism: 'oauthbearer',
                // A new token on every call: MSK IAM tokens expire, and
                // kafkajs calls the provider again on re-authentication.
                oauthBearerProvider: async () => ({
                  value: (await generateAuthToken({ region })).token,
                }),
              },
            },
            // Publish only, so connect() starts no consumer that would need
            // consumer-group permissions.
            producerOnlyMode: true,
          },
        });
      } else {
        const { ClientProxyFactory, Transport } = this.loadDep(
          '@nestjs/microservices',
        );
        this.client = ClientProxyFactory.create({
          transport: Transport.KAFKA,
          options: { client: { brokers } },
        });
      }
    }
    return this.client;
  }

  async send(event: DomainEvent): Promise<void> {
    if (!process.env.EVENTS_KAFKA_TOPIC) {
      throw new Error('EVENTS_KAFKA_TOPIC is not set');
    }
    const topic = process.env.EVENTS_KAFKA_TOPIC;
    const value: KafkaEventEnvelope = {
      id: event.id,
      type: event.type,
      payload: event.payload,
      created_at:
        event.created_at instanceof Date
          ? event.created_at.toISOString()
          : String(event.created_at),
    };
    const message: { key?: string; value: KafkaEventEnvelope } = { value };
    if (this.options.key !== undefined) {
      const key: unknown = this.options.key(event);
      if (typeof key !== 'string' || key.length === 0) {
        throw new TypeError('Kafka key selector must return a non-empty string');
      }
      message.key = key;
    }
    const { lastValueFrom } = this.loadDep('rxjs');
    const client = this.getClient();
    if (!this.connected) {
      await client.connect();
      this.connected = true;
    }
    await lastValueFrom(client.emit(topic, message));
  }
}

function readAuthMode(): KafkaAuthMode {
  const raw = (process.env.EVENTS_KAFKA_AUTH ?? '').trim();
  if (raw === '') {
    return 'none';
  }
  if (!(KAFKA_AUTH_MODES as readonly string[]).includes(raw)) {
    throw new Error(
      `EVENTS_KAFKA_AUTH '${raw}' is not a known auth mode. ` +
        `Valid values: [${KAFKA_AUTH_MODES.join(', ')}]`,
    );
  }
  return raw as KafkaAuthMode;
}

interface MskIamSigner {
  generateAuthToken(options: { region: string }): Promise<{ token: string }>;
}

function loadMskIamSigner(): MskIamSigner {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    return require(MSK_IAM_SIGNER);
  } catch (err) {
    const e = err as { code?: unknown; message?: unknown };
    if (typeof e?.message !== 'string') throw err;
    // Node appends a "Require stack" after the first line. That stack names
    // the signer path when a dependency of the signer is absent, so check
    // only the first line for the signer as the missing module.
    const firstLine = e.message.split(/\r?\n/)[0];
    if (
      e.code === 'MODULE_NOT_FOUND' &&
      MSK_IAM_SIGNER_NOT_FOUND.test(firstLine)
    ) {
      throw new Error(
        `EVENTS_KAFKA_AUTH=msk-iam requires '${MSK_IAM_SIGNER}' — ` +
          `run \`npm install ${MSK_IAM_SIGNER}\``,
      );
    }
    throw err;
  }
}
