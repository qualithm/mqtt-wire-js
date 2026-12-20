/**
 * PUBACK, PUBREC, PUBREL and PUBCOMP share one decoder. These tests run each
 * type through it and check that each type keeps its own reason-code table.
 */

import { describe, expect, it } from "vitest"

import { PacketType } from "../../../constants.js"
import { decodePacket } from "../../../packets/decode.js"

const ACKS = [
  { type: PacketType.PUBACK, firstByte: 0x40, own: 0x10, foreign: 0x92, specRef: "§3.4.2.1" },
  { type: PacketType.PUBREC, firstByte: 0x50, own: 0x10, foreign: 0x92, specRef: "§3.5.2.1" },
  { type: PacketType.PUBREL, firstByte: 0x62, own: 0x92, foreign: 0x10, specRef: "§3.6.2.1" },
  { type: PacketType.PUBCOMP, firstByte: 0x70, own: 0x92, foreign: 0x10, specRef: "§3.7.2.1" }
] as const

describe.each(ACKS)("ack type $type", ({ type, firstByte, own, foreign, specRef }) => {
  it("decodes a bare packet ID as success on 5.0 and 3.1.1", () => {
    for (const version of ["5.0", "3.1.1"] as const) {
      const result = decodePacket(new Uint8Array([firstByte, 2, 0x12, 0x34]), version)
      expect(result.ok).toBe(true)
      if (!result.ok) {
        return
      }
      expect(result.value.packet).toEqual({
        type,
        packetId: 0x1234,
        reasonCode: undefined,
        properties: undefined
      })
      expect(result.value.bytesRead).toBe(4)
    }
  })

  it("accepts a reason code from its own table", () => {
    const result = decodePacket(new Uint8Array([firstByte, 3, 0, 1, own]), "5.0")
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.packet).toMatchObject({ type, packetId: 1, reasonCode: own })
    }
  })

  it("refuses a reason code only the other acks allow", () => {
    const result = decodePacket(new Uint8Array([firstByte, 3, 0, 1, foreign]), "5.0")
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe("MALFORMED_PACKET")
      expect(result.error.specRef).toBe(specRef)
    }
  })

  it("decodes a reason string property", () => {
    const result = decodePacket(
      new Uint8Array([firstByte, 8, 0, 1, 0, 4, 0x1f, 0, 1, 0x78]),
      "5.0"
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.packet).toMatchObject({ properties: { reasonString: "x" } })
    }
  })

  it("refuses packet ID 0", () => {
    const result = decodePacket(new Uint8Array([firstByte, 2, 0, 0]), "5.0")
    expect(result.ok).toBe(false)
  })
})

describe("decodePacket fixed header", () => {
  it("reports a truncated packet as incomplete before refusing its type", () => {
    const result = decodePacket(new Uint8Array([0x00, 0x05]), "5.0")
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe("INCOMPLETE")
    }
  })
})
