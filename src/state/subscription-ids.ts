/**
 * Subscription Identifiers of the subscriptions granted on one connection.
 *
 * @see MQTT 5.0 §3.8.2.1.2, §3.3.2.3.8
 * @packageDocumentation
 */

import { isSharedSubscription, parseSharedSubscription, topicMatches } from "../topic.js"

/** A subscription's identifier and the filter its messages match. */
type IdentifiedSubscription = {
  readonly identifier: number
  /** The topic filter, without any `$share/{group}/` prefix. */
  readonly matches: string
}

/** The filter that messages for `topicFilter` match. */
function matchedFilter(topicFilter: string): string {
  if (!isSharedSubscription(topicFilter)) {
    return topicFilter
  }
  const shared = parseSharedSubscription(topicFilter)
  return shared.ok ? shared.value.topicFilter : topicFilter
}

/**
 * Remembers which granted subscriptions carry a Subscription Identifier, so a
 * PUBLISH can name every one it matches [MQTT-3.3.4-3].
 */
export class SubscriptionIdentifiers {
  private readonly subscriptions = new Map<string, IdentifiedSubscription>()

  /**
   * Record a granted subscription. One that replaces a subscription to the same
   * filter also replaces its identifier, or clears it with none.
   *
   * @param topicFilter - The filter as the client sent it
   * @param identifier - The SUBSCRIBE's Subscription Identifier, if it had one
   */
  granted(topicFilter: string, identifier: number | undefined): void {
    if (identifier === undefined) {
      this.subscriptions.delete(topicFilter)
    } else {
      this.subscriptions.set(topicFilter, { identifier, matches: matchedFilter(topicFilter) })
    }
  }

  /**
   * Forget a subscription the client ended.
   *
   * @param topicFilter - The filter as the client sent it
   */
  removed(topicFilter: string): void {
    this.subscriptions.delete(topicFilter)
  }

  /**
   * The distinct identifiers of the subscriptions `topic` matches.
   *
   * @param topic - Topic name of a message for the client
   * @returns The identifiers, oldest subscription first
   */
  matching(topic: string): number[] {
    const identifiers = new Set<number>()
    for (const { identifier, matches } of this.subscriptions.values()) {
      if (topicMatches(topic, matches)) {
        identifiers.add(identifier)
      }
    }
    return [...identifiers]
  }

  /** Forget every subscription. */
  clear(): void {
    this.subscriptions.clear()
  }
}
