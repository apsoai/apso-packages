@issue-116
Feature: Tell a missing MSK IAM signer apart from a missing dependency of the signer
  As a service developer publishing domain events to Amazon MSK
  I want KafkaDestination to give the install command only when 'aws-msk-iam-sasl-signer-js' itself is absent
  So that a broken signer install shows the real load error

  Background:
    Given EVENTS_KAFKA_BROKERS is "localhost:9092"
    And EVENTS_KAFKA_TOPIC is "domain-events"
    And a fake Kafka client from '@nestjs/microservices' that records each create, connect and emit
    And a pending event with id "evt"
    And EVENTS_KAFKA_AUTH is "msk-iam"
    And AWS_REGION is "us-east-1"

  @api @critical @positive
  Scenario: [116.1] Report the install command when the signer package is absent
    Given requiring 'aws-msk-iam-sasl-signer-js' throws MODULE_NOT_FOUND with message "Cannot find module 'aws-msk-iam-sasl-signer-js' from 'kafka.destination.ts'"
    When a new KafkaDestination built with no options sends event "evt"
    Then it throws an error containing "npm install aws-msk-iam-sasl-signer-js"
    And no client is created, connected or emitted to

  @api @critical @negative
  Scenario: [116.2] Keep the original error when a dependency of the signer is absent
    Given requiring 'aws-msk-iam-sasl-signer-js' throws MODULE_NOT_FOUND with message "Cannot find module '@aws-sdk/credential-providers'\nRequire stack:\n- /app/node_modules/aws-msk-iam-sasl-signer-js/dist/cjs/index.js"
    When a new KafkaDestination built with no options sends event "evt"
    Then it throws the same error object that the require threw
    And the error code is "MODULE_NOT_FOUND"
    And the error message is the original message without change
    And the error does not contain "npm install aws-msk-iam-sasl-signer-js"
    And no client is created, connected or emitted to

  @api @regression @edge-case
  Scenario: [116.3] Report the install command for the Node message format with a require stack
    Given requiring 'aws-msk-iam-sasl-signer-js' throws MODULE_NOT_FOUND with message "Cannot find module 'aws-msk-iam-sasl-signer-js'\nRequire stack:\n- /app/node_modules/@apso/domain-events/dist/destinations/kafka.destination.js"
    When a new KafkaDestination built with no options sends event "evt"
    Then it throws an error containing "npm install aws-msk-iam-sasl-signer-js"
    And no client is created, connected or emitted to

  @api @regression @edge-case
  Scenario: [116.4] Keep the original error when the first line names the signer only as the caller
    Given requiring 'aws-msk-iam-sasl-signer-js' throws MODULE_NOT_FOUND with message "Cannot find module '@aws-sdk/credential-providers' from 'aws-msk-iam-sasl-signer-js'"
    When a new KafkaDestination built with no options sends event "evt"
    Then it throws the same error object that the require threw
    And the error does not contain "npm install aws-msk-iam-sasl-signer-js"
    And no client is created, connected or emitted to
