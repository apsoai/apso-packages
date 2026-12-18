// Scenarios from features/108.feature. The fake '@nestjs/microservices' records
// each client create, connect and emit; the real KafkaRequestSerializer is
// loaded with jest.requireActual to check the serialized Kafka message.

const mockConnect = jest.fn();
const mockEmit = jest.fn();
const mockCreate = jest.fn();

jest.mock(
  '@nestjs/microservices',
  () => ({
    Transport: { KAFKA: 'KAFKA' },
    ClientProxyFactory: { create: mockCreate },
  }),
  { virtual: true },
);

import { of } from 'rxjs';
import { DomainEvent } from '../domain-event.entity';
import {
  KafkaDestination,
  KafkaDestinationOptions,
  KafkaEventEnvelope,
} from './kafka.destination';

const OLD_ENV = process.env;

beforeEach(() => {
  process.env = { ...OLD_ENV };
  process.env.EVENTS_KAFKA_BROKERS = 'localhost:9092';
  mockConnect.mockReset().mockResolvedValue(undefined);
  mockEmit.mockReset().mockImplementation(() => of(undefined));
  mockCreate
    .mockReset()
    .mockImplementation(() => ({ connect: mockConnect, emit: mockEmit }));
});

afterEach(() => {
  process.env = OLD_ENV;
});

function pendingEvent(overrides: Partial<DomainEvent> = {}): DomainEvent {
  return {
    id: 'evt',
    type: 'product.created',
    payload: { sku: 'abc' },
    status: 'pending',
    attempts: 0,
    created_at: new Date('2026-01-02T03:04:05.000Z'),
    publishedAt: null,
    ...overrides,
  } as DomainEvent;
}

function envelopeOf(event: DomainEvent): KafkaEventEnvelope {
  return {
    id: event.id,
    type: event.type,
    payload: event.payload,
    created_at: event.created_at.toISOString(),
  };
}

function serialize(message: unknown): Record<string, unknown> {
  // The package root is a virtual mock above, so load the real serializer by
  // its own module path.
  const { KafkaRequestSerializer } = jest.requireActual(
    '@nestjs/microservices/serializers/kafka-request.serializer',
  );
  return new KafkaRequestSerializer().serialize(message);
}

function emitted(): { topic: string; message: Record<string, unknown> } {
  expect(mockEmit).toHaveBeenCalledTimes(1);
  const [topic, message] = mockEmit.mock.calls[0];
  return { topic, message };
}

function expectNoClientActivity(): void {
  expect(mockCreate).not.toHaveBeenCalled();
  expect(mockConnect).not.toHaveBeenCalled();
  expect(mockEmit).not.toHaveBeenCalled();
}

describe('KafkaDestination message format', () => {
  it('[108.1] publishes only id, type, payload and created_at', async () => {
    process.env.EVENTS_KAFKA_TOPIC = 'domain-events';
    const event = pendingEvent({
      attempts: 2,
      publishedAt: new Date('2026-01-02T03:05:00.000Z'),
    });

    await new KafkaDestination().send(event);

    const { topic, message } = emitted();
    expect(topic).toBe('domain-events');
    expect(message.value).toStrictEqual({
      id: 'evt',
      type: 'product.created',
      payload: { sku: 'abc' },
      created_at: '2026-01-02T03:04:05.000Z',
    });
    const value = message.value as Record<string, unknown>;
    expect(value).not.toHaveProperty('status');
    expect(value).not.toHaveProperty('attempts');
    expect(value).not.toHaveProperty('publishedAt');

    const serialized = serialize(message);
    expect(serialized.value).toBe(
      '{"id":"evt","type":"product.created","payload":{"sku":"abc"},"created_at":"2026-01-02T03:04:05.000Z"}',
    );
  });

  it('[108.2] sets the message key from the key selector', async () => {
    process.env.EVENTS_KAFKA_TOPIC = 'domain-events';
    const event = pendingEvent({ payload: { productId: 'p-42' } });
    const key = jest.fn((e: DomainEvent) => String(e.payload.productId));

    await new KafkaDestination({ key }).send(event);

    expect(key).toHaveBeenCalledTimes(1);
    expect(key).toHaveBeenCalledWith(event);
    const { message } = emitted();
    expect(message.key).toBe('p-42');
    expect(message.value).toStrictEqual(envelopeOf(event));
    expect(serialize(message).key).toBe('p-42');
  });

  it('[108.3] publishes without a key when no key selector is configured', async () => {
    process.env.EVENTS_KAFKA_TOPIC = 'domain-events';
    const event = pendingEvent();

    await new KafkaDestination().send(event);
    let { message } = emitted();
    expect(message).not.toHaveProperty('key');
    expect(message.value).toStrictEqual(envelopeOf(event));

    mockEmit.mockClear();
    const options: KafkaDestinationOptions = { key: undefined };
    await new KafkaDestination(options).send(event);
    ({ message } = emitted());
    expect(message).not.toHaveProperty('key');
  });

  it('[108.4] fails the send when the key selector throws', async () => {
    process.env.EVENTS_KAFKA_TOPIC = 'domain-events';
    const thrown = new Error('no tenant on event');
    const destination = new KafkaDestination({
      key: () => {
        throw thrown;
      },
    });

    await expect(destination.send(pendingEvent())).rejects.toBe(thrown);
    expectNoClientActivity();
  });

  it('[108.5] rejects a send when EVENTS_KAFKA_TOPIC is not set', async () => {
    delete process.env.EVENTS_KAFKA_TOPIC;
    const key = jest.fn((e: DomainEvent) => e.id);

    await expect(
      new KafkaDestination({ key }).send(pendingEvent()),
    ).rejects.toThrow('EVENTS_KAFKA_TOPIC is not set');
    expect(key).not.toHaveBeenCalled();
    expectNoClientActivity();
  });

  it('[108.6] fails the send when the key selector returns an empty or non-string key', async () => {
    process.env.EVENTS_KAFKA_TOPIC = 'domain-events';

    await expect(
      new KafkaDestination({ key: () => '' }).send(pendingEvent()),
    ).rejects.toThrow('Kafka key selector must return a non-empty string');
    expectNoClientActivity();

    await expect(
      new KafkaDestination({
        key: () => undefined as unknown as string,
      }).send(pendingEvent()),
    ).rejects.toThrow('Kafka key selector must return a non-empty string');
    expectNoClientActivity();
  });
});
