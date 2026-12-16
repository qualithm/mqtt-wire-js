/**
 * Field values the specification forbids in CONNECT, PUBLISH, SUBSCRIBE and packet identifiers.
 */

import { describe, expect, it } from "vitest"

import { decodePacket } from "../../../packets/decode.js"
import { fromHex } from "../../../testing/index.js"
import type { DecodeErrorCode, ProtocolVersion } from "../../../types.js"

const VERSIONS = ["3.1.1", "5.0"] as const

function outcome(
  header: number,
  body: number[],
  version: ProtocolVersion
): DecodeErrorCode | "decoded" {
  const result = decodePacket(new Uint8Array([header, body.length, ...body]), version)
  return result.ok ? "decoded" : result.error.code
}

describe.each(VERSIONS)("on %s", (version) => {
  /** An empty property block, where the version has one. */
  const noProperties = version === "5.0" ? [0x00] : []
  const text = [0x00, 0x01, 0x74]

  /** A CONNECT with `flags` and the payload fields they announce. */
  function connect(flags: number): DecodeErrorCode | "decoded" {
    const has = (bit: number): boolean => (flags & bit) !== 0
    return outcome(
      0x10,
      [
        ...fromHex("00 04 4d 51 54 54"),
        version === "5.0" ? 5 : 4,
        flags,
        0x00,
        0x3c,
        ...noProperties,
        ...text,
        ...(has(0x04) ? [...noProperties, ...text, ...text] : []),
        ...(has(0x80) ? text : []),
        ...(has(0x40) ? text : [])
      ],
      version
    )
  }

  describe("CONNECT", () => {
    it("accepts a will at QoS 0, 1 and 2, with and without retain", () => {
      for (const flags of [0x04, 0x0c, 0x14, 0x24, 0x2c, 0x34]) {
        expect(connect(flags)).toBe("decoded")
      }
    })

    it("refuses will QoS 3", () => {
      expect(connect(0x1c)).toBe("MALFORMED_PACKET")
    })

    it("refuses will QoS or will retain with no will", () => {
      for (const flags of [0x08, 0x10, 0x18, 0x20]) {
        expect(connect(flags)).toBe("MALFORMED_PACKET")
      }
    })

    it(`${version === "5.0" ? "accepts" : "refuses"} a password with no username`, () => {
      expect(connect(0x40)).toBe(version === "5.0" ? "decoded" : "MALFORMED_PACKET")
      expect(connect(0xc0)).toBe("decoded")
    })
  })

  describe("PUBLISH", () => {
    const publish = (flags: number, packetId: number[]): DecodeErrorCode | "decoded" =>
      outcome(0x30 | flags, [...text, ...packetId, ...noProperties], version)

    it("refuses DUP at QoS 0 [MQTT-3.3.1-2]", () => {
      expect(publish(0x08, [])).toBe("MALFORMED_PACKET")
      expect(publish(0x0a, [0x00, 0x01])).toBe("decoded")
    })

    it.each([0x02, 0x04])("refuses packet identifier 0 with flags %i", (flags) => {
      expect(publish(flags, [0x00, 0x00])).toBe("PROTOCOL_ERROR")
    })
  })

  describe("SUBSCRIBE", () => {
    const subscribe = (options: number, filter = text): DecodeErrorCode | "decoded" =>
      outcome(0x82, [0x00, 0x01, ...noProperties, ...filter, options], version)

    it("accepts QoS 0, 1 and 2", () => {
      expect([0, 1, 2].map((options) => subscribe(options))).toEqual(
        Array.from({ length: 3 }, () => "decoded")
      )
    })

    it("refuses QoS 3", () => {
      expect(subscribe(0x03)).toBe("MALFORMED_PACKET")
    })

    it("refuses every reserved bit", () => {
      const reserved = version === "5.0" ? [0x40, 0x80] : [0x04, 0x08, 0x10, 0x20, 0x40, 0x80]
      for (const bit of reserved) {
        expect(subscribe(bit)).toBe("MALFORMED_PACKET")
      }
    })

    if (version === "5.0") {
      it("refuses Retain Handling 3", () => {
        expect(subscribe(0x30)).toBe("PROTOCOL_ERROR")
        expect(subscribe(0x20)).toBe("decoded")
      })

      it("refuses No Local on a shared subscription [MQTT-3.8.3-4]", () => {
        // $share/g/t
        const shared = fromHex("00 0a 24 73 68 61 72 65 2f 67 2f 74")
        expect(subscribe(0x04, [...shared])).toBe("PROTOCOL_ERROR")
        expect(subscribe(0x00, [...shared])).toBe("decoded")
        expect(subscribe(0x04)).toBe("decoded")
      })
    }
  })

  it.each([
    ["PUBACK", 0x40, []],
    ["PUBREC", 0x50, []],
    ["PUBREL", 0x62, []],
    ["PUBCOMP", 0x70, []],
    ["SUBSCRIBE", 0x82, [...noProperties, ...text, 0x00]],
    ["SUBACK", 0x90, [...noProperties, 0x00]],
    ["UNSUBSCRIBE", 0xa2, [...noProperties, ...text]],
    ["UNSUBACK", 0xb0, version === "5.0" ? [0x00, 0x00] : []]
  ])("refuses packet identifier 0 on %s", (_name, header, rest) => {
    expect(outcome(header, [0x00, 0x00, ...rest], version)).toBe("PROTOCOL_ERROR")
    expect(outcome(header, [0x00, 0x01, ...rest], version)).toBe("decoded")
  })
})
