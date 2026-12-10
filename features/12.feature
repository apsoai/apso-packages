@issue-12
Feature: Custom delivery destinations in DomainEventsModule.forRoot
  As a service developer using @apso/domain-events
  I want to pass my own DeliveryDestination instances to forRoot
  So that I can deliver events over a transport the library does not ship without forking it

  @api @smoke @positive
  Scenario: [12.1] Custom destinations are appended to the env-selected set
    Given EVENTS_DESTINATION is "webhook"
    And a custom DeliveryDestination named "msk"
    When DomainEventsModule.forRoot is called with destinations [msk]
    Then the DOMAIN_EVENT_DESTINATIONS provider resolves to 2 destinations
    And the first is a WebhookDestination
    And the second is the "msk" instance passed to forRoot

  @api @critical @positive
  Scenario: [12.2] Leaving EVENTS_DESTINATION unset makes the custom set the whole set
    Given EVENTS_DESTINATION is unset
    And a custom DeliveryDestination named "msk"
    When DomainEventsModule.forRoot is called with destinations [msk]
    Then the DOMAIN_EVENT_DESTINATIONS provider resolves to exactly [msk]

  @api @critical @regression
  Scenario: [12.3] Omitting destinations keeps env-only selection
    Given EVENTS_DESTINATION is "webhook,sqs"
    When DomainEventsModule.forRoot is called without a destinations option
    Then the DOMAIN_EVENT_DESTINATIONS provider resolves to a WebhookDestination and an SqsDestination

  @api @critical @negative
  Scenario: [12.4] An unknown EVENTS_DESTINATION name still fails startup when custom destinations are passed
    Given EVENTS_DESTINATION is "carrier-pigeon"
    And a custom DeliveryDestination named "msk"
    When the DOMAIN_EVENT_DESTINATIONS provider is resolved for forRoot with destinations [msk]
    Then it throws an error containing "not a known destination"

  @api @regression @edge-case
  Scenario: [12.5] An empty resolved set keeps the relay's no-destination retry path
    Given EVENTS_DESTINATION is unset
    And a pending event with id "evt" and attempts 0
    When DomainEventsModule.forRoot is called with destinations []
    Then the DOMAIN_EVENT_DESTINATIONS provider resolves to an empty list
    When a DomainEventRelay built with that list runs processPending
    Then event "evt" has attempts 1
    And event "evt" has status "pending"

  @api @smoke @positive
  Scenario: [12.6] The relay delivers a pending event to a custom destination
    Given EVENTS_DESTINATION is unset
    And a pending event with id "evt"
    And a DomainEventRelay built with the destinations forRoot resolved for destinations [msk]
    When the relay runs processPending
    Then msk.send is called once with event "evt"
    And event "evt" has status "published"
