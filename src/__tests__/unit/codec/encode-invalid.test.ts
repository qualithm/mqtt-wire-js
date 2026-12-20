/**
 * Packets the specification forbids sending: the encoder refuses them.
 */

import { describe, expect, it } from "vitest"

import { EncodeError, type EncodeErrorCode } from "../../../codec/errors.js"
import { PacketType } from "../../../constants.js"
import { decodePacket } from "../../../packets/decode.js"
import { encodePacket } from "../../../packets/encode.js"
import type { ConnackProperties, MqttPacket, PublishPacket } from "../../../packets/types.js"
import type { ProtocolVersion } from "../../../types.js"

const VERSIONS = ["3.1.1", "5.0"] as const

/** A PUBLISH whose QoS and packet identifier the types may not allow. */
function loosePublish(qos: number, packetId?: number): PublishPacket {
  return {
    type: PacketType.PUBLISH,
    topic: "t",
    qos,
    packetId,
    retain: false,
    dup: false,
    payload: new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd, 0xee])
  } as unknown as PublishPacket
}

function expectRefused(
  packet: MqttPacket,
  version: ProtocolVersion,
  code: EncodeErrorCode = "INVALID_PACKET"
): void {
  let thrown: unknown
  try {
    encodePacket(packet, version)
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(EncodeError)
  expect(thrown).toBeInstanceOf(RangeError)
  expect((thrown as EncodeError).code).toBe(code)
}

describe("encodePacket refuses invalid packets", () => {
  describe.each(VERSIONS)("on %s", (version) => {
    it.each([1, 2])("a QoS %i PUBLISH with no packet identifier", (qos) => {
      expectRefused(loosePublish(qos), version)
    })

    it.each([1, 2])("a QoS %i PUBLISH with packet identifier 0 [MQTT-2.2.1-3]", (qos) => {
      expectRefused(loosePublish(qos, 0), version, "VALUE_OUT_OF_RANGE")
    })

    it("an empty SUBSCRIBE [MQTT-3.8.3-2]", () => {
      expectRefused({ type: PacketType.SUBSCRIBE, packetId: 1, subscriptions: [] }, version)
    })

    it("an empty UNSUBSCRIBE [MQTT-3.10.3-2]", () => {
      expectRefused({ type: PacketType.UNSUBSCRIBE, packetId: 1, topicFilters: [] }, version)
    })

    it("a refusing CONNACK that reports a session [MQTT-3.2.2-6]", () => {
      expectRefused({ type: PacketType.CONNACK, sessionPresent: true, reasonCode: 0x87 }, version)
    })

    it("a CONNACK with Maximum QoS 2 [§3.2.2.3.4]", () => {
      const properties = { maximumQoS: 2 } as unknown as ConnackProperties
      expectRefused(
        { type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00, properties },
        version
      )
    })

    it.each([1, 2] as const)("but not a QoS %i PUBLISH with a packet identifier", (qos) => {
      const packet = loosePublish(qos, 7)
      const decoded = decodePacket(encodePacket(packet, version), version)
      expect(decoded.ok && decoded.value.packet).toMatchObject({
        qos,
        packetId: 7,
        payload: packet.payload
      })
    })
  })

  it("a 3.1.1 CONNECT with a password and no username [MQTT-3.1.2-22], which 5.0 allows", () => {
    const connect = {
      type: PacketType.CONNECT,
      clientId: "c",
      cleanStart: true,
      keepAlive: 0,
      password: new Uint8Array([1])
    } as const
    expectRefused({ ...connect, protocolVersion: "3.1.1" }, "3.1.1")
    expect(encodePacket({ ...connect, protocolVersion: "5.0" }, "5.0")).toBeInstanceOf(Uint8Array)
  })

  it("an AUTH on 3.1.1 [§3.15]", () => {
    expectRefused({ type: PacketType.AUTH, reasonCode: 0x00 }, "3.1.1")
  })

  it("a 5.0 UNSUBACK with no reason codes [§3.11.3], which 3.1.1 never carries", () => {
    expectRefused({ type: PacketType.UNSUBACK, packetId: 1 }, "5.0")
    expectRefused({ type: PacketType.UNSUBACK, packetId: 1, reasonCodes: [] }, "5.0")
    expect(encodePacket({ type: PacketType.UNSUBACK, packetId: 1 }, "3.1.1").length).toBe(4)
  })

  it("a server's DISCONNECT with a session expiry interval [MQTT-3.14.2-2]", () => {
    const packet: MqttPacket = {
      type: PacketType.DISCONNECT,
      properties: { sessionExpiryInterval: 1 }
    }
    expect(() => encodePacket(packet, "5.0", { sender: "server" })).toThrow(EncodeError)
    expect(encodePacket(packet, "5.0", { sender: "client" }).length).toBeGreaterThan(2)
    expect(encodePacket(packet, "5.0").length).toBeGreaterThan(2)
  })

  it("a server's DISCONNECT with 0x04, which only a client sends [§3.14.2.1]", () => {
    const packet: MqttPacket = { type: PacketType.DISCONNECT, reasonCode: 0x04 }
    expect(() => encodePacket(packet, "5.0", { sender: "server" })).toThrow(EncodeError)
    expect(encodePacket(packet, "5.0", { sender: "client" })).toEqual(
      new Uint8Array([0xe0, 0x01, 0x04])
    )
  })
})

describe("encodePacket CONNECT version", () => {
  const connect = {
    type: PacketType.CONNECT,
    clientId: "c",
    cleanStart: true,
    keepAlive: 60
  } as const

  it("encodes a 3.1.1 CONNECT at level 4 with no properties when no version is given", () => {
    const bytes = encodePacket({ ...connect, protocolVersion: "3.1.1" })
    // "MQTT", level 4, clean session, keepalive 60, then the client ID
    expect([...bytes.slice(2)]).toEqual([0, 4, 77, 81, 84, 84, 4, 2, 0, 60, 0, 1, 99])
    const decoded = decodePacket(bytes)
    expect(decoded.ok && decoded.value.packet).toMatchObject({ protocolVersion: "3.1.1" })
  })

  it("throws when the version argument disagrees with the packet", () => {
    expectRefused({ ...connect, protocolVersion: "3.1.1" }, "5.0")
    expectRefused({ ...connect, protocolVersion: "5.0" }, "3.1.1")
  })
})

describe("packet types", () => {
  it("require a packet identifier at QoS 1 and 2 only", () => {
    const base = {
      type: PacketType.PUBLISH,
      topic: "t",
      retain: false,
      dup: false,
      payload: new Uint8Array()
    } as const
    // @ts-expect-error QoS 1 needs a packetId
    const missing: PublishPacket = { ...base, qos: 1 }
    // @ts-expect-error QoS 0 has no packetId
    const extra: PublishPacket = { ...base, qos: 0, packetId: 1 }
    // @ts-expect-error Maximum QoS is 0 or 1
    const maximum: ConnackProperties = { maximumQoS: 2 }
    expect([missing.qos, extra.qos, maximum.maximumQoS]).toEqual([1, 0, 2])
  })
})
