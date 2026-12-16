/**
 * Which reason codes each packet type carries: checked against tables copied from the
 * specification, on decode and on encode.
 */

import { describe, expect, it } from "vitest"

import { EncodeError } from "../../../codec/errors.js"
import { PacketType } from "../../../constants.js"
import { ReasonCode } from "../../../index.js"
import { decodePacket } from "../../../packets/decode.js"
import { encodePacket } from "../../../packets/encode.js"
import type { MqttPacket, PubackPacket } from "../../../packets/types.js"
import { fromHex } from "../../../testing/index.js"
import type { ProtocolVersion } from "../../../types.js"

type Case = {
  name: string
  version: ProtocolVersion
  codes: number[]
  /** The packet's bytes with `code` in it. */
  bytes: (code: number) => number[]
}

const codes = (hex: string): number[] => [...fromHex(hex)]
const PUBACK = codes("00 10 80 83 87 90 91 97 99")
const PUBREL = codes("00 92")

const CASES: Case[] = [
  {
    name: "CONNACK",
    version: "5.0",
    codes: codes("00 80 81 82 83 84 85 86 87 88 89 8a 8c 90 95 97 99 9a 9b 9c 9d 9f"),
    bytes: (code) => [0x20, 0x03, 0x00, code, 0x00]
  },
  {
    name: "CONNACK",
    version: "3.1.1",
    codes: codes("00 01 02 03 04 05"),
    bytes: (code) => [0x20, 0x02, 0x00, code]
  },
  { name: "PUBACK", version: "5.0", codes: PUBACK, bytes: (code) => [0x40, 0x03, 0, 1, code] },
  { name: "PUBREC", version: "5.0", codes: PUBACK, bytes: (code) => [0x50, 0x03, 0, 1, code] },
  { name: "PUBREL", version: "5.0", codes: PUBREL, bytes: (code) => [0x62, 0x03, 0, 1, code] },
  { name: "PUBCOMP", version: "5.0", codes: PUBREL, bytes: (code) => [0x70, 0x03, 0, 1, code] },
  {
    name: "SUBACK",
    version: "5.0",
    codes: codes("00 01 02 80 83 87 8f 91 97 9e a1 a2"),
    bytes: (code) => [0x90, 0x04, 0, 1, 0, code]
  },
  {
    name: "SUBACK",
    version: "3.1.1",
    codes: codes("00 01 02 80"),
    bytes: (code) => [0x90, 0x03, 0, 1, code]
  },
  {
    name: "UNSUBACK",
    version: "5.0",
    codes: codes("00 11 80 83 87 8f 91"),
    bytes: (code) => [0xb0, 0x04, 0, 1, 0, code]
  },
  {
    name: "DISCONNECT",
    version: "5.0",
    codes: codes(
      "00 04 80 81 82 83 87 89 8b 8d 8e 8f 90 93 94 95 96 97 98 99 9a 9b 9c 9d 9e 9f a0 a1 a2"
    ),
    bytes: (code) => [0xe0, 0x01, code]
  },
  { name: "AUTH", version: "5.0", codes: codes("00 18 19"), bytes: (code) => [0xf0, 0x01, code] }
]

describe("reason codes", () => {
  it.each(CASES)("$name on $version decodes exactly its table", ({ version, codes, bytes }) => {
    const decoded: number[] = []
    for (let code = 0; code <= 0xff; code++) {
      const result = decodePacket(new Uint8Array(bytes(code)), version)
      if (result.ok) {
        decoded.push(code)
      } else {
        expect(result.error.code).toBe("MALFORMED_PACKET")
      }
    }
    expect(decoded).toEqual(codes)
  })

  it("encodes exactly the 5.0 tables", () => {
    for (const { name, version, codes, bytes } of CASES) {
      if (version !== "5.0") {
        continue
      }
      const sample = decodePacket(new Uint8Array(bytes(codes[0])), version)
      expect(sample.ok).toBe(true)
      if (!sample.ok) {
        continue
      }
      for (let code = 0; code <= 0xff; code++) {
        const packet = {
          ...sample.value.packet,
          ...("reasonCodes" in sample.value.packet ? { reasonCodes: [code] } : { reasonCode: code })
        } as MqttPacket
        const encode = (): Uint8Array => encodePacket(packet, "5.0")
        if (codes.includes(code)) {
          expect(encode()).toBeInstanceOf(Uint8Array)
        } else {
          expect(encode, `${name} ${String(code)}`).toThrow(EncodeError)
        }
      }
    }
  })

  it("names a code the types reject", () => {
    // @ts-expect-error Topic Filter invalid isn't a PUBACK code
    const packet: PubackPacket = { type: PacketType.PUBACK, packetId: 1, reasonCode: 0x8f }
    expect(() => encodePacket(packet)).toThrow("not valid in puback")
    expect(ReasonCode.NOT_AUTHORIZED).toBe(0x87)
    expect(ReasonCode.SUCCESS).toBe(0x00)
  })
})
