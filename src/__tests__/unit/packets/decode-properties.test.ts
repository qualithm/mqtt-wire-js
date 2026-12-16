/**
 * Which packets carry which property, and the values the specification forbids (§2.2.2.2).
 */

import { describe, expect, it } from "vitest"

import { BinaryReader } from "../../../codec/reader.js"
import { PACKET_TYPE_NAME, PacketType, PROPERTY_ID_NAME, PropertyId } from "../../../constants.js"
import { decodePacket } from "../../../packets/decode.js"
import {
  type DecodeOptions,
  decodeProperties,
  type PropertyOwner,
  WILL_PROPERTIES
} from "../../../packets/properties.js"
import type { DecodeErrorCode } from "../../../types.js"

const {
  CONNECT,
  CONNACK,
  PUBLISH,
  PUBACK,
  PUBREC,
  PUBREL,
  PUBCOMP,
  SUBSCRIBE,
  SUBACK,
  UNSUBSCRIBE,
  UNSUBACK,
  DISCONNECT,
  AUTH
} = PacketType
const WILL = WILL_PROPERTIES

const OWNERS: PropertyOwner[] = [
  WILL,
  CONNECT,
  CONNACK,
  PUBLISH,
  PUBACK,
  PUBREC,
  PUBREL,
  PUBCOMP,
  SUBSCRIBE,
  SUBACK,
  UNSUBSCRIBE,
  UNSUBACK,
  DISCONNECT,
  AUTH
]

const STRING = [0x00, 0x01, 0x61]
const UINT32 = [0x00, 0x00, 0x00, 0x01]
const UINT16 = [0x00, 0x01]
const BYTE = [0x01]

/** The §2.2.2.2 table, copied from the specification: identifier, a valid value, and its packets. */
const TABLE: [PropertyId, number[], PropertyOwner[]][] = [
  [PropertyId.PAYLOAD_FORMAT_INDICATOR, BYTE, [PUBLISH, WILL]],
  [PropertyId.MESSAGE_EXPIRY_INTERVAL, UINT32, [PUBLISH, WILL]],
  [PropertyId.CONTENT_TYPE, STRING, [PUBLISH, WILL]],
  [PropertyId.RESPONSE_TOPIC, STRING, [PUBLISH, WILL]],
  [PropertyId.CORRELATION_DATA, STRING, [PUBLISH, WILL]],
  [PropertyId.SUBSCRIPTION_IDENTIFIER, BYTE, [PUBLISH, SUBSCRIBE]],
  [PropertyId.SESSION_EXPIRY_INTERVAL, UINT32, [CONNECT, CONNACK, DISCONNECT]],
  [PropertyId.ASSIGNED_CLIENT_IDENTIFIER, STRING, [CONNACK]],
  [PropertyId.SERVER_KEEP_ALIVE, UINT16, [CONNACK]],
  [PropertyId.AUTHENTICATION_METHOD, STRING, [CONNECT, CONNACK, AUTH]],
  [PropertyId.AUTHENTICATION_DATA, STRING, [CONNECT, CONNACK, AUTH]],
  [PropertyId.REQUEST_PROBLEM_INFORMATION, BYTE, [CONNECT]],
  [PropertyId.WILL_DELAY_INTERVAL, UINT32, [WILL]],
  [PropertyId.REQUEST_RESPONSE_INFORMATION, BYTE, [CONNECT]],
  [PropertyId.RESPONSE_INFORMATION, STRING, [CONNACK]],
  [PropertyId.SERVER_REFERENCE, STRING, [CONNACK, DISCONNECT]],
  [
    PropertyId.REASON_STRING,
    STRING,
    [CONNACK, PUBACK, PUBREC, PUBREL, PUBCOMP, SUBACK, UNSUBACK, DISCONNECT, AUTH]
  ],
  [PropertyId.RECEIVE_MAXIMUM, UINT16, [CONNECT, CONNACK]],
  [PropertyId.TOPIC_ALIAS_MAXIMUM, UINT16, [CONNECT, CONNACK]],
  [PropertyId.TOPIC_ALIAS, UINT16, [PUBLISH]],
  [PropertyId.MAXIMUM_QOS, BYTE, [CONNACK]],
  [PropertyId.RETAIN_AVAILABLE, BYTE, [CONNACK]],
  [PropertyId.USER_PROPERTY, [...STRING, ...STRING], OWNERS],
  [PropertyId.MAXIMUM_PACKET_SIZE, UINT32, [CONNECT, CONNACK]],
  [PropertyId.WILDCARD_SUBSCRIPTION_AVAILABLE, BYTE, [CONNACK]],
  [PropertyId.SUBSCRIPTION_IDENTIFIER_AVAILABLE, BYTE, [CONNACK]],
  [PropertyId.SHARED_SUBSCRIPTION_AVAILABLE, BYTE, [CONNACK]]
]

type Outcome = DecodeErrorCode | "decoded"

/** Decode a block holding `properties`, each an identifier and its value bytes. */
function decodeBlock(
  owner: PropertyOwner,
  properties: [PropertyId, number[]][],
  options?: DecodeOptions
): Outcome {
  const body = properties.flatMap(([id, value]) => [id, ...value])
  const reader = new BinaryReader(new Uint8Array([body.length, ...body]))
  const result = decodeProperties(reader, owner, options)
  return result.ok ? "decoded" : result.error.code
}

describe("property placement [§2.2.2.2]", () => {
  it("covers every property identifier", () => {
    expect(TABLE.map(([id]) => id).sort()).toEqual(Object.values(PropertyId).sort())
  })

  const cases = TABLE.flatMap(([id, value, owners]) =>
    OWNERS.map((owner) => ({
      property: PROPERTY_ID_NAME[id],
      place: owner === WILL ? "will properties" : PACKET_TYPE_NAME[owner],
      outcome: owners.includes(owner) ? "decoded" : "MALFORMED_PACKET",
      decode: () => decodeBlock(owner, [[id, value]])
    }))
  )
  it.each(cases)("$property in $place: $outcome", ({ decode, outcome }) => {
    expect(decode()).toBe(outcome)
  })
})

describe("property values", () => {
  it.each<[PropertyId, number[], PropertyOwner]>([
    [PropertyId.PAYLOAD_FORMAT_INDICATOR, [9], PUBLISH],
    [PropertyId.PAYLOAD_FORMAT_INDICATOR, [2], WILL],
    [PropertyId.REQUEST_PROBLEM_INFORMATION, [7], CONNECT],
    [PropertyId.REQUEST_RESPONSE_INFORMATION, [2], CONNECT],
    [PropertyId.RETAIN_AVAILABLE, [2], CONNACK],
    [PropertyId.WILDCARD_SUBSCRIPTION_AVAILABLE, [2], CONNACK],
    [PropertyId.SUBSCRIPTION_IDENTIFIER_AVAILABLE, [2], CONNACK],
    [PropertyId.SHARED_SUBSCRIPTION_AVAILABLE, [2], CONNACK],
    [PropertyId.MAXIMUM_QOS, [2], CONNACK],
    [PropertyId.RECEIVE_MAXIMUM, [0, 0], CONNECT],
    [PropertyId.MAXIMUM_PACKET_SIZE, [0, 0, 0, 0], CONNECT],
    [PropertyId.TOPIC_ALIAS, [0, 0], PUBLISH],
    [PropertyId.SUBSCRIPTION_IDENTIFIER, [0], SUBSCRIBE]
  ])("refuse property %i with value %j", (id, value, owner) => {
    expect(decodeBlock(owner, [[id, value]])).toBe("PROTOCOL_ERROR")
  })

  it("accept 0 where the specification gives it a meaning", () => {
    expect(
      decodeBlock(CONNECT, [
        [PropertyId.SESSION_EXPIRY_INTERVAL, [0, 0, 0, 0]],
        [PropertyId.TOPIC_ALIAS_MAXIMUM, [0, 0]],
        [PropertyId.REQUEST_PROBLEM_INFORMATION, [0]]
      ])
    ).toBe("decoded")
  })
})

describe("Subscription Identifier", () => {
  const two: [PropertyId, number[]][] = [
    [PropertyId.SUBSCRIPTION_IDENTIFIER, [1]],
    [PropertyId.SUBSCRIPTION_IDENTIFIER, [2]]
  ]

  it("may not repeat in SUBSCRIBE [§3.8.2.1.2] but may in PUBLISH [§3.3.2.3.8]", () => {
    expect(decodeBlock(SUBSCRIBE, two)).toBe("PROTOCOL_ERROR")
    expect(decodeBlock(PUBLISH, two)).toBe("decoded")
    expect(decodeBlock(PUBLISH, two, { sender: "server" })).toBe("decoded")
  })

  it("is refused in a PUBLISH from a client [MQTT-3.3.4-6]", () => {
    expect(decodeBlock(PUBLISH, two.slice(1), { sender: "client" })).toBe("PROTOCOL_ERROR")
    expect(decodeBlock(SUBSCRIBE, two.slice(1), { sender: "client" })).toBe("decoded")
  })
})

describe("CONNECT", () => {
  /** A 5.0 CONNECT for client "c" with a will, holding the given property blocks. */
  function connect(properties: number[], willProperties: number[]): Uint8Array {
    const body = [
      ...[0x00, 0x04, 0x4d, 0x51, 0x54, 0x54, 0x05, 0x06, 0x00, 0x3c],
      properties.length,
      ...properties,
      ...[0x00, 0x01, 0x63],
      willProperties.length,
      ...willProperties,
      ...[0x00, 0x01, 0x74, 0x00, 0x00]
    ]
    return new Uint8Array([0x10, body.length, ...body])
  }
  const receiveMaximum = [PropertyId.RECEIVE_MAXIMUM, 0x00, 0x0a]
  const willDelay = [PropertyId.WILL_DELAY_INTERVAL, ...UINT32]

  it("takes its own properties and the will's, each in its own block", () => {
    const result = decodePacket(connect(receiveMaximum, willDelay), "5.0")
    expect(result.ok && result.value.packet).toMatchObject({
      properties: { receiveMaximum: 10 },
      will: { properties: { willDelayInterval: 1 } }
    })
  })

  it.each([
    ["a CONNECT property in the will", connect([], receiveMaximum)],
    ["a will property in the CONNECT", connect(willDelay, [])],
    ["Topic Alias", connect([PropertyId.TOPIC_ALIAS, 0x00, 0x01], [])],
    ["Assigned Client Identifier", connect([PropertyId.ASSIGNED_CLIENT_IDENTIFIER, ...STRING], [])]
  ])("refuses %s", (_name, bytes) => {
    const result = decodePacket(bytes, "5.0")
    expect(!result.ok && result.error.code).toBe("MALFORMED_PACKET")
  })
})
