import fc from "fast-check"
import { describe, expect, it } from "vitest"

import { decodePacket } from "../../../packets/decode"
import { encodePacket } from "../../../packets/encode"
import {
  arbConnectPacket,
  arbMqttPacket,
  arbMutations,
  arbProtocolVersion
} from "../../../testing/generators"
import type { DecodeErrorCode, DecodeResult } from "../../../types"

const CODES: ReadonlySet<DecodeErrorCode> = new Set([
  "INCOMPLETE",
  "MALFORMED_VARINT",
  "MALFORMED_UTF8",
  "MALFORMED_PACKET",
  "PACKET_TOO_LARGE",
  "PROTOCOL_ERROR",
  "UNSUPPORTED_PROTOCOL_VERSION",
  "INVALID_PROPERTY_ID",
  "INVALID_TOPIC",
  "INVALID_CLIENT_ID",
  "PROPERTIES_TOO_LARGE",
  "QUOTA_EXCEEDED"
])

/**
 * Replays a failure: fast-check prints `seed` and `path` with the counterexample, and
 * `FC_SEED=<seed> FC_PATH=<path> bun run test` runs exactly that case again.
 */
function replay(): fc.Parameters<unknown> {
  const seed = process.env.FC_SEED
  const path = process.env.FC_PATH
  return seed === undefined ? {} : { seed: Number(seed), path }
}

function expectTypedOutcome(result: DecodeResult<unknown>): void {
  if (!result.ok) {
    expect(CODES.has(result.error.code)).toBe(true)
    expect(typeof result.error.message).toBe("string")
  }
}

/**
 * `value` with what the wire can't tell apart removed: unset fields, empty user properties and
 * an empty property block.
 */
function normalize(value: unknown): unknown {
  if (value instanceof Uint8Array || typeof value !== "object" || value === null) {
    return value
  }
  if (Array.isArray(value)) {
    return value.map(normalize)
  }
  const entries = Object.entries(value)
    .map(([key, field]) => [key, normalize(field)] as const)
    .filter(
      ([key, field]) =>
        field !== undefined &&
        !(key === "userProperties" && (field as unknown[]).length === 0) &&
        !(key === "properties" && Object.keys(field as object).length === 0)
    )
  return Object.fromEntries(entries)
}

describe("packet decoder properties", () => {
  it("decodes what it encodes", () => {
    fc.assert(
      fc.property(arbMqttPacket, (packet) => {
        const bytes = encodePacket(packet)
        const decoded = decodePacket(bytes, "5.0")
        expect(decoded.ok).toBe(true)
        if (decoded.ok) {
          expect(decoded.value.bytesRead).toBe(bytes.length)
          expect(encodePacket(decoded.value.packet)).toEqual(bytes)
        }
      }),
      replay()
    )
  })

  it("round-trips every CONNECT at its own version", () => {
    fc.assert(
      fc.property(arbConnectPacket, (packet) => {
        const decoded = decodePacket(encodePacket(packet), "5.0")
        expect(decoded.ok && normalize(decoded.value.packet)).toEqual(normalize(packet))
      }),
      replay()
    )
  })

  it("answers arbitrary bytes with a packet or a typed decode error, never a throw", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 512 }), arbProtocolVersion, (bytes, version) => {
        expectTypedOutcome(decodePacket(bytes, version))
      }),
      replay()
    )
  })

  it("answers a mutated valid packet with a packet or a typed decode error, never a throw", () => {
    fc.assert(
      fc.property(arbMqttPacket, arbMutations(4), (packet, mutate) => {
        expectTypedOutcome(decodePacket(mutate(encodePacket(packet)), "5.0"))
      }),
      replay()
    )
  })
})
