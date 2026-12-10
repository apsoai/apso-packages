import { FactoryProvider, Provider } from '@nestjs/common';
import { DomainEventsModule } from './domain-events.module';
import {
  DeliveryDestination,
  DOMAIN_EVENT_DESTINATIONS,
  SqsDestination,
  WebhookDestination,
} from './destinations';

/** Resolves the DOMAIN_EVENT_DESTINATIONS provider the way Nest would. */
function resolveDestinations(
  destinations?: DeliveryDestination[],
): DeliveryDestination[] {
  const mod = DomainEventsModule.forRoot(
    destinations === undefined ? { entities: [] } : { entities: [], destinations },
  );
  const provider = (mod.providers as Provider[]).find(
    (p) => typeof p === 'object' && 'provide' in p && p.provide === DOMAIN_EVENT_DESTINATIONS,
  ) as FactoryProvider<DeliveryDestination[]>;
  return provider.useFactory() as DeliveryDestination[];
}

describe('DomainEventsModule.forRoot destinations', () => {
  const OLD_ENV = process.env;
  const msk: DeliveryDestination = { name: 'msk', send: jest.fn() };

  beforeEach(() => {
    process.env = { ...OLD_ENV };
  });

  afterEach(() => {
    process.env = OLD_ENV;
  });

  it('[12.1] appends custom destinations after env-selected ones', () => {
    process.env.EVENTS_DESTINATION = 'webhook';
    const ds = resolveDestinations([msk]);
    expect(ds).toHaveLength(2);
    expect(ds[0]).toBeInstanceOf(WebhookDestination);
    expect(ds[1]).toBe(msk);
  });

  it('[12.2] uses only the custom set when EVENTS_DESTINATION is unset', () => {
    delete process.env.EVENTS_DESTINATION;
    expect(resolveDestinations([msk])).toEqual([msk]);
  });

  it('[12.3] keeps env-only selection when destinations is omitted', () => {
    process.env.EVENTS_DESTINATION = 'webhook,sqs';
    const ds = resolveDestinations();
    expect(ds).toHaveLength(2);
    expect(ds[0]).toBeInstanceOf(WebhookDestination);
    expect(ds[1]).toBeInstanceOf(SqsDestination);
  });

  it('[12.4] still throws on an unknown EVENTS_DESTINATION name with custom destinations', () => {
    process.env.EVENTS_DESTINATION = 'carrier-pigeon';
    expect(() => resolveDestinations([msk])).toThrow(/not a known destination/);
  });

  it('[12.5] resolves to an empty list for destinations [] with EVENTS_DESTINATION unset', () => {
    delete process.env.EVENTS_DESTINATION;
    expect(resolveDestinations([])).toEqual([]);
  });
});
