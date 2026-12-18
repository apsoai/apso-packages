// Scenarios from features/108.feature and features/107.feature. The fake '@nestjs/microservices' records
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

const mockGenerateAuthToken = jest.fn();
// When set, require('aws-msk-iam-sasl-signer-js') throws this error.
let mockSignerLoadError: Error | undefined;

jest.mock(
  'aws-msk-iam-sasl-signer-js',
  () => {
    if (mockSignerLoadError) {
      throw mockSignerLoadError;
    }
    return { generateAuthToken: mockGenerateAuthToken };
  },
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
  delete process.env.EVENTS_KAFKA_AUTH;
  delete process.env.AWS_REGION;
  mockGenerateAuthToken.mockReset();
  mockSignerLoadError = undefined;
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

// Returns a KafkaDestination whose require('aws-msk-iam-sasl-signer-js')
// throws `error`. resetModules drops the cached signer so the next require
// runs the mock factory again.
function destinationWithSignerError(error: Error): KafkaDestination {
  mockSignerLoadError = error;
  jest.resetModules();
  return new KafkaDestination();
}

function moduleNotFound(message: string): Error & { code?: string } {
  const err = new Error(message) as Error & { code?: string };
  err.code = 'MODULE_NOT_FOUND';
  return err;
}

function signerNotFound(): Error {
  const err = new Error(
    "Cannot find module 'aws-msk-iam-sasl-signer-js' from 'kafka.destination.ts'",
  ) as Error & { code?: string };
  err.code = 'MODULE_NOT_FOUND';
  return err;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createdOptions(): any {
  expect(mockCreate).toHaveBeenCalledTimes(1);
  return mockCreate.mock.calls[0][0];
}

describe('KafkaDestination auth (EVENTS_KAFKA_AUTH)', () => {
  beforeEach(() => {
    process.env.EVENTS_KAFKA_TOPIC = 'domain-events';
  });

  it('[107.1] connects with SASL OAUTHBEARER when EVENTS_KAFKA_AUTH is msk-iam', async () => {
    process.env.EVENTS_KAFKA_AUTH = 'msk-iam';
    process.env.AWS_REGION = 'us-east-1';
    mockGenerateAuthToken
      .mockResolvedValueOnce({ token: 'tok-1' })
      .mockResolvedValueOnce({ token: 'tok-2' });

    await new KafkaDestination().send(pendingEvent());

    const created = createdOptions();
    expect(created.transport).toBe('KAFKA');
    expect(created.options.client.brokers).toEqual(['localhost:9092']);
    expect(created.options.client.sasl.mechanism).toBe('oauthbearer');
    expect(created.options.producerOnlyMode).toBe(true);
    expect(mockGenerateAuthToken).not.toHaveBeenCalled();

    const provider = created.options.client.sasl.oauthBearerProvider;
    await expect(provider()).resolves.toEqual({ value: 'tok-1' });
    await expect(provider()).resolves.toEqual({ value: 'tok-2' });
    expect(mockGenerateAuthToken).toHaveBeenCalledTimes(2);
    expect(mockGenerateAuthToken).toHaveBeenNthCalledWith(1, {
      region: 'us-east-1',
    });
    expect(mockGenerateAuthToken).toHaveBeenNthCalledWith(2, {
      region: 'us-east-1',
    });

    expect(emitted().topic).toBe('domain-events');
  });

  it('[107.2] connects with brokers only when EVENTS_KAFKA_AUTH is unset', async () => {
    const destination = destinationWithSignerError(signerNotFound());

    await destination.send(pendingEvent());

    expect(createdOptions()).toStrictEqual({
      transport: 'KAFKA',
      options: { client: { brokers: ['localhost:9092'] } },
    });
    expect(emitted().topic).toBe('domain-events');
  });

  it('[107.3] connects with brokers only when EVENTS_KAFKA_AUTH is none', async () => {
    process.env.EVENTS_KAFKA_AUTH = 'none';
    const destination = destinationWithSignerError(signerNotFound());

    await destination.send(pendingEvent());

    expect(createdOptions()).toStrictEqual({
      transport: 'KAFKA',
      options: { client: { brokers: ['localhost:9092'] } },
    });
    expect(emitted().topic).toBe('domain-events');
  });

  it('[107.4] turns TLS on whenever msk-iam auth is selected', async () => {
    process.env.EVENTS_KAFKA_AUTH = 'msk-iam';
    process.env.AWS_REGION = 'eu-west-1';
    mockGenerateAuthToken.mockResolvedValue({ token: 'tok-1' });

    await new KafkaDestination().send(pendingEvent());

    const { client } = createdOptions().options;
    expect(client.ssl).toBe(true);
    expect(client.sasl.mechanism).toBe('oauthbearer');
    expect(Object.keys(client.sasl).sort()).toEqual([
      'mechanism',
      'oauthBearerProvider',
    ]);
    expect(client).not.toHaveProperty('username');
    expect(client).not.toHaveProperty('password');
    expect(client.sasl).not.toHaveProperty('username');
    expect(client.sasl).not.toHaveProperty('password');
  });

  it('[107.5] rejects an unknown EVENTS_KAFKA_AUTH value with an error that lists the valid values', async () => {
    process.env.EVENTS_KAFKA_AUTH = 'scram';
    await expect(new KafkaDestination().send(pendingEvent())).rejects.toThrow(
      "EVENTS_KAFKA_AUTH 'scram' is not a known auth mode. Valid values: [none, msk-iam]",
    );
    expectNoClientActivity();

    process.env.EVENTS_KAFKA_AUTH = 'MSK-IAM';
    await expect(new KafkaDestination().send(pendingEvent())).rejects.toThrow(
      "EVENTS_KAFKA_AUTH 'MSK-IAM' is not a known auth mode",
    );
    expectNoClientActivity();
  });

  it('[107.7] rejects msk-iam when AWS_REGION is not set with an error that names AWS_REGION', async () => {
    process.env.EVENTS_KAFKA_AUTH = 'msk-iam';
    mockGenerateAuthToken.mockResolvedValue({ token: 'tok-1' });

    await expect(new KafkaDestination().send(pendingEvent())).rejects.toThrow(
      'AWS_REGION',
    );
    expect(mockGenerateAuthToken).not.toHaveBeenCalled();
    expectNoClientActivity();

    process.env.AWS_REGION = '   ';
    await expect(new KafkaDestination().send(pendingEvent())).rejects.toThrow(
      'AWS_REGION',
    );
    expect(mockGenerateAuthToken).not.toHaveBeenCalled();
    expectNoClientActivity();
  });

  it('[107.8] treats an empty or blank EVENTS_KAFKA_AUTH as none', async () => {
    const brokersOnly = {
      transport: 'KAFKA',
      options: { client: { brokers: ['localhost:9092'] } },
    };

    process.env.EVENTS_KAFKA_AUTH = '';
    await new KafkaDestination().send(pendingEvent());
    expect(createdOptions()).toStrictEqual(brokersOnly);
    expect(emitted().topic).toBe('domain-events');

    mockCreate.mockClear();
    process.env.EVENTS_KAFKA_AUTH = '  ';
    await new KafkaDestination().send(pendingEvent());
    expect(createdOptions()).toStrictEqual(brokersOnly);
  });

  it('[107.9] creates the client after a config error is fixed', async () => {
    process.env.EVENTS_KAFKA_AUTH = 'msk-iam';
    mockGenerateAuthToken.mockResolvedValue({ token: 'tok-1' });
    const destination = new KafkaDestination();

    await expect(destination.send(pendingEvent())).rejects.toThrow(
      'AWS_REGION',
    );
    expectNoClientActivity();

    process.env.AWS_REGION = 'us-east-1';
    await destination.send(pendingEvent());

    expect(createdOptions().options.client.ssl).toBe(true);
    expect(emitted().topic).toBe('domain-events');
  });

  it('[107.10] keeps the original error when the signer is installed but fails to load', async () => {
    process.env.EVENTS_KAFKA_AUTH = 'msk-iam';
    process.env.AWS_REGION = 'us-east-1';
    const destination = destinationWithSignerError(
      new Error('Unexpected token in signer'),
    );

    const error = await destination.send(pendingEvent()).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('Unexpected token in signer');
    expect((error as Error).message).not.toContain(
      'npm install aws-msk-iam-sasl-signer-js',
    );
    expectNoClientActivity();
  });
it('[116.1] reports the install command when the signer package is absent', async () => {
    process.env.EVENTS_KAFKA_AUTH = 'msk-iam';
    process.env.AWS_REGION = 'us-east-1';
    const destination = destinationWithSignerError(
      moduleNotFound(
        "Cannot find module 'aws-msk-iam-sasl-signer-js' from 'kafka.destination.ts'",
      ),
    );

    await expect(destination.send(pendingEvent())).rejects.toThrow(
      'npm install aws-msk-iam-sasl-signer-js',
    );
    expectNoClientActivity();
  });

  it('[116.2] keeps the original error when a dependency of the signer is absent', async () => {
    process.env.EVENTS_KAFKA_AUTH = 'msk-iam';
    process.env.AWS_REGION = 'us-east-1';
    const message =
      "Cannot find module '@aws-sdk/credential-providers'\nRequire stack:\n- /app/node_modules/aws-msk-iam-sasl-signer-js/dist/cjs/index.js";
    const originalError = moduleNotFound(message);
    const destination = destinationWithSignerError(originalError);

    await expect(destination.send(pendingEvent())).rejects.toBe(originalError);
    expect(originalError.code).toBe('MODULE_NOT_FOUND');
    expect(originalError.message).toBe(message);
    expect(originalError.message).not.toContain(
      'npm install aws-msk-iam-sasl-signer-js',
    );
    expectNoClientActivity();
  });

  it('[116.3] reports the install command for the Node message format with a require stack', async () => {
    process.env.EVENTS_KAFKA_AUTH = 'msk-iam';
    process.env.AWS_REGION = 'us-east-1';
    const destination = destinationWithSignerError(
      moduleNotFound(
        "Cannot find module 'aws-msk-iam-sasl-signer-js'\nRequire stack:\n- /app/node_modules/@apso/domain-events/dist/destinations/kafka.destination.js",
      ),
    );

    await expect(destination.send(pendingEvent())).rejects.toThrow(
      'npm install aws-msk-iam-sasl-signer-js',
    );
    expectNoClientActivity();
  });

  it('[116.4] keeps the original error when the first line names the signer only as the caller', async () => {
    process.env.EVENTS_KAFKA_AUTH = 'msk-iam';
    process.env.AWS_REGION = 'us-east-1';
    const originalError = moduleNotFound(
      "Cannot find module '@aws-sdk/credential-providers' from 'aws-msk-iam-sasl-signer-js'",
    );
    const destination = destinationWithSignerError(originalError);

    await expect(destination.send(pendingEvent())).rejects.toBe(originalError);
    expect(originalError.message).not.toContain(
      'npm install aws-msk-iam-sasl-signer-js',
    );
    expectNoClientActivity();
  });
});
