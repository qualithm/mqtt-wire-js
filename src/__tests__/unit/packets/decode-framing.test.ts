/**
 * Reserved fixed-header flags, bytes past a packet's last field, and overlong remaining lengths:
 * the decoder refuses each.
 */

import { describe, expect, it } from "vitest"

import { StreamFramer } from "../../../codec/framing.js"
import { decodeVariableByteInteger } from "../../../codec/varint.js"
import { PACKET_TYPE_NAME, PacketType } from "../../../constants.js"
import { decodePacket } from "../../../packets/decode.js"
import { encodePacket } from "../../../packets/encode.js"
import type { MqttPacket } from "../../../packets/types.js"
import { fromHex } from "../../../testing/index.js"
import type { DecodeErrorCode, ProtocolVersion } from "../../../types.js"

const VERSIONS = ["3.1.1", "5.0"] as const

function errorCode(bytes: Uint8Array, version: ProtocolVersion): DecodeErrorCode | "decoded" {
  const result = decodePacket(bytes, version)
  return result.ok ? "decoded" : result.error.code
}

/** A packet of every type but PUBLISH and AUTH, as `version` encodes it. */
function packets(version: ProtocolVersion): MqttPacket[] {
  return [
    {
      type: PacketType.CONNECT,
      protocolVersion: version,
      clientId: "c",
      cleanStart: true,
      keepAlive: 60
    },
    { type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00 },
    { type: PacketType.PUBACK, packetId: 1 },
    { type: PacketType.PUBREC, packetId: 1 },
    { type: PacketType.PUBREL, packetId: 1 },
    { type: PacketType.PUBCOMP, packetId: 1 },
    {
      type: PacketType.SUBSCRIBE,
      packetId: 1,
      subscriptions: [{ topicFilter: "t", options: { qos: 0 } }]
    },
    { type: PacketType.SUBACK, packetId: 1, reasonCodes: [0x00] },
    { type: PacketType.UNSUBSCRIBE, packetId: 1, topicFilters: ["t"] },
    { type: PacketType.UNSUBACK, packetId: 1, reasonCodes: [0x00] },
    { type: PacketType.PINGREQ },
    { type: PacketType.PINGRESP },
    { type: PacketType.DISCONNECT }
  ]
}

const CASES = VERSIONS.flatMap((version) => [
  ...packets(version).map((packet) => ({
    name: PACKET_TYPE_NAME[packet.type],
    version,
    bytes: encodePacket(packet, version)
  })),
  ...(version === "5.0"
    ? [{ name: "AUTH", version, bytes: encodePacket({ type: PacketType.AUTH, reasonCode: 0x18 }) }]
    : [])
])

describe("reserved fixed-header flags [MQTT-2.1.3-1]", () => {
  it.each(CASES)("refuses any other flags on $name ($version)", ({ bytes, version }) => {
    expect(errorCode(bytes, version)).toBe("decoded")
    for (let flags = 0; flags <= 0x0f; flags++) {
      if (flags === (bytes[0] & 0x0f)) {
        continue
      }
      const changed = Uint8Array.from(bytes)
      changed[0] = (bytes[0] & 0xf0) | flags
      expect(errorCode(changed, version)).toBe("MALFORMED_PACKET")
    }
  })
})

describe("bytes past a packet's last field", () => {
  it.each(VERSIONS)("refuses a CONNECT with two trailing bytes (%s)", (version) => {
    const connect = encodePacket(packets(version)[0])
    const padded = new Uint8Array([...connect, 0xde, 0xad])
    padded[1] += 2

    expect(errorCode(padded, version)).toBe("MALFORMED_PACKET")
  })

  it.each([
    ["PUBACK", "40 04 00 01 ff ff"],
    ["PUBREC", "50 04 00 01 ff ff"],
    ["PUBREL", "62 04 00 01 ff ff"],
    ["PUBCOMP", "70 04 00 01 ff ff"],
    ["PUBACK with a 5.0 reason code", "40 03 00 01 00"],
    ["DISCONNECT", "e0 02 00 00"],
    ["UNSUBACK with a 5.0 reason code", "b0 03 00 01 00"]
  ])("refuses a 3.1.1 %s longer than 3.1.1 defines", (_name, hex) => {
    expect(errorCode(fromHex(hex), "3.1.1")).toBe("MALFORMED_PACKET")
  })

  it.each([
    ["PUBACK", "40 01 00"],
    ["PUBREC", "50 01 00"],
    ["PUBREL", "62 01 00"],
    ["PUBCOMP", "70 01 00"]
  ])("refuses a 3.1.1 %s shorter than its packet identifier", (_name, hex) => {
    expect(errorCode(fromHex(hex), "3.1.1")).toBe("MALFORMED_PACKET")
  })

  it.each([
    ["packet identifier alone", "40 02 00 01"],
    ["reason code", "40 03 00 01 10"],
    ["reason code and empty properties", "40 04 00 01 10 00"]
  ])("accepts a 5.0 PUBACK with its %s", (_name, hex) => {
    expect(errorCode(fromHex(hex), "5.0")).toBe("decoded")
  })

  it("refuses bytes after the properties of a 5.0 PUBACK", () => {
    expect(errorCode(fromHex("40 05 00 01 10 00 ff"), "5.0")).toBe("MALFORMED_PACKET")
  })
})

describe("variable byte integers not in their shortest form [MQTT-1.5.5-1]", () => {
  it.each(["80 00", "ff 00", "80 80 00", "ff ff ff 00"])("refuses %s", (hex) => {
    const result = decodeVariableByteInteger(fromHex(hex), 0)
    expect(!result.ok && result.error.code).toBe("MALFORMED_VARINT")
  })

  it("accepts 00 and 80 01", () => {
    expect(decodeVariableByteInteger(fromHex("00"), 0)).toMatchObject({ value: { value: 0 } })
    expect(decodeVariableByteInteger(fromHex("80 01"), 0)).toMatchObject({ value: { value: 128 } })
  })

  it.each(VERSIONS)("refuses a PINGREQ with remaining length 80 00 (%s)", (version) => {
    expect(errorCode(fromHex("c0 80 00"), version)).toBe("MALFORMED_VARINT")
  })

  it("is an error from StreamFramer", () => {
    const framer = new StreamFramer()
    framer.push(fromHex("c0 80 00"))
    expect(framer.read()).toMatchObject({ status: "error", error: { code: "MALFORMED_VARINT" } })
  })
})
