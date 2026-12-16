/**
 * Encode error type.
 *
 * @packageDocumentation
 */

/**
 * Stable codes for encode failures.
 *
 * - `INVALID_PACKET`: the packet breaks a rule the MQTT specification sets for its sender.
 */
export type EncodeErrorCode = "INVALID_PACKET"

/**
 * Error thrown when a packet or value can't be encoded. Nothing is written.
 *
 * Extends `RangeError`, so existing `instanceof RangeError` checks keep working.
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
