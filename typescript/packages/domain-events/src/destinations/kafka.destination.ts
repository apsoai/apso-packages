import { DomainEvent } from '../domain-event.entity';
import { DeliveryDestination } from './delivery-destination';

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
      const { ClientProxyFactory, Transport } = this.loadDep(
        '@nestjs/microservices',
      );
      this.client = ClientProxyFactory.create({
        transport: Transport.KAFKA,
        options: { client: { brokers } },
      });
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
