/**
 * Core primitive types for MQTT protocol handling.
 *
 * @packageDocumentation
 */

import type { ReasonCode } from "./reason-codes.js"

export type { ReasonCode } from "./reason-codes.js"

// -----------------------------------------------------------------------------
// Protocol Version
// -----------------------------------------------------------------------------

/**
 * MQTT protocol versions supported by this library.
 *
 * - `3.1.1` — MQTT 3.1.1 (protocol level 4)
 * - `5.0` — MQTT 5.0 (protocol level 5)
 */
export type ProtocolVersion = "3.1.1" | "5.0"

/**
 * Protocol level byte values for CONNECT packet.
 *
 * @see MQTT 3.1.1 §3.1.2.2, MQTT 5.0 §3.1.2.2
 */
export const PROTOCOL_LEVEL = {
  /** MQTT 3.1.1 uses protocol level 4. */
  "3.1.1": 4,
  /** MQTT 5.0 uses protocol level 5. */
  "5.0": 5
} as const satisfies Record<ProtocolVersion, number>

// -----------------------------------------------------------------------------
// QoS Levels
// -----------------------------------------------------------------------------

/**
 * Quality of Service levels.
 *
 * - `0` — At most once delivery
 * - `1` — At least once delivery
 * - `2` — Exactly once delivery
 *
 * @see MQTT 5.0 §4.3
 */
export type QoS = 0 | 1 | 2

// -----------------------------------------------------------------------------
// Decode Result (Result Type Pattern)
// -----------------------------------------------------------------------------

/**
 * Successful decode result containing the decoded value.
 */
export type DecodeSuccess<T> = {
  /** Discriminator indicating success. */
  readonly ok: true
  /** The decoded value. */
  readonly value: T
}

/**
 * Failed decode result containing the error.
 */
export type DecodeFailure = {
  /** Discriminator indicating failure. */
  readonly ok: false
  /** The decode error with details. */
  readonly error: DecodeError
}

/**
 * Result type for decode operations.
 *
 * Uses discriminated union pattern to avoid exceptions in hot paths.
 * Check `ok` property to determine success/failure before accessing
 * `value` or `error`.
 *
 * @example
 * ```ts
 * const result = decodeVariableByteInteger(bytes, 0)
 * if (result.ok) {
 *   console.log(result.value)
 * } else {
 *   console.error(result.error.message)
 * }
 * ```
 */
export type DecodeResult<T> = DecodeSuccess<T> | DecodeFailure

// -----------------------------------------------------------------------------
// Decode Error
// -----------------------------------------------------------------------------

/**
 * Error codes for decode failures.
 *
 * Each code maps to a specific failure condition with a corresponding
 * MQTT spec section reference where applicable.
 */
export type DecodeErrorCode =
  | "INCOMPLETE" // Not enough bytes available
  | "MALFORMED_VARINT" // Variable byte integer over 4 bytes or not in its shortest form (§1.5.5)
  | "MALFORMED_UTF8" // Invalid UTF-8 encoding (§1.5.4)
  | "MALFORMED_PACKET" // General packet structure error
  | "PACKET_TOO_LARGE" // Exceeds maximum packet size
  | "PROTOCOL_ERROR" // Protocol-level violation
  | "UNSUPPORTED_PROTOCOL_VERSION" // CONNECT at a protocol level other than 4 or 5 (§3.1.2.2)
  | "INVALID_PROPERTY_ID" // Unknown or invalid property ID (§2.2.2.2)
  | "INVALID_TOPIC" // Topic validation failure
  | "INVALID_CLIENT_ID" // Client identifier validation failure
  | "PROPERTIES_TOO_LARGE" // Property block exceeds maximumPropertyBytes
  | "QUOTA_EXCEEDED" // Too many user properties or subscription entries in one packet

/**
 * Decode error with contextual information.
 *
 * Includes error code, human-readable message, and optional spec reference.
 */
export type DecodeError = {
  /** Error classification code */
  readonly code: DecodeErrorCode
  /** Human-readable error message (lowercase, no trailing punctuation) */
  readonly message: string
  /** MQTT spec section reference (e.g., "§1.5.5") */
  readonly specRef?: string
  /** Byte offset where error occurred */
  readonly offset?: number
  /** The protocol level a CONNECT that failed to decode asked for, once it was read */
  readonly protocolLevel?: number
}

/**
 * Creates a successful decode result.
 */
export function ok<T>(value: T): DecodeSuccess<T> {
  return { ok: true, value }
}

/**
 * Creates a failed decode result.
 */
export function err(error: DecodeError): DecodeFailure {
  return { ok: false, error }
}

/**
 * Creates a decode error.
 */
export function decodeError(
  code: DecodeErrorCode,
  message: string,
  specRef?: string,
  offset?: number
): DecodeError {
  const error: DecodeError = { code, message }
  if (specRef !== undefined) {
    ;(error as { specRef: string }).specRef = specRef
  }
  if (offset !== undefined) {
    ;(error as { offset: number }).offset = offset
  }
  return error
}

// -----------------------------------------------------------------------------
// Reason Codes
// -----------------------------------------------------------------------------

/**
 * Check if a reason code indicates success (0x00-0x7F).
 */
export function isSuccessReasonCode(code: ReasonCode): boolean {
  return code < 0x80
}

/**
 * Check if a reason code indicates an error (0x80+).
 */
export function isErrorReasonCode(code: ReasonCode): boolean {
  return code >= 0x80
}
