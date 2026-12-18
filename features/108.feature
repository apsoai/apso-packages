@issue-108
Feature: KafkaDestination publishes a keyed envelope instead of the stored row
  As a service developer consuming domain events from Kafka
  I want each message to carry only the event fields and an optional key I choose
  So that consumers never see relay bookkeeping and events with the same key go to the same partition

  Background:
    Given EVENTS_KAFKA_BROKERS is "localhost:9092"
    And a fake Kafka client from '@nestjs/microservices' that records each create, connect and emit

  @api @smoke @positive
  Scenario: [108.1] Publish only id, type, payload and created_at for an event
    Given EVENTS_KAFKA_TOPIC is "domain-events"
    And a pending event with id "evt", type "product.created", payload {"sku":"abc"}, attempts 2, publishedAt "2026-01-02T03:05:00.000Z" and created_at "2026-01-02T03:04:05.000Z"
    When a KafkaDestination built with no options sends event "evt"
    Then the client emits once to topic "domain-events"
    And the emitted message value is exactly {"id":"evt","type":"product.created","payload":{"sku":"abc"},"created_at":"2026-01-02T03:04:05.000Z"}
    And the emitted message value has no "status", "attempts" or "publishedAt" field
    And Nest's KafkaRequestSerializer turns the emitted message into the value string '{"id":"evt","type":"product.created","payload":{"sku":"abc"},"created_at":"2026-01-02T03:04:05.000Z"}'

  @api @critical @positive
  Scenario: [108.2] Set the message key from the key selector
    Given EVENTS_KAFKA_TOPIC is "domain-events"
    And a pending event with id "evt" and payload {"productId":"p-42"}
    When a KafkaDestination built with key (event) => String(event.payload.productId) sends event "evt"
    Then the key selector is called once with event "evt"
    And the emitted message key is "p-42"
    And the emitted message value is the four-field envelope of event "evt"
    And Nest's KafkaRequestSerializer keeps key "p-42" on the serialized message

  @api @regression @edge-case
  Scenario: [108.3] Publish without a key when no key selector is configured
    Given EVENTS_KAFKA_TOPIC is "domain-events"
    And a pending event with id "evt"
    When a KafkaDestination built with no options sends event "evt"
    Then the emitted message has no "key" property
    And the emitted message value is the four-field envelope of event "evt"
    When a KafkaDestination built with options {key: undefined} sends event "evt"
    Then the emitted message has no "key" property

  @api @critical @negative
  Scenario: [108.4] Fail the send when the key selector throws
    Given EVENTS_KAFKA_TOPIC is "domain-events"
    And a pending event with id "evt"
    When a new KafkaDestination built with a key selector that throws "no tenant on event" sends event "evt"
    Then the send rejects with the same error object the key selector threw
    And no client is created, connected or emitted to

  @api @regression @negative
  Scenario: [108.5] Reject a send when EVENTS_KAFKA_TOPIC is not set
    Given EVENTS_KAFKA_TOPIC is unset
    And a pending event with id "evt"
    When a new KafkaDestination built with key (event) => event.id sends event "evt"
    Then it throws an error containing "EVENTS_KAFKA_TOPIC is not set"
    And the key selector is not called
    And no client is created, connected or emitted to

  @api @regression @edge-case
  Scenario: [108.6] Fail the send when the key selector returns an empty or non-string key
    Given EVENTS_KAFKA_TOPIC is "domain-events"
    And a pending event with id "evt"
    When a new KafkaDestination built with a key selector that returns "" sends event "evt"
    Then it throws an error containing "Kafka key selector must return a non-empty string"
    And no client is created, connected or emitted to
    When a new KafkaDestination built with a key selector that returns undefined sends event "evt"
    Then it throws an error containing "Kafka key selector must return a non-empty string"
    And no client is created, connected or emitted to
