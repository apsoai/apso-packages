# @apso/domain-events

Durable **domain-event spine** for NestJS + TypeORM — the standard
**transactional outbox** pattern, surfaced with generic domain-event naming.

State changes to opted-in entities write a `DomainEvent` row **in the same
transaction**; a self-contained relay drains pending rows and fans them out to
runtime-selected delivery destinations.

See the cross-language [`CONTRACT.md`](../../../CONTRACT.md) for the behavior all
language implementations honor (TypeScript is the reference).

## Install

```bash
npm install @apso/domain-events
```

Peer deps: `@nestjs/common`, `@nestjs/core`, `@nestjs/typeorm`, `typeorm`,
`rxjs`. Broker SDKs (`@nestjs/microservices` + `kafkajs`, `@aws-sdk/client-sqs`,
`@aws-sdk/client-eventbridge`, and `aws-msk-iam-sasl-signer-js` for Kafka
with MSK IAM auth) are **optional** and loaded lazily — a webhook-only
deployment needs none of them.

## Wire it up

```ts
import { DomainEventsModule } from '@apso/domain-events';
import { Product } from './product/product.entity';

@Module({
  imports: [
    DomainEventsModule.forRoot({
      entities: [Product], // the CLI-emitted manifest of opted-in entities
      // mapper?: MyDomainEventMapper,  // optional override
      // pollIntervalMs?: 5000,         // optional, default 5000
      // destinations?: [new MskDestination()], // optional custom transports
    }),
  ],
})
export class AppModule {}
```

`forRoot` is `@Global()`. The relay starts its own `setInterval` drain on
application bootstrap and clears it on shutdown — **no external scheduler
dependency**.

## Delivery destinations

Active destinations are the adapters `EVENTS_DESTINATION` selects at runtime
(comma-separated → fan-out), followed by any `destinations` passed to
`forRoot`. Unknown `EVENTS_DESTINATION` name → startup error.

| name | env | dependency |
|---|---|---|
| `webhook` | `EVENTS_WEBHOOK_URL`, `EVENTS_WEBHOOK_SECRET` | none (native fetch + crypto) |
| `kafka` | `EVENTS_KAFKA_BROKERS`, `EVENTS_KAFKA_TOPIC`, `EVENTS_KAFKA_AUTH` (`none` default, or `msk-iam`, which also needs `AWS_REGION`) | `@nestjs/microservices` + `kafkajs` (lazy), plus `aws-msk-iam-sasl-signer-js` (lazy, msk-iam only) |
| `sqs` | `AWS_REGION`, `EVENTS_SQS_QUEUE_URL` | `@aws-sdk/client-sqs` (lazy) |
| `eventbridge` | `AWS_REGION`, `EVENTS_EVENTBRIDGE_BUS` | `@aws-sdk/client-eventbridge` (lazy) |

The webhook adapter signs with [Standard Webhooks](https://www.standardwebhooks.com/)
(`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<sig>`).

### Kafka on Amazon MSK with IAM auth

Set `EVENTS_KAFKA_AUTH=msk-iam` to connect to an MSK cluster that uses IAM
access control. The client then connects over TLS with SASL OAUTHBEARER and
signs a new IAM token each time kafkajs authenticates.

```bash
npm install aws-msk-iam-sasl-signer-js

EVENTS_DESTINATION=kafka
EVENTS_KAFKA_BROKERS=b-1.mycluster.abc123.c2.kafka.us-east-1.amazonaws.com:9098,b-2.mycluster.abc123.c2.kafka.us-east-1.amazonaws.com:9098
EVENTS_KAFKA_TOPIC=domain-events
EVENTS_KAFKA_AUTH=msk-iam
AWS_REGION=us-east-1
```

- `EVENTS_KAFKA_BROKERS` is the cluster's IAM bootstrap broker list, on port
  9098.
- The signer reads credentials from the default AWS credential chain, so the
  service's role needs permission to connect to the cluster and write to the
  topic.
- The client is producer-only, so the role needs no consumer-group permissions.
- `EVENTS_KAFKA_AUTH` is case-sensitive. Any value other than `none`,
  `msk-iam` or empty fails the send with an error that lists the valid values.

### Custom destinations

Pass your own `DeliveryDestination` instances to
`forRoot({ destinations: [...] })` to deliver over a transport the library does
not ship. They are appended after the env-selected adapters.

- The instances are built by you outside Nest DI, so you own their connect and
  disconnect.
- If `EVENTS_DESTINATION` is also set, both sets receive every event, and the
  dedupe rule below applies.
- To use only the custom set, leave `EVENTS_DESTINATION` unset. Gate the option
  in code per environment when needed.

### Kafka message format

Each Kafka message value is a JSON object with exactly four fields:

| field | type |
|---|---|
| `id` | string, the event id (dedupe on it) |
| `type` | string, for example `product.created` |
| `payload` | object, the event payload |
| `created_at` | string, ISO 8601 |

The relay's own fields `status`, `attempts` and `publishedAt` are never
published.

**Breaking change.** Earlier versions published the whole stored row. A
consumer that read `status`, `attempts` or `publishedAt` must stop. During a
rollout or a replay a topic can hold both the old full-row messages and the new
envelope, so consumers should read only the four fields above. The Python and
Go Kafka adapters still publish the full row, so a topic with producers in more
than one language receives both shapes.

By default a message has no key. To set one, register your own
`KafkaDestination` with a `key` function:

```ts
import { DomainEventsModule, KafkaDestination } from '@apso/domain-events';
import { Product } from './product/product.entity';

const kafka = new KafkaDestination({
  key: (event) => {
    const organizationId = event.payload.organizationId;
    if (typeof organizationId !== 'string' || organizationId.length === 0) {
      throw new Error(`event ${event.id} has no organizationId`);
    }
    return organizationId;
  },
});

@Module({
  imports: [
    DomainEventsModule.forRoot({
      entities: [Product],
      destinations: [kafka],
    }),
  ],
})
export class AppModule {}
```

- The key function must return a non-empty string. Any other result, or a
  throw, fails the send before anything is published, and the relay retries
  the event.
- Remove `kafka` from `EVENTS_DESTINATION` when you register a keyed instance,
  and keep any other names there. Otherwise the env-built unkeyed adapter
  publishes a second copy of every event. The keyed instance still reads
  `EVENTS_KAFKA_BROKERS` and `EVENTS_KAFKA_TOPIC`, so keep those set.
- A key gives partition affinity for one topic with a fixed partition count.
  It does not guarantee order: a retried event can still arrive after a newer
  event with the same key.

## Duplicates — consumer-side dedupe is MANDATORY with multiple destinations

Delivery is at-least-once and tracked at the **event grain** (a single
`events.status`), NOT per (event × destination). With more than one active
destination, a failure in any one destination retries the **whole** event, so
healthy destinations receive it **again** on every retry. Consumers MUST dedupe
on `event.id` whenever multiple destinations are active. (A single destination —
the common case — never duplicates beyond ordinary at-least-once.)
