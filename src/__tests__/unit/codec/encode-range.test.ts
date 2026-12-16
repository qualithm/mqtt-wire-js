/**
 * Fixed-width numbers on encode: one out of range throws and never wraps.
 */

import { describe, expect, it } from "vitest"

import { EncodeError } from "../../../codec/errors.js"
import { BinaryWriter } from "../../../codec/writer.js"
import { PacketType } from "../../../constants.js"
import { decodePacket } from "../../../packets/decode.js"
import { encodePacket } from "../../../packets/encode.js"
import type { MqttPacket, PublishPacket } from "../../../packets/types.js"

const UINT16_MAX = 65_535
const UINT32_MAX = 4_294_967_295
const VARINT_MAX = 268_435_455

const CONNECT = {
  type: PacketType.CONNECT,
  protocolVersion: "5.0",
  clientId: "c",
  cleanStart: true,
  keepAlive: 60
} as const
const CONNACK = { type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00 } as const
const PUBLISH = {
  type: PacketType.PUBLISH,
  topic: "t",
  qos: 0,
  retain: false,
  dup: false,
  payload: new Uint8Array([1])
} as const
const SUBSCRIPTION = { topicFilter: "t", options: { qos: 0 } } as const

type NumberField = {
  /** What the error message names. */
  name: string
  min: number
  max: number
  packet: (value: number) => MqttPacket
}

/** A field in the CONNECT, CONNACK or PUBLISH property block. */
function property(
  packet: typeof CONNECT | typeof CONNACK | typeof PUBLISH,
  key: string
): NumberField["packet"] {
  return (value) => ({ ...packet, properties: { [key]: value } })
}

function will(key: string): NumberField["packet"] {
  return (value) => ({
    ...CONNECT,
    will: {
      topic: "t",
      payload: new Uint8Array(),
      qos: 0,
      retain: false,
      properties: { [key]: value }
    }
  })
}

const PROPERTIES: NumberField[] = [
  {
    name: "Session Expiry Interval",
    min: 0,
    max: UINT32_MAX,
    packet: property(CONNECT, "sessionExpiryInterval")
  },
  { name: "Receive Maximum", min: 1, max: UINT16_MAX, packet: property(CONNECT, "receiveMaximum") },
  {
    name: "Maximum Packet Size",
    min: 1,
    max: UINT32_MAX,
    packet: property(CONNECT, "maximumPacketSize")
  },
  {
    name: "Topic Alias Maximum",
    min: 0,
    max: UINT16_MAX,
    packet: property(CONNACK, "topicAliasMaximum")
  },
  {
    name: "Server Keep Alive",
    min: 0,
    max: UINT16_MAX,
    packet: property(CONNACK, "serverKeepAlive")
  },
  { name: "Topic Alias", min: 1, max: UINT16_MAX, packet: property(PUBLISH, "topicAlias") },
  {
    name: "Message Expiry Interval",
    min: 0,
    max: UINT32_MAX,
    packet: property(PUBLISH, "messageExpiryInterval")
  },
  {
    name: "Payload Format Indicator",
    min: 0,
    max: 1,
    packet: property(PUBLISH, "payloadFormatIndicator")
  },
  { name: "Will Delay Interval", min: 0, max: UINT32_MAX, packet: will("willDelayInterval") },
  {
    name: "Subscription Identifier",
    min: 1,
    max: VARINT_MAX,
    packet: (value) => ({
      type: PacketType.SUBSCRIBE,
      packetId: 1,
      subscriptions: [SUBSCRIPTION],
      properties: { subscriptionIdentifier: value }
    })
  }
]

const PACKET_IDS: NumberField[] = [
  ...[1, 2].map((qos) => ({
    packet: (packetId: number): MqttPacket =>
      ({ ...PUBLISH, qos, packetId }) as unknown as PublishPacket
  })),
  ...[PacketType.PUBACK, PacketType.PUBREC, PacketType.PUBREL, PacketType.PUBCOMP].map((type) => ({
    packet: (packetId: number): MqttPacket => ({ type, packetId })
  })),
  {
    packet: (packetId: number): MqttPacket => ({
      type: PacketType.SUBSCRIBE,
      packetId,
      subscriptions: [SUBSCRIPTION]
    })
  },
  {
    packet: (packetId: number): MqttPacket => ({
      type: PacketType.SUBACK,
      packetId,
      reasonCodes: [0x00]
    })
  },
  {
    packet: (packetId: number): MqttPacket => ({
      type: PacketType.UNSUBSCRIBE,
      packetId,
      topicFilters: ["t"]
    })
  },
  {
    packet: (packetId: number): MqttPacket => ({
      type: PacketType.UNSUBACK,
      packetId,
      reasonCodes: [0x00]
    })
  }
].map((field) => ({ name: "packetId", min: 1, max: UINT16_MAX, ...field }))

const FIELDS: NumberField[] = [
  ...PROPERTIES,
  ...PACKET_IDS,
  {
    name: "keepAlive",
    min: 0,
    max: UINT16_MAX,
    packet: (keepAlive) => ({ ...CONNECT, keepAlive })
  }
]

describe("out-of-range numbers on encode", () => {
  describe.each(FIELDS)("$name", ({ name, min, max, packet }) => {
    it.each([min - 1, -1, max + 1, 1.5, Number.NaN])("throws at %d", (value) => {
      let thrown: unknown
      try {
        encodePacket(packet(value), "5.0")
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(EncodeError)
      expect(thrown).toBeInstanceOf(RangeError)
      expect(thrown).toMatchObject({ code: "VALUE_OUT_OF_RANGE" })
      expect((thrown as Error).message).toContain(name)
    })

    it.each([min, max])("round-trips %d", (value) => {
      const decoded = decodePacket(encodePacket(packet(value), "5.0"), "5.0")
      expect(decoded.ok && decoded.value.packet).toMatchObject(packet(value))
    })
  })

  it.each([
    ["a will", { ...CONNECT, will: { topic: "t", payload: new Uint8Array(), retain: false } }],
    ["a PUBLISH", PUBLISH],
    ["a subscription", { type: PacketType.SUBSCRIBE, packetId: 1 }]
  ])("throws for QoS 3 on %s", (_name, base) => {
    const packet = {
      ...base,
      qos: 3,
      packetId: 1,
      will: "will" in base ? { ...base.will, qos: 3 } : undefined,
      subscriptions: [{ topicFilter: "t", options: { qos: 3 } }]
    } as unknown as MqttPacket
    expect(() => encodePacket(packet, "5.0")).toThrow("qos must be an integer from 0 to 2")
  })

  it("throws for a Retain Handling of 3", () => {
    const packet = {
      type: PacketType.SUBSCRIBE,
      packetId: 1,
      subscriptions: [{ topicFilter: "t", options: { qos: 0, retainHandling: 3 } }]
    } as unknown as MqttPacket
    expect(() => encodePacket(packet, "5.0")).toThrow("retainHandling must be")
  })
})

describe("BinaryWriter fixed-width numbers", () => {
  it.each([
    ["writeUint8", 0xff],
    ["writeUint16", UINT16_MAX],
    ["writeUint32", UINT32_MAX]
  ] as const)("%s writes nothing for a value it can't carry", (method, max) => {
    for (const value of [-1, max + 1, 1.5]) {
      const writer = new BinaryWriter()
      expect(() => writer[method](value)).toThrow(RangeError)
      expect(writer.length).toBe(0)
    }
    expect(new BinaryWriter()[method](max).length).toBe(Math.log2(max + 1) / 8)
  })
})
