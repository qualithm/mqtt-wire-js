/**
 * MQTT reason codes, and which of them each packet type can carry.
 *
 * @see MQTT 5.0 §2.4
 * @packageDocumentation
 */

/**
 * MQTT 5.0 reason codes by name. Values below 0x80 report success or a normal
 * condition; 0x80 and above report an error.
 *
 * @see MQTT 5.0 §2.4
 */
export const ReasonCode = {
  // Successes
  /** Success; also Normal disconnection in DISCONNECT and Granted QoS 0 in SUBACK. */
  SUCCESS: 0x00,
  GRANTED_QOS_1: 0x01,
  GRANTED_QOS_2: 0x02,
  DISCONNECT_WITH_WILL_MESSAGE: 0x04,
  NO_MATCHING_SUBSCRIBERS: 0x10,
  NO_SUBSCRIPTION_EXISTED: 0x11,
  CONTINUE_AUTHENTICATION: 0x18,
  RE_AUTHENTICATE: 0x19,
  // Errors
  UNSPECIFIED_ERROR: 0x80,
  MALFORMED_PACKET: 0x81,
  PROTOCOL_ERROR: 0x82,
  IMPLEMENTATION_SPECIFIC_ERROR: 0x83,
  UNSUPPORTED_PROTOCOL_VERSION: 0x84,
  CLIENT_IDENTIFIER_NOT_VALID: 0x85,
  BAD_USER_NAME_OR_PASSWORD: 0x86,
  NOT_AUTHORIZED: 0x87,
  SERVER_UNAVAILABLE: 0x88,
  SERVER_BUSY: 0x89,
  BANNED: 0x8a,
  SERVER_SHUTTING_DOWN: 0x8b,
  BAD_AUTHENTICATION_METHOD: 0x8c,
  KEEP_ALIVE_TIMEOUT: 0x8d,
  SESSION_TAKEN_OVER: 0x8e,
  TOPIC_FILTER_INVALID: 0x8f,
  TOPIC_NAME_INVALID: 0x90,
  PACKET_IDENTIFIER_IN_USE: 0x91,
  PACKET_IDENTIFIER_NOT_FOUND: 0x92,
  RECEIVE_MAXIMUM_EXCEEDED: 0x93,
  TOPIC_ALIAS_INVALID: 0x94,
  PACKET_TOO_LARGE: 0x95,
  MESSAGE_RATE_TOO_HIGH: 0x96,
  QUOTA_EXCEEDED: 0x97,
  ADMINISTRATIVE_ACTION: 0x98,
  PAYLOAD_FORMAT_INVALID: 0x99,
  RETAIN_NOT_SUPPORTED: 0x9a,
  QOS_NOT_SUPPORTED: 0x9b,
  USE_ANOTHER_SERVER: 0x9c,
  SERVER_MOVED: 0x9d,
  SHARED_SUBSCRIPTIONS_NOT_SUPPORTED: 0x9e,
  CONNECTION_RATE_EXCEEDED: 0x9f,
  MAXIMUM_CONNECT_TIME: 0xa0,
  SUBSCRIPTION_IDENTIFIERS_NOT_SUPPORTED: 0xa1,
  WILDCARD_SUBSCRIPTIONS_NOT_SUPPORTED: 0xa2
} as const

/** Any MQTT 5.0 reason code. Each packet type allows only some of them. */
export type ReasonCode = (typeof ReasonCode)[keyof typeof ReasonCode]

// The tables are short, so a linear search is as fast as a Set.

/** CONNACK reason codes (§3.2.2.2). */
export const CONNACK_REASON_CODES = [
  0x00, 0x80, 0x81, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x8c, 0x90, 0x95, 0x97,
  0x99, 0x9a, 0x9b, 0x9c, 0x9d, 0x9f
] as const

/** PUBACK (§3.4.2.1) and PUBREC (§3.5.2.1) reason codes. */
export const PUBACK_REASON_CODES = [0x00, 0x10, 0x80, 0x83, 0x87, 0x90, 0x91, 0x97, 0x99] as const

/** PUBREL (§3.6.2.1) and PUBCOMP (§3.7.2.1) reason codes. */
export const PUBREL_REASON_CODES = [0x00, 0x92] as const

/** SUBACK reason codes (§3.9.3). */
export const SUBACK_REASON_CODES = [
  0x00, 0x01, 0x02, 0x80, 0x83, 0x87, 0x8f, 0x91, 0x97, 0x9e, 0xa1, 0xa2
] as const

/** MQTT 3.1.1 SUBACK return codes (3.1.1 §3.9.3). */
export const SUBACK_RETURN_CODES_311 = [0x00, 0x01, 0x02, 0x80] as const

/** UNSUBACK reason codes (§3.11.3). */
export const UNSUBACK_REASON_CODES = [0x00, 0x11, 0x80, 0x83, 0x87, 0x8f, 0x91] as const

/** DISCONNECT reason codes (§3.14.2.1). */
export const DISCONNECT_REASON_CODES = [
  0x00, 0x04, 0x80, 0x81, 0x82, 0x83, 0x87, 0x89, 0x8b, 0x8d, 0x8e, 0x8f, 0x90, 0x93, 0x94, 0x95,
  0x96, 0x97, 0x98, 0x99, 0x9a, 0x9b, 0x9c, 0x9d, 0x9e, 0x9f, 0xa0, 0xa1, 0xa2
] as const

/** AUTH reason codes (§3.15.2.1). */
export const AUTH_REASON_CODES = [0x00, 0x18, 0x19] as const

/** A reason code CONNACK can carry. */
export type ConnackReasonCode = (typeof CONNACK_REASON_CODES)[number]
/** A reason code PUBACK or PUBREC can carry. */
export type PubackReasonCode = (typeof PUBACK_REASON_CODES)[number]
/** A reason code PUBREL or PUBCOMP can carry. */
export type PubrelReasonCode = (typeof PUBREL_REASON_CODES)[number]
/** A reason code SUBACK can carry. */
export type SubackReasonCode = (typeof SUBACK_REASON_CODES)[number]
/** A reason code UNSUBACK can carry. */
export type UnsubackReasonCode = (typeof UNSUBACK_REASON_CODES)[number]
/** A reason code DISCONNECT can carry. */
export type DisconnectReasonCode = (typeof DISCONNECT_REASON_CODES)[number]
/** A reason code a server's DISCONNECT can carry: all but 0x04, which only a client sends. */
export type ServerDisconnectReasonCode = Exclude<DisconnectReasonCode, 0x04>
/** A reason code AUTH can carry. */
export type AuthReasonCode = (typeof AUTH_REASON_CODES)[number]

/**
 * Whether `code` is in a packet type's table.
 *
 * @param table - The packet type's reason codes
 * @param code - The code to look for
 * @returns Whether the packet can carry `code`
 */
export function isReasonCodeIn<T extends ReasonCode>(table: readonly T[], code: number): code is T {
  return (table as readonly number[]).includes(code)
}
