/**
 * Encode error type.
 *
 * @packageDocumentation
 */

/**
 * Stable codes for encode failures.
 *
 * - `INVALID_PACKET`: the packet breaks a rule the MQTT specification sets for its sender.
 * - `VALUE_OUT_OF_RANGE`: a number isn't an integer its field can carry.
 * - `STRING_TOO_LONG`: a string is over 65,535 bytes of UTF-8.
 * - `INVALID_STRING`: a string holds U+0000, a control character MQTT
 *   refuses, or a lone surrogate, which the decoder would refuse.
 * - `BINARY_TOO_LONG`: binary data is over 65,535 bytes.
 */
export type EncodeErrorCode =
  | "INVALID_PACKET"
  | "VALUE_OUT_OF_RANGE"
  | "STRING_TOO_LONG"
  | "INVALID_STRING"
  | "BINARY_TOO_LONG"

/**
 * Error thrown when a packet or value can't be encoded. Nothing is written.
 *
 * Extends `RangeError`, so existing `instanceof RangeError` checks keep working.
 * `MqttWire` rethrows it as an `MqttWireError` with the same code.
 */
export class EncodeError extends RangeError {
  /** Stable error code. */
  readonly code: EncodeErrorCode

  /** MQTT specification section the input breaks (e.g., "§3.3.2.2"). */
  readonly specRef?: string

  constructor(code: EncodeErrorCode, message: string, specRef?: string) {
    super(message)
    this.name = "EncodeError"
    this.code = code
    this.specRef = specRef
  }
}

/**
 * Throw a `VALUE_OUT_OF_RANGE` error unless `value` is an integer from `min`
 * to `max`, so a number its field can't carry never wraps to another value.
 *
 * @param field - Name of the field, for the message
 * @param value - The number to check
 * @param min - The least value the field carries
 * @param max - The greatest value the field carries
 * @throws {EncodeError} when `value` is out of range or not an integer
 */
export function checkRange(field: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new EncodeError(
      "VALUE_OUT_OF_RANGE",
      `${field} must be an integer from ${String(min)} to ${String(max)}, got ${String(value)}`
    )
  }
}
