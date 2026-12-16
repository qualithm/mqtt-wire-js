/**
 * Decode limits tests.
 *
 * Each over-limit case puts malformed UTF-8 in the first entry past the
 * limit: a decoder that read that entry would fail with MALFORMED_UTF8, so a
 * QUOTA_EXCEEDED result shows the entry was refused before it was decoded.
 */

import { describe, expect, it } from "vitest"

import { BinaryReader } from "../../../codec/reader.js"
import { BinaryWriter } from "../../../codec/writer.js"
import { PacketType, PropertyId } from "../../../constants.js"
import { decodePacket } from "../../../packets/decode.js"
import { encodePacket } from "../../../packets/encode.js"
import { decodeProperties } from "../../../packets/properties.js"
import type { PublishPacket, SubscribePacket, UnsubscribePacket } from "../../../packets/types.js"
import type { ProtocolVersion } from "../../../types.js"

const LIMIT = 32

/** An empty-key, empty-value USER_PROPERTY pair. */
const EMPTY_PAIR = [PropertyId.USER_PROPERTY, 0, 0, 0, 0]

/** A USER_PROPERTY pair whose key is invalid UTF-8. */
const MALFORMED_PAIR = [PropertyId.USER_PROPERTY, 0, 1, 0xff, 0, 0]

/** A property block: a one-byte length prefix and `body`. */
function propertyBlock(body: number[]): Uint8Array {
  const writer = new BinaryWriter()
  writer.writeVariableByteInteger(body.length)
  for (const byte of body) {
    writer.writeUint8(byte)
  }
  return writer.toUint8Array()
}

/** `count` empty pairs, then one malformed pair when `trailing` is set. */
function userPropertyBody(count: number, trailing: boolean): number[] {
  const body: number[] = []
  for (let i = 0; i < count; i++) {
    body.push(...EMPTY_PAIR)
  }
  if (trailing) {
    body.push(...MALFORMED_PAIR)
  }
  return body
}

/** A SUBSCRIBE or UNSUBSCRIBE frame with `entries` raw payload entries. */
function listFrame(
  type: typeof PacketType.SUBSCRIBE | typeof PacketType.UNSUBSCRIBE,
  entries: number[][],
  version: ProtocolVersion
): Uint8Array {
  const body: number[] = [0x00, 0x01] // packet id
  if (version === "5.0") {
    body.push(0x00) // empty properties
  }
  for (const entry of entries) {
    body.push(...entry)
  }
  const writer = new BinaryWriter()
  writer.writeUint8((type << 4) | 0x02)
  writer.writeVariableByteInteger(body.length)
  for (const byte of body) {
    writer.writeUint8(byte)
  }
  return writer.toUint8Array()
}

/** Topic filter "a", optionally with its SUBSCRIBE options byte. */
function filterEntry(withOptions: boolean): number[] {
  return withOptions ? [0x00, 0x01, 0x61, 0x01] : [0x00, 0x01, 0x61]
}

/** Topic filter of invalid UTF-8, optionally with its SUBSCRIBE options byte. */
function malformedEntry(withOptions: boolean): number[] {
  return withOptions ? [0x00, 0x01, 0xff, 0x01] : [0x00, 0x01, 0xff]
}

function entries(count: number, withOptions: boolean, trailing: boolean): number[][] {
  const list = Array.from({ length: count }, () => filterEntry(withOptions))
  if (trailing) {
    list.push(malformedEntry(withOptions))
  }
  return list
}

describe("decodeProperties limits", () => {
  it("decodes a block at maximumUserProperties", () => {
    const reader = new BinaryReader(propertyBlock(userPropertyBody(LIMIT, false)))
    const result = decodeProperties(reader, PacketType.PUBLISH, { maximumUserProperties: LIMIT })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.get(PropertyId.USER_PROPERTY)).toHaveLength(LIMIT)
    }
  })

  it("refuses the pair past maximumUserProperties before decoding it", () => {
    const body = userPropertyBody(LIMIT, true)
    const bytes = propertyBlock(body)
    const prefix = bytes.length - body.length
    const reader = new BinaryReader(bytes)
    const result = decodeProperties(reader, PacketType.PUBLISH, { maximumUserProperties: LIMIT })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe("QUOTA_EXCEEDED")
      // Just past the 33rd pair's id: its key and value were never read.
      expect(result.error.offset).toBe(prefix + LIMIT * EMPTY_PAIR.length + 1)
    }
  })

  it("reads the malformed pair when no limit is set", () => {
    const reader = new BinaryReader(propertyBlock(userPropertyBody(LIMIT, true)))
    const result = decodeProperties(reader, PacketType.PUBLISH)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe("MALFORMED_UTF8")
    }
  })

  it("refuses every user property when maximumUserProperties is 0", () => {
    const reader = new BinaryReader(propertyBlock(userPropertyBody(0, true)))
    const result = decodeProperties(reader, PacketType.PUBLISH, { maximumUserProperties: 0 })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe("QUOTA_EXCEEDED")
    }
  })

  it("does not count other properties against maximumUserProperties", () => {
    const body = [PropertyId.PAYLOAD_FORMAT_INDICATOR, 1, ...userPropertyBody(1, false)]
    const reader = new BinaryReader(propertyBlock(body))
    const result = decodeProperties(reader, PacketType.PUBLISH, { maximumUserProperties: 1 })

    expect(result.ok).toBe(true)
  })

  it("decodes a block at maximumPropertyBytes", () => {
    const body = userPropertyBody(4, false)
    const reader = new BinaryReader(propertyBlock(body))
    const result = decodeProperties(reader, PacketType.PUBLISH, {
      maximumPropertyBytes: body.length
    })

    expect(result.ok).toBe(true)
  })

  it("refuses a block over maximumPropertyBytes before decoding any property", () => {
    // Every pair is malformed, so reading even one would fail differently.
    const body = [...MALFORMED_PAIR, ...MALFORMED_PAIR]
    const reader = new BinaryReader(propertyBlock(body))
    const result = decodeProperties(reader, PacketType.PUBLISH, {
      maximumPropertyBytes: body.length - 1
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe("PROPERTIES_TOO_LARGE")
      expect(result.error.offset).toBe(1)
    }
  })

  it("refuses an over-limit block whose bytes have not all arrived", () => {
    const writer = new BinaryWriter()
    writer.writeVariableByteInteger(100_000)
    const reader = new BinaryReader(writer.toUint8Array())
    const result = decodeProperties(reader, PacketType.PUBLISH, { maximumPropertyBytes: 1024 })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe("PROPERTIES_TOO_LARGE")
    }
  })
})

describe("decodePacket SUBSCRIBE limits", () => {
  describe.each(["3.1.1", "5.0"] as const)("on MQTT %s", (version) => {
    it("decodes a SUBSCRIBE at maximumSubscriptionsPerPacket", () => {
      const bytes = listFrame(PacketType.SUBSCRIBE, entries(LIMIT, true, false), version)
      const result = decodePacket(bytes, version, 0, { maximumSubscriptionsPerPacket: LIMIT })

      expect(result.ok).toBe(true)
      if (result.ok) {
        expect((result.value.packet as SubscribePacket).subscriptions).toHaveLength(LIMIT)
      }
    })

    it("refuses the entry past maximumSubscriptionsPerPacket before decoding it", () => {
      const bytes = listFrame(PacketType.SUBSCRIBE, entries(LIMIT, true, true), version)
      const result = decodePacket(bytes, version, 0, { maximumSubscriptionsPerPacket: LIMIT })

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error.code).toBe("QUOTA_EXCEEDED")
      }

      const unbounded = decodePacket(bytes, version)
      expect(!unbounded.ok && unbounded.error.code).toBe("MALFORMED_UTF8")
    })
  })
})

describe("decodePacket UNSUBSCRIBE limits", () => {
  describe.each(["3.1.1", "5.0"] as const)("on MQTT %s", (version) => {
    it("decodes an UNSUBSCRIBE at maximumSubscriptionsPerPacket", () => {
      const bytes = listFrame(PacketType.UNSUBSCRIBE, entries(LIMIT, false, false), version)
      const result = decodePacket(bytes, version, 0, { maximumSubscriptionsPerPacket: LIMIT })

      expect(result.ok).toBe(true)
      if (result.ok) {
        expect((result.value.packet as UnsubscribePacket).topicFilters).toHaveLength(LIMIT)
      }
    })

    it("refuses the topic filter past maximumSubscriptionsPerPacket before decoding it", () => {
      const bytes = listFrame(PacketType.UNSUBSCRIBE, entries(LIMIT, false, true), version)
      const result = decodePacket(bytes, version, 0, { maximumSubscriptionsPerPacket: LIMIT })

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error.code).toBe("QUOTA_EXCEEDED")
      }

      const unbounded = decodePacket(bytes, version)
      expect(!unbounded.ok && unbounded.error.code).toBe("MALFORMED_UTF8")
    })
  })
})

describe("decodePacket property limits", () => {
  const publish = (count: number): PublishPacket => ({
    type: PacketType.PUBLISH,
    topic: "t",
    packetId: 1,
    qos: 1,
    retain: false,
    dup: false,
    payload: new Uint8Array(0),
    properties: {
      userProperties: Array.from({ length: count }, (_, i) => [String(i), ""] as const)
    }
  })

  it("passes maximumUserProperties to the PUBLISH property block", () => {
    const atLimit = decodePacket(encodePacket(publish(LIMIT), "5.0"), "5.0", 0, {
      maximumUserProperties: LIMIT
    })
    expect(atLimit.ok).toBe(true)

    const over = decodePacket(encodePacket(publish(LIMIT + 1), "5.0"), "5.0", 0, {
      maximumUserProperties: LIMIT
    })
    expect(!over.ok && over.error.code).toBe("QUOTA_EXCEEDED")
  })

  it("passes the limits to the CONNECT and will property blocks", () => {
    const userProperties = [["a", ""] as const, ["b", ""] as const]
    const connect = encodePacket(
      {
        type: PacketType.CONNECT,
        protocolVersion: "5.0",
        clientId: "c",
        cleanStart: true,
        keepAlive: 60,
        will: {
          topic: "w",
          payload: new Uint8Array(0),
          qos: 0,
          retain: false,
          properties: { userProperties }
        }
      },
      "5.0"
    )
    expect(decodePacket(connect, "5.0", 0, { maximumUserProperties: 2 }).ok).toBe(true)

    const over = decodePacket(connect, "5.0", 0, { maximumUserProperties: 1 })
    expect(!over.ok && over.error.code).toBe("QUOTA_EXCEEDED")

    const tooLarge = decodePacket(connect, "5.0", 0, { maximumPropertyBytes: 4 })
    expect(!tooLarge.ok && tooLarge.error.code).toBe("PROPERTIES_TOO_LARGE")
  })

  it.each([
    [{ type: PacketType.PUBACK, packetId: 1, reasonCode: 0x10 }],
    [{ type: PacketType.PUBREC, packetId: 1, reasonCode: 0x10 }],
    [{ type: PacketType.PUBREL, packetId: 1, reasonCode: 0x92 }],
    [{ type: PacketType.PUBCOMP, packetId: 1, reasonCode: 0x92 }],
    [{ type: PacketType.SUBACK, packetId: 1, reasonCodes: [0x00] }],
    [{ type: PacketType.UNSUBACK, packetId: 1, reasonCodes: [0x00] }],
    [{ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00 }],
    [{ type: PacketType.DISCONNECT, reasonCode: 0x00 }],
    [{ type: PacketType.AUTH, reasonCode: 0x18 }]
  ] as const)("refuses an over-limit property block on packet type %#", (base) => {
    const packet = { ...base, properties: { userProperties: [["k", "v"] as const] } }
    const bytes = encodePacket(packet, "5.0")

    expect(decodePacket(bytes, "5.0").ok).toBe(true)
    const over = decodePacket(bytes, "5.0", 0, { maximumUserProperties: 0 })
    expect(!over.ok && over.error.code).toBe("QUOTA_EXCEEDED")
  })
})
