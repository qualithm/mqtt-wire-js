import fc from "fast-check"
import { describe, expect, it } from "vitest"

import { decodePacket } from "../../../packets/decode"
import { encodePacket } from "../../../packets/encode"
import {
  AUTH_REASON_CODES,
  CONNACK_REASON_CODES,
  DISCONNECT_REASON_CODES,
  PUBACK_REASON_CODES,
  PUBREL_REASON_CODES,
  SUBACK_REASON_CODES,
  UNSUBACK_REASON_CODES
} from "../../../reason-codes"
import { arbConnectPacket, arbMqttPacketFor, arbMutations } from "../../../testing/generators"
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

/** The values the wire leaves out or reads for an absent field. */
const DEFAULTS: Readonly<Record<string, unknown>> = {
  reasonCode: 0x00,
  noLocal: false,
  retainAsPublished: false,
  retainHandling: 0
}

/**
 * `value` with what the wire can't tell apart removed: unset fields, fields at their default,
 * empty user properties and an empty property block.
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
        !(key in DEFAULTS && DEFAULTS[key] === field) &&
        !(key === "userProperties" && (field as unknown[]).length === 0) &&
        !(key === "properties" && Object.keys(field as object).length === 0)
    )
  return Object.fromEntries(entries)
}

const VERSIONS = ["3.1.1", "5.0"] as const

/** Every packet type's reason codes, and the bytes of a packet of that type holding one. */
const REASON_CODES_5: [string, readonly number[], (code: number) => number[]][] = [
  ["CONNACK", CONNACK_REASON_CODES, (code) => [0x20, 0x03, 0x00, code, 0x00]],
  ["PUBACK", PUBACK_REASON_CODES, (code) => [0x40, 0x03, 0x00, 0x01, code]],
  ["PUBREC", PUBACK_REASON_CODES, (code) => [0x50, 0x03, 0x00, 0x01, code]],
  ["PUBREL", PUBREL_REASON_CODES, (code) => [0x62, 0x03, 0x00, 0x01, code]],
  ["PUBCOMP", PUBREL_REASON_CODES, (code) => [0x70, 0x03, 0x00, 0x01, code]],
  ["SUBACK", SUBACK_REASON_CODES, (code) => [0x90, 0x04, 0x00, 0x01, 0x00, code]],
  ["UNSUBACK", UNSUBACK_REASON_CODES, (code) => [0xb0, 0x04, 0x00, 0x01, 0x00, code]],
  ["DISCONNECT", DISCONNECT_REASON_CODES, (code) => [0xe0, 0x01, code]],
  ["AUTH", AUTH_REASON_CODES, (code) => [0xf0, 0x01, code]]
]

describe.each(VERSIONS)("packet codec properties on %s", (version) => {
  const arbPacket = arbMqttPacketFor(version)

  it("decodes the packet it encoded", () => {
    fc.assert(
      fc.property(arbPacket, (packet) => {
        const decoded = decodePacket(encodePacket(packet, version), version)
        expect(decoded.ok && normalize(decoded.value.packet)).toEqual(normalize(packet))
      }),
      replay()
    )
  })

  it("encodes what it decoded to the same bytes", () => {
    fc.assert(
      fc.property(arbPacket, (packet) => {
        const bytes = encodePacket(packet, version)
        const decoded = decodePacket(bytes, version)
        expect(decoded.ok).toBe(true)
        if (decoded.ok) {
          expect(decoded.value.bytesRead).toBe(bytes.length)
          expect(encodePacket(decoded.value.packet, version)).toEqual(bytes)
        }
      }),
      replay()
    )
  })

  it("answers arbitrary bytes with a packet or a typed decode error, never a throw", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 512 }), (bytes) => {
        expectTypedOutcome(decodePacket(bytes, version))
      }),
      replay()
    )
  })

  it("answers a mutated valid packet with a packet or a typed decode error, never a throw", () => {
    fc.assert(
      fc.property(arbPacket, arbMutations(4), (packet, mutate) => {
        expectTypedOutcome(decodePacket(mutate(encodePacket(packet, version)), version))
      }),
      replay()
    )
  })
})

describe("packet codec properties", () => {
  it("round-trips every CONNECT at its own version", () => {
    fc.assert(
      fc.property(arbConnectPacket, (packet) => {
        const decoded = decodePacket(encodePacket(packet), "5.0")
        expect(decoded.ok && normalize(decoded.value.packet)).toEqual(normalize(packet))
      }),
      replay()
    )
  })

  // qualithm/pm#5640
  it.each(REASON_CODES_5)("refuses a %s reason code outside its table", (_name, table, bytes) => {
    const invalid = fc.integer({ min: 0, max: 0xff }).filter((code) => !table.includes(code))
    fc.assert(
      fc.property(invalid, (code) => {
        expect(decodePacket(new Uint8Array(bytes(code)), "5.0").ok).toBe(false)
      }),
      replay()
    )
  })
})
