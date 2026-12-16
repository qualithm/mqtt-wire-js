/**
 * The base of every error `MqttWire` raises, and the codes that tell them apart.
 *
 * @packageDocumentation
 */

import type { EncodeErrorCode } from "./codec/errors.js"
import type { DecodeErrorCode } from "./types.js"

/**
 * Stable codes for `MqttWireError`. Branch on these, never on a message: a
 * message may change in any release, and a code won't change its meaning.
 *
 * Besides the codes below, an error from decoding a client's bytes has its
 * `DecodeErrorCode`, and one from a packet that can't be encoded has its
 * `EncodeErrorCode`.
 *
 * - `CONNECTION_REFUSED`: `onConnect` answered with a refusing CONNACK
 * - `CONNECT_TIMEOUT`: no CONNECT was accepted within `connectTimeoutMs`
 * - `INVALID_TOPIC`: a topic name or filter breaks the topic rules
 * - `KEEP_ALIVE_TIMEOUT`: the client sent nothing for 1.5 times its keepalive
 * - `MAXIMUM_PACKET_SIZE_EXCEEDED`: a packet is over the client's Maximum
 *   Packet Size
 * - `NOT_CONNECTED`: the session isn't in a state that allows the call
 * - `PACKET_ID_EXHAUSTED`: all 65535 packet identifiers are in use
 * - `PROTOCOL_ERROR`: the client broke a rule of the protocol
 * - `PUBLISH_REFUSED`: `onPublish` refused an MQTT 3.1.1 publish
 * - `RECEIVE_MAXIMUM_EXCEEDED`: the client holds its Receive Maximum of
 *   unacknowledged messages
 * - `SESSION_TAKEN_OVER`: `takeover()` ended the session
 * - `TOPIC_ALIAS_INVALID`: a topic alias is out of range or unknown
 */
export type MqttWireErrorCode =
  | DecodeErrorCode
  | EncodeErrorCode
  | "CONNECTION_REFUSED"
  | "CONNECT_TIMEOUT"
  | "KEEP_ALIVE_TIMEOUT"
  | "MAXIMUM_PACKET_SIZE_EXCEEDED"
  | "NOT_CONNECTED"
  | "PACKET_ID_EXHAUSTED"
  | "PUBLISH_REFUSED"
  | "RECEIVE_MAXIMUM_EXCEEDED"
  | "SESSION_TAKEN_OVER"
  | "TOPIC_ALIAS_INVALID"

/**
 * Base class of the errors `MqttWire` throws and reports.
 */
export class MqttWireError extends Error {
  /** Stable code to branch on. */
  readonly code: MqttWireErrorCode

  /**
   * @param code - Stable code to branch on
   * @param message - What happened, for a person
   * @param options - The error that caused this one, if any
   */
  constructor(code: MqttWireErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "MqttWireError"
    this.code = code
  }
}
