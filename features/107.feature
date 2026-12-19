@issue-107
Feature: KafkaDestination connects to Amazon MSK with IAM auth
  As a service developer publishing domain events to Amazon MSK
  I want KafkaDestination to connect with TLS and SASL OAUTHBEARER when EVENTS_KAFKA_AUTH is msk-iam
  So that the relay can deliver to a cluster that uses IAM access control while local Kafka keeps working

  Background:
    Given EVENTS_KAFKA_BROKERS is "localhost:9092"
    And EVENTS_KAFKA_TOPIC is "domain-events"
    And a fake Kafka client from '@nestjs/microservices' that records each create, connect and emit
    And a pending event with id "evt"

  @api @critical @positive
  Scenario: [107.1] Connect with SASL OAUTHBEARER when EVENTS_KAFKA_AUTH is msk-iam
    Given EVENTS_KAFKA_AUTH is "msk-iam"
    And AWS_REGION is "us-east-1"
    And a fake 'aws-msk-iam-sasl-signer-js' whose generateAuthToken resolves {"token":"tok-1"} and then {"token":"tok-2"}
    When a KafkaDestination built with no options sends event "evt"
    Then the client is created once with transport KAFKA and options.client.brokers ["localhost:9092"]
    And options.client.sasl.mechanism is "oauthbearer"
    And options.producerOnlyMode is true
    And generateAuthToken has not been called
    When options.client.sasl.oauthBearerProvider is called twice
    Then the calls resolve {"value":"tok-1"} and then {"value":"tok-2"}
    And generateAuthToken was called twice, each time with {"region":"us-east-1"}
    And the client emits once to topic "domain-events"

  @api @regression @positive
  Scenario: [107.2] Connect with brokers only when EVENTS_KAFKA_AUTH is unset
    Given EVENTS_KAFKA_AUTH is unset
    And requiring 'aws-msk-iam-sasl-signer-js' throws MODULE_NOT_FOUND
    When a KafkaDestination built with no options sends event "evt"
    Then the client is created once with options exactly {"client":{"brokers":["localhost:9092"]}}
    And the client emits once to topic "domain-events"

  @api @regression @positive
  Scenario: [107.3] Connect with brokers only when EVENTS_KAFKA_AUTH is none
    Given EVENTS_KAFKA_AUTH is "none"
    And requiring 'aws-msk-iam-sasl-signer-js' throws MODULE_NOT_FOUND
    When a KafkaDestination built with no options sends event "evt"
    Then the client is created once with options exactly {"client":{"brokers":["localhost:9092"]}}
    And the client emits once to topic "domain-events"

  @api @critical @security
  Scenario: [107.4] Turn TLS on whenever msk-iam auth is selected
    Given EVENTS_KAFKA_AUTH is "msk-iam"
    And AWS_REGION is "eu-west-1"
    And a fake 'aws-msk-iam-sasl-signer-js' whose generateAuthToken resolves {"token":"tok-1"}
    When a KafkaDestination built with no options sends event "evt"
    Then options.client.ssl is true
    And options.client.sasl.mechanism is "oauthbearer"
    And options.client has no other sasl mechanism, username or password

  @api @critical @negative
  Scenario: [107.5] Reject an unknown EVENTS_KAFKA_AUTH value with an error that lists the valid values
    Given EVENTS_KAFKA_AUTH is "scram"
    When a new KafkaDestination built with no options sends event "evt"
    Then it throws an error containing "EVENTS_KAFKA_AUTH 'scram' is not a known auth mode. Valid values: [none, msk-iam]"
    And no client is created, connected or emitted to
    When EVENTS_KAFKA_AUTH is "MSK-IAM" and a new KafkaDestination built with no options sends event "evt"
    Then it throws an error containing "EVENTS_KAFKA_AUTH 'MSK-IAM' is not a known auth mode"
    And no client is created, connected or emitted to

  @api @critical @negative
  Scenario: [107.6] Reject msk-iam when aws-msk-iam-sasl-signer-js is not installed with an error that gives the install command
    Given EVENTS_KAFKA_AUTH is "msk-iam"
    And AWS_REGION is "us-east-1"
    And requiring 'aws-msk-iam-sasl-signer-js' throws MODULE_NOT_FOUND
    When a new KafkaDestination built with no options sends event "evt"
    Then it throws an error containing "npm install aws-msk-iam-sasl-signer-js"
    And no client is created, connected or emitted to

  @api @regression @negative
  Scenario: [107.7] Reject msk-iam when AWS_REGION is not set with an error that names AWS_REGION
    Given EVENTS_KAFKA_AUTH is "msk-iam"
    And AWS_REGION is unset
    And a fake 'aws-msk-iam-sasl-signer-js' whose generateAuthToken resolves {"token":"tok-1"}
    When a new KafkaDestination built with no options sends event "evt"
    Then it throws an error containing "AWS_REGION"
    And generateAuthToken is not called
    And no client is created, connected or emitted to
    When AWS_REGION is "   " and a new KafkaDestination built with no options sends event "evt"
    Then it throws an error containing "AWS_REGION"
    And no client is created, connected or emitted to

  @api @regression @edge-case
  Scenario: [107.8] Treat an empty or blank EVENTS_KAFKA_AUTH as none
    Given EVENTS_KAFKA_AUTH is ""
    When a KafkaDestination built with no options sends event "evt"
    Then the client is created once with options exactly {"client":{"brokers":["localhost:9092"]}}
    And the client emits once to topic "domain-events"
    When EVENTS_KAFKA_AUTH is "  " and a new KafkaDestination built with no options sends event "evt"
    Then the client is created with options exactly {"client":{"brokers":["localhost:9092"]}}

  @api @regression @edge-case
  Scenario: [107.9] Create the client after a config error is fixed
    Given EVENTS_KAFKA_AUTH is "msk-iam"
    And AWS_REGION is unset
    And a fake 'aws-msk-iam-sasl-signer-js' whose generateAuthToken resolves {"token":"tok-1"}
    And a KafkaDestination built with no options
    When it sends event "evt"
    Then it throws an error containing "AWS_REGION"
    When AWS_REGION is "us-east-1" and it sends event "evt" again
    Then the client is created once with options.client.ssl true
    And the client emits once to topic "domain-events"

  @api @regression @negative
  Scenario: [107.10] Keep the original error when the signer is installed but fails to load
    Given EVENTS_KAFKA_AUTH is "msk-iam"
    And AWS_REGION is "us-east-1"
    And requiring 'aws-msk-iam-sasl-signer-js' throws an Error "Unexpected token in signer" with no MODULE_NOT_FOUND code
    When a new KafkaDestination built with no options sends event "evt"
    Then it throws an error containing "Unexpected token in signer"
    And the error does not contain "npm install aws-msk-iam-sasl-signer-js"
    And no client is created, connected or emitted to
