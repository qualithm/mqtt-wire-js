/**
 * Topic alias manager for MQTT 5.0.
 *
 * Manages bidirectional topic alias mappings. Topic aliases allow publishers
 * to reduce packet sizes by substituting topic names with numeric aliases.
 *
 * @see MQTT 5.0 §3.3.2.3.4
 * @packageDocumentation
 */

import { MqttWireError } from "../errors.js"

/**
 * Error thrown when topic alias is invalid.
 */
export class TopicAliasError extends MqttWireError {
  /** The invalid topic alias value. */
  readonly alias: number

  constructor(alias: number, message: string) {
    super("TOPIC_ALIAS_INVALID", message)
    this.name = "TopicAliasError"
    this.alias = alias
  }
}

/**
 * Manages topic aliases for one direction (either client→server or server→client).
 *
 * Each endpoint maintains its own alias mappings. The maximum alias value
 * is negotiated during connection.
 *
 * @example
 * ```ts
 * // Inbound (client → server): the server's CONNACK allowed topicAliasMaximum 10
 * const inbound = new TopicAliasMap(10)
 *
 * // The client's PUBLISH set alias 1; later PUBLISH packets send only the alias
 * inbound.set(1, "sensor/temperature")
 * const topic = inbound.get(1) // "sensor/temperature"
 * ```
 */
export class TopicAliasMap {
  private readonly aliases = new Map<number, string>()
  private readonly maximum: number

  /**
   * Create a topic alias map.
   *
   * @param maximum - Maximum alias value (0 = aliases disabled)
   */
  constructor(maximum: number) {
    this.maximum = Math.max(0, Math.floor(maximum))
  }

  /**
   * Set a topic alias mapping.
   *
   * @param alias - Alias value (1 to maximum)
   * @param topic - Topic name to associate
   * @throws TopicAliasError if alias is out of range or aliases disabled
   */
  set(alias: number, topic: string): void {
    if (this.maximum === 0) {
      throw new TopicAliasError(alias, "topic aliases are disabled")
    }
    if (alias < 1 || alias > this.maximum) {
      throw new TopicAliasError(
        alias,
        `topic alias ${String(alias)} out of range [1, ${String(this.maximum)}]`
      )
    }
    this.aliases.set(alias, topic)
  }

  /**
   * Get the topic for an alias.
   *
   * @param alias - Alias value to look up
   * @returns Topic name or undefined if not set
   */
  get(alias: number): string | undefined {
    return this.aliases.get(alias)
  }

  /**
   * Check if an alias is valid (within range).
   *
   * @param alias - Alias value to check
   * @returns true if alias is valid
   */
  isValid(alias: number): boolean {
    return this.maximum > 0 && alias >= 1 && alias <= this.maximum
  }

  /**
   * Check if an alias has a mapping.
   *
   * @param alias - Alias value to check
   * @returns true if alias is mapped
   */
  has(alias: number): boolean {
    return this.aliases.has(alias)
  }

  /**
   * Delete a topic alias mapping.
   *
   * @param alias - Alias value to delete
   * @returns true if mapping existed
   */
  delete(alias: number): boolean {
    return this.aliases.delete(alias)
  }

  /**
   * Clear all alias mappings.
   */
  clear(): void {
    this.aliases.clear()
  }

  /**
   * Get the maximum alias value.
   */
  getMaximum(): number {
    return this.maximum
  }

  /**
   * Get the count of active aliases.
   */
  get size(): number {
    return this.aliases.size
  }
}

/**
 * Result of getting or assigning an outbound topic alias.
 */
export type OutboundAliasResult = {
  /** The topic alias (1 to maximum). */
  alias: number
  /** True if topic must be sent with the alias (first use). */
  sendTopic: boolean
}

/**
 * Manages topic aliases for both directions (outbound and inbound).
 *
 * Directions are the server's, since `MqttWire` is one:
 *
 * - Outbound: server → client. The server assigns these aliases, up to the
 *   Topic Alias Maximum in the client's CONNECT.
 * - Inbound: client → server. The client assigns these, up to the Topic Alias
 *   Maximum in the server's CONNACK.
 */
export class TopicAliasManager {
  /** Aliases for server → client (limited by the CONNECT's topicAliasMaximum) */
  readonly outbound: TopicAliasMap
  /** Aliases for client → server (limited by the CONNACK's topicAliasMaximum) */
  readonly inbound: TopicAliasMap

  private readonly topicToOutboundAlias = new Map<string, number>()
  private nextOutboundAlias = 1

  /**
   * Create a topic alias manager.
   *
   * @param outboundMaximum - Maximum outbound alias (from the client's CONNECT)
   * @param inboundMaximum - Maximum inbound alias (from the server's CONNACK)
   */
  constructor(outboundMaximum = 0, inboundMaximum = 0) {
    this.outbound = new TopicAliasMap(outboundMaximum)
    this.inbound = new TopicAliasMap(inboundMaximum)
  }

  /**
   * Resolve an inbound PUBLISH's topic using aliases.
   *
   * According to MQTT 5.0 §3.3.2.3.4:
   * - If topic is non-empty and alias present: set alias → topic
   * - If topic is empty and alias present: lookup alias
   * - If topic is empty and no alias: protocol error
   *
   * @param topic - Topic from PUBLISH packet (may be empty)
   * @param alias - Topic alias from PUBLISH properties (optional)
   * @returns Resolved topic name
   * @throws TopicAliasError if resolution fails
   */
  resolveInbound(topic: string, alias?: number): string {
    if (alias !== undefined) {
      if (topic.length > 0) {
        // Topic present with alias: set the mapping
        this.inbound.set(alias, topic)
        return topic
      }
      // Empty topic with alias: lookup
      const resolved = this.inbound.get(alias)
      if (resolved === undefined) {
        throw new TopicAliasError(alias, `unknown topic alias ${String(alias)}`)
      }
      return resolved
    }

    // No alias
    if (topic.length === 0) {
      // This is a protocol error - should have been validated earlier
      throw new TopicAliasError(0, "empty topic without alias")
    }
    return topic
  }

  /**
   * Get or assign an outbound alias for a topic.
   *
   * Returns existing alias if topic is already mapped, or assigns a new
   * alias, reassigning the least recently used one once every alias is taken.
   * Returns undefined if aliases are disabled.
   *
   * @param topic - Topic to get/assign alias for
   * @returns Object with alias and whether topic should be sent
   */
  getOrAssignOutbound(topic: string): OutboundAliasResult | undefined {
    const result = this.peekOutbound(topic)
    if (result === undefined) {
      return undefined
    }
    if (result.sendTopic) {
      const evicted = this.outbound.get(result.alias)
      if (evicted === undefined) {
        this.nextOutboundAlias++
      } else {
        this.topicToOutboundAlias.delete(evicted)
      }
      this.outbound.set(result.alias, topic)
    }
    // Re-inserting keeps the map in least recently used order.
    this.topicToOutboundAlias.delete(topic)
    this.topicToOutboundAlias.set(topic, result.alias)
    return result
  }

  /**
   * Undo an assignment whose PUBLISH was never sent, so the next publish to the
   * topic sends it in full. Does nothing once the topic maps to another alias.
   *
   * @param topic - The topic `getOrAssignOutbound` assigned
   * @param alias - The alias it assigned
   */
  releaseOutbound(topic: string, alias: number): void {
    if (this.topicToOutboundAlias.get(topic) !== alias) {
      return
    }
    this.topicToOutboundAlias.delete(topic)
    this.outbound.delete(alias)
    if (alias === this.nextOutboundAlias - 1) {
      this.nextOutboundAlias = alias
    }
  }

  /**
   * The alias `getOrAssignOutbound` would return for a topic, without
   * assigning one.
   *
   * @param topic - Topic to look up
   * @returns Object with alias and whether topic should be sent, or undefined
   *   when aliases are disabled
   */
  peekOutbound(topic: string): OutboundAliasResult | undefined {
    const maximum = this.outbound.getMaximum()
    if (maximum === 0) {
      return undefined
    }

    const existing = this.topicToOutboundAlias.get(topic)
    if (existing !== undefined) {
      return { alias: existing, sendTopic: false }
    }

    if (this.nextOutboundAlias <= maximum) {
      // First use: must send topic with alias
      return { alias: this.nextOutboundAlias, sendTopic: true }
    }

    // Every alias is in use: reassign the least recently used one, with its new topic.
    const leastRecent = this.topicToOutboundAlias.values().next()
    return leastRecent.done === true ? undefined : { alias: leastRecent.value, sendTopic: true }
  }

  /**
   * Clear all mappings (on disconnect).
   */
  clear(): void {
    this.outbound.clear()
    this.inbound.clear()
    this.topicToOutboundAlias.clear()
    this.nextOutboundAlias = 1
  }
}
