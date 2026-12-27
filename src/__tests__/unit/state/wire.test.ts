import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest"

import { EncodeError } from "../../../codec/errors.js"
import { PacketType } from "../../../constants.js"
import { MqttWireError } from "../../../errors.js"
import { decodePacket } from "../../../packets/decode.js"
import { encodePacket } from "../../../packets/encode.js"
import type {
  ConnackPacket,
  ConnectPacket,
  DisconnectPacket,
  PublishPacket,
  PubrelPacket,
  SubackPacket,
  SubscribePacket,
  UnsubackPacket,
  UnsubscribePacket
} from "../../../packets/types.js"
import type {
  ConnackReasonCode,
  PubackReasonCode,
  ServerDisconnectReasonCode
} from "../../../reason-codes.js"
import { type PacketIdAllocator, PacketIdExhaustedError } from "../../../state/packet-id.js"
import type { QoSFlowTracker } from "../../../state/qos-flow.js"
import { TopicAliasError } from "../../../state/topic-alias.js"
import {
  DEFAULT_WIRE_OPTIONS,
  type LifecycleHooks,
  type MqttWireOptions,
  type OnPublishHook,
  type PublishOutcome
} from "../../../state/types.js"
import type { QoS, ReasonCode } from "../../../types.js"
import {
  ConnectTimeoutError,
  MqttWire,
  PacketTooLargeError,
  ProtocolError,
  ReceiveMaximumExceededError,
  SessionTakenOverError,
  StateError
} from "../../../wire.js"

/**
 * Helper to create MqttWire with mock hooks.
 */
function createWire(
  hooks: Partial<LifecycleHooks> = {},
  options: MqttWireOptions = {}
): {
  wire: MqttWire
  onSend: ReturnType<typeof vi.fn>
  onConnect: ReturnType<typeof vi.fn>
  sentPackets: Uint8Array[]
} {
  const sentPackets: Uint8Array[] = []
  const onSend = vi.fn(async (data: Uint8Array) => {
    sentPackets.push(data)
    return Promise.resolve()
  })
  const onConnect = vi.fn(
    (_packet: ConnectPacket): ConnackPacket => ({
      type: PacketType.CONNACK,
      sessionPresent: false,
      reasonCode: 0x00
    })
  )
  const wire = new MqttWire({ onSend, onConnect, ...hooks }, options)
  return { wire, onSend, onConnect, sentPackets }
}

/**
 * Simulate receiving a packet by encoding and passing to wire.receive().
 */
async function receivePacket(
  wire: MqttWire,
  packet: Parameters<typeof encodePacket>[0],
  version: "3.1.1" | "5.0" = "5.0"
): Promise<void> {
  const data = encodePacket(packet, version)
  await wire.receive(data)
}

/**
 * Simulate client connection by sending CONNECT and expecting CONNACK.
 */
async function connectClient(wire: MqttWire, options: Partial<ConnectPacket> = {}): Promise<void> {
  const connect: ConnectPacket = {
    type: PacketType.CONNECT,
    protocolVersion: "5.0",
    clientId: "test-client",
    cleanStart: true,
    keepAlive: 60,
    ...options
  }
  await receivePacket(wire, connect, connect.protocolVersion)
}

describe("MqttWire (Server-Side)", () => {
  describe("constructor", () => {
    it("initialises with awaiting-connect state", () => {
      const { wire } = createWire()
      expect(wire.connectionState).toBe("awaiting-connect")
      expect(wire.isConnected).toBe(false)
      expect(wire.version).toBe("5.0")
    })
  })

  describe("CONNECT handling", () => {
    it("transitions to connected on valid CONNECT", async () => {
      const { wire, onConnect, sentPackets } = createWire()

      await connectClient(wire)

      expect(wire.connectionState).toBe("connected")
      expect(wire.isConnected).toBe(true)
      expect(wire.clientId).toBe("test-client")
      expect(onConnect).toHaveBeenCalledTimes(1)
      expect(sentPackets).toHaveLength(1) // CONNACK sent
    })

    it("stores client ID from CONNECT packet", async () => {
      const { wire } = createWire()

      await connectClient(wire, { clientId: "my-unique-client" })

      expect(wire.clientId).toBe("my-unique-client")
    })

    it("uses assigned client ID from CONNACK if provided", async () => {
      const onConnect = vi.fn(
        (): ConnackPacket => ({
          type: PacketType.CONNACK,
          sessionPresent: false,
          reasonCode: 0x00,
          properties: {
            assignedClientIdentifier: "server-assigned-id"
          }
        })
      )
      const { wire } = createWire({ onConnect })

      await connectClient(wire, { clientId: "" })

      expect(wire.clientId).toBe("server-assigned-id")
    })

    it("handles MQTT 3.1.1 CONNECT", async () => {
      const { wire } = createWire()

      await connectClient(wire, { protocolVersion: "3.1.1" })

      expect(wire.isConnected).toBe(true)
      expect(wire.version).toBe("3.1.1")
    })

    it("stores client properties from CONNECT", async () => {
      const { wire } = createWire()

      await connectClient(wire, {
        properties: {
          receiveMaximum: 100,
          maximumPacketSize: 1024000,
          topicAliasMaximum: 10
        }
      })

      expect(wire.receiveMaximum).toBe(100)
      expect(wire.maximumPacketSize).toBe(1024000)
    })

    it("rejects connection when hook throws", async () => {
      const onDisconnect = vi.fn()
      const onConnect = vi.fn((): ConnackPacket => {
        throw new ProtocolError("not authorized", 0x87)
      })
      const { wire, sentPackets } = createWire({ onConnect, onDisconnect })

      await connectClient(wire)

      expect(wire.connectionState).toBe("disconnected")
      expect(sentPackets).toHaveLength(1) // CONNACK with error
      expect(onDisconnect).toHaveBeenCalled()
    })

    it("rejects duplicate CONNECT", async () => {
      const onError = vi.fn()
      const { wire } = createWire({ onError })

      await connectClient(wire)
      expect(wire.isConnected).toBe(true)

      // Send another CONNECT
      await connectClient(wire)

      expect(onError).toHaveBeenCalled()
    })

    it("handles CONNACK with failure reason code", async () => {
      const onDisconnect = vi.fn()
      const onConnect = vi.fn(
        (): ConnackPacket => ({
          type: PacketType.CONNACK,
          sessionPresent: false,
          reasonCode: 0x87 // Not authorized
        })
      )
      const { wire } = createWire({ onConnect, onDisconnect })

      await connectClient(wire)

      expect(wire.connectionState).toBe("disconnected")
      expect(onDisconnect).toHaveBeenCalled()
    })

    describe.each(["3.1.1", "5.0"] as const)(
      "refusal below 0x80 (%s) [MQTT-3.2.2-5]",
      (version) => {
        const qos0Publish: PublishPacket = {
          type: PacketType.PUBLISH,
          topic: "after/refusal",
          qos: 0,
          retain: false,
          dup: false,
          payload: new Uint8Array([1])
        }

        /** A wire whose onConnect hook answers with `code`, observed by mocks. */
        function refusing(code: number): {
          wire: MqttWire
          onDisconnect: ReturnType<typeof vi.fn>
          onPublish: ReturnType<typeof vi.fn>
          sentPackets: Uint8Array[]
        } {
          const onDisconnect = vi.fn()
          const onPublish = vi.fn()
          const onConnect = vi.fn(
            (): ConnackPacket => ({
              type: PacketType.CONNACK,
              sessionPresent: false,
              reasonCode: code as ConnackReasonCode
            })
          )
          const { wire, sentPackets } = createWire({ onConnect, onDisconnect, onPublish })
          return { wire, onDisconnect, onPublish, sentPackets }
        }

        it.each([0x01, 0x02, 0x03, 0x04, 0x05])(
          "refuses the client when onConnect answers with 0x%s, which CONNACK doesn't define",
          async (code) => {
            vi.useFakeTimers()
            try {
              const { wire, onDisconnect, sentPackets } = refusing(code)

              await connectClient(wire, { protocolVersion: version, keepAlive: 1 })

              // 0x80, which 3.1.1 carries as return code 3
              expect(sentPackets.map((bytes) => [...bytes])).toEqual([
                version === "5.0" ? [0x20, 0x03, 0x00, 0x80, 0x00] : [0x20, 0x02, 0x00, 0x03]
              ])
              expect(wire.connectionState).toBe("disconnected")
              expect(wire.isConnected).toBe(false)
              expect(vi.getTimerCount()).toBe(0) // keepalive never started
              expect(onDisconnect).toHaveBeenCalledTimes(1)
              expect(onDisconnect.mock.calls[0]?.[1]).toMatchObject({ code: "INVALID_PACKET" })
            } finally {
              vi.useRealTimers()
            }
          }
        )

        it.each([0x01, 0x02, 0x03, 0x04, 0x05])(
          "never delivers a PUBLISH sent after a CONNACK of 0x%s",
          async (code) => {
            const { wire, onPublish } = refusing(code)

            await connectClient(wire, { protocolVersion: version })
            await receivePacket(wire, qos0Publish, version)

            expect(onPublish).not.toHaveBeenCalled()
          }
        )

        it.each([0x01, 0x02, 0x03, 0x04, 0x05])(
          "never delivers a PUBLISH pipelined behind a CONNECT refused with 0x%s",
          async (code) => {
            const { wire, onPublish } = refusing(code)
            const connect = encodePacket(
              {
                type: PacketType.CONNECT,
                protocolVersion: version,
                clientId: "test-client",
                cleanStart: true,
                keepAlive: 60
              },
              version
            )
            const publish = encodePacket(qos0Publish, version)
            const chunk = new Uint8Array(connect.length + publish.length)
            chunk.set(connect)
            chunk.set(publish, connect.length)

            await wire.receive(chunk)

            expect(wire.connectionState).toBe("disconnected")
            expect(onPublish).not.toHaveBeenCalled()
          }
        )

        it("still connects on a CONNACK of 0x00, and delivers PUBLISH", async () => {
          const { wire, onDisconnect, onPublish } = refusing(0x00)

          await connectClient(wire, { protocolVersion: version })
          await receivePacket(wire, qos0Publish, version)

          expect(wire.connectionState).toBe("connected")
          expect(onDisconnect).not.toHaveBeenCalled()
          expect(onPublish).toHaveBeenCalledTimes(1)
        })
      }
    )
  })

  describe("PUBLISH handling (client → server)", () => {
    it("calls onPublish hook for QoS 0 message", async () => {
      const onPublish = vi.fn()
      const { wire } = createWire({ onPublish })
      await connectClient(wire)

      const publish: PublishPacket = {
        type: PacketType.PUBLISH,
        topic: "test/topic",
        qos: 0,
        retain: false,
        dup: false,
        payload: new Uint8Array([1, 2, 3])
      }
      await receivePacket(wire, publish)

      expect(onPublish).toHaveBeenCalledWith(
        expect.objectContaining({
          topic: "test/topic",
          qos: 0
        }),
        { signal: expect.any(AbortSignal) as AbortSignal }
      )
    })

    it("sends PUBACK for QoS 1 message", async () => {
      const onPublish = vi.fn()
      const { wire, sentPackets } = createWire({ onPublish })
      await connectClient(wire)
      const initialPackets = sentPackets.length

      const publish: PublishPacket = {
        type: PacketType.PUBLISH,
        topic: "test/topic",
        packetId: 1,
        qos: 1,
        retain: false,
        dup: false,
        payload: new Uint8Array([1, 2, 3])
      }
      await receivePacket(wire, publish)

      expect(sentPackets.length).toBe(initialPackets + 1) // PUBACK sent
      expect(onPublish).toHaveBeenCalled()
    })

    it("acknowledges QoS 1 only after delivery with pubackAfterDelivery", async () => {
      const order: string[] = []
      const { wire, sentPackets } = createWire(
        {
          onPublish: async () => {
            order.push(`publish:${String(sentPackets.length)}`)
            await Promise.resolve()
          }
        },
        { pubackAfterDelivery: true }
      )
      await connectClient(wire)
      const initialPackets = sentPackets.length

      await receivePacket(wire, {
        type: PacketType.PUBLISH,
        topic: "test/topic",
        packetId: 1,
        qos: 1,
        retain: false,
        dup: false,
        payload: new Uint8Array([1])
      })

      // The hook ran before anything was sent; then the PUBACK went out.
      expect(order).toEqual([`publish:${String(initialPackets)}`])
      expect(sentPackets.length).toBe(initialPackets + 1)
    })

    it("withholds the QoS 1 PUBACK and closes when delivery fails with pubackAfterDelivery", async () => {
      const { wire, sentPackets } = createWire(
        { onPublish: async () => Promise.reject(new Error("forward failed")) },
        { pubackAfterDelivery: true }
      )
      await connectClient(wire)
      const initialPackets = sentPackets.length

      await receivePacket(wire, {
        type: PacketType.PUBLISH,
        topic: "test/topic",
        packetId: 1,
        qos: 1,
        retain: false,
        dup: false,
        payload: new Uint8Array([1])
      })

      // Only the DISCONNECT went out: no PUBACK for the failed message.
      const sent = sentPackets.slice(initialPackets).map(decodeSent)
      expect(sent.map((p) => p.type)).toEqual([PacketType.DISCONNECT])
      expect(wire.connectionState).toBe("disconnected")
    })

    it("sends the hook's failure reason code and reason string on the QoS 1 PUBACK", async () => {
      const { wire, sentPackets } = createWire(
        { onPublish: () => ({ reasonCode: 0x83, reasonString: "broker busy" }) },
        { pubackAfterDelivery: true }
      )
      await connectClient(wire)
      const before = sentPackets.length

      await receivePacket(wire, {
        type: PacketType.PUBLISH,
        topic: "test/topic",
        packetId: 7,
        qos: 1,
        retain: false,
        dup: false,
        payload: new Uint8Array([1])
      })

      expect(sentPackets.length).toBe(before + 1)
      const sent = decodePacket(sentPackets[before])
      expect(sent.ok && sent.value.packet).toMatchObject({
        type: PacketType.PUBACK,
        packetId: 7,
        reasonCode: 0x83,
        properties: { reasonString: "broker busy" }
      })
    })

    it("sends a returned reason code without a reason string", async () => {
      const { wire, sentPackets } = createWire(
        { onPublish: async () => Promise.resolve({ reasonCode: 0x80 as const }) },
        { pubackAfterDelivery: true }
      )
      await connectClient(wire)
      const before = sentPackets.length

      await receivePacket(wire, {
        type: PacketType.PUBLISH,
        topic: "test/topic",
        packetId: 8,
        qos: 1,
        retain: false,
        dup: false,
        payload: new Uint8Array([1])
      })

      const sent = decodePacket(sentPackets[before])
      expect(sent.ok && sent.value.packet).toMatchObject({
        type: PacketType.PUBACK,
        packetId: 8,
        reasonCode: 0x80
      })
      expect(
        sent.ok && "properties" in sent.value.packet && sent.value.packet.properties
      ).toBeFalsy()
    })

    it.each([
      [0x83, 0],
      [0x00, 1]
    ])(
      "on MQTT 3.1.1, closes with no PUBACK for a failure outcome (reason %p sends %p)",
      async (reasonCode, sent) => {
        const { wire, sentPackets } = createWire(
          { onPublish: () => ({ reasonCode: reasonCode as 0x83 | 0x00 }) },
          { pubackAfterDelivery: true }
        )
        await connectClient(wire, { protocolVersion: "3.1.1" })
        const before = sentPackets.length

        await receivePacket(
          wire,
          {
            type: PacketType.PUBLISH,
            topic: "test/topic",
            packetId: 9,
            qos: 1,
            retain: false,
            dup: false,
            payload: new Uint8Array([1])
          },
          "3.1.1"
        )

        expect(sentPackets.length).toBe(before + sent)
        expect(wire.isConnected).toBe(sent === 1)
      }
    )

    it.each([false, true])(
      "sends PUBACK for QoS 1 with no publish hook (pubackAfterDelivery %p)",
      async (pubackAfterDelivery) => {
        const { wire, sentPackets } = createWire({}, { pubackAfterDelivery })
        await connectClient(wire)
        const initialPackets = sentPackets.length

        await receivePacket(wire, {
          type: PacketType.PUBLISH,
          topic: "test/topic",
          packetId: 1,
          qos: 1,
          retain: false,
          dup: false,
          payload: new Uint8Array([1])
        })

        expect(sentPackets.length).toBe(initialPackets + 1)
      }
    )

    it("sends PUBREC for QoS 2 message", async () => {
      const onPublish = vi.fn()
      const { wire, sentPackets } = createWire({ onPublish })
      await connectClient(wire)
      const initialPackets = sentPackets.length

      const publish: PublishPacket = {
        type: PacketType.PUBLISH,
        topic: "test/topic",
        packetId: 1,
        qos: 2,
        retain: false,
        dup: false,
        payload: new Uint8Array([1, 2, 3])
      }
      await receivePacket(wire, publish)

      expect(sentPackets.length).toBe(initialPackets + 1) // PUBREC sent
      // QoS 2 delivers on PUBLISH, not on PUBREL
      expect(onPublish).toHaveBeenCalledTimes(1)
    })

    it("completes QoS 2 flow on PUBREL without delivering again", async () => {
      const onPublish = vi.fn()
      const { wire, sentPackets } = createWire({ onPublish })
      await connectClient(wire)

      // Client sends PUBLISH QoS 2
      const publish: PublishPacket = {
        type: PacketType.PUBLISH,
        topic: "test/topic",
        packetId: 1,
        qos: 2,
        retain: false,
        dup: false,
        payload: new Uint8Array([1, 2, 3])
      }
      await receivePacket(wire, publish)

      const packetsAfterPublish = sentPackets.length

      // Client sends PUBREL
      const pubrel: PubrelPacket = {
        type: PacketType.PUBREL,
        packetId: 1
      }
      await receivePacket(wire, pubrel)

      expect(sentPackets.length).toBe(packetsAfterPublish + 1) // PUBCOMP sent
      expect(decodeAck(sentPackets[packetsAfterPublish])).toEqual({
        type: PacketType.PUBCOMP,
        reasonCode: 0x00
      })
      expect(onPublish).toHaveBeenCalledTimes(1)
      expect(onPublish).toHaveBeenCalledWith(
        expect.objectContaining({
          topic: "test/topic",
          qos: 2
        }),
        { signal: expect.any(AbortSignal) as AbortSignal }
      )
    })
  })

  describe("PUBLISH (server → client)", () => {
    it("sends QoS 0 publish", async () => {
      const { wire, sentPackets } = createWire()
      await connectClient(wire)
      const initialPackets = sentPackets.length

      const result = await wire.publish("test/topic", new Uint8Array([1, 2, 3]))

      expect(result).toBeUndefined() // No packet ID for QoS 0
      expect(sentPackets.length).toBe(initialPackets + 1)
    })

    it("sends QoS 1 publish and returns packet ID", async () => {
      const { wire, sentPackets } = createWire()
      await connectClient(wire)
      const initialPackets = sentPackets.length

      const packetId = await wire.publish("test/topic", new Uint8Array([1, 2, 3]), { qos: 1 })

      expect(packetId).toBe(1)
      expect(sentPackets.length).toBe(initialPackets + 1)
    })

    it("never sets DUP on a QoS 0 or a first QoS 1 or 2 send [MQTT-3.3.1-2]", async () => {
      const { wire, sentPackets } = createWire()
      await connectClient(wire)
      const before = sentPackets.length

      for (const qos of [0, 1, 2] as const) {
        await wire.publish("test/topic", new Uint8Array([1]), { qos })
      }

      const firstBytes = sentPackets.slice(before).map((packet) => packet[0] & 0x08)
      expect(firstBytes).toEqual([0, 0, 0])
    })

    it("drops a caller's topic alias when the client allows none", async () => {
      const { wire, sentPackets } = createWire()
      await connectClient(wire)
      const before = sentPackets.length

      await wire.publish("test/topic", new Uint8Array([1]), {
        properties: { topicAlias: 9, contentType: "text/plain" }
      })

      const sent = decodePacket(sentPackets[before], "5.0")
      const packet = sent.ok ? sent.value.packet : undefined
      expect(packet).toMatchObject({
        type: PacketType.PUBLISH,
        topic: "test/topic",
        properties: { contentType: "text/plain" }
      })
      expect(packet?.type === PacketType.PUBLISH && packet.properties).not.toHaveProperty(
        "topicAlias"
      )
    })

    it("throws StateError when not connected", async () => {
      const { wire } = createWire()

      await expect(wire.publish("topic", new Uint8Array())).rejects.toThrow(StateError)
    })

    it("validates topic name", async () => {
      const { wire } = createWire()
      await connectClient(wire)

      // Invalid topic with wildcard
      await expect(wire.publish("test/+/invalid", new Uint8Array())).rejects.toThrow(
        "invalid topic"
      )
    })
  })

  describe("SUBSCRIBE handling", () => {
    it("calls onSubscribe hook and sends SUBACK", async () => {
      const onSubscribe = vi.fn(
        (packet: SubscribePacket): SubackPacket => ({
          type: PacketType.SUBACK,
          packetId: packet.packetId,
          reasonCodes: [0, 1] // Grant QoS 0 and 1
        })
      )
      const { wire, sentPackets } = createWire({ onSubscribe })
      await connectClient(wire)
      const initialPackets = sentPackets.length

      const subscribe: SubscribePacket = {
        type: PacketType.SUBSCRIBE,
        packetId: 1,
        subscriptions: [
          { topicFilter: "test/#", options: { qos: 1 } },
          { topicFilter: "other/+", options: { qos: 2 } }
        ]
      }
      await receivePacket(wire, subscribe)

      expect(onSubscribe).toHaveBeenCalledWith(
        expect.objectContaining({
          packetId: 1,
          subscriptions: expect.arrayContaining([
            expect.objectContaining({ topicFilter: "test/#" })
          ])
        }),
        { signal: expect.any(AbortSignal) as AbortSignal }
      )
      expect(sentPackets.length).toBe(initialPackets + 1) // SUBACK sent
    })

    it("grants requested QoS when no hook provided", async () => {
      const { wire, sentPackets } = createWire({ onSubscribe: undefined })
      await connectClient(wire)
      const initialPackets = sentPackets.length

      const subscribe: SubscribePacket = {
        type: PacketType.SUBSCRIBE,
        packetId: 1,
        subscriptions: [{ topicFilter: "test/#", options: { qos: 2 } }]
      }
      await receivePacket(wire, subscribe)

      expect(sentPackets.length).toBe(initialPackets + 1) // SUBACK sent
    })
  })

  describe("UNSUBSCRIBE handling", () => {
    it("calls onUnsubscribe hook and sends UNSUBACK", async () => {
      const onUnsubscribe = vi.fn(
        (packet: UnsubscribePacket): UnsubackPacket => ({
          type: PacketType.UNSUBACK,
          packetId: packet.packetId,
          reasonCodes: [0x00, 0x11] // Success and no subscription
        })
      )
      const { wire, sentPackets } = createWire({ onUnsubscribe })
      await connectClient(wire)
      const initialPackets = sentPackets.length

      const unsubscribe: UnsubscribePacket = {
        type: PacketType.UNSUBSCRIBE,
        packetId: 1,
        topicFilters: ["test/#", "other/+"]
      }
      await receivePacket(wire, unsubscribe)

      expect(onUnsubscribe).toHaveBeenCalledWith(
        expect.objectContaining({
          packetId: 1,
          topicFilters: ["test/#", "other/+"]
        }),
        { signal: expect.any(AbortSignal) as AbortSignal }
      )
      expect(sentPackets.length).toBe(initialPackets + 1) // UNSUBACK sent
    })
  })

  describe("PINGREQ handling", () => {
    it("responds with PINGRESP", async () => {
      const { wire, sentPackets } = createWire()
      await connectClient(wire)
      const initialPackets = sentPackets.length

      await receivePacket(wire, { type: PacketType.PINGREQ })

      expect(sentPackets.length).toBe(initialPackets + 1) // PINGRESP sent
    })
  })

  describe("DISCONNECT handling", () => {
    it("calls onDisconnect hook", async () => {
      const onDisconnect = vi.fn()
      const { wire } = createWire({ onDisconnect })
      await connectClient(wire)

      const disconnect: DisconnectPacket = {
        type: PacketType.DISCONNECT,
        reasonCode: 0x00
      }
      await receivePacket(wire, disconnect)

      expect(wire.connectionState).toBe("disconnected")
      // Note: DISCONNECT with reasonCode 0x00 is encoded as minimal (no reason code byte)
      // so the decoded packet may not have reasonCode property
      expect(onDisconnect).toHaveBeenCalledWith(
        expect.objectContaining({ type: PacketType.DISCONNECT })
      )
    })
  })

  describe("disconnect() method", () => {
    it("sends DISCONNECT to client (MQTT 5.0)", async () => {
      const { wire, sentPackets } = createWire()
      await connectClient(wire)
      const initialPackets = sentPackets.length

      await wire.disconnect()

      expect(wire.connectionState).toBe("disconnected")
      expect(sentPackets.length).toBe(initialPackets + 1) // DISCONNECT sent
    })

    it("does not send DISCONNECT for MQTT 3.1.1", async () => {
      const { wire, sentPackets } = createWire()
      await connectClient(wire, { protocolVersion: "3.1.1" })
      const initialPackets = sentPackets.length

      await wire.disconnect()

      expect(wire.connectionState).toBe("disconnected")
      // 3.1.1 doesn't support server-initiated DISCONNECT
      expect(sentPackets.length).toBe(initialPackets)
    })

    it("handles disconnect when not connected", async () => {
      const { wire } = createWire()

      // Should not throw
      await wire.disconnect()

      expect(wire.connectionState).toBe("disconnected")
    })
  })

  describe("protocol errors", () => {
    it("rejects server-to-client packets", async () => {
      const onError = vi.fn()
      const { wire } = createWire({ onError })
      await connectClient(wire)

      // CONNACK is a server-to-client packet
      const connack: ConnackPacket = {
        type: PacketType.CONNACK,
        sessionPresent: false,
        reasonCode: 0x00
      }
      await receivePacket(wire, connack)

      expect(onError).toHaveBeenCalledWith(expect.any(ProtocolError))
    })
  })

  describe("reset()", () => {
    it("resets all state", async () => {
      const { wire } = createWire()
      await connectClient(wire)
      expect(wire.isConnected).toBe(true)

      wire.reset()

      expect(wire.connectionState).toBe("awaiting-connect")
      expect(wire.clientId).toBeNull()
    })
  })

  describe("receive() error handling", () => {
    it("handles malformed packet data", async () => {
      const onError = vi.fn()
      const { wire } = createWire({ onError })
      await connectClient(wire)

      // Send malformed data (packet type 0 is invalid)
      const malformed = new Uint8Array([0x00, 0x00]) // Type 0, remaining length 0
      await wire.receive(malformed)

      expect(onError).toHaveBeenCalledWith(expect.any(ProtocolError))
    })

    it("reports malformed packets with their decode code and reason 0x81", async () => {
      const onError = vi.fn()
      const { wire, sentPackets } = createWire({ onError })
      await connectClient(wire)
      const before = sentPackets.length

      await wire.receive(new Uint8Array([0x00, 0x00]))

      const error = onError.mock.calls[0][0] as ProtocolError
      expect(error.code).toBe("MALFORMED_PACKET")
      expect(error.reasonCode).toBe(0x81)

      const sent = decodePacket(sentPackets[before])
      expect(sent.ok && sent.value.packet).toMatchObject({
        type: PacketType.DISCONNECT,
        reasonCode: 0x81
      })
    })

    it("reports oversized frames with code PACKET_TOO_LARGE and reason 0x95", async () => {
      const onError = vi.fn()
      const { wire, sentPackets } = createWire({ onError }, { maximumPacketSize: 128 })
      await connectClient(wire)
      const before = sentPackets.length

      const publish: PublishPacket = {
        type: PacketType.PUBLISH,
        topic: "test/topic",
        qos: 0,
        retain: false,
        dup: false,
        payload: new Uint8Array(256)
      }
      await receivePacket(wire, publish)

      expect(onError).toHaveBeenCalledTimes(1)
      const error = onError.mock.calls[0][0] as ProtocolError
      expect(error).toBeInstanceOf(ProtocolError)
      expect(error.code).toBe("PACKET_TOO_LARGE")
      expect(error.reasonCode).toBe(0x95)

      expect(sentPackets.length).toBe(before + 1)
      const sent = decodePacket(sentPackets[before])
      expect(sent.ok && sent.value.packet).toMatchObject({
        type: PacketType.DISCONNECT,
        reasonCode: 0x95
      })
      expect(wire.isConnected).toBe(false)
    })

    it("reports oversized frames before CONNECT without sending DISCONNECT", async () => {
      const onError = vi.fn()
      const { wire, sentPackets } = createWire({ onError }, { maximumPacketSize: 16 })

      await connectClient(wire, { clientId: "a-client-id-longer-than-the-limit" })

      const error = onError.mock.calls[0][0] as ProtocolError
      expect(error.code).toBe("PACKET_TOO_LARGE")
      expect(error.reasonCode).toBe(0x95)
      expect(sentPackets.length).toBe(0)
    })
  })

  describe("ProtocolError", () => {
    it("has code PROTOCOL_ERROR when not built from a decode error", () => {
      const error = new ProtocolError("keepalive timeout", 0x8d)
      expect(error.code).toBe("PROTOCOL_ERROR")
    })
  })

  describe("QoS 2 server → client flow", () => {
    it("completes QoS 2 outbound flow with PUBREC and PUBCOMP", async () => {
      const { wire, sentPackets } = createWire()
      await connectClient(wire)
      const initialPackets = sentPackets.length

      // Server sends QoS 2 PUBLISH
      const packetId = await wire.publish("test/topic", new Uint8Array([1, 2, 3]), { qos: 2 })
      expect(packetId).toBe(1)
      expect(sentPackets.length).toBe(initialPackets + 1)

      // Client responds with PUBREC
      await receivePacket(wire, { type: PacketType.PUBREC, packetId: 1 })
      expect(sentPackets.length).toBe(initialPackets + 2) // PUBREL sent

      // Client responds with PUBCOMP
      await receivePacket(wire, { type: PacketType.PUBCOMP, packetId: 1 })
      // Flow completed
    })

    it("handles PUBREC for unknown packet ID", async () => {
      const { wire } = createWire()
      await connectClient(wire)

      // PUBREC for non-existent flow (should not throw)
      await receivePacket(wire, { type: PacketType.PUBREC, packetId: 999 })
    })

    it("handles PUBCOMP for unknown packet ID", async () => {
      const { wire } = createWire()
      await connectClient(wire)

      // PUBCOMP for non-existent flow (should not throw)
      await receivePacket(wire, { type: PacketType.PUBCOMP, packetId: 999 })
    })
  })

  describe("QoS 1 server → client flow", () => {
    it("completes QoS 1 outbound flow with PUBACK", async () => {
      const { wire, sentPackets } = createWire()
      await connectClient(wire)
      const initialPackets = sentPackets.length

      // Server sends QoS 1 PUBLISH
      const packetId = await wire.publish("test/topic", new Uint8Array([1, 2, 3]), { qos: 1 })
      expect(packetId).toBe(1)
      expect(sentPackets.length).toBe(initialPackets + 1)

      // Client responds with PUBACK
      await receivePacket(wire, { type: PacketType.PUBACK, packetId: 1 })
      // Flow completed, packet ID released
    })

    it("handles PUBACK for unknown packet ID", async () => {
      const { wire } = createWire()
      await connectClient(wire)

      // PUBACK for non-existent flow (should not throw)
      await receivePacket(wire, { type: PacketType.PUBACK, packetId: 999 })
    })
  })

  describe("onAcknowledged", () => {
    const payload = new Uint8Array([1])

    it("runs once on a QoS 1 message's PUBACK, with its reason code", async () => {
      const { wire } = createWire()
      await connectClient(wire)
      const first = vi.fn()
      const second = vi.fn()
      await wire.publish("a", payload, { qos: 1, onAcknowledged: first })
      await wire.publish("b", payload, { qos: 1, onAcknowledged: second })

      await receivePacket(wire, { type: PacketType.PUBACK, packetId: 2, reasonCode: 0x80 })
      expect(first).not.toHaveBeenCalled()
      expect(second).toHaveBeenCalledTimes(1)
      expect(second.mock.calls[0]?.[0]).toMatchObject({ packetId: 2, reasonCode: 0x80 })

      await receivePacket(wire, { type: PacketType.PUBACK, packetId: 1 })
      await receivePacket(wire, { type: PacketType.PUBACK, packetId: 1 })
      expect(first).toHaveBeenCalledTimes(1)
      expect(second).toHaveBeenCalledTimes(1)
    })

    it("runs on a QoS 2 message's PUBCOMP, not on the PUBREC that accepts it", async () => {
      const { wire } = createWire()
      await connectClient(wire)
      const onAcknowledged = vi.fn()
      await wire.publish("a", payload, { qos: 2, onAcknowledged })

      await receivePacket(wire, { type: PacketType.PUBREC, packetId: 1 })
      expect(onAcknowledged).not.toHaveBeenCalled()
      await receivePacket(wire, { type: PacketType.PUBCOMP, packetId: 1 })
      expect(onAcknowledged).toHaveBeenCalledTimes(1)
      expect(onAcknowledged.mock.calls[0]?.[0]).toMatchObject({ type: PacketType.PUBCOMP })
    })

    it("runs on the PUBREC that refuses a QoS 2 message", async () => {
      const { wire } = createWire()
      await connectClient(wire)
      const onAcknowledged = vi.fn()
      await wire.publish("a", payload, { qos: 2, onAcknowledged })

      await receivePacket(wire, { type: PacketType.PUBREC, packetId: 1, reasonCode: 0x97 })
      expect(onAcknowledged).toHaveBeenCalledTimes(1)
      expect(onAcknowledged.mock.calls[0]?.[0]).toMatchObject({
        type: PacketType.PUBREC,
        reasonCode: 0x97
      })
    })

    it("runs on MQTT 3.1.1, whose PUBACK has no reason code", async () => {
      const { wire } = createWire()
      await connectClient(wire, { protocolVersion: "3.1.1" })
      const onAcknowledged = vi.fn()
      await wire.publish("a", payload, { qos: 1, onAcknowledged })
      await receivePacket(wire, { type: PacketType.PUBACK, packetId: 1 }, "3.1.1")
      expect(onAcknowledged).toHaveBeenCalledTimes(1)
    })

    it("runs for an acknowledgement that arrives before publish() resolves", async () => {
      let sent: () => void = () => undefined
      let held = false
      const { wire } = createWire({
        onSend: async () =>
          held
            ? new Promise<void>((resolve) => {
                sent = resolve
              })
            : Promise.resolve()
      })
      await connectClient(wire)
      held = true
      const onAcknowledged = vi.fn()
      const publishing = wire.publish("a", payload, { qos: 1, onAcknowledged })
      await receivePacket(wire, { type: PacketType.PUBACK, packetId: 1 })
      expect(onAcknowledged).toHaveBeenCalledTimes(1)
      sent()
      await publishing
    })

    it("never runs for a message that failed to send, though its packet ID is used again", async () => {
      let failing = false
      const { wire } = createWire({
        onSend: async () =>
          failing ? Promise.reject(new Error("socket closed")) : Promise.resolve()
      })
      await connectClient(wire)
      const lost = vi.fn()
      failing = true
      await expect(wire.publish("a", payload, { qos: 1, onAcknowledged: lost })).rejects.toThrow(
        "socket closed"
      )
      failing = false
      // Whichever id the wire picks next, acknowledging it is not the lost message's.
      const packetId = await wire.publish("a", payload, { qos: 1 })
      await receivePacket(wire, { type: PacketType.PUBACK, packetId: packetId ?? 0 })
      await receivePacket(wire, { type: PacketType.PUBACK, packetId: 1 })
      expect(lost).not.toHaveBeenCalled()
    })

    it("never runs at QoS 0, or for the session before a reset()", async () => {
      const { wire } = createWire()
      await connectClient(wire)
      const onAcknowledged = vi.fn()
      await wire.publish("a", payload, { onAcknowledged })
      await wire.publish("a", payload, { qos: 1, onAcknowledged })
      wire.reset()
      await connectClient(wire)
      await wire.publish("a", payload, { qos: 1 })
      await receivePacket(wire, { type: PacketType.PUBACK, packetId: 1 })
      expect(onAcknowledged).not.toHaveBeenCalled()
    })

    it("ends the session when it throws, as a hook does", async () => {
      const onError = vi.fn()
      const { wire } = createWire({ onError })
      await connectClient(wire)
      await wire.publish("a", payload, {
        qos: 1,
        onAcknowledged: () => {
          throw new Error("boom")
        }
      })
      await receivePacket(wire, { type: PacketType.PUBACK, packetId: 1 })
      expect(onError).toHaveBeenCalledTimes(1)
      expect(wire.isConnected).toBe(false)
    })
  })

  describe("PUBREL handling", () => {
    it("sends PUBCOMP 0x92 for an unknown packet id on MQTT 5.0", async () => {
      const { wire, sentPackets } = createWire()
      await connectClient(wire)
      const initialPackets = sentPackets.length

      // PUBREL for non-existent flow
      const pubrel: PubrelPacket = {
        type: PacketType.PUBREL,
        packetId: 999
      }
      await receivePacket(wire, pubrel)

      // PUBCOMP should still be sent, saying the id is unknown
      expect(sentPackets.length).toBe(initialPackets + 1)
      expect(decodeSent(sentPackets[initialPackets])).toMatchObject({
        type: PacketType.PUBCOMP,
        packetId: 999,
        reasonCode: 0x92
      })
    })

    it("sends a plain PUBCOMP for an unknown packet id on MQTT 3.1.1", async () => {
      const { wire, sentPackets } = createWire()
      await connectClient(wire, { protocolVersion: "3.1.1" })
      const initialPackets = sentPackets.length

      await receivePacket(wire, { type: PacketType.PUBREL, packetId: 999 }, "3.1.1")

      expect(sentPackets.length).toBe(initialPackets + 1)
      const sent = decodePacket(sentPackets[initialPackets], "3.1.1")
      expect(sent.ok && sent.value.packet).toMatchObject({
        type: PacketType.PUBCOMP,
        packetId: 999
      })
    })
  })

  describe("UNSUBSCRIBE without hook", () => {
    it("sends success UNSUBACK when no hook provided", async () => {
      const { wire, sentPackets } = createWire({ onUnsubscribe: undefined })
      await connectClient(wire)
      const initialPackets = sentPackets.length

      const unsubscribe: UnsubscribePacket = {
        type: PacketType.UNSUBSCRIBE,
        packetId: 1,
        topicFilters: ["test/#", "other/+"]
      }
      await receivePacket(wire, unsubscribe)

      expect(sentPackets.length).toBe(initialPackets + 1) // UNSUBACK sent
    })
  })

  describe("disconnect() with onDisconnect hook", () => {
    it("calls onDisconnect hook on server-initiated disconnect", async () => {
      const onDisconnect = vi.fn()
      const { wire } = createWire({ onDisconnect })
      await connectClient(wire)

      await wire.disconnect()

      expect(onDisconnect).toHaveBeenCalled()
    })
  })

  describe("keepalive disabled", () => {
    it("accepts keepAlive=0 from client", async () => {
      const { wire } = createWire()

      await connectClient(wire, { keepAlive: 0 })

      expect(wire.isConnected).toBe(true)
    })
  })

  describe("topic alias (server → client)", () => {
    it("uses topic alias when client supports it", async () => {
      const sentPackets: Uint8Array[] = []
      const onSend = vi.fn((data: Uint8Array) => {
        sentPackets.push(data)
      })
      const onConnect = vi.fn(
        (): ConnackPacket => ({
          type: PacketType.CONNACK,
          sessionPresent: false,
          reasonCode: 0x00
        })
      )
      const wire = new MqttWire(
        { onSend, onConnect },
        { topicAliasMaximum: 10 } // Server allows aliases
      )

      // Client connects with topic alias support
      const connect: ConnectPacket = {
        type: PacketType.CONNECT,
        protocolVersion: "5.0",
        clientId: "test-client",
        cleanStart: true,
        keepAlive: 60,
        properties: {
          topicAliasMaximum: 10 // Client accepts aliases
        }
      }
      await receivePacket(wire, connect)

      // Server sends to same topic twice - second should use alias
      await wire.publish("test/alias/topic", new Uint8Array([1]))
      await wire.publish("test/alias/topic", new Uint8Array([2]))

      // Both messages sent
      expect(sentPackets.length).toBe(3) // CONNACK + 2 PUBLISH
    })
  })

  describe("SUBSCRIBE without hook", () => {
    it("grants requested QoS when no hook", async () => {
      const { wire, sentPackets } = createWire({ onSubscribe: undefined })
      await connectClient(wire)
      const initialPackets = sentPackets.length

      const subscribe: SubscribePacket = {
        type: PacketType.SUBSCRIBE,
        packetId: 1,
        subscriptions: [
          { topicFilter: "test/#", options: { qos: 0 } },
          { topicFilter: "other/+", options: { qos: 2 } }
        ]
      }
      await receivePacket(wire, subscribe)

      expect(sentPackets.length).toBe(initialPackets + 1) // SUBACK sent
    })
  })

  describe("AUTH packet", () => {
    it.each([
      ["no authentication method", {}, 0x82, "AUTH without an authentication method"],
      [
        "an authentication method",
        { properties: { authenticationMethod: "SCRAM-SHA-256" } },
        0x87,
        "authentication method SCRAM-SHA-256 is unsupported"
      ]
    ] as const)(
      "ends the session after a CONNECT with %s, with DISCONNECT 0x%s",
      async (_name, connect, reasonCode, message) => {
        const onError = vi.fn()
        const { wire, sentPackets } = createWire({ onError })
        await connectClient(wire, connect)
        const before = sentPackets.length

        await wire.receive(new Uint8Array([0xf0, 0x02, 0x19, 0x00])) // AUTH, re-authenticate

        expect(sentPackets.slice(before).map(decodeSent)).toEqual([
          expect.objectContaining({ type: PacketType.DISCONNECT, reasonCode })
        ])
        expect(onError).toHaveBeenCalledWith(
          expect.objectContaining({ reasonCode, message: expect.stringContaining(message) })
        )
        expect(wire.isConnected).toBe(false)
      }
    )

    it("forgets the authentication method when the wire is reset", async () => {
      const onError = vi.fn()
      const { wire } = createWire({ onError })
      await connectClient(wire, { properties: { authenticationMethod: "SCRAM-SHA-256" } })
      wire.reset()
      await connectClient(wire)

      await wire.receive(new Uint8Array([0xf0, 0x02, 0x19, 0x00]))

      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ reasonCode: 0x82 }))
    })
  })
})

/** Decode a packet the wire sent, as 5.0. */
function decodeSent(data: Uint8Array): { type: number; reasonCode?: number } {
  const result = decodePacket(data, "5.0")
  if (!result.ok) {
    throw new Error("sent an undecodable packet")
  }
  return result.value.packet
}

/** A sent acknowledgement's type and reason code, 0x00 when it carries none. */
function decodeAck(data: Uint8Array): { type: number; reasonCode: number } {
  const packet = decodeSent(data)
  return { type: packet.type, reasonCode: packet.reasonCode ?? 0x00 }
}

/** Whether the wire's keepalive timer is still armed. */
function keepaliveArmed(wire: MqttWire): boolean {
  return (wire as unknown as { keepAliveTimer: unknown }).keepAliveTimer !== null
}

const QOS1_PUBLISH: PublishPacket = {
  type: PacketType.PUBLISH,
  topic: "test/topic",
  packetId: 1,
  qos: 1,
  retain: false,
  dup: false,
  payload: new Uint8Array([1])
}

describe("MqttWire hook errors", () => {
  type Case = {
    name: string
    hooks: Partial<LifecycleHooks>
    packet: Parameters<typeof encodePacket>[0]
  }
  const boom = (): never => {
    throw new Error("hook failed")
  }
  const cases: Case[] = [
    { name: "onPublish (default path)", hooks: { onPublish: boom }, packet: QOS1_PUBLISH },
    {
      name: "onSubscribe",
      hooks: { onSubscribe: boom },
      packet: {
        type: PacketType.SUBSCRIBE,
        packetId: 2,
        subscriptions: [
          {
            topicFilter: "a/#",
            options: { qos: 1, noLocal: false, retainAsPublished: false, retainHandling: 0 }
          }
        ]
      }
    },
    {
      name: "onUnsubscribe",
      hooks: { onUnsubscribe: boom },
      packet: { type: PacketType.UNSUBSCRIBE, packetId: 3, topicFilters: ["a/#"] }
    }
  ]

  for (const c of cases) {
    it(`closes the session with DISCONNECT 0x80 when ${c.name} throws`, async () => {
      const onError = vi.fn()
      const onDisconnect = vi.fn()
      const { wire, sentPackets } = createWire({ ...c.hooks, onError, onDisconnect })
      await connectClient(wire)
      expect(keepaliveArmed(wire)).toBe(true)
      const before = sentPackets.length

      await expect(receivePacket(wire, c.packet)).resolves.toBeUndefined()

      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "hook failed" }))
      // On the default path the PUBACK precedes delivery; the session then ends
      // with one DISCONNECT 0x80.
      const sent = sentPackets.slice(before).map(decodeSent)
      expect(sent.filter((p) => p.type === PacketType.DISCONNECT)).toEqual([
        expect.objectContaining({ reasonCode: 0x80 })
      ])
      expect(sent.at(-1)?.type).toBe(PacketType.DISCONNECT)
      expect(wire.connectionState).toBe("disconnected")
      expect(keepaliveArmed(wire)).toBe(false)
      expect(onDisconnect).toHaveBeenCalledTimes(1)
      expect(onDisconnect.mock.calls[0]?.[1]).toEqual(
        expect.objectContaining({ message: "hook failed" })
      )
    })
  }

  it("closes without sending when onSend throws", async () => {
    const onError = vi.fn()
    const onDisconnect = vi.fn()
    let failSend = false
    const sent: Uint8Array[] = []
    const wire = new MqttWire({
      onConnect: () => ({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00 }),
      onSend: (data) => {
        if (failSend) {
          throw new Error("socket closed")
        }
        sent.push(data)
      },
      onError,
      onDisconnect
    })
    await connectClient(wire)
    failSend = true
    const before = sent.length

    await expect(receivePacket(wire, QOS1_PUBLISH)).resolves.toBeUndefined()

    expect(sent.length).toBe(before)
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "socket closed" }))
    expect(wire.connectionState).toBe("disconnected")
    expect(keepaliveArmed(wire)).toBe(false)
    expect(onDisconnect).toHaveBeenCalledTimes(1)
  })

  it("closes a 3.1.1 session without a DISCONNECT", async () => {
    const onDisconnect = vi.fn()
    // pubackAfterDelivery, so the failed message sends nothing either.
    const { wire, sentPackets } = createWire(
      { onPublish: boom, onDisconnect },
      { pubackAfterDelivery: true }
    )
    await connectClient(wire, { protocolVersion: "3.1.1" })
    const before = sentPackets.length

    await expect(receivePacket(wire, QOS1_PUBLISH, "3.1.1")).resolves.toBeUndefined()

    expect(sentPackets.length).toBe(before)
    expect(wire.connectionState).toBe("disconnected")
    expect(onDisconnect).toHaveBeenCalledTimes(1)
  })

  it("handles no frame after the failing one in the same chunk", async () => {
    const onPublish = vi.fn(boom)
    const onSubscribe = vi.fn()
    const { wire } = createWire({ onPublish, onSubscribe })
    await connectClient(wire)
    const chunk = new Uint8Array([
      ...encodePacket(QOS1_PUBLISH, "5.0"),
      ...encodePacket({ ...QOS1_PUBLISH, packetId: 2 }, "5.0")
    ])

    await wire.receive(chunk)

    expect(onPublish).toHaveBeenCalledTimes(1)
    expect(wire.connectionState).toBe("disconnected")
  })
})

describe("MqttWire session end", () => {
  /** A reserved packet type: every version refuses it as malformed. */
  const MALFORMED = new Uint8Array([0x00, 0x00])

  /** Record sends and the disconnect in one timeline. */
  function recorded(hooks: Partial<LifecycleHooks> = {}): {
    wire: MqttWire
    events: string[]
    onDisconnect: ReturnType<typeof vi.fn>
  } {
    const events: string[] = []
    const onDisconnect = vi.fn(() => {
      events.push("onDisconnect")
    })
    const wire = new MqttWire({
      onConnect: () => ({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00 }),
      onSend: (data) => {
        const decoded = decodePacket(data, "5.0")
        events.push(decoded.ok ? `send:${String(decoded.value.packet.type)}` : "send:?")
      },
      onDisconnect,
      ...hooks
    })
    return { wire, events, onDisconnect }
  }

  it("fires once on a 3.1.1 protocol error after CONNECT", async () => {
    const { wire, onDisconnect } = recorded()
    await connectClient(wire, { protocolVersion: "3.1.1" })

    await wire.receive(MALFORMED)

    expect(wire.connectionState).toBe("disconnected")
    expect(onDisconnect).toHaveBeenCalledTimes(1)
    expect(onDisconnect.mock.calls[0]?.[1]).toBeInstanceOf(ProtocolError)
  })

  it("fires once on a 3.1.1 keepalive timeout", async () => {
    vi.useFakeTimers()
    try {
      const { wire, onDisconnect } = recorded()
      await connectClient(wire, { protocolVersion: "3.1.1", keepAlive: 1 })

      await vi.advanceTimersByTimeAsync(3_000)

      expect(wire.connectionState).toBe("disconnected")
      expect(onDisconnect).toHaveBeenCalledTimes(1)
      expect(onDisconnect.mock.calls[0]?.[1]).toEqual(
        expect.objectContaining({ message: "keepalive timeout" })
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it("fires once on a protocol error before CONNECT", async () => {
    const { wire, onDisconnect } = recorded()

    await wire.receive(MALFORMED)

    expect(wire.connectionState).toBe("disconnected")
    expect(onDisconnect).toHaveBeenCalledTimes(1)
    expect(onDisconnect.mock.calls[0]?.[1]).toBeInstanceOf(ProtocolError)
  })

  it("on MQTT 5, sends DISCONNECT before the hook, which gets the ProtocolError", async () => {
    const { wire, events, onDisconnect } = recorded()
    await connectClient(wire)
    events.length = 0

    await wire.receive(MALFORMED)

    expect(events).toEqual([`send:${String(PacketType.DISCONNECT)}`, "onDisconnect"])
    expect(onDisconnect).toHaveBeenCalledTimes(1)
    expect(onDisconnect.mock.calls[0]?.[1]).toBeInstanceOf(ProtocolError)
  })

  it("on MQTT 5, a keepalive timeout sends DISCONNECT 0x8D before the hook", async () => {
    vi.useFakeTimers()
    try {
      const { wire, events, onDisconnect } = recorded()
      await connectClient(wire, { keepAlive: 1 })
      events.length = 0

      await vi.advanceTimersByTimeAsync(3_000)

      expect(events).toEqual([`send:${String(PacketType.DISCONNECT)}`, "onDisconnect"])
      expect(onDisconnect).toHaveBeenCalledTimes(1)
      expect((onDisconnect.mock.calls[0]?.[1] as ProtocolError).reasonCode).toBe(0x8d)
    } finally {
      vi.useRealTimers()
    }
  })

  it("passes the client's DISCONNECT packet, once", async () => {
    const { wire, onDisconnect } = recorded()
    await connectClient(wire)

    await receivePacket(wire, { type: PacketType.DISCONNECT, reasonCode: 0x00 })

    expect(onDisconnect).toHaveBeenCalledTimes(1)
    expect(onDisconnect.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ type: PacketType.DISCONNECT })
    )
  })

  it("passes an Error, once, for a refused CONNECT and for onConnect throwing", async () => {
    const refused = recorded({
      onConnect: () => ({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x87 })
    })
    await connectClient(refused.wire)
    expect(refused.onDisconnect).toHaveBeenCalledTimes(1)
    expect(refused.onDisconnect.mock.calls[0]?.[1]).toBeInstanceOf(ProtocolError)

    const thrown = recorded({
      onConnect: () => {
        throw new Error("no")
      }
    })
    await connectClient(thrown.wire)
    expect(thrown.onDisconnect).toHaveBeenCalledTimes(1)
    expect(thrown.onDisconnect.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ message: "no" })
    )
  })

  it("fires once for a local disconnect() of a connected session", async () => {
    const { wire, onDisconnect } = recorded()
    await connectClient(wire)

    await wire.disconnect()
    await wire.disconnect()

    expect(onDisconnect).toHaveBeenCalledTimes(1)
  })

  it("fires once for reset() on a live session, and not again for a session that already ended", async () => {
    const { wire, onDisconnect } = recorded()
    await connectClient(wire)

    wire.reset()
    expect(onDisconnect).toHaveBeenCalledTimes(1)
    expect(wire.connectionState).toBe("awaiting-connect")

    await connectClient(wire)
    await wire.receive(MALFORMED)
    expect(onDisconnect).toHaveBeenCalledTimes(2)
    wire.reset()
    expect(onDisconnect).toHaveBeenCalledTimes(2)
  })

  it("ignores bytes that arrive after the session ended, until reset()", async () => {
    const onConnect = vi.fn(
      (): ConnackPacket => ({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00 })
    )
    const { wire, onDisconnect } = recorded({ onConnect })
    await wire.receive(MALFORMED)

    await connectClient(wire)

    expect(onConnect).not.toHaveBeenCalled()
    expect(onDisconnect).toHaveBeenCalledTimes(1)
  })

  it("reports a throwing onDisconnect through onError on reset()", async () => {
    const onError = vi.fn()
    const { wire } = recorded({
      onError,
      onDisconnect: async () => Promise.reject(new Error("teardown failed"))
    })
    await connectClient(wire)

    wire.reset()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "teardown failed" }))
  })

  it("doesn't fire for reset() on a wire that never received anything", () => {
    const { wire, onDisconnect } = recorded()

    wire.reset()

    expect(onDisconnect).not.toHaveBeenCalled()
  })

  it("reports a throwing onDisconnect through onError on a keepalive timeout", async () => {
    vi.useFakeTimers()
    try {
      const onError = vi.fn()
      const { wire } = recorded({
        onError,
        onDisconnect: () => {
          throw new Error("teardown failed")
        }
      })
      await connectClient(wire, { keepAlive: 1 })

      await vi.advanceTimersByTimeAsync(3_000)

      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "teardown failed" }))
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("MqttWire error close", () => {
  /** A reserved packet type: every version refuses it as malformed. */
  const MALFORMED = new Uint8Array([0x00, 0x00])

  /**
   * A wire whose transport records the DISCONNECT and the hooks in one
   * timeline, and drops sends once closed. With `closeOnError`, `onError`
   * closes the transport, as a consumer would.
   */
  function transport(
    options: MqttWireOptions & { closeOnError?: boolean; version?: "3.1.1" | "5.0" } = {}
  ): { wire: MqttWire; events: string[] } {
    const { closeOnError = false, version = "5.0", ...wireOptions } = options
    const events: string[] = []
    let closed = false
    const wire = new MqttWire(
      {
        onConnect: () => ({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00 }),
        onSend: (data) => {
          if (closed) {
            events.push("send-after-close")
            return
          }
          const decoded = decodePacket(data, version)
          if (decoded.ok && decoded.value.packet.type === PacketType.DISCONNECT) {
            events.push(`disconnect:0x${(decoded.value.packet.reasonCode ?? 0).toString(16)}`)
          }
        },
        onError: (error) => {
          events.push(`onError:${error.message}`)
          if (closeOnError) {
            closed = true
            events.push("close")
          }
        },
        onDisconnect: () => {
          events.push("onDisconnect")
        }
      },
      wireOptions
    )
    return { wire, events }
  }

  /** Collect unhandled rejections while `run` executes. */
  async function unhandledDuring(run: () => Promise<void>): Promise<unknown[]> {
    const seen: unknown[] = []
    const listener = (reason: unknown): void => {
      seen.push(reason)
    }
    process.on("unhandledRejection", listener)
    try {
      await run()
      // Let any stray rejection surface before the listener goes; real timers,
      // since a faked setImmediate would never fire.
      vi.useRealTimers()
      await new Promise((resolve) => setImmediate(resolve))
    } finally {
      process.off("unhandledRejection", listener)
    }
    return seen
  }

  it("runs onSend with the DISCONNECT, then onError, then onDisconnect, for a protocol error", async () => {
    const { wire, events } = transport()
    await connectClient(wire)

    await wire.receive(MALFORMED)

    expect(events.map((e) => e.split(":")[0])).toEqual(["disconnect", "onError", "onDisconnect"])
  })

  it("runs the same order for a keepalive timeout", async () => {
    vi.useFakeTimers()
    try {
      const { wire, events } = transport()
      await connectClient(wire, { keepAlive: 1 })

      await vi.advanceTimersByTimeAsync(3_000)

      expect(events).toEqual(["disconnect:0x8d", "onError:keepalive timeout", "onDisconnect"])
    } finally {
      vi.useRealTimers()
    }
  })

  it("sends DISCONNECT 0x95 for an oversized frame when onError closes the transport", async () => {
    const { wire, events } = transport({ closeOnError: true, maximumPacketSize: 64 })
    await connectClient(wire)

    await receivePacket(wire, {
      type: PacketType.PUBLISH,
      topic: "t",
      payload: new Uint8Array(200),
      qos: 0,
      retain: false,
      dup: false
    })

    expect(events[0]).toBe("disconnect:0x95")
    expect(events.slice(2)).toEqual(["close", "onDisconnect"])
    expect(events).not.toContain("send-after-close")
  })

  it("sends DISCONNECT 0x94 for a topic-alias violation when onError closes the transport", async () => {
    const { wire, events } = transport({ closeOnError: true })
    await connectClient(wire)

    await receivePacket(wire, {
      type: PacketType.PUBLISH,
      topic: "t",
      payload: new Uint8Array([1]),
      qos: 0,
      retain: false,
      dup: false,
      properties: { topicAlias: 5 }
    })

    expect(events[0]).toBe("disconnect:0x94")
    expect(events.slice(2)).toEqual(["close", "onDisconnect"])
    expect(events).not.toContain("send-after-close")
  })

  it("reports to onError with no DISCONNECT before CONNECT and on 3.1.1", async () => {
    const early = transport()
    await early.wire.receive(MALFORMED)
    expect(early.events.map((e) => e.split(":")[0])).toEqual(["onError", "onDisconnect"])

    const old = transport({ version: "3.1.1" })
    await connectClient(old.wire, { protocolVersion: "3.1.1" })
    await old.wire.receive(MALFORMED)
    expect(old.events.map((e) => e.split(":")[0])).toEqual(["onError", "onDisconnect"])
  })

  it("survives a throwing onError on a keepalive timeout with no unhandled rejection", async () => {
    vi.useFakeTimers()
    try {
      const onDisconnect = vi.fn()
      const wire = new MqttWire({
        onConnect: () => ({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00 }),
        onSend: () => undefined,
        onError: () => {
          throw new Error("logger closed")
        },
        onDisconnect
      })
      await connectClient(wire, { keepAlive: 1 })

      const rejections = await unhandledDuring(async () => {
        await vi.advanceTimersByTimeAsync(3_000)
      })

      expect(rejections).toEqual([])
      expect(wire.connectionState).toBe("disconnected")
      expect(onDisconnect).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("closes once, within closeTimeoutMs, when onSend never settles", async () => {
    vi.useFakeTimers()
    try {
      let sends = 0
      const onError = vi.fn()
      const onDisconnect = vi.fn()
      const wire = new MqttWire(
        {
          onConnect: () => ({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00 }),
          // The CONNACK goes out; every later send hangs, as on a stalled peer.
          onSend: (): void | Promise<void> => {
            sends += 1
            return sends === 1 ? undefined : new Promise<void>(() => undefined)
          },
          onError,
          onDisconnect
        },
        { closeTimeoutMs: 1_000 }
      )
      await connectClient(wire, { keepAlive: 1 })

      await vi.advanceTimersByTimeAsync(1_600)
      expect(wire.connectionState).toBe("disconnecting")
      expect(sends).toBe(2)
      expect(onDisconnect).not.toHaveBeenCalled()

      // A late chunk and further ticks don't start a second close.
      await wire.receive(MALFORMED)
      await vi.advanceTimersByTimeAsync(10_000)

      expect(sends).toBe(2)
      expect(onError).toHaveBeenCalledTimes(1)
      expect(onDisconnect).toHaveBeenCalledTimes(1)
      expect(wire.connectionState).toBe("disconnected")
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("makes disconnect() a no-op while an error is closing the session", async () => {
    vi.useFakeTimers()
    try {
      let sends = 0
      const onDisconnect = vi.fn()
      const wire = new MqttWire(
        {
          onConnect: () => ({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00 }),
          onSend: (): void | Promise<void> => {
            sends += 1
            return sends === 1 ? undefined : new Promise<void>(() => undefined)
          },
          onDisconnect
        },
        { closeTimeoutMs: 1_000 }
      )
      await connectClient(wire)
      const closing = wire.receive(MALFORMED)

      await wire.disconnect()
      expect(onDisconnect).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1_000)
      await closing
      expect(sends).toBe(2)
      expect(onDisconnect).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("starts a fresh session after reset()", async () => {
    const { wire, events } = transport()
    await connectClient(wire)
    await wire.receive(MALFORMED)
    wire.reset()
    events.length = 0

    await connectClient(wire)
    await wire.receive(MALFORMED)

    expect(events.map((e) => e.split(":")[0])).toEqual(["disconnect", "onError", "onDisconnect"])
  })
})

describe("MqttWire close races", () => {
  /** A reserved packet type: every version refuses it as malformed. */
  const MALFORMED = new Uint8Array([0x00, 0x00])

  /** A promise and the function that settles it. */
  function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve: () => void = () => undefined
    const promise = new Promise<void>((settle) => {
      resolve = settle
    })
    return { promise, resolve }
  }

  function isDisconnect(data: Uint8Array): boolean {
    const decoded = decodePacket(data, "5.0")
    return decoded.ok && decoded.value.packet.type === PacketType.DISCONNECT
  }

  it("gives up an error close that reset() overtook, leaving the next session alone", async () => {
    vi.useFakeTimers()
    try {
      const onError = vi.fn()
      const onDisconnect = vi.fn()
      let hang = true
      const wire = new MqttWire(
        {
          onConnect: () => ({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00 }),
          onSend: (data): void | Promise<void> =>
            hang && isDisconnect(data) ? new Promise<void>(() => undefined) : undefined,
          onError,
          onDisconnect
        },
        { closeTimeoutMs: 1_000 }
      )
      await connectClient(wire)
      const closing = wire.receive(MALFORMED)

      wire.reset()
      expect(onDisconnect).toHaveBeenCalledTimes(1)
      hang = false
      await connectClient(wire)
      expect(wire.connectionState).toBe("connected")

      await vi.advanceTimersByTimeAsync(1_000)
      await closing

      expect(wire.connectionState).toBe("connected")
      expect(onError).not.toHaveBeenCalled()
      expect(onDisconnect).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("sends one DISCONNECT when an error arrives during disconnect()", async () => {
    const pending = deferred()
    let disconnects = 0
    const onError = vi.fn()
    const onDisconnect = vi.fn()
    const wire = new MqttWire({
      onConnect: () => ({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00 }),
      onSend: async (data) => {
        if (isDisconnect(data)) {
          disconnects += 1
          await pending.promise
        }
      },
      onError,
      onDisconnect
    })
    await connectClient(wire)

    const closing = wire.disconnect()
    await wire.receive(MALFORMED)
    pending.resolve()
    await closing

    expect(disconnects).toBe(1)
    expect(onError).not.toHaveBeenCalled()
    expect(onDisconnect).toHaveBeenCalledTimes(1)
  })

  it("stops a receive() paused in a hook once another call closes the session", async () => {
    vi.useFakeTimers()
    try {
      const pending = deferred()
      const onPublish = vi.fn(async () => {
        await pending.promise
      })
      const wire = new MqttWire(
        {
          onConnect: () => ({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00 }),
          // The DISCONNECT hangs, so the close holds the framer's leftover bytes.
          onSend: (data): void | Promise<void> =>
            isDisconnect(data) ? new Promise<void>(() => undefined) : undefined,
          onPublish
        },
        { closeTimeoutMs: 1_000 }
      )
      await connectClient(wire)
      const publish = (topic: string): Uint8Array =>
        encodePacket(
          {
            type: PacketType.PUBLISH,
            topic,
            payload: new Uint8Array([1]),
            qos: 0,
            retain: false,
            dup: false
          },
          "5.0"
        )
      const late = publish("c")
      const chunk = new Uint8Array(MALFORMED.length + late.length)
      chunk.set(MALFORMED)
      chunk.set(late, MALFORMED.length)

      const paused = wire.receive(publish("a"))
      const closing = wire.receive(chunk)
      pending.resolve()
      await paused

      expect(onPublish).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1_000)
      await closing
    } finally {
      vi.useRealTimers()
    }
  })

  it("doesn't revive a session that ended while onConnect ran", async () => {
    vi.useFakeTimers()
    try {
      const pending = deferred()
      const sent: Uint8Array[] = []
      const wire = new MqttWire({
        onConnect: async (): Promise<ConnackPacket> => {
          await pending.promise
          return { type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00 }
        },
        onSend: (data) => {
          sent.push(data)
        }
      })

      const connecting = connectClient(wire, { keepAlive: 1 })
      // Queued behind onConnect, then released when disconnect() ends the session.
      const malformed = wire.receive(MALFORMED)
      await wire.disconnect()
      await malformed
      pending.resolve()
      await connecting

      expect(wire.connectionState).toBe("disconnected")
      expect(sent).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("MqttWire disconnecting", () => {
  /** A wire that records each sent packet's type (and DISCONNECT reason), with a slow onSend. */
  function slowWire(
    hooks: Partial<LifecycleHooks> = {},
    options: MqttWireOptions = {},
    delayMs = 20
  ): { wire: MqttWire; sent: string[]; onDisconnect: ReturnType<typeof vi.fn> } {
    const sent: string[] = []
    const onDisconnect = vi.fn()
    const wire = new MqttWire(
      {
        onConnect: () => ({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00 }),
        onSend: async (data) => {
          const decoded = decodePacket(data, "5.0")
          if (decoded.ok) {
            const { packet } = decoded.value
            sent.push(
              packet.type === PacketType.DISCONNECT
                ? `DISCONNECT:0x${(packet.reasonCode ?? 0).toString(16)}`
                : String(packet.type)
            )
          }
          if (delayMs > 0 && decoded.ok && decoded.value.packet.type !== PacketType.CONNACK) {
            await new Promise((resolve) => setTimeout(resolve, delayMs))
          }
        },
        onDisconnect,
        ...hooks
      },
      options
    )
    return { wire, sent, onDisconnect }
  }

  /** The packets sent after the first DISCONNECT. */
  function afterDisconnect(sent: string[]): string[] {
    const at = sent.findIndex((s) => s.startsWith("DISCONNECT"))
    return at === -1 ? [] : sent.slice(at + 1)
  }

  it("(A) sends no PUBACK for a publish whose hook disconnected the session", async () => {
    const ref: { wire?: MqttWire } = {}
    const made = slowWire(
      {
        onPublish: async () => {
          await ref.wire?.disconnect(0x95)
        }
      },
      { pubackAfterDelivery: true },
      0
    )
    ref.wire = made.wire
    await connectClient(made.wire)

    await receivePacket(made.wire, {
      type: PacketType.PUBLISH,
      topic: "t",
      packetId: 7,
      payload: new Uint8Array([1]),
      qos: 1,
      retain: false,
      dup: false
    })

    expect(made.sent).toEqual([String(PacketType.CONNACK), "DISCONNECT:0x95"])
    expect(made.onDisconnect).toHaveBeenCalledTimes(1)
  })

  it("(B) sends one DISCONNECT and rejects publish() while disconnecting", async () => {
    vi.useFakeTimers()
    try {
      const { wire, sent, onDisconnect } = slowWire()
      await connectClient(wire)

      const first = wire.disconnect(0x00)
      expect(wire.connectionState).toBe("disconnecting")
      const second = wire.disconnect(0x98)
      const publishing = wire.publish("t", new Uint8Array([1]), { qos: 1 })
      await expect(publishing).rejects.toBeInstanceOf(StateError)
      await vi.advanceTimersByTimeAsync(100)
      await Promise.all([first, second])

      expect(sent).toEqual([String(PacketType.CONNACK), "DISCONNECT:0x0"])
      expect(onDisconnect).toHaveBeenCalledTimes(1)
      expect(wire.connectionState).toBe("disconnected")
    } finally {
      vi.useRealTimers()
    }
  })

  it("(D) fires onDisconnect once when the client's DISCONNECT arrives during disconnect()", async () => {
    vi.useFakeTimers()
    try {
      const { wire, sent, onDisconnect } = slowWire()
      await connectClient(wire)

      const closing = wire.disconnect()
      await receivePacket(wire, { type: PacketType.DISCONNECT, reasonCode: 0x00 })
      await vi.advanceTimersByTimeAsync(100)
      await closing

      expect(afterDisconnect(sent)).toEqual([])
      expect(onDisconnect).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("(I) sends one DISCONNECT when a keepalive timeout races disconnect()", async () => {
    vi.useFakeTimers()
    try {
      const { wire, sent, onDisconnect } = slowWire({}, {}, 5_000)
      await connectClient(wire, { keepAlive: 1 })

      // The timeout fires first; its DISCONNECT is still going out when
      // disconnect() is called.
      await vi.advanceTimersByTimeAsync(1_600)
      expect(wire.connectionState).toBe("disconnecting")
      const closing = wire.disconnect()
      await vi.advanceTimersByTimeAsync(10_000)
      await closing

      expect(sent.filter((s) => s.startsWith("DISCONNECT"))).toEqual(["DISCONNECT:0x8d"])
      expect(onDisconnect).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("sends no SUBACK or UNSUBACK once the hook ended the session", async () => {
    const ref: { wire?: MqttWire } = {}
    const made = slowWire(
      {
        onSubscribe: async (packet: SubscribePacket): Promise<SubackPacket> => {
          await ref.wire?.disconnect()
          return { type: PacketType.SUBACK, packetId: packet.packetId, reasonCodes: [0x00] }
        }
      },
      {},
      0
    )
    ref.wire = made.wire
    await connectClient(made.wire)

    await receivePacket(made.wire, {
      type: PacketType.SUBSCRIBE,
      packetId: 1,
      subscriptions: [
        {
          topicFilter: "t",
          options: { qos: 0, noLocal: false, retainAsPublished: false, retainHandling: 0 }
        }
      ]
    })

    expect(afterDisconnect(made.sent)).toEqual([])
    expect(made.sent).not.toContain(String(PacketType.SUBACK))

    const unsub = slowWire(
      {
        onUnsubscribe: async (packet: UnsubscribePacket): Promise<UnsubackPacket> => {
          await unsubWire?.disconnect()
          return { type: PacketType.UNSUBACK, packetId: packet.packetId, reasonCodes: [0x00] }
        }
      },
      {},
      0
    )
    const unsubWire: MqttWire | undefined = unsub.wire
    await connectClient(unsub.wire)
    await receivePacket(unsub.wire, {
      type: PacketType.UNSUBSCRIBE,
      packetId: 2,
      topicFilters: ["t"]
    })
    expect(unsub.sent).not.toContain(String(PacketType.UNSUBACK))
  })

  it("doesn't mark a session connected that disconnect() ended while the CONNACK was sent", async () => {
    let release: () => void = () => undefined
    const onDisconnect = vi.fn()
    const wire = new MqttWire({
      onConnect: () => ({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00 }),
      onSend: async () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
      onDisconnect
    })

    const connecting = connectClient(wire, { keepAlive: 1 })
    await Promise.resolve()
    await wire.disconnect()
    release()
    await connecting

    expect(wire.connectionState).toBe("disconnected")
    expect(onDisconnect).toHaveBeenCalledTimes(1)
  })

  it("ends a disconnect() whose DISCONNECT never sends after closeTimeoutMs", async () => {
    vi.useFakeTimers()
    try {
      let sends = 0
      const onDisconnect = vi.fn()
      const wire = new MqttWire(
        {
          onConnect: () => ({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00 }),
          onSend: (): void | Promise<void> => {
            sends += 1
            return sends === 1 ? undefined : new Promise<void>(() => undefined)
          },
          onDisconnect
        },
        { closeTimeoutMs: 1_000 }
      )
      await connectClient(wire)

      const closing = wire.disconnect()
      await vi.advanceTimersByTimeAsync(1_000)
      await closing

      expect(wire.connectionState).toBe("disconnected")
      expect(onDisconnect).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("sends no refusal CONNACK for an onConnect that reset() overtook", async () => {
    let fail: (error: Error) => void = () => undefined
    const sent: Uint8Array[] = []
    const wire = new MqttWire({
      onConnect: async (): Promise<ConnackPacket> =>
        new Promise<ConnackPacket>((_resolve, reject) => {
          fail = reject
        }),
      onSend: (data) => {
        sent.push(data)
      }
    })

    const connecting = connectClient(wire)
    await Promise.resolve()
    wire.reset()
    fail(new Error("lookup failed"))
    await connecting

    expect(sent).toEqual([])
    expect(wire.connectionState).toBe("awaiting-connect")
  })

  it("ends the session on a PUBREL before CONNECT, sending no PUBCOMP", async () => {
    const { wire, sent, onDisconnect } = slowWire({}, {}, 0)
    await receivePacket(wire, { type: PacketType.PUBREL, packetId: 1, reasonCode: 0x00 })
    await receivePacket(wire, { type: PacketType.PUBREC, packetId: 1, reasonCode: 0x00 })
    expect(sent).toEqual([])
    expect(wire.connectionState).toBe("disconnected")
    expect(onDisconnect).toHaveBeenCalledTimes(1)
    expect(onDisconnect.mock.calls[0]?.[1]).toBeInstanceOf(ProtocolError)
  })
})

describe("MqttWire hook abort signal", () => {
  /** A promise and the function that settles it. */
  function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve: (value: T) => void = () => undefined
    const promise = new Promise<T>((settle) => {
      resolve = settle
    })
    return { promise, resolve }
  }

  const accepted: ConnackPacket = {
    type: PacketType.CONNACK,
    sessionPresent: false,
    reasonCode: 0x00
  }

  it("leaves the wire awaiting CONNECT when reset() overtakes a pending onConnect", async () => {
    vi.useFakeTimers()
    try {
      const pending = deferred<ConnackPacket>()
      const { wire, sentPackets } = createWire({ onConnect: async () => pending.promise })

      const connecting = connectClient(wire, { keepAlive: 1 })
      await Promise.resolve()
      wire.reset()
      pending.resolve(accepted)
      await connecting

      expect(wire.connectionState).toBe("awaiting-connect")
      expect(wire.clientId).toBeNull()
      expect(sentPackets).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("sends no PUBACK for an onPublish that reset() overtook", async () => {
    const pending = deferred()
    const { wire, sentPackets } = createWire(
      { onPublish: async () => pending.promise },
      { pubackAfterDelivery: true }
    )
    await connectClient(wire)
    const before = sentPackets.length

    const publishing = receivePacket(wire, {
      type: PacketType.PUBLISH,
      topic: "t",
      packetId: 3,
      payload: new Uint8Array([1]),
      qos: 1,
      retain: false,
      dup: false
    })
    await Promise.resolve()
    wire.reset()
    pending.resolve()
    await publishing

    expect(sentPackets.length).toBe(before)
  })

  it("aborts the hook's signal on reset() and hands the next session a fresh one", async () => {
    const signals: AbortSignal[] = []
    const { wire } = createWire({
      onConnect: (_packet, { signal }) => {
        signals.push(signal)
        return accepted
      }
    })
    await connectClient(wire)
    expect(signals.at(0)?.aborted).toBe(false)

    wire.reset()
    expect(signals.at(0)?.aborted).toBe(true)

    await connectClient(wire)
    expect(signals.at(1)?.aborted).toBe(false)
  })

  it("aborts the hook's signal when the session ends", async () => {
    const signals: AbortSignal[] = []
    const onSubscribe = vi.fn((packet: SubscribePacket, { signal }: { signal: AbortSignal }) => {
      signals.push(signal)
      return { type: PacketType.SUBACK, packetId: packet.packetId, reasonCodes: [0x00] } as const
    })
    const { wire } = createWire({ onSubscribe })
    await connectClient(wire)
    await receivePacket(wire, {
      type: PacketType.SUBSCRIBE,
      packetId: 1,
      subscriptions: [
        {
          topicFilter: "t",
          options: { qos: 0, noLocal: false, retainAsPublished: false, retainHandling: 0 }
        }
      ]
    })

    await wire.disconnect()

    expect(signals.at(0)?.aborted).toBe(true)
  })

  it("discards a hook's error after reset() instead of closing the next session", async () => {
    const pending = deferred()
    const onError = vi.fn()
    const onDisconnect = vi.fn()
    const { wire } = createWire({
      onPublish: async (_packet, { signal }) => {
        await pending.promise
        signal.throwIfAborted()
      },
      onError,
      onDisconnect
    })
    await connectClient(wire)

    const publishing = receivePacket(wire, {
      type: PacketType.PUBLISH,
      topic: "t",
      payload: new Uint8Array([1]),
      qos: 0,
      retain: false,
      dup: false
    })
    await Promise.resolve()
    wire.reset()
    await connectClient(wire)
    pending.resolve()
    await publishing

    expect(wire.connectionState).toBe("connected")
    expect(onError).not.toHaveBeenCalled()
    expect(onDisconnect).toHaveBeenCalledTimes(1)
  })
})

describe("MqttWire hooks across reset()", () => {
  it("sends no stale SUBACK into the next session when an old onSubscribe resolves late", async () => {
    let release: () => void = () => undefined
    let calls = 0
    const { wire, sentPackets } = createWire({
      onSubscribe: async (packet: SubscribePacket): Promise<SubackPacket> => {
        calls += 1
        if (calls === 1) {
          await new Promise<void>((resolve) => {
            release = resolve
          })
        }
        return { type: PacketType.SUBACK, packetId: packet.packetId, reasonCodes: [0x00] }
      }
    })
    await connectClient(wire)

    const subscribing = receivePacket(wire, {
      type: PacketType.SUBSCRIBE,
      packetId: 9,
      subscriptions: [
        {
          topicFilter: "t",
          options: { qos: 0, noLocal: false, retainAsPublished: false, retainHandling: 0 }
        }
      ]
    })
    await Promise.resolve()
    wire.reset()
    await connectClient(wire)
    const before = sentPackets.length
    release()
    await subscribing

    expect(sentPackets.length).toBe(before)
  })

  it("never aborts an acknowledged QoS 1 delivery when the session ends", async () => {
    let seen: AbortSignal | undefined
    let release: () => void = () => undefined
    const { wire } = createWire({
      onPublish: async (_packet, { signal }) => {
        seen = signal
        await new Promise<void>((resolve) => {
          release = resolve
        })
      }
    })
    await connectClient(wire)

    const publishing = receivePacket(wire, {
      type: PacketType.PUBLISH,
      topic: "t",
      packetId: 4,
      payload: new Uint8Array([1]),
      qos: 1,
      retain: false,
      dup: false
    })
    await Promise.resolve()
    await wire.disconnect()
    release()
    await publishing

    expect(seen?.aborted).toBe(false)
  })
})

describe("MqttWire inbound QoS 2 and flow control", () => {
  /** A QoS 2 (or other QoS) PUBLISH from the client. */
  function inbound(packetId: number, qos: QoS = 2, dup = false): PublishPacket {
    return {
      type: PacketType.PUBLISH,
      topic: "t",
      ...(qos === 0 ? { qos } : { qos, packetId }),
      payload: new Uint8Array(1024),
      retain: false,
      dup
    }
  }

  /** The inbound QoS 2 flows the wire holds. */
  function inboundFlows(wire: MqttWire): ReadonlyMap<number, object> {
    return (wire as unknown as { qosFlows: QoSFlowTracker }).qosFlows.getAllInbound()
  }

  it("disconnects with 0x93 when unreleased QoS 2 publishes exceed receiveMaximum", async () => {
    const onPublish = vi.fn()
    const onError = vi.fn()
    const { wire, sentPackets } = createWire({ onPublish, onError }, { receiveMaximum: 3 })
    await connectClient(wire)
    const before = sentPackets.length

    for (let id = 1; id <= 4; id++) {
      await receivePacket(wire, inbound(id))
    }

    const sent = sentPackets.slice(before).map(decodeSent)
    expect(sent.map((p) => p.type)).toEqual([
      PacketType.PUBREC,
      PacketType.PUBREC,
      PacketType.PUBREC,
      PacketType.DISCONNECT
    ])
    expect(sent[3].reasonCode).toBe(0x93)
    expect(onPublish).toHaveBeenCalledTimes(3)
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ reasonCode: 0x93 }))
    expect(wire.connectionState).toBe("disconnected")
  })

  it("holds only the packet id of an unreleased QoS 2 publish, never its payload", async () => {
    const { wire } = createWire({ onPublish: vi.fn() })
    await connectClient(wire)

    await receivePacket(wire, inbound(1))

    const flow = inboundFlows(wire).get(1)
    expect(flow).toBeDefined()
    expect(flow).not.toHaveProperty("packet")
    expect(JSON.stringify(flow)).not.toContain("payload")
  })

  it("frees a receiveMaximum slot when PUBREL arrives", async () => {
    const { wire, sentPackets } = createWire({ onPublish: vi.fn() }, { receiveMaximum: 1 })
    await connectClient(wire)
    const before = sentPackets.length

    await receivePacket(wire, inbound(1))
    await receivePacket(wire, { type: PacketType.PUBREL, packetId: 1 })
    await receivePacket(wire, inbound(2))

    expect(sentPackets.slice(before).map((p) => decodeSent(p).type)).toEqual([
      PacketType.PUBREC,
      PacketType.PUBCOMP,
      PacketType.PUBREC
    ])
    expect(wire.isConnected).toBe(true)
  })

  it("handles a publish sent during a held QoS 1 delivery after it, within receiveMaximum", async () => {
    let release: () => void = () => undefined
    const onPublish = vi.fn(async (packet: PublishPacket) => {
      if (packet.qos === 1) {
        await new Promise<void>((resolve) => {
          release = resolve
        })
      }
    })
    const { wire, sentPackets } = createWire(
      { onPublish },
      { receiveMaximum: 2, pubackAfterDelivery: true }
    )
    await connectClient(wire)
    const before = sentPackets.length

    await receivePacket(wire, inbound(1))
    const qos1 = receivePacket(wire, inbound(2, 1))
    await Promise.resolve()
    const third = receivePacket(wire, inbound(3))
    await Promise.resolve()
    expect(sentPackets.length).toBe(before + 1)
    release()
    await Promise.all([qos1, third])

    const sent = sentPackets.slice(before).map(decodeSent)
    expect(sent.map((p) => p.type)).toEqual([
      PacketType.PUBREC,
      PacketType.PUBACK,
      PacketType.PUBREC
    ])
    expect(wire.isConnected).toBe(true)
  })

  it("does not count a DUP resend of an unreleased id against receiveMaximum", async () => {
    const { wire, sentPackets } = createWire({ onPublish: vi.fn() }, { receiveMaximum: 1 })
    await connectClient(wire)
    const before = sentPackets.length

    await receivePacket(wire, inbound(1))
    await receivePacket(wire, inbound(1, 2, true))

    expect(sentPackets.slice(before).map((p) => decodeSent(p).type)).toEqual([
      PacketType.PUBREC,
      PacketType.PUBREC
    ])
    expect(wire.isConnected).toBe(true)
  })

  it("delivers a QoS 2 publish before its PUBREC under pubackAfterDelivery", async () => {
    const order: string[] = []
    const { wire, sentPackets } = createWire(
      {
        onPublish: async () => {
          order.push(`publish:${String(sentPackets.length)}`)
          await Promise.resolve()
        }
      },
      { pubackAfterDelivery: true }
    )
    await connectClient(wire)
    const before = sentPackets.length

    await receivePacket(wire, inbound(1))

    expect(order).toEqual([`publish:${String(before)}`])
    expect(decodeAck(sentPackets[before])).toEqual({
      type: PacketType.PUBREC,
      reasonCode: 0x00
    })
  })

  it("sends the hook's failure outcome on the QoS 2 PUBREC and keeps no flow", async () => {
    const { wire, sentPackets } = createWire(
      { onPublish: () => ({ reasonCode: 0x83, reasonString: "forward failed" }) },
      { pubackAfterDelivery: true }
    )
    await connectClient(wire)
    const before = sentPackets.length

    await receivePacket(wire, inbound(6))

    const sent = decodePacket(sentPackets[before])
    expect(sent.ok && sent.value.packet).toMatchObject({
      type: PacketType.PUBREC,
      packetId: 6,
      reasonCode: 0x83,
      properties: { reasonString: "forward failed" }
    })
    expect(inboundFlows(wire).size).toBe(0)

    await receivePacket(wire, { type: PacketType.PUBREL, packetId: 6 })
    expect(decodeSent(sentPackets[before + 1])).toMatchObject({
      type: PacketType.PUBCOMP,
      reasonCode: 0x92
    })
  })

  it("sends no PUBREC and ends the session when the QoS 2 hook throws", async () => {
    const { wire, sentPackets } = createWire(
      { onPublish: async () => Promise.reject(new Error("forward failed")) },
      { pubackAfterDelivery: true }
    )
    await connectClient(wire)
    const before = sentPackets.length

    await receivePacket(wire, inbound(1))

    const sent = sentPackets.slice(before).map(decodeSent)
    expect(sent.map((p) => p.type)).toEqual([PacketType.DISCONNECT])
    expect(sent[0].reasonCode).toBe(0x80)
    expect(inboundFlows(wire).size).toBe(0)
  })

  it.each([
    [0x83, 0],
    [0x00, 1]
  ])(
    "on MQTT 3.1.1, closes with no PUBREC for a failure outcome (reason %p sends %p)",
    async (reasonCode, sent) => {
      const { wire, sentPackets } = createWire(
        { onPublish: () => ({ reasonCode: reasonCode as 0x83 | 0x00 }) },
        { pubackAfterDelivery: true }
      )
      await connectClient(wire, { protocolVersion: "3.1.1" })
      const before = sentPackets.length

      await receivePacket(wire, inbound(9), "3.1.1")

      expect(sentPackets.length).toBe(before + sent)
      expect(inboundFlows(wire).size).toBe(sent)
      expect(wire.isConnected).toBe(sent === 1)
    }
  )

  it("sends no PUBREC for a QoS 2 onPublish that reset() overtook", async () => {
    let release: () => void = () => undefined
    const { wire, sentPackets } = createWire(
      {
        onPublish: async () =>
          new Promise<void>((resolve) => {
            release = resolve
          })
      },
      { pubackAfterDelivery: true }
    )
    await connectClient(wire)
    const before = sentPackets.length

    const publishing = receivePacket(wire, inbound(3))
    await Promise.resolve()
    wire.reset()
    release()
    await publishing

    expect(sentPackets.length).toBe(before)
    expect(inboundFlows(wire).size).toBe(0)
  })

  it("answers a DUP resend before PUBREL with PUBREC and no second delivery", async () => {
    const onPublish = vi.fn()
    const { wire, sentPackets } = createWire({ onPublish }, { pubackAfterDelivery: true })
    await connectClient(wire)
    const before = sentPackets.length

    await receivePacket(wire, inbound(5))
    await receivePacket(wire, inbound(5, 2, true))

    expect(onPublish).toHaveBeenCalledTimes(1)
    const sent = sentPackets.slice(before).map(decodeAck)
    expect(sent).toEqual([
      { type: PacketType.PUBREC, reasonCode: 0x00 },
      { type: PacketType.PUBREC, reasonCode: 0x00 }
    ])

    // Once released, the id carries a new message.
    await receivePacket(wire, { type: PacketType.PUBREL, packetId: 5 })
    await receivePacket(wire, inbound(5))
    expect(onPublish).toHaveBeenCalledTimes(2)
  })

  it("acknowledges QoS 2 before delivery without pubackAfterDelivery", async () => {
    const order: string[] = []
    const { wire, sentPackets } = createWire({
      onPublish: () => {
        order.push(`publish:${String(sentPackets.length)}`)
        return { reasonCode: 0x83 }
      }
    })
    await connectClient(wire)
    const before = sentPackets.length

    await receivePacket(wire, inbound(1))

    // The outcome is ignored: the PUBREC already went out with 0x00.
    expect(order).toEqual([`publish:${String(before + 1)}`])
    expect(decodeAck(sentPackets[before])).toEqual({
      type: PacketType.PUBREC,
      reasonCode: 0x00
    })
    expect(inboundFlows(wire).size).toBe(1)
  })

  it("sends PUBREC for QoS 2 with no publish hook", async () => {
    const { wire, sentPackets } = createWire({}, { pubackAfterDelivery: true })
    await connectClient(wire)
    const before = sentPackets.length

    await receivePacket(wire, inbound(1))

    expect(decodeSent(sentPackets[before])).toMatchObject({ type: PacketType.PUBREC })
  })

  it.each([
    [1, 2],
    [0, 1]
  ] as const)(
    "disconnects with 0x9B for a PUBLISH above maximumQoS %p (QoS %p)",
    async (maximumQoS, qos) => {
      const onPublish = vi.fn()
      const { wire, sentPackets } = createWire({ onPublish }, { maximumQoS })
      await connectClient(wire)
      const before = sentPackets.length

      await receivePacket(wire, inbound(1, qos))

      const sent = sentPackets.slice(before).map(decodeSent)
      expect(sent.map((p) => p.type)).toEqual([PacketType.DISCONNECT])
      expect(sent[0].reasonCode).toBe(0x9b)
      expect(onPublish).not.toHaveBeenCalled()
      expect(wire.connectionState).toBe("disconnected")
    }
  )

  it("accepts a PUBLISH at maximumQoS", async () => {
    const onPublish = vi.fn()
    const { wire } = createWire({ onPublish }, { maximumQoS: 1 })
    await connectClient(wire)

    await receivePacket(wire, inbound(1, 1))

    expect(onPublish).toHaveBeenCalledTimes(1)
    expect(wire.isConnected).toBe(true)
  })
})

describe("MqttWire inbound publishes across concurrent receive() calls", () => {
  /** A PUBLISH from the client. */
  function inbound(packetId: number, qos: QoS = 2, dup = false): PublishPacket {
    return {
      type: PacketType.PUBLISH,
      topic: "t",
      ...(qos === 0 ? { qos } : { qos, packetId }),
      payload: new Uint8Array([1]),
      retain: false,
      dup
    }
  }

  /** Let every pending microtask run. */
  async function flush(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  /** An onPublish hook that stays pending until released, and whose answer is set per test. */
  function heldHook(outcome?: { reasonCode: PubackReasonCode } | Error): {
    onPublish: Mock<OnPublishHook>
    release: () => void
  } {
    const releases: (() => void)[] = []
    const onPublish = vi.fn<OnPublishHook>(async () => {
      await new Promise<void>((resolve) => releases.push(resolve))
      if (outcome instanceof Error) {
        throw outcome
      }
      return outcome
    })
    return {
      onPublish,
      release: () => {
        releases.splice(0).forEach((resolve) => {
          resolve()
        })
      }
    }
  }

  it("delivers a QoS 2 resend that arrives during the first delivery only once", async () => {
    const { onPublish, release } = heldHook()
    const { wire, sentPackets } = createWire(
      { onPublish },
      { pubackAfterDelivery: true, receiveMaximum: 1 }
    )
    await connectClient(wire)
    const before = sentPackets.length

    const first = receivePacket(wire, inbound(1))
    await flush()
    const resend = receivePacket(wire, inbound(1, 2, true))
    await flush()
    expect(sentPackets.length).toBe(before)
    release()
    await Promise.all([first, resend])

    expect(onPublish).toHaveBeenCalledTimes(1)
    expect(sentPackets.slice(before).map(decodeAck)).toEqual([
      { type: PacketType.PUBREC, reasonCode: 0x00 },
      { type: PacketType.PUBREC, reasonCode: 0x00 }
    ])
    expect(wire.isConnected).toBe(true)
  })

  it("delivers again a resend queued behind a refused first delivery", async () => {
    const { onPublish, release } = heldHook({ reasonCode: 0x83 })
    const { wire, sentPackets } = createWire({ onPublish }, { pubackAfterDelivery: true })
    await connectClient(wire)
    const before = sentPackets.length

    const first = receivePacket(wire, inbound(1))
    await flush()
    const resend = receivePacket(wire, inbound(1, 2, true))
    await flush()
    expect(onPublish).toHaveBeenCalledTimes(1)
    release()
    await first
    await flush()
    release()
    await resend

    expect(onPublish).toHaveBeenCalledTimes(2)
    expect(sentPackets.slice(before).map(decodeAck)).toEqual([
      { type: PacketType.PUBREC, reasonCode: 0x83 },
      { type: PacketType.PUBREC, reasonCode: 0x83 }
    ])
  })

  it("sends no PUBREC for a resend whose first delivery threw", async () => {
    const { onPublish, release } = heldHook(new Error("forward failed"))
    const { wire, sentPackets } = createWire({ onPublish }, { pubackAfterDelivery: true })
    await connectClient(wire)
    const before = sentPackets.length

    const first = receivePacket(wire, inbound(1))
    await flush()
    const resend = receivePacket(wire, inbound(1, 2, true))
    await flush()
    release()
    await Promise.all([first, resend])

    expect(onPublish).toHaveBeenCalledTimes(1)
    expect(sentPackets.slice(before).map((p) => decodeSent(p).type)).toEqual([
      PacketType.DISCONNECT
    ])
  })

  it("sends no PUBREC for a resend waiting on a delivery that reset() overtook", async () => {
    const { onPublish, release } = heldHook()
    const { wire, sentPackets } = createWire({ onPublish }, { pubackAfterDelivery: true })
    await connectClient(wire)
    const before = sentPackets.length

    const first = receivePacket(wire, inbound(1))
    await flush()
    const resend = receivePacket(wire, inbound(1, 2, true))
    await flush()
    wire.reset()
    release()
    await Promise.all([first, resend])

    expect(sentPackets.length).toBe(before)
  })

  it("counts a QoS 2 message in delivery once against receiveMaximum", async () => {
    const { onPublish, release } = heldHook()
    const { wire, sentPackets } = createWire({ onPublish }, { receiveMaximum: 2 })
    await connectClient(wire)
    const before = sentPackets.length

    const first = receivePacket(wire, inbound(1))
    await flush()
    const second = receivePacket(wire, inbound(2))
    await flush()
    release()
    await first
    await flush()
    release()
    await second

    expect(sentPackets.slice(before).map((p) => decodeSent(p).type)).toEqual([
      PacketType.PUBREC,
      PacketType.PUBREC
    ])
    expect(wire.isConnected).toBe(true)
  })

  it("frees a QoS 1 slot once its PUBACK is sent, while its delivery still runs", async () => {
    const { onPublish, release } = heldHook()
    const { wire, sentPackets } = createWire({ onPublish }, { receiveMaximum: 1 })
    await connectClient(wire)
    const before = sentPackets.length

    const first = receivePacket(wire, inbound(1, 1))
    await flush()
    const second = receivePacket(wire, inbound(2, 1))
    await flush()
    release()
    await first
    await flush()
    release()
    await second

    expect(sentPackets.slice(before).map((p) => decodeSent(p).type)).toEqual([
      PacketType.PUBACK,
      PacketType.PUBACK
    ])
    expect(wire.isConnected).toBe(true)
  })

  it("frees a QoS 1 slot under pubackAfterDelivery once the PUBACK goes out", async () => {
    let releaseSend: () => void = () => undefined
    const sentPackets: Uint8Array[] = []
    const onSend = vi.fn(async (data: Uint8Array) => {
      sentPackets.push(data)
      if (decodeSent(data).type === PacketType.PUBACK && sentPackets.length === 2) {
        await new Promise<void>((resolve) => {
          releaseSend = resolve
        })
      }
    })
    const wire = new MqttWire(
      {
        onSend,
        onConnect: () => ({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00 }),
        onPublish: vi.fn()
      },
      { receiveMaximum: 1, pubackAfterDelivery: true }
    )
    await connectClient(wire)

    const first = receivePacket(wire, inbound(1, 1))
    await flush()
    const second = receivePacket(wire, inbound(2, 1))
    await flush()
    releaseSend()
    await Promise.all([first, second])

    expect(sentPackets.slice(1).map((p) => decodeSent(p).type)).toEqual([
      PacketType.PUBACK,
      PacketType.PUBACK
    ])
    expect(wire.isConnected).toBe(true)
  })

  it("holds a PUBREL's PUBCOMP until the QoS 2 delivery in flight ends", async () => {
    const events: string[] = []
    let release: () => void = () => undefined
    const { wire, sentPackets } = createWire({
      onPublish: async () => {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        events.push("delivered")
      }
    })
    await connectClient(wire)
    const before = sentPackets.length

    const publishing = receivePacket(wire, inbound(1))
    await flush()
    const releasing = receivePacket(wire, { type: PacketType.PUBREL, packetId: 1 })
    await flush()
    expect(sentPackets.slice(before).map((p) => decodeSent(p).type)).toEqual([PacketType.PUBREC])
    release()
    await Promise.all([publishing, releasing])

    expect(events).toEqual(["delivered"])
    expect(sentPackets.slice(before).map(decodeAck)).toEqual([
      { type: PacketType.PUBREC, reasonCode: 0x00 },
      { type: PacketType.PUBCOMP, reasonCode: 0x00 }
    ])
  })

  it("sends no PUBCOMP when the delivery a PUBREL waits on ends the session", async () => {
    const { onPublish, release } = heldHook(new Error("forward failed"))
    const { wire, sentPackets } = createWire({ onPublish })
    await connectClient(wire)
    const before = sentPackets.length

    const publishing = receivePacket(wire, inbound(1))
    await flush()
    const releasing = receivePacket(wire, { type: PacketType.PUBREL, packetId: 1 })
    await flush()
    release()
    await Promise.all([publishing, releasing])

    expect(sentPackets.slice(before).map((p) => decodeSent(p).type)).toEqual([
      PacketType.PUBREC,
      PacketType.DISCONNECT
    ])
  })
})

describe("MqttWire packets before CONNECT", () => {
  const cases: [string, Parameters<typeof encodePacket>[0]][] = [
    ["PUBLISH", { ...QOS1_PUBLISH, qos: 0, packetId: undefined }],
    ["QoS 1 PUBLISH", QOS1_PUBLISH],
    ["PUBACK", { type: PacketType.PUBACK, packetId: 1 }],
    ["PUBREC", { type: PacketType.PUBREC, packetId: 1 }],
    ["PUBREL", { type: PacketType.PUBREL, packetId: 1 }],
    ["PUBCOMP", { type: PacketType.PUBCOMP, packetId: 1 }],
    [
      "SUBSCRIBE",
      {
        type: PacketType.SUBSCRIBE,
        packetId: 1,
        subscriptions: [{ topicFilter: "test/#", options: { qos: 1 } }]
      }
    ],
    ["UNSUBSCRIBE", { type: PacketType.UNSUBSCRIBE, packetId: 1, topicFilters: ["test/#"] }],
    ["PINGREQ", { type: PacketType.PINGREQ }],
    ["AUTH", { type: PacketType.AUTH, reasonCode: 0x00 }]
  ]

  it.each(cases)(
    "ends the session as a protocol error on %s, sending nothing",
    async (_, packet) => {
      const onError = vi.fn()
      const onDisconnect = vi.fn()
      const onPublish = vi.fn()
      const onSubscribe = vi.fn()
      const onUnsubscribe = vi.fn()
      const { wire, onConnect, sentPackets } = createWire({
        onError,
        onDisconnect,
        onPublish,
        onSubscribe,
        onUnsubscribe
      })

      await receivePacket(wire, packet)
      await connectClient(wire)

      expect(sentPackets).toEqual([])
      expect(wire.connectionState).toBe("disconnected")
      expect(onError).toHaveBeenCalledTimes(1)
      const error = onError.mock.calls[0]?.[0] as ProtocolError
      expect(error).toBeInstanceOf(ProtocolError)
      expect(error.reasonCode).toBe(0x82)
      expect(onDisconnect).toHaveBeenCalledTimes(1)
      expect(onDisconnect.mock.calls[0]?.[1]).toBe(error)
      expect(onConnect).not.toHaveBeenCalled()
      expect(onPublish).not.toHaveBeenCalled()
      expect(onSubscribe).not.toHaveBeenCalled()
      expect(onUnsubscribe).not.toHaveBeenCalled()
    }
  )

  it("sends no PUBCOMP for a PUBREL ahead of CONNECT in the same chunk", async () => {
    const { wire, onConnect, sentPackets } = createWire()
    const pubrel = encodePacket({ type: PacketType.PUBREL, packetId: 7 }, "5.0")
    const connect = encodePacket(
      {
        type: PacketType.CONNECT,
        protocolVersion: "5.0",
        clientId: "c",
        cleanStart: true,
        keepAlive: 60
      },
      "5.0"
    )

    await wire.receive(new Uint8Array([...pubrel, ...connect]))

    expect(sentPackets).toEqual([])
    expect(onConnect).not.toHaveBeenCalled()
    expect(wire.connectionState).toBe("disconnected")
  })
})

describe("MqttWire CONNECT in flight", () => {
  /** A promise and the function that settles it. */
  function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve: (value: T) => void = () => undefined
    const promise = new Promise<T>((settle) => {
      resolve = settle
    })
    return { promise, resolve }
  }

  const accepted: ConnackPacket = {
    type: PacketType.CONNACK,
    sessionPresent: false,
    reasonCode: 0x00
  }

  it("answers a packet a concurrent receive() decodes while onConnect runs, after the CONNACK", async () => {
    const pending = deferred<ConnackPacket>()
    const { wire, sentPackets } = createWire({ onConnect: async () => pending.promise })

    const connecting = connectClient(wire)
    await Promise.resolve()
    const pinging = receivePacket(wire, { type: PacketType.PINGREQ })
    await Promise.resolve()
    expect(sentPackets).toEqual([])

    pending.resolve(accepted)
    await Promise.all([connecting, pinging])

    expect(sentPackets.map((data) => decodeSent(data).type)).toEqual([
      PacketType.CONNACK,
      PacketType.PINGRESP
    ])
  })

  it("drops a packet sent during onConnect when the CONNECT is refused", async () => {
    const pending = deferred<ConnackPacket>()
    const onDisconnect = vi.fn()
    const { wire, sentPackets } = createWire({
      onConnect: async () => pending.promise,
      onDisconnect
    })

    const connecting = connectClient(wire)
    await Promise.resolve()
    const releasing = receivePacket(wire, { type: PacketType.PUBREL, packetId: 1 })

    pending.resolve({ ...accepted, reasonCode: 0x87 })
    await Promise.all([connecting, releasing])

    expect(sentPackets.map((data) => decodeAck(data))).toEqual([
      { type: PacketType.CONNACK, reasonCode: 0x87 }
    ])
    expect(onDisconnect).toHaveBeenCalledTimes(1)
  })

  it("drops a packet sent during onConnect when sending the CONNACK fails", async () => {
    const pending = deferred<ConnackPacket>()
    const onError = vi.fn()
    const onDisconnect = vi.fn()
    const onSend = vi.fn(() => {
      throw new Error("socket gone")
    })
    const { wire } = createWire({
      onConnect: async () => pending.promise,
      onSend,
      onError,
      onDisconnect
    })

    const connecting = connectClient(wire)
    await Promise.resolve()
    const pinging = receivePacket(wire, { type: PacketType.PINGREQ })

    pending.resolve(accepted)
    await Promise.all([connecting, pinging])

    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "socket gone" }))
    expect(onDisconnect).toHaveBeenCalledTimes(1)
  })

  it("ends the session, after the first CONNACK, on a second CONNECT sent while onConnect runs", async () => {
    const pending = deferred<ConnackPacket>()
    const onError = vi.fn()
    const onConnect = vi.fn(async () => pending.promise)
    const { wire, sentPackets } = createWire({ onConnect, onError })

    const first = connectClient(wire)
    await Promise.resolve()
    const second = connectClient(wire)
    pending.resolve(accepted)
    await Promise.all([first, second])

    expect(onConnect).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "protocol error: unexpected CONNECT" })
    )
    expect(sentPackets.map(decodeAck)).toEqual([
      { type: PacketType.CONNACK, reasonCode: 0x00 },
      { type: PacketType.DISCONNECT, reasonCode: 0x82 }
    ])
    expect(wire.connectionState).toBe("disconnected")
  })
})

describe("MqttWire connect timeout", () => {
  /** A wire whose hooks record the session's end. */
  function timedWire(
    options: MqttWireOptions = { connectTimeoutMs: 10_000 },
    hooks: Partial<LifecycleHooks> = {}
  ): {
    wire: MqttWire
    onError: Mock
    onDisconnect: Mock
    sentPackets: Uint8Array[]
  } {
    const onError = vi.fn()
    const onDisconnect = vi.fn()
    const { wire, sentPackets } = createWire({ onError, onDisconnect, ...hooks }, options)
    return { wire, onError, onDisconnect, sentPackets }
  }

  /** The session ended once for a connect timeout, sending nothing. */
  function expectTimedOut(ended: ReturnType<typeof timedWire>): void {
    expect(ended.wire.connectionState).toBe("disconnected")
    expect(ended.onError).toHaveBeenCalledTimes(1)
    const error = ended.onError.mock.calls[0]?.[0] as ProtocolError
    expect(error).toBeInstanceOf(ConnectTimeoutError)
    expect(error).toBeInstanceOf(ProtocolError)
    expect(error.name).toBe("ConnectTimeoutError")
    expect(error.reasonCode).toBe(0x8d)
    expect(error.message).toBe("connect timeout")
    expect(ended.onDisconnect).toHaveBeenCalledTimes(1)
    expect(ended.onDisconnect.mock.calls[0]?.[1]).toBe(error)
    expect(ended.sentPackets).toEqual([])
  }

  const CONNECT: ConnectPacket = {
    type: PacketType.CONNECT,
    protocolVersion: "5.0",
    clientId: "test-client",
    cleanStart: true,
    keepAlive: 0
  }

  it("ends a wire that receives no bytes after connectTimeoutMs", async () => {
    vi.useFakeTimers()
    try {
      const timed = timedWire()

      await vi.advanceTimersByTimeAsync(9_999)
      expect(timed.onDisconnect).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)

      expectTimedOut(timed)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("defaults connectTimeoutMs to 10 seconds", async () => {
    vi.useFakeTimers()
    try {
      const timed = timedWire({})

      await vi.advanceTimersByTimeAsync(10_000)

      expectTimedOut(timed)
    } finally {
      vi.useRealTimers()
    }
  })

  it("ends a wire after a partial CONNECT header", async () => {
    vi.useFakeTimers()
    try {
      const timed = timedWire()
      await timed.wire.receive(encodePacket(CONNECT, "5.0").slice(0, 4))

      await vi.advanceTimersByTimeAsync(10_000)

      expectTimedOut(timed)
    } finally {
      vi.useRealTimers()
    }
  })

  it("ends a wire whose CONNECT header declares a body that never arrives", async () => {
    vi.useFakeTimers()
    try {
      const timed = timedWire()
      await timed.wire.receive(new Uint8Array([0x10, 0xff, 0xff, 0x03]))

      await vi.advanceTimersByTimeAsync(10_000)

      expectTimedOut(timed)
    } finally {
      vi.useRealTimers()
    }
  })

  it("stops the deadline once CONNECT is accepted", async () => {
    vi.useFakeTimers()
    try {
      const timed = timedWire()
      await receivePacket(timed.wire, CONNECT)

      await vi.advanceTimersByTimeAsync(60_000)

      expect(timed.wire.isConnected).toBe(true)
      expect(timed.onError).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("stops the deadline when the CONNECT is refused", async () => {
    vi.useFakeTimers()
    try {
      const timed = timedWire(
        { connectTimeoutMs: 10_000 },
        { onConnect: () => ({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x87 }) }
      )
      await receivePacket(timed.wire, CONNECT)

      await vi.advanceTimersByTimeAsync(10_000)

      expect(timed.onDisconnect).toHaveBeenCalledTimes(1)
      expect((timed.onDisconnect.mock.calls[0]?.[1] as ProtocolError).reasonCode).toBe(0x87)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("ends the session when onConnect is still pending at the deadline, once", async () => {
    vi.useFakeTimers()
    try {
      let resolve: (connack: ConnackPacket) => void = () => undefined
      let signal: AbortSignal | undefined
      const timed = timedWire(
        { connectTimeoutMs: 10_000 },
        {
          onConnect: async (_packet, context) => {
            ;({ signal } = context)
            return new Promise<ConnackPacket>((settle) => {
              resolve = settle
            })
          }
        }
      )
      const connecting = receivePacket(timed.wire, CONNECT)

      await vi.advanceTimersByTimeAsync(10_000)
      expect(signal?.aborted).toBe(true)
      resolve({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00 })
      await connecting

      expectTimedOut(timed)
    } finally {
      vi.useRealTimers()
    }
  })

  it("doesn't fire after reset() on a wire that won't be used again", async () => {
    vi.useFakeTimers()
    try {
      const timed = timedWire()
      await timed.wire.receive(new Uint8Array([0x10]))

      timed.wire.reset()
      await vi.advanceTimersByTimeAsync(20_000)

      expect(timed.onError).not.toHaveBeenCalled()
      expect(timed.onDisconnect).toHaveBeenCalledTimes(1)
      expect(timed.onDisconnect.mock.calls[0]).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("starts a new deadline when a reset() wire receives bytes again", async () => {
    vi.useFakeTimers()
    try {
      const timed = timedWire()
      timed.wire.reset()
      await timed.wire.receive(new Uint8Array([0x10]))

      await vi.advanceTimersByTimeAsync(10_000)

      expectTimedOut(timed)
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps the default deadline for an explicit undefined connectTimeoutMs", async () => {
    vi.useFakeTimers()
    try {
      const timed = timedWire({ connectTimeoutMs: undefined, closeTimeoutMs: undefined })

      await vi.advanceTimersByTimeAsync(9_999)
      expect(timed.onDisconnect).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)

      expectTimedOut(timed)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1])(
    "arms no deadline for connectTimeoutMs %p",
    (connectTimeoutMs) => {
      vi.useFakeTimers()
      try {
        timedWire({ connectTimeoutMs })

        expect(vi.getTimerCount()).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it("unrefs its timers, so a wire never keeps the process alive", async () => {
    /** Whether the timer keeps the process alive; Deno's numeric timers can't say. */
    const refs = (timer: unknown): boolean =>
      (timer as { hasRef?: () => boolean } | null)?.hasRef?.() ?? false
    const timed = timedWire()
    const timers = timed.wire as unknown as { connectTimer: unknown; keepAliveTimer: unknown }
    expect(timers.connectTimer).not.toBeNull()
    expect(refs(timers.connectTimer)).toBe(false)

    await connectClient(timed.wire, { keepAlive: 60 })
    expect(timers.keepAliveTimer).not.toBeNull()
    expect(refs(timers.keepAliveTimer)).toBe(false)
    timed.wire.reset()
  })

  it("lets a pending accepting CONNACK go out, and keeps the session", async () => {
    vi.useFakeTimers()
    try {
      let sent: () => void = () => undefined
      const onSend = vi.fn(
        async () =>
          new Promise<void>((resolve) => {
            sent = resolve
          })
      )
      const timed = timedWire({ connectTimeoutMs: 10_000, closeTimeoutMs: 5_000 }, { onSend })
      const connecting = receivePacket(timed.wire, CONNECT)
      await vi.advanceTimersByTimeAsync(0)
      expect(onSend).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(10_000)
      expect(timed.onDisconnect).not.toHaveBeenCalled()
      sent()
      await connecting
      await vi.advanceTimersByTimeAsync(0)

      expect(timed.wire.isConnected).toBe(true)
      expect(timed.onError).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("ends the session only after a pending refusing CONNACK goes out", async () => {
    vi.useFakeTimers()
    try {
      const events: string[] = []
      let sent: () => void = () => undefined
      const timed = timedWire(
        { connectTimeoutMs: 10_000 },
        {
          onConnect: () => ({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x87 }),
          onSend: async () =>
            new Promise<void>((resolve) => {
              sent = () => {
                events.push("sent")
                resolve()
              }
            }),
          onDisconnect: () => {
            events.push("onDisconnect")
          }
        }
      )
      const connecting = receivePacket(timed.wire, CONNECT)

      await vi.advanceTimersByTimeAsync(10_000)
      expect(events).toEqual([])
      sent()
      await connecting
      await vi.advanceTimersByTimeAsync(0)

      expect(events).toEqual(["sent", "onDisconnect"])
      expect(timed.onError).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it("gives a CONNACK that never sends closeTimeoutMs, then ends the session", async () => {
    vi.useFakeTimers()
    try {
      const timed = timedWire(
        { connectTimeoutMs: 10_000, closeTimeoutMs: 1_000 },
        { onSend: async () => new Promise<void>(() => undefined) }
      )
      void receivePacket(timed.wire, CONNECT)

      await vi.advanceTimersByTimeAsync(10_999)
      expect(timed.onDisconnect).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)

      expect(timed.wire.connectionState).toBe("disconnected")
      expect(timed.onError.mock.calls[0]?.[0]).toBeInstanceOf(ConnectTimeoutError)
      expect(timed.onDisconnect).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("releases a packet waiting on an onConnect that ignores its signal", async () => {
    vi.useFakeTimers()
    try {
      const timed = timedWire(
        { connectTimeoutMs: 10_000 },
        { onConnect: async () => new Promise<ConnackPacket>(() => undefined) }
      )
      void receivePacket(timed.wire, CONNECT)
      await vi.advanceTimersByTimeAsync(0)
      let settled = false
      const pinging = receivePacket(timed.wire, { type: PacketType.PINGREQ }).then(() => {
        settled = true
      })

      await vi.advanceTimersByTimeAsync(10_000)
      await pinging

      expect(settled).toBe(true)
      expectTimedOut(timed)
    } finally {
      vi.useRealTimers()
    }
  })

  it("arms no deadline when connectTimeoutMs is 0", async () => {
    vi.useFakeTimers()
    try {
      const timed = timedWire({ connectTimeoutMs: 0 })
      await timed.wire.receive(new Uint8Array([0x10]))

      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(timed.onDisconnect).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("MqttWire serverKeepAlive", () => {
  /** Connect with `keepAlive` and return the CONNACK the wire sent. */
  async function connectWith(
    keepAlive: number,
    options: MqttWireOptions = { serverKeepAlive: 60 },
    hooks: Partial<LifecycleHooks> = {},
    protocolVersion: "3.1.1" | "5.0" = "5.0"
  ): Promise<{ wire: MqttWire; connack: ConnackPacket; onError: Mock }> {
    const onError = vi.fn()
    const { wire, sentPackets } = createWire({ onError, ...hooks }, options)
    await connectClient(wire, { keepAlive, protocolVersion })
    const decoded = decodePacket(sentPackets[0], protocolVersion)
    if (!decoded.ok || decoded.value.packet.type !== PacketType.CONNACK) {
      throw new Error("sent no CONNACK")
    }
    return { wire, connack: decoded.value.packet, onError }
  }

  /** The session survives until 1.5 times `seconds` of silence, and times out then. */
  async function expectEnforced(wire: MqttWire, onError: Mock, seconds: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(seconds * 1_500 - 1)
    expect(wire.isConnected).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(wire.connectionState).toBe("disconnected")
    expect(onError).toHaveBeenCalledTimes(1)
    const error = onError.mock.calls[0]?.[0] as ProtocolError
    expect(error.message).toBe("keepalive timeout")
    expect(error.reasonCode).toBe(0x8d)
    expect(error).not.toBeInstanceOf(ConnectTimeoutError)
  }

  it.each([0, -1, 1.5, 65536, Number.NaN, Number.POSITIVE_INFINITY])(
    "throws on construction for serverKeepAlive %p",
    (serverKeepAlive) => {
      expect(() => createWire({}, { serverKeepAlive })).toThrow(RangeError)
    }
  )

  it.each([1, 65535])("accepts serverKeepAlive %p and sends it for keepAlive 0", async (value) => {
    const { connack } = await connectWith(0, { serverKeepAlive: value })

    expect(connack.properties?.serverKeepAlive).toBe(value)
  })

  it("leaves a client keepAlive equal to it unchanged, and enforces it", async () => {
    vi.useFakeTimers()
    try {
      const { wire, connack, onError } = await connectWith(60)

      expect(connack.properties?.serverKeepAlive).toBeUndefined()
      await expectEnforced(wire, onError, 60)
    } finally {
      vi.useRealTimers()
    }
  })

  it("turns keepalive off for a Server Keep Alive of 0 that onConnect set", async () => {
    vi.useFakeTimers()
    try {
      const { wire, connack } = await connectWith(
        30,
        { serverKeepAlive: 60 },
        {
          onConnect: () => ({
            type: PacketType.CONNACK,
            sessionPresent: false,
            reasonCode: 0x00,
            properties: { serverKeepAlive: 0 }
          })
        }
      )

      expect(connack.properties?.serverKeepAlive).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
      expect(wire.isConnected).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it("lets an explicit undefined keep the client's value", async () => {
    const { connack } = await connectWith(0, { serverKeepAlive: undefined })

    expect(connack.properties?.serverKeepAlive).toBeUndefined()
  })

  it("overrides a client keepAlive of 0, sends it in the CONNACK and enforces it", async () => {
    vi.useFakeTimers()
    try {
      const { wire, connack, onError } = await connectWith(0)

      expect(connack.properties?.serverKeepAlive).toBe(60)
      await expectEnforced(wire, onError, 60)
    } finally {
      vi.useRealTimers()
    }
  })

  it("caps a client keepAlive above it", async () => {
    vi.useFakeTimers()
    try {
      const { wire, connack, onError } = await connectWith(600)

      expect(connack.properties?.serverKeepAlive).toBe(60)
      await expectEnforced(wire, onError, 60)
    } finally {
      vi.useRealTimers()
    }
  })

  it("leaves a client keepAlive at or below it unchanged", async () => {
    vi.useFakeTimers()
    try {
      const { wire, connack, onError } = await connectWith(30)

      expect(connack.properties?.serverKeepAlive).toBeUndefined()
      await expectEnforced(wire, onError, 30)
    } finally {
      vi.useRealTimers()
    }
  })

  it("enforces it on MQTT 3.1.1, which has no Server Keep Alive property", async () => {
    vi.useFakeTimers()
    try {
      const { wire, onError } = await connectWith(0, { serverKeepAlive: 60 }, {}, "3.1.1")

      await expectEnforced(wire, onError, 60)
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps a Server Keep Alive that onConnect set, and enforces that", async () => {
    vi.useFakeTimers()
    try {
      const { wire, connack, onError } = await connectWith(
        0,
        { serverKeepAlive: 60 },
        {
          onConnect: () => ({
            type: PacketType.CONNACK,
            sessionPresent: false,
            reasonCode: 0x00,
            properties: { serverKeepAlive: 20 }
          })
        }
      )

      expect(connack.properties?.serverKeepAlive).toBe(20)
      await expectEnforced(wire, onError, 20)
    } finally {
      vi.useRealTimers()
    }
  })

  it("adds nothing to a refusing CONNACK", async () => {
    const { connack } = await connectWith(
      0,
      { serverKeepAlive: 60 },
      {
        onConnect: () => ({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x87 })
      }
    )

    expect(connack.properties?.serverKeepAlive).toBeUndefined()
  })

  it("leaves a client keepAlive of 0 disabled when unset", async () => {
    vi.useFakeTimers()
    try {
      const { wire, connack } = await connectWith(0, {})

      expect(connack.properties?.serverKeepAlive).toBeUndefined()
      expect(vi.getTimerCount()).toBe(0)
      expect(wire.isConnected).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("MqttWire decode limits", () => {
  const LIMITS: MqttWireOptions = {
    maximumUserProperties: 2,
    maximumPropertyBytes: 64,
    maximumSubscriptionsPerPacket: 2
  }

  function userProperties(count: number): [string, string][] {
    return Array.from({ length: count }, (_, i) => [String(i), ""])
  }

  function publishWith(properties: PublishPacket["properties"]): PublishPacket {
    return {
      type: PacketType.PUBLISH,
      topic: "t",
      packetId: 1,
      qos: 1,
      retain: false,
      dup: false,
      payload: new Uint8Array(0),
      properties
    }
  }

  function subscribe(count: number): SubscribePacket {
    return {
      type: PacketType.SUBSCRIBE,
      packetId: 1,
      subscriptions: Array.from({ length: count }, (_, i) => ({
        topicFilter: `t/${String(i)}`,
        options: { qos: 0 }
      }))
    }
  }

  function unsubscribe(count: number): UnsubscribePacket {
    return {
      type: PacketType.UNSUBSCRIBE,
      packetId: 1,
      topicFilters: Array.from({ length: count }, (_, i) => `t/${String(i)}`)
    }
  }

  async function connected(
    version: "3.1.1" | "5.0" = "5.0",
    options: MqttWireOptions = LIMITS
  ): Promise<{
    wire: MqttWire
    sentPackets: Uint8Array[]
    onPublish: Mock
    onSubscribe: Mock
    onUnsubscribe: Mock
    onError: Mock
    onDisconnect: Mock
    before: number
  }> {
    const onPublish = vi.fn()
    const onSubscribe = vi.fn(
      (packet: SubscribePacket): SubackPacket => ({
        type: PacketType.SUBACK,
        packetId: packet.packetId,
        reasonCodes: packet.subscriptions.map(() => 0x00)
      })
    )
    const onUnsubscribe = vi.fn(
      (packet: UnsubscribePacket): UnsubackPacket => ({
        type: PacketType.UNSUBACK,
        packetId: packet.packetId,
        reasonCodes: packet.topicFilters.map(() => 0x00)
      })
    )
    const onError = vi.fn()
    const onDisconnect = vi.fn()
    const { wire, sentPackets } = createWire(
      { onPublish, onSubscribe, onUnsubscribe, onError, onDisconnect },
      options
    )
    await connectClient(wire, { protocolVersion: version })
    return {
      wire,
      sentPackets,
      onPublish,
      onSubscribe,
      onUnsubscribe,
      onError,
      onDisconnect,
      before: sentPackets.length
    }
  }

  function expectDisconnect(
    sentPackets: Uint8Array[],
    before: number,
    reasonCode: ReasonCode
  ): void {
    expect(sentPackets).toHaveLength(before + 1)
    const sent = decodePacket(sentPackets[before])
    expect(sent.ok && sent.value.packet).toMatchObject({
      type: PacketType.DISCONNECT,
      reasonCode
    })
  }

  it("defaults to unbounded limits", () => {
    expect(DEFAULT_WIRE_OPTIONS.maximumUserProperties).toBe(Number.POSITIVE_INFINITY)
    expect(DEFAULT_WIRE_OPTIONS.maximumPropertyBytes).toBe(Number.POSITIVE_INFINITY)
    expect(DEFAULT_WIRE_OPTIONS.maximumSubscriptionsPerPacket).toBe(Number.POSITIVE_INFINITY)
  })

  it("accepts many user properties and subscriptions by default", async () => {
    const { wire, onPublish, onSubscribe } = await connected("5.0", {})

    await receivePacket(wire, publishWith({ userProperties: userProperties(1000) }))
    await receivePacket(wire, subscribe(1000))

    expect(onPublish).toHaveBeenCalledTimes(1)
    expect(onSubscribe).toHaveBeenCalledTimes(1)
    expect(wire.isConnected).toBe(true)
  })

  it.each([
    ["maximumUserProperties", -1],
    ["maximumUserProperties", 1.5],
    ["maximumPropertyBytes", -1],
    ["maximumPropertyBytes", Number.NaN],
    ["maximumSubscriptionsPerPacket", 0]
  ] as const)("throws a RangeError for %s of %p", (name, value) => {
    expect(() => createWire({}, { [name]: value })).toThrow(RangeError)
  })

  it("accepts a PUBLISH at the limits", async () => {
    const { wire, onPublish, onError } = await connected()

    await receivePacket(wire, publishWith({ userProperties: userProperties(2) }))

    expect(onPublish).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()
    expect(wire.isConnected).toBe(true)
  })

  it.each([false, true])(
    "ends a PUBLISH over maximumUserProperties with DISCONNECT 0x97 (pubackAfterDelivery %p)",
    async (pubackAfterDelivery) => {
      const { wire, sentPackets, onPublish, onError, onDisconnect, before } = await connected(
        "5.0",
        { ...LIMITS, pubackAfterDelivery }
      )

      await receivePacket(wire, publishWith({ userProperties: userProperties(3) }))

      expect(onPublish).not.toHaveBeenCalled()
      expectDisconnect(sentPackets, before, 0x97)
      const error = onError.mock.calls[0][0] as ProtocolError
      expect(error).toBeInstanceOf(ProtocolError)
      expect(error.code).toBe("QUOTA_EXCEEDED")
      expect(error.reasonCode).toBe(0x97)
      expect(onDisconnect).toHaveBeenCalledTimes(1)
      expect(wire.isConnected).toBe(false)
    }
  )

  it("ends a PUBLISH over maximumPropertyBytes with DISCONNECT 0x95", async () => {
    const { wire, sentPackets, onPublish, onError, before } = await connected()

    await receivePacket(wire, publishWith({ contentType: "x".repeat(100) }))

    expect(onPublish).not.toHaveBeenCalled()
    expectDisconnect(sentPackets, before, 0x95)
    const error = onError.mock.calls[0][0] as ProtocolError
    expect(error.code).toBe("PROPERTIES_TOO_LARGE")
    expect(error.reasonCode).toBe(0x95)
  })

  it("accepts a SUBSCRIBE and an UNSUBSCRIBE at maximumSubscriptionsPerPacket", async () => {
    const { wire, onSubscribe, onUnsubscribe } = await connected()

    await receivePacket(wire, subscribe(2))
    await receivePacket(wire, unsubscribe(2))

    expect(onSubscribe).toHaveBeenCalledTimes(1)
    expect(onUnsubscribe).toHaveBeenCalledTimes(1)
    expect(wire.isConnected).toBe(true)
  })

  it("ends a SUBSCRIBE over maximumSubscriptionsPerPacket with DISCONNECT 0x97", async () => {
    const { wire, sentPackets, onSubscribe, onError, before } = await connected()

    await receivePacket(wire, subscribe(3))

    expect(onSubscribe).not.toHaveBeenCalled()
    expectDisconnect(sentPackets, before, 0x97)
    expect((onError.mock.calls[0][0] as ProtocolError).code).toBe("QUOTA_EXCEEDED")
  })

  it("ends an UNSUBSCRIBE over maximumSubscriptionsPerPacket with DISCONNECT 0x97", async () => {
    const { wire, sentPackets, onUnsubscribe, before } = await connected()

    await receivePacket(wire, unsubscribe(3))

    expect(onUnsubscribe).not.toHaveBeenCalled()
    expectDisconnect(sentPackets, before, 0x97)
  })

  it("closes a 3.1.1 session over maximumSubscriptionsPerPacket without a DISCONNECT", async () => {
    const { wire, sentPackets, onSubscribe, onError, onDisconnect, before } =
      await connected("3.1.1")

    await receivePacket(wire, subscribe(3), "3.1.1")

    expect(onSubscribe).not.toHaveBeenCalled()
    expect(sentPackets).toHaveLength(before)
    expect((onError.mock.calls[0][0] as ProtocolError).code).toBe("QUOTA_EXCEEDED")
    expect(onDisconnect).toHaveBeenCalledTimes(1)
    expect(wire.isConnected).toBe(false)
  })

  it("refuses a CONNECT over maximumUserProperties before onConnect", async () => {
    const onError = vi.fn()
    const onDisconnect = vi.fn()
    const { wire, sentPackets, onConnect } = createWire({ onError, onDisconnect }, LIMITS)

    await connectClient(wire, { properties: { userProperties: userProperties(3) } })

    expect(onConnect).not.toHaveBeenCalled()
    expect(sentPackets.map((bytes) => [...bytes])).toEqual([[0x20, 0x03, 0x00, 0x97, 0x00]])
    expect((onError.mock.calls[0][0] as ProtocolError).reasonCode).toBe(0x97)
    expect(onDisconnect).toHaveBeenCalledTimes(1)
    expect(wire.isConnected).toBe(false)
  })
})

describe("PINGREQ rate limit", () => {
  const PINGREQ = encodePacket({ type: PacketType.PINGREQ }, "5.0")

  /** One chunk holding `count` PINGREQs. */
  function pings(count: number): Uint8Array {
    const chunk = new Uint8Array(PINGREQ.length * count)
    for (let i = 0; i < count; i++) {
      chunk.set(PINGREQ, i * PINGREQ.length)
    }
    return chunk
  }

  /** The packet types in each `onSend` call, in order. */
  function sentTypes(sent: Uint8Array[], version: "3.1.1" | "5.0" = "5.0"): number[] {
    const types: number[] = []
    for (const data of sent) {
      let offset = 0
      while (offset < data.length) {
        const result = decodePacket(data, version, offset)
        if (!result.ok) {
          throw new Error(result.error.message)
        }
        types.push(result.value.packet.type)
        offset += result.value.bytesRead
      }
    }
    return types
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  it("answers at most four PINGREQs per keepalive period by default", async () => {
    const { wire, sentPackets } = createWire()
    await connectClient(wire, { keepAlive: 60 })
    sentPackets.length = 0

    await wire.receive(pings(1000))

    expect(sentTypes(sentPackets)).toEqual(Array(4).fill(PacketType.PINGRESP))
    expect(wire.isConnected).toBe(true)
  })

  it("answers the configured number and drops the rest", async () => {
    const { wire, sentPackets } = createWire({}, { maximumPingsPerKeepAlive: 2 })
    await connectClient(wire, { keepAlive: 60 })
    sentPackets.length = 0

    await wire.receive(pings(1000))

    expect(sentTypes(sentPackets)).toEqual([PacketType.PINGRESP, PacketType.PINGRESP])
    expect(wire.isConnected).toBe(true)
  })

  it("ends a 5.0 session with DISCONNECT 0x97 when configured to", async () => {
    const onDisconnect = vi.fn()
    const onError = vi.fn()
    const { wire, sentPackets } = createWire(
      { onDisconnect, onError },
      { maximumPingsPerKeepAlive: 4, pingLimitAction: "disconnect" }
    )
    await connectClient(wire, { keepAlive: 60 })
    sentPackets.length = 0

    await wire.receive(pings(1000))

    expect(sentTypes(sentPackets)).toEqual([
      ...Array<number>(4).fill(PacketType.PINGRESP),
      PacketType.DISCONNECT
    ])
    const disconnect = decodePacket(sentPackets[4], "5.0")
    expect(disconnect.ok && (disconnect.value.packet as DisconnectPacket).reasonCode).toBe(0x97)
    expect((onError.mock.calls[0][0] as ProtocolError).reasonCode).toBe(0x97)
    expect(onDisconnect).toHaveBeenCalledTimes(1)
    expect(wire.isConnected).toBe(false)
  })

  it("closes a 3.1.1 session without a DISCONNECT when configured to", async () => {
    const onDisconnect = vi.fn()
    const { wire, sentPackets } = createWire(
      { onDisconnect },
      { maximumPingsPerKeepAlive: 1, pingLimitAction: "disconnect" }
    )
    await connectClient(wire, { protocolVersion: "3.1.1", keepAlive: 60 })
    sentPackets.length = 0

    await wire.receive(pings(3))

    expect(sentTypes(sentPackets, "3.1.1")).toEqual([PacketType.PINGRESP])
    expect(onDisconnect).toHaveBeenCalledTimes(1)
    expect(wire.isConnected).toBe(false)
  })

  it("answers again once the keepalive period has passed", async () => {
    vi.useFakeTimers()
    const { wire, sentPackets } = createWire({}, { maximumPingsPerKeepAlive: 1 })
    await connectClient(wire, { keepAlive: 10 })
    sentPackets.length = 0

    await wire.receive(pings(2))
    vi.setSystemTime(Date.now() + 9_999)
    await wire.receive(pings(1))
    expect(sentTypes(sentPackets)).toEqual([PacketType.PINGRESP])

    vi.setSystemTime(Date.now() + 1)
    await wire.receive(pings(2))
    expect(sentTypes(sentPackets)).toEqual([PacketType.PINGRESP, PacketType.PINGRESP])
  })

  it("counts over 60 seconds when keepalive is off", async () => {
    vi.useFakeTimers()
    const { wire, sentPackets } = createWire({}, { maximumPingsPerKeepAlive: 1 })
    await connectClient(wire, { keepAlive: 0 })
    sentPackets.length = 0

    await wire.receive(pings(2))
    vi.setSystemTime(Date.now() + 59_999)
    await wire.receive(pings(1))
    expect(sentTypes(sentPackets)).toEqual([PacketType.PINGRESP])

    vi.setSystemTime(Date.now() + 1)
    await wire.receive(pings(1))
    expect(sentTypes(sentPackets)).toEqual([PacketType.PINGRESP, PacketType.PINGRESP])
  })

  it("starts a new count for the next session", async () => {
    const { wire, sentPackets } = createWire({}, { maximumPingsPerKeepAlive: 1 })
    await connectClient(wire, { keepAlive: 60 })
    await wire.receive(pings(2))
    wire.reset()
    await connectClient(wire, { keepAlive: 60 })
    sentPackets.length = 0

    await wire.receive(pings(2))

    expect(sentTypes(sentPackets)).toEqual([PacketType.PINGRESP])
  })

  it("answers every PINGREQ with Infinity", async () => {
    const { wire, sentPackets } = createWire(
      {},
      { maximumPingsPerKeepAlive: Number.POSITIVE_INFINITY }
    )
    await connectClient(wire, { keepAlive: 60 })
    sentPackets.length = 0

    await wire.receive(pings(100))

    expect(sentPackets).toHaveLength(100)
  })

  it.each([0, 1.5, -1, Number.NaN])("rejects maximumPingsPerKeepAlive %s", (value) => {
    expect(() => createWire({}, { maximumPingsPerKeepAlive: value })).toThrow(RangeError)
  })

  it("rejects an unknown pingLimitAction", () => {
    expect(() => createWire({}, { pingLimitAction: "ignore" as unknown as "drop" })).toThrow(
      RangeError
    )
  })
})

describe("batchReplies", () => {
  const unlimited = { maximumPingsPerKeepAlive: Number.POSITIVE_INFINITY }

  function chunk(
    packets: Parameters<typeof encodePacket>[0][],
    version: "3.1.1" | "5.0" = "5.0"
  ): Uint8Array {
    const encoded = packets.map((packet) => encodePacket(packet, version))
    const out = new Uint8Array(encoded.reduce((sum, part) => sum + part.length, 0))
    let offset = 0
    for (const part of encoded) {
      out.set(part, offset)
      offset += part.length
    }
    return out
  }

  function decodeAll(data: Uint8Array): Parameters<typeof encodePacket>[0][] {
    const packets: Parameters<typeof encodePacket>[0][] = []
    let offset = 0
    while (offset < data.length) {
      const result = decodePacket(data, "5.0", offset)
      if (!result.ok) {
        throw new Error(result.error.message)
      }
      packets.push(result.value.packet)
      offset += result.value.bytesRead
    }
    return packets
  }

  const publish = (packetId: number): PublishPacket => ({
    type: PacketType.PUBLISH,
    topic: "t",
    payload: new Uint8Array([1]),
    qos: 1,
    retain: false,
    dup: false,
    packetId
  })

  it("sends the replies to one chunk in a single onSend call, in order", async () => {
    const { wire, onSend, sentPackets } = createWire({}, { ...unlimited, batchReplies: true })
    await connectClient(wire)
    onSend.mockClear()
    sentPackets.length = 0

    await wire.receive(
      chunk([{ type: PacketType.PINGREQ }, publish(1), { type: PacketType.PINGREQ }, publish(2)])
    )

    expect(onSend).toHaveBeenCalledTimes(1)
    const replies = decodeAll(sentPackets[0])
    expect(replies.map((packet) => packet.type)).toEqual([
      PacketType.PINGRESP,
      PacketType.PUBACK,
      PacketType.PINGRESP,
      PacketType.PUBACK
    ])
    expect(replies.map((packet) => ("packetId" in packet ? packet.packetId : undefined))).toEqual([
      undefined,
      1,
      undefined,
      2
    ])
  })

  it("settles a publish made while a hook is pending with its own onSend call", async () => {
    let release: () => void = () => undefined
    const hookDone = new Promise<void>((resolve) => {
      release = resolve
    })
    const { wire, onSend, sentPackets } = createWire(
      { onPublish: async () => hookDone },
      { ...unlimited, batchReplies: true, pubackAfterDelivery: true }
    )
    await connectClient(wire)
    onSend.mockClear()
    sentPackets.length = 0

    const receiving = wire.receive(chunk([{ type: PacketType.PINGREQ }, publish(1)]))
    await Promise.resolve()
    const sent = wire.publish("cmd", new Uint8Array([7]), { qos: 1 })
    await sent
    // The publish went out on its own, before the chunk's replies.
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(decodeAll(sentPackets[0]).map((packet) => packet.type)).toEqual([PacketType.PUBLISH])

    onSend.mockRejectedValueOnce(new Error("socket closed"))
    await expect(wire.publish("cmd", new Uint8Array([8]))).rejects.toThrow("socket closed")

    release()
    await receiving
  })

  it("sends one onSend call per reply when off", async () => {
    const { wire, onSend } = createWire({}, unlimited)
    await connectClient(wire)
    onSend.mockClear()

    await wire.receive(chunk([{ type: PacketType.PINGREQ }, { type: PacketType.PINGREQ }]))

    expect(onSend).toHaveBeenCalledTimes(2)
  })

  it("sends nothing for a chunk that needs no reply", async () => {
    const { wire, onSend } = createWire({}, { batchReplies: true })
    await connectClient(wire)
    onSend.mockClear()

    await wire.receive(chunk([{ ...publish(0), qos: 0, packetId: undefined }]))

    expect(onSend).not.toHaveBeenCalled()
  })

  it("sends the CONNACK before the replies batched after it", async () => {
    const { wire, onSend, sentPackets } = createWire({}, { ...unlimited, batchReplies: true })

    await wire.receive(
      chunk([
        {
          type: PacketType.CONNECT,
          protocolVersion: "5.0",
          clientId: "c",
          cleanStart: true,
          keepAlive: 60
        },
        { type: PacketType.PINGREQ },
        { type: PacketType.PINGREQ }
      ])
    )

    expect(onSend).toHaveBeenCalledTimes(2)
    expect(decodeAll(sentPackets[0]).map((packet) => packet.type)).toEqual([PacketType.CONNACK])
    expect(decodeAll(sentPackets[1]).map((packet) => packet.type)).toEqual([
      PacketType.PINGRESP,
      PacketType.PINGRESP
    ])
  })

  it("sends the batched replies before onDisconnect when the client disconnects", async () => {
    const order: string[] = []
    const onDisconnect = vi.fn(() => {
      order.push("disconnect")
    })
    let connected = false
    const onSend = async (): Promise<void> => {
      if (connected) {
        order.push("send")
      }
      return Promise.resolve()
    }
    const { wire } = createWire({ onDisconnect, onSend }, { ...unlimited, batchReplies: true })
    await connectClient(wire)
    connected = true

    await wire.receive(
      chunk([{ type: PacketType.PINGREQ }, { type: PacketType.DISCONNECT, reasonCode: 0x00 }])
    )

    expect(order).toEqual(["send", "disconnect"])
  })

  it("sends the batched replies with the DISCONNECT that a protocol error ends the session with", async () => {
    const { wire, onSend, sentPackets } = createWire({}, { ...unlimited, batchReplies: true })
    await connectClient(wire)
    onSend.mockClear()
    sentPackets.length = 0

    await wire.receive(
      chunk([
        { type: PacketType.PINGREQ },
        { type: PacketType.PINGRESP } // server-to-client only: a protocol error
      ])
    )

    expect(onSend).toHaveBeenCalledTimes(1)
    expect(decodeAll(sentPackets[0]).map((packet) => packet.type)).toEqual([
      PacketType.PINGRESP,
      PacketType.DISCONNECT
    ])
  })

  it("sends the batched replies before closing a 3.1.1 session on a protocol error", async () => {
    const { wire, onSend, sentPackets } = createWire({}, { ...unlimited, batchReplies: true })
    await connectClient(wire, { protocolVersion: "3.1.1" })
    onSend.mockClear()
    sentPackets.length = 0

    await wire.receive(
      chunk([{ type: PacketType.PINGREQ }, { type: PacketType.PINGRESP }], "3.1.1")
    )

    expect(onSend).toHaveBeenCalledTimes(1)
    expect(wire.isConnected).toBe(false)
  })

  it("ends the session when sending the batch fails", async () => {
    const onError = vi.fn()
    const onDisconnect = vi.fn()
    const { wire, onSend } = createWire(
      { onError, onDisconnect },
      { ...unlimited, batchReplies: true }
    )
    await connectClient(wire)
    const failure = new Error("socket closed")
    onSend.mockClear()
    onSend.mockRejectedValue(failure)

    await wire.receive(chunk([{ type: PacketType.PINGREQ }, { type: PacketType.PINGREQ }]))

    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(failure)
    expect(onDisconnect).toHaveBeenCalledTimes(1)
    expect(wire.isConnected).toBe(false)
  })

  it("drops the batch of a session that reset() ended", async () => {
    let release: () => void = () => undefined
    const onPublish = vi.fn(
      async () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    )
    const { wire, onSend } = createWire(
      { onPublish },
      { ...unlimited, batchReplies: true, pubackAfterDelivery: true }
    )
    await connectClient(wire)
    onSend.mockClear()

    const receiving = wire.receive(chunk([{ type: PacketType.PINGREQ }, publish(1)]))
    await vi.waitFor(() => {
      expect(onPublish).toHaveBeenCalled()
    })
    wire.reset()
    release()
    await receiving

    expect(onSend).not.toHaveBeenCalled()
  })
})

describe("MqttWire client limits from CONNECT", () => {
  const payload = new Uint8Array([1, 2, 3])

  function sentTypes(sentPackets: Uint8Array[]): number[] {
    return sentPackets.map((data) => decodeSent(data).type)
  }

  it("refuses a QoS 1 publish past the client's receive maximum until a PUBACK frees a slot", async () => {
    const { wire, onSend } = createWire()
    await connectClient(wire, { properties: { receiveMaximum: 2 } })
    expect(wire.receiveMaximum).toBe(2)

    expect(await wire.publish("t", payload, { qos: 1 })).toBe(1)
    expect(await wire.publish("t", payload, { qos: 1 })).toBe(2)
    const sends = onSend.mock.calls.length

    const refused = wire.publish("t", payload, { qos: 1 })
    await expect(refused).rejects.toBeInstanceOf(ReceiveMaximumExceededError)
    await expect(refused).rejects.toMatchObject({ limit: 2 })
    expect(onSend.mock.calls.length).toBe(sends)

    await receivePacket(wire, { type: PacketType.PUBACK, packetId: 1 })
    // Ids are allocated in sequence: 3 shows the refused publish took none.
    expect(await wire.publish("t", payload, { qos: 1 })).toBe(3)
  })

  it("refuses a QoS 2 publish past the client's receive maximum until PUBCOMP frees a slot", async () => {
    const { wire, onSend } = createWire()
    await connectClient(wire, { properties: { receiveMaximum: 2 } })

    expect(await wire.publish("t", payload, { qos: 2 })).toBe(1)
    expect(await wire.publish("t", payload, { qos: 2 })).toBe(2)
    const sends = onSend.mock.calls.length

    await expect(wire.publish("t", payload, { qos: 2 })).rejects.toBeInstanceOf(
      ReceiveMaximumExceededError
    )
    expect(onSend.mock.calls.length).toBe(sends)

    // PUBREC alone keeps the slot held.
    await receivePacket(wire, { type: PacketType.PUBREC, packetId: 1 })
    await expect(wire.publish("t", payload, { qos: 2 })).rejects.toBeInstanceOf(
      ReceiveMaximumExceededError
    )

    await receivePacket(wire, { type: PacketType.PUBCOMP, packetId: 1 })
    // Ids are allocated in sequence: 3 shows the refused publishes took none.
    expect(await wire.publish("t", payload, { qos: 2 })).toBe(3)
  })

  it("does not count QoS 0 publishes against the client's receive maximum", async () => {
    const { wire } = createWire()
    await connectClient(wire, { properties: { receiveMaximum: 1 } })

    await wire.publish("t", payload, { qos: 1 })
    await expect(wire.publish("t", payload)).resolves.toBeUndefined()
  })

  it("throws PacketTooLargeError for a publish over the client's maximum packet size", async () => {
    const { wire, onSend, sentPackets } = createWire()
    await connectClient(wire, { properties: { maximumPacketSize: 64, topicAliasMaximum: 5 } })
    const sends = onSend.mock.calls.length

    const refused = wire.publish("big", new Uint8Array(1000), { qos: 1 })
    await expect(refused).rejects.toBeInstanceOf(PacketTooLargeError)
    await expect(refused).rejects.toMatchObject({ limit: 64 })
    expect(onSend.mock.calls.length).toBe(sends)

    // No packet id and no topic alias was used by the refused publish.
    expect(await wire.publish("big", payload, { qos: 1 })).toBe(1)
    const sent = decodePacket(sentPackets[sentPackets.length - 1], "5.0")
    expect(sent.ok && sent.value.packet).toMatchObject({
      type: PacketType.PUBLISH,
      topic: "big",
      properties: { topicAlias: 1 }
    })
  })

  it("refuses an oversize QoS 0 publish and sends one that fits", async () => {
    const { wire, onSend } = createWire()
    await connectClient(wire, { properties: { maximumPacketSize: 64 } })
    const sends = onSend.mock.calls.length

    await expect(wire.publish("t", new Uint8Array(64))).rejects.toThrow(PacketTooLargeError)
    expect(onSend.mock.calls.length).toBe(sends)

    await wire.publish("t", new Uint8Array(32))
    expect(onSend.mock.calls.length).toBe(sends + 1)
  })

  it("drops reason string and user properties from an ack over the client's maximum packet size", async () => {
    const onSubscribe = vi.fn(
      (packet: SubscribePacket): SubackPacket => ({
        type: PacketType.SUBACK,
        packetId: packet.packetId,
        reasonCodes: [0x00],
        properties: {
          reasonString: "x".repeat(100),
          userProperties: [["k", "v".repeat(100)]]
        }
      })
    )
    const { wire, sentPackets } = createWire({ onSubscribe })
    await connectClient(wire, { properties: { maximumPacketSize: 64 } })

    await receivePacket(wire, {
      type: PacketType.SUBSCRIBE,
      packetId: 7,
      subscriptions: [{ topicFilter: "a/#", options: { qos: 0 } }]
    })

    const sent = decodePacket(sentPackets[sentPackets.length - 1], "5.0")
    expect(sent.ok && sent.value.packet).toMatchObject({
      type: PacketType.SUBACK,
      packetId: 7,
      reasonCodes: [0x00]
    })
    const props = sent.ok ? (sent.value.packet as SubackPacket).properties : undefined
    expect(props?.reasonString).toBeUndefined()
    expect(props?.userProperties).toBeUndefined()
    expect(wire.isConnected).toBe(true)
  })

  it.each([
    ["no properties", undefined],
    ["properties without diagnostics", {}],
    ["a reason string", { reasonString: "refused" }]
  ])(
    "ends the session when an ack with %s still exceeds the client's maximum packet size",
    async (_name, properties) => {
      const onError = vi.fn()
      const onSubscribe = vi.fn(
        (packet: SubscribePacket): SubackPacket => ({
          type: PacketType.SUBACK,
          packetId: packet.packetId,
          reasonCodes: Array.from({ length: 80 }, () => 0x00),
          properties
        })
      )
      const { wire, sentPackets } = createWire({ onSubscribe, onError })
      await connectClient(wire, { properties: { maximumPacketSize: 64 } })

      await receivePacket(wire, {
        type: PacketType.SUBSCRIBE,
        packetId: 7,
        subscriptions: Array.from({ length: 80 }, (_, i) => ({
          topicFilter: `t/${String(i)}`,
          options: { qos: 0 }
        }))
      })

      expect(onError).toHaveBeenCalledWith(expect.any(PacketTooLargeError))
      expect(sentTypes(sentPackets)).not.toContain(PacketType.SUBACK)
      expect(wire.isConnected).toBe(false)
    }
  )

  it("sends a packet without diagnostics untouched when it fits", async () => {
    const { wire, sentPackets } = createWire()
    await connectClient(wire, { properties: { maximumPacketSize: 64 } })

    await receivePacket(wire, { type: PacketType.PINGREQ })
    expect(sentTypes(sentPackets)).toContain(PacketType.PINGRESP)
  })

  it("falls back to the default limits after reset() and a CONNECT without them", async () => {
    const { wire } = createWire()
    await connectClient(wire, { properties: { receiveMaximum: 1, maximumPacketSize: 64 } })
    await wire.publish("t", payload, { qos: 1 })

    wire.reset()
    await connectClient(wire)

    expect(wire.receiveMaximum).toBe(65535)
    expect(wire.maximumPacketSize).toBe(268435460)
    expect(await wire.publish("t", payload, { qos: 1 })).toBe(1)
    expect(await wire.publish("t", payload, { qos: 1 })).toBe(2)
    await expect(wire.publish("t", new Uint8Array(1000), { qos: 1 })).resolves.toBe(3)
  })

  it("applies the default limits on MQTT 3.1.1, which has no CONNECT properties", async () => {
    const { wire } = createWire()
    await connectClient(wire, { protocolVersion: "3.1.1" })

    expect(wire.receiveMaximum).toBe(65535)
    expect(wire.maximumPacketSize).toBe(268435460)
    await expect(wire.publish("t", new Uint8Array(1000), { qos: 1 })).resolves.toBe(1)
  })
})

describe("MqttWire overlapping receive() calls", () => {
  /** Resolve after `ms` milliseconds. */
  async function delay(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms))
  }

  const accepted: ConnackPacket = {
    type: PacketType.CONNACK,
    sessionPresent: false,
    reasonCode: 0x00
  }

  const connect: ConnectPacket = {
    type: PacketType.CONNECT,
    protocolVersion: "5.0",
    clientId: "test-client",
    cleanStart: true,
    keepAlive: 60
  }

  function publish(packetId: number, payload: number): PublishPacket {
    return {
      type: PacketType.PUBLISH,
      topic: "t",
      packetId,
      qos: 1,
      retain: false,
      dup: false,
      payload: new Uint8Array([payload])
    }
  }

  it("answers a SUBSCRIBE and PUBLISH pipelined behind a slow onConnect", async () => {
    const onConnect = vi.fn(async () => {
      await delay(20)
      return accepted
    })
    const onPublish = vi.fn()
    const { wire, sentPackets } = createWire({ onConnect, onPublish })

    const calls = [
      wire.receive(encodePacket(connect, "5.0")),
      wire.receive(
        encodePacket(
          {
            type: PacketType.SUBSCRIBE,
            packetId: 1,
            subscriptions: [{ topicFilter: "command/#", options: { qos: 1 } }]
          },
          "5.0"
        )
      ),
      wire.receive(encodePacket(publish(2, 7), "5.0"))
    ]
    await Promise.all(calls)

    expect(onConnect).toHaveBeenCalledTimes(1)
    expect(onPublish).toHaveBeenCalledTimes(1)
    expect(sentPackets.map((data) => decodeSent(data).type)).toEqual([
      PacketType.CONNACK,
      PacketType.SUBACK,
      PacketType.PUBACK
    ])
  })

  it("treats a second CONNECT sent during a slow onConnect as a protocol error", async () => {
    const onConnect = vi.fn(async () => {
      await delay(20)
      return accepted
    })
    const onError = vi.fn()
    const { wire, sentPackets } = createWire({ onConnect, onError })

    await Promise.all([
      wire.receive(encodePacket(connect, "5.0")),
      wire.receive(encodePacket(connect, "5.0"))
    ])

    expect(onConnect).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "protocol error: unexpected CONNECT", reasonCode: 0x82 })
    )
    expect(sentPackets.map(decodeAck)).toEqual([
      { type: PacketType.CONNACK, reasonCode: 0x00 },
      { type: PacketType.DISCONNECT, reasonCode: 0x82 }
    ])
    expect(wire.connectionState).toBe("disconnected")
  })

  it("delivers and acknowledges QoS 1 publishes in arrival order when the first hook is slower", async () => {
    const delivered: number[] = []
    const onPublish = vi.fn<OnPublishHook>(async (packet) => {
      const id = packet.payload[0]
      await delay(id === 1 ? 30 : 0)
      delivered.push(id)
    })
    const { wire, sentPackets } = createWire({ onPublish }, { pubackAfterDelivery: true })
    await connectClient(wire)
    const before = sentPackets.length

    await Promise.all([
      wire.receive(encodePacket(publish(1, 1), "5.0")),
      wire.receive(encodePacket(publish(2, 2), "5.0"))
    ])

    expect(delivered).toEqual([1, 2])
    const acks = sentPackets.slice(before).map((data) => decodePacket(data, "5.0"))
    expect(acks.map((ack) => ack.ok && ack.value.packet)).toEqual([
      expect.objectContaining({ type: PacketType.PUBACK, packetId: 1 }),
      expect.objectContaining({ type: PacketType.PUBACK, packetId: 2 })
    ])
  })

  it("returns a promise that settles only after earlier calls finish", async () => {
    let finishConnect: () => void = () => undefined
    const onConnect = vi.fn(
      async () =>
        new Promise<ConnackPacket>((resolve) => {
          finishConnect = () => {
            resolve(accepted)
          }
        })
    )
    const { wire } = createWire({ onConnect })

    const first = wire.receive(encodePacket(connect, "5.0"))
    let pingDone = false
    const second = wire.receive(encodePacket({ type: PacketType.PINGREQ }, "5.0")).then(() => {
      pingDone = true
    })
    await delay(5)
    expect(pingDone).toBe(false)

    finishConnect()
    await Promise.all([first, second])
    expect(pingDone).toBe(true)
  })

  it("keeps handling later calls after one rejects", async () => {
    const { wire, sentPackets } = createWire()

    const rejected = wire.receive(undefined as unknown as Uint8Array)
    const later = wire.receive(encodePacket(connect, "5.0"))

    await expect(rejected).rejects.toThrow()
    await later
    expect(sentPackets.map((data) => decodeSent(data).type)).toEqual([PacketType.CONNACK])
    expect(wire.isConnected).toBe(true)
  })

  it("settles a call made after the session ended while an earlier call is stuck in a hook", async () => {
    const onConnect = vi.fn(
      async (): Promise<ConnackPacket> =>
        new Promise<ConnackPacket>(() => {
          // Never settles and ignores its signal.
        })
    )
    const { wire, sentPackets } = createWire({ onConnect })

    const stuck = wire.receive(encodePacket(connect, "5.0"))
    await delay(0)
    await wire.disconnect()
    await wire.receive(encodePacket({ type: PacketType.PINGREQ }, "5.0"))

    expect(sentPackets).toEqual([])
    expect(wire.connectionState).toBe("disconnected")
    void stuck
  })

  it("drops chunks queued for a session that reset() ended", async () => {
    const onConnect = vi.fn(
      async (): Promise<ConnackPacket> =>
        new Promise<ConnackPacket>(() => {
          // Never settles: the session is reset while it runs.
        })
    )
    const { wire, sentPackets } = createWire({ onConnect })

    void wire.receive(encodePacket(connect, "5.0"))
    const stale = wire.receive(encodePacket({ type: PacketType.PINGREQ }, "5.0"))
    await delay(0)

    wire.reset()
    onConnect.mockImplementation(async () => Promise.resolve(accepted))
    await wire.receive(encodePacket(connect, "5.0"))

    // The stale call is released by the reset and handles nothing.
    await stale
    expect(wire.isConnected).toBe(true)
    expect(sentPackets.map((data) => decodeSent(data).type)).toEqual([PacketType.CONNACK])
  })
})

describe("MqttWire refused publishes on MQTT 3.1.1", () => {
  const qos1: PublishPacket = {
    type: PacketType.PUBLISH,
    topic: "bad",
    packetId: 4,
    qos: 1,
    retain: false,
    dup: false,
    payload: new Uint8Array([1])
  }

  function refusingWire(onPublish: OnPublishHook): {
    wire: MqttWire
    sentPackets: Uint8Array[]
    onError: Mock
    onDisconnect: Mock
  } {
    const onError = vi.fn()
    const onDisconnect = vi.fn()
    const { wire, sentPackets } = createWire(
      { onPublish, onError, onDisconnect },
      { pubackAfterDelivery: true }
    )
    return { wire, sentPackets, onError, onDisconnect }
  }

  it.each([0, 60])(
    "closes with no PUBACK and no DISCONNECT for a failure outcome at keepalive %p",
    async (keepAlive) => {
      const { wire, sentPackets, onError, onDisconnect } = refusingWire(() => ({
        reasonCode: 0x83
      }))
      await connectClient(wire, { protocolVersion: "3.1.1", keepAlive })
      const before = sentPackets.length

      await receivePacket(wire, qos1, "3.1.1")

      expect(sentPackets.length).toBe(before)
      expect(wire.connectionState).toBe("disconnected")
      expect(onError).toHaveBeenCalledTimes(1)
      const error = onError.mock.calls[0]?.[0] as ProtocolError
      expect(error).toBeInstanceOf(ProtocolError)
      expect(error.reasonCode).toBe(0x83)
      expect(error.message).toBe("publish 4 refused with 0x83")
      expect(onDisconnect).toHaveBeenCalledWith(undefined, error)
    }
  )

  it("closes the same way when the hook throws", async () => {
    const failure = new Error("forward failed")
    const { wire, sentPackets, onError, onDisconnect } = refusingWire(() => {
      throw failure
    })
    await connectClient(wire, { protocolVersion: "3.1.1", keepAlive: 0 })
    const before = sentPackets.length

    await receivePacket(wire, qos1, "3.1.1")

    expect(sentPackets.length).toBe(before)
    expect(wire.connectionState).toBe("disconnected")
    expect(onError).toHaveBeenCalledWith(failure)
    expect(onDisconnect).toHaveBeenCalledWith(undefined, failure)
  })

  it("sends nothing when the session ended while the refusing hook ran", async () => {
    let refuse: () => void = () => undefined
    const { wire, sentPackets, onError } = refusingWire(
      async () =>
        new Promise((resolve) => {
          refuse = () => {
            resolve({ reasonCode: 0x83 })
          }
        })
    )
    await connectClient(wire, { protocolVersion: "3.1.1" })
    const before = sentPackets.length

    const publishing = receivePacket(wire, qos1, "3.1.1")
    await Promise.resolve()
    await wire.disconnect()
    refuse()
    await publishing

    expect(sentPackets.length).toBe(before)
    expect(onError).not.toHaveBeenCalled()
  })

  it("keeps MQTT 5.0 unchanged: a PUBACK with the reason code, session kept", async () => {
    const { wire, sentPackets, onError } = refusingWire(() => ({ reasonCode: 0x83 }))
    await connectClient(wire, { keepAlive: 0 })
    const before = sentPackets.length

    await receivePacket(wire, qos1)

    expect(sentPackets.slice(before).map(decodeAck)).toEqual([
      { type: PacketType.PUBACK, reasonCode: 0x83 }
    ])
    expect(wire.isConnected).toBe(true)
    expect(onError).not.toHaveBeenCalled()
  })
})

describe("MqttWire refuses packets a server must not send", () => {
  it("keeps the session when disconnect() is given a session expiry interval [MQTT-3.14.2-2]", async () => {
    const { wire, onSend } = createWire()
    await receivePacket(wire, {
      type: PacketType.CONNECT,
      protocolVersion: "5.0",
      clientId: "c",
      cleanStart: true,
      keepAlive: 0
    })
    onSend.mockClear()

    await expect(wire.disconnect(0x00, { sessionExpiryInterval: 1 })).rejects.toMatchObject({
      name: "MqttWireError",
      code: "INVALID_PACKET"
    })
    expect(wire.isConnected).toBe(true)
    expect(onSend).not.toHaveBeenCalled()

    await wire.disconnect()
    expect(wire.connectionState).toBe("disconnected")
  })

  it.each([
    ["0x04, which only a client sends", 0x04, "INVALID_PACKET"],
    ["0x86, which DISCONNECT can't carry", 0x86, "INVALID_PACKET"]
  ])("keeps the session when disconnect() is given %s", async (_name, reasonCode, code) => {
    const { wire, onSend } = createWire()
    await receivePacket(wire, {
      type: PacketType.CONNECT,
      protocolVersion: "5.0",
      clientId: "c",
      cleanStart: true,
      keepAlive: 0
    })
    onSend.mockClear()

    await expect(
      wire.disconnect(reasonCode as unknown as ServerDisconnectReasonCode)
    ).rejects.toMatchObject({ name: "MqttWireError", code })
    expect(wire.isConnected).toBe(true)
    expect(onSend).not.toHaveBeenCalled()
  })
})

describe("MqttWire keepalive measures packets from the client [MQTT-3.1.2-22]", () => {
  const PINGREQ = new Uint8Array([0xc0, 0x00])
  const PUBLISH = encodePacket({
    type: PacketType.PUBLISH,
    topic: "t",
    qos: 0,
    retain: false,
    dup: false,
    payload: new Uint8Array(8)
  })

  /** A connected wire with a keepalive of one second, and the errors it reports. */
  async function connected(
    hooks: Partial<LifecycleHooks> = {}
  ): Promise<{ wire: MqttWire; errors: Error[]; sent: Uint8Array[] }> {
    const errors: Error[] = []
    const { wire, sentPackets } = createWire({ onError: (error) => errors.push(error), ...hooks })
    await connectClient(wire, { keepAlive: 1 })
    return { wire, errors, sent: sentPackets }
  }

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("times out a client that only receives the server's publishes", async () => {
    const { wire, errors, sent } = await connected()

    for (let elapsed = 0; elapsed < 1_400; elapsed += 200) {
      await wire.publish("t", new Uint8Array([1]))
      await vi.advanceTimersByTimeAsync(200)
    }
    expect(wire.isConnected).toBe(true)
    await vi.advanceTimersByTimeAsync(100)

    expect(wire.connectionState).toBe("disconnected")
    expect(errors).toEqual([expect.objectContaining({ reasonCode: 0x8d })])
    expect([...sent[sent.length - 1]].slice(0, 3)).toEqual([0xe0, 0x01, 0x8d])
  })

  it("times out a client that sends bytes but never a whole packet", async () => {
    const { wire, errors } = await connected()

    for (const byte of PUBLISH.subarray(0, 3)) {
      await wire.receive(new Uint8Array([byte]))
      await vi.advanceTimersByTimeAsync(500)
    }

    expect(wire.connectionState).toBe("disconnected")
    expect(errors).toEqual([expect.objectContaining({ reasonCode: 0x8d })])
  })

  it.each([
    ["PINGREQ", PINGREQ],
    ["PUBLISH", PUBLISH]
  ])("keeps a client that sends a whole %s within each window", async (_name, bytes) => {
    const { wire, errors } = await connected()

    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(1_000)
      await wire.receive(bytes.subarray(0, 1))
      await wire.receive(bytes.subarray(1))
    }

    expect(wire.isConnected).toBe(true)
    expect(errors).toEqual([])
  })

  it("counts a packet that waits behind a slow hook from when it arrived", async () => {
    const { wire } = await connected({
      onPublish: async () => new Promise((resolve) => setTimeout(resolve, 3_000))
    })

    void wire.receive(PUBLISH)
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(1_000)
      void wire.receive(PINGREQ)
    }
    await vi.advanceTimersByTimeAsync(0)

    expect(wire.isConnected).toBe(true)
  })

  it("closes once when the DISCONNECT is slow to send", async () => {
    let sends = 0
    const onSend = vi.fn(async (data: Uint8Array) => {
      if (data[0] >> 4 === PacketType.DISCONNECT) {
        sends++
        await new Promise((resolve) => setTimeout(resolve, 4_000))
      }
    })
    const { wire, errors } = await connected({ onSend })

    await vi.advanceTimersByTimeAsync(10_000)

    expect(wire.connectionState).toBe("disconnected")
    expect(sends).toBe(1)
    expect(errors).toHaveLength(1)
  })
})

describe("MqttWire CONNECTs that don't decode", () => {
  const MQTT = [0x00, 0x04, 0x4d, 0x51, 0x54, 0x54]
  const MQISDP = [0x00, 0x06, 0x4d, 0x51, 0x49, 0x73, 0x64, 0x70]
  /** Clean start, keepalive 60, then the client ID "c" as 3.1.1 places it. */
  const REST = [0x02, 0x00, 0x3c, 0x00, 0x01, 0x63]

  function connectBytes(...body: number[]): Uint8Array {
    return new Uint8Array([0x10, body.length, ...body])
  }

  /** Receive `bytes` on a new wire and report what it sent and which errors it raised. */
  async function refused(
    bytes: Uint8Array,
    options: MqttWireOptions = {}
  ): Promise<{ sent: number[][]; error: ProtocolError | undefined; order: string[] }> {
    const order: string[] = []
    const errors: Error[] = []
    const { wire, sentPackets, onConnect } = createWire(
      {
        onError: (error) => {
          order.push(`error after ${String(sentPackets.length)} sent`)
          errors.push(error)
        },
        onDisconnect: () => {
          order.push("disconnect")
        }
      },
      options
    )
    await wire.receive(bytes)
    expect(onConnect).not.toHaveBeenCalled()
    expect(wire.connectionState).toBe("disconnected")
    expect(errors).toHaveLength(1)
    return {
      sent: sentPackets.map((packet) => [...packet]),
      error: errors[0] as ProtocolError,
      order
    }
  }

  it.each([
    ["MQTT at level 3", [...MQTT, 0x03]],
    ["MQTT at level 6", [...MQTT, 0x06]],
    ["MQIsdp at level 3", [...MQISDP, 0x03]]
  ])("answers %s with return code 0x01, then closes [3.1.1 MQTT-3.1.2-2]", async (_name, start) => {
    for (const batchReplies of [false, true]) {
      const { sent, error, order } = await refused(connectBytes(...start, ...REST), {
        batchReplies
      })
      expect(sent).toEqual([[0x20, 0x02, 0x00, 0x01]])
      expect(error).toMatchObject({ reasonCode: 0x84, code: "UNSUPPORTED_PROTOCOL_VERSION" })
      expect(order).toEqual(["error after 1 sent", "disconnect"])
    }
  })

  it("answers a malformed 5.0 CONNECT with a 5.0 CONNACK 0x81", async () => {
    // Connect flags with the reserved bit set
    const { sent, error } = await refused(connectBytes(...MQTT, 0x05, 0x03, 0x00, 0x3c, 0x00))
    expect(sent).toEqual([[0x20, 0x03, 0x00, 0x81, 0x00]])
    expect(error).toMatchObject({ reasonCode: 0x81, code: "MALFORMED_PACKET" })
  })

  it.each([
    ["Receive Maximum 0", [0x03, 0x21, 0x00, 0x00]],
    ["Maximum Packet Size 0", [0x05, 0x27, 0x00, 0x00, 0x00, 0x00]]
  ])("answers a 5.0 CONNECT with %s with a 5.0 CONNACK 0x82", async (_name, properties) => {
    const { sent, error } = await refused(
      connectBytes(...MQTT, 0x05, 0x02, 0x00, 0x3c, ...properties, 0x00, 0x01, 0x63)
    )
    expect(sent).toEqual([[0x20, 0x03, 0x00, 0x82, 0x00]])
    expect(error).toMatchObject({ reasonCode: 0x82, code: "PROTOCOL_ERROR" })
  })

  it("closes a malformed 3.1.1 CONNECT with no CONNACK [3.1.1 MQTT-3.1.4-1]", async () => {
    const { sent } = await refused(connectBytes(...MQTT, 0x04, 0x03, ...REST.slice(1)))
    expect(sent).toEqual([])
  })

  it.each([
    [4, []],
    [5, [[0x20, 0x03, 0x00, 0x82, 0x00]]]
  ])("refuses MQIsdp at level %i", async (level, answer) => {
    const { sent, error } = await refused(connectBytes(...MQISDP, level, ...REST))
    expect(sent).toEqual(answer)
    expect(error).toMatchObject({ reasonCode: 0x82, code: "PROTOCOL_ERROR" })
  })

  it("answers a second CONNECT at an unsupported level with DISCONNECT 0x82", async () => {
    const { wire, sentPackets } = createWire()
    await connectClient(wire)
    await wire.receive(connectBytes(...MQTT, 0x06, ...REST))

    expect([...sentPackets[sentPackets.length - 1]]).toEqual([0xe0, 0x01, 0x82])
  })

  it("gives up on a CONNACK the transport never takes after closeTimeoutMs", async () => {
    const onDisconnect = vi.fn()
    const { wire } = createWire(
      { onSend: async () => new Promise(() => undefined), onDisconnect },
      { closeTimeoutMs: 10 }
    )
    await wire.receive(connectBytes(...MQTT, 0x03, ...REST))
    expect(onDisconnect).toHaveBeenCalledTimes(1)
  })
})

describe("MqttWire reason codes for decode errors", () => {
  it.each([
    // PUBLISH to "t" with Payload Format Indicator twice
    ["a repeated property", [0x30, 0x08, 0x00, 0x01, 0x74, 0x04, 0x01, 0x00, 0x01, 0x00]],
    // PUBLISH to "t" with Subscription Identifier 1 [MQTT-3.3.4-6]
    ["a Subscription Identifier", [0x30, 0x06, 0x00, 0x01, 0x74, 0x02, 0x0b, 0x01]]
  ])("ends the session with 0x82 for %s in a client's PUBLISH", async (_name, bytes) => {
    const onError = vi.fn()
    const { wire, sentPackets } = createWire({ onError })
    await connectClient(wire)
    await wire.receive(new Uint8Array(bytes))

    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ reasonCode: 0x82, code: "PROTOCOL_ERROR" })
    )
    expect([...sentPackets[sentPackets.length - 1]]).toEqual([0xe0, 0x01, 0x82])
  })
})

describe.each(["3.1.1", "5.0"] as const)("MqttWire refuses forbidden fields on %s", (version) => {
  const noProperties = version === "5.0" ? [0x00] : []

  it.each([
    ["SUBSCRIBE with options 0x03", 0x82, [0, 1, ...noProperties, 0, 1, 0x74, 0x03], 0x81],
    ["QoS 1 PUBLISH with packet identifier 0", 0x32, [0, 1, 0x74, 0, 0, ...noProperties], 0x82]
  ])("closes for a %s and acknowledges nothing", async (_name, header, body, reasonCode) => {
    const onSubscribe = vi.fn()
    const onPublish = vi.fn()
    const { wire, sentPackets } = createWire({ onSubscribe, onPublish })
    await connectClient(wire, { protocolVersion: version })
    sentPackets.length = 0

    await wire.receive(new Uint8Array([header, body.length, ...body]))

    expect(wire.connectionState).toBe("disconnected")
    expect(onSubscribe).not.toHaveBeenCalled()
    expect(onPublish).not.toHaveBeenCalled()
    expect(sentPackets.map((bytes) => [...bytes])).toEqual(
      version === "5.0" ? [[0xe0, 0x01, reasonCode]] : []
    )
  })
})

describe("MqttWire reason codes outside the packet's table", () => {
  it.each([0x05, 0x12])(
    "ends the session for a PUBREC with 0x%s and sends no PUBREL",
    async (code) => {
      const onError = vi.fn()
      const { wire, sentPackets } = createWire({ onError })
      await connectClient(wire)
      const packetId = await wire.publish("t", new Uint8Array([1]), { qos: 2 })
      sentPackets.length = 0

      await wire.receive(new Uint8Array([0x50, 0x03, 0x00, packetId ?? 0, code]))

      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ reasonCode: 0x81 }))
      expect(sentPackets.map((bytes) => [...bytes])).toEqual([[0xe0, 0x01, 0x81]])
    }
  )

  it("ends the session when onPublish answers with a code PUBACK can't carry", async () => {
    const onError = vi.fn()
    const { wire, sentPackets } = createWire(
      { onError, onPublish: () => ({ reasonCode: 0x8f as PubackReasonCode }) },
      { pubackAfterDelivery: true }
    )
    await connectClient(wire)
    sentPackets.length = 0

    await receivePacket(wire, {
      type: PacketType.PUBLISH,
      topic: "t",
      qos: 1,
      packetId: 1,
      retain: false,
      dup: false,
      payload: new Uint8Array()
    })

    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: "INVALID_PACKET" }))
    expect(sentPackets.map((bytes) => [...bytes])).toEqual([[0xe0, 0x01, 0x80]])
  })

  it("refuses with 0x80 when onConnect throws a code CONNACK can't carry", async () => {
    const { wire, sentPackets } = createWire({
      onConnect: () => {
        throw new ProtocolError("taken over", 0x8e)
      }
    })
    await connectClient(wire)
    expect(sentPackets.map((bytes) => [...bytes])).toEqual([[0x20, 0x03, 0x00, 0x80, 0x00]])
  })

  it("frees the packet ID of a QoS 2 publish the client refuses in PUBREC", async () => {
    const { wire } = createWire()
    await connectClient(wire)
    const packetId = await wire.publish("t", new Uint8Array([1]), { qos: 2 })
    const { packetIds } = wire as unknown as { packetIds: PacketIdAllocator }
    expect(packetIds.isInUse(packetId ?? 0)).toBe(true)

    await receivePacket(wire, {
      type: PacketType.PUBREC,
      packetId: packetId ?? 0,
      reasonCode: 0x97
    })
    expect(packetIds.isInUse(packetId ?? 0)).toBe(false)
  })

  it("holds no packet ID, flow or topic alias for a publish whose send throws", async () => {
    const { wire, sentPackets, onSend } = createWire({}, { topicAliasMaximum: 5 })
    await connectClient(wire, { properties: { topicAliasMaximum: 5 } })
    const { packetIds, qosFlows } = wire as unknown as {
      packetIds: PacketIdAllocator
      qosFlows: { outboundCount: number }
    }
    onSend.mockRejectedValueOnce(new Error("socket closed"))

    await expect(wire.publish("t/a", new Uint8Array([1]), { qos: 1 })).rejects.toThrow(
      "socket closed"
    )
    expect(packetIds.count).toBe(0)
    expect(qosFlows.outboundCount).toBe(0)

    const before = sentPackets.length
    await wire.publish("t/a", new Uint8Array([2]), { qos: 1 })
    expect(packetIds.count).toBe(1)
    const sent = decodePacket(sentPackets[before], "5.0")
    // The retry sends the full topic, since the client never saw the alias assigned.
    expect(sent.ok && sent.value.packet).toMatchObject({
      type: PacketType.PUBLISH,
      topic: "t/a",
      properties: { topicAlias: 1 }
    })
  })
})

describe("MqttWire inbound topics", () => {
  /** A connected wire that records what it sends and what its hooks get. */
  async function connected(
    version: "3.1.1" | "5.0",
    hooks: Partial<LifecycleHooks> = {},
    options: MqttWireOptions = {}
  ): Promise<{ wire: MqttWire; sent: () => number[][]; onPublish: Mock; onError: Mock }> {
    const onPublish = vi.fn()
    const onError = vi.fn()
    const { wire, sentPackets } = createWire({ onPublish, onError, ...hooks }, options)
    await connectClient(wire, { protocolVersion: version })
    sentPackets.length = 0
    return { wire, sent: () => sentPackets.map((bytes) => [...bytes]), onPublish, onError }
  }

  function publishTo(topic: string, topicAlias?: number): PublishPacket {
    return {
      type: PacketType.PUBLISH,
      topic,
      qos: 0,
      retain: false,
      dup: false,
      payload: new Uint8Array([1]),
      properties: topicAlias === undefined ? undefined : { topicAlias }
    }
  }

  function subscribeTo(...filters: string[]): SubscribePacket {
    return {
      type: PacketType.SUBSCRIBE,
      packetId: 1,
      subscriptions: filters.map((topicFilter) => ({ topicFilter, options: { qos: 1 } }))
    }
  }

  describe("PUBLISH", () => {
    it.each([
      ["a/#", 0x90],
      ["a/+/b", 0x90],
      ["", 0x82]
    ])("to %j ends a 5.0 session with DISCONNECT", async (topic, reasonCode) => {
      const { wire, sent, onPublish, onError } = await connected("5.0")
      await receivePacket(wire, publishTo(topic))

      expect(onPublish).not.toHaveBeenCalled()
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ reasonCode }))
      expect(sent()).toEqual([[0xe0, 0x01, reasonCode]])
    })

    it.each(["a/#", "a/+/b", ""])("to %j closes a 3.1.1 session", async (topic) => {
      const { wire, sent, onPublish } = await connected("3.1.1")
      await receivePacket(wire, publishTo(topic), "3.1.1")

      expect(onPublish).not.toHaveBeenCalled()
      expect(wire.connectionState).toBe("disconnected")
      expect(sent()).toEqual([])
    })

    it("never lets an alias stand for a wildcard topic", async () => {
      const { wire, sent, onPublish } = await connected("5.0", {}, { topicAliasMaximum: 1 })
      await receivePacket(wire, publishTo("a/#", 1))

      expect(onPublish).not.toHaveBeenCalled()
      expect(sent()).toEqual([[0xe0, 0x01, 0x90]])
    })
  })

  describe("SUBSCRIBE", () => {
    it("answers invalid filters with 0x8F with no hook", async () => {
      const { wire, sent } = await connected("5.0")
      await receivePacket(wire, subscribeTo("a/#/b", "ok/+", "$share//x", "$share/g/x"))
      expect(sent()).toEqual([[0x90, 0x07, 0x00, 0x01, 0x00, 0x8f, 0x01, 0x8f, 0x01]])
    })

    it("keeps invalid filters from the hook and merges its codes in order", async () => {
      const onSubscribe = vi.fn(
        (packet: SubscribePacket): SubackPacket => ({
          type: PacketType.SUBACK,
          packetId: packet.packetId,
          reasonCodes: [0x00, 0x87]
        })
      )
      const { wire, sent } = await connected("5.0", { onSubscribe })
      await receivePacket(wire, subscribeTo("a/#/b", "ok/+", "$share//x", "no"))

      expect(onSubscribe.mock.calls[0][0].subscriptions.map((s) => s.topicFilter)).toEqual([
        "ok/+",
        "no"
      ])
      expect(sent()).toEqual([[0x90, 0x07, 0x00, 0x01, 0x00, 0x8f, 0x00, 0x8f, 0x87]])
    })

    it("skips the hook when every filter is invalid", async () => {
      const onSubscribe = vi.fn()
      const { wire, sent } = await connected("5.0", { onSubscribe })
      await receivePacket(wire, subscribeTo("a/#/b", ""))

      expect(onSubscribe).not.toHaveBeenCalled()
      expect(sent()).toEqual([[0x90, 0x05, 0x00, 0x01, 0x00, 0x8f, 0x8f]])
    })

    it("treats a hook that answers too few filters as a hook error", async () => {
      const { wire, sent, onError } = await connected("5.0", {
        onSubscribe: ({ packetId }) => ({ type: PacketType.SUBACK, packetId, reasonCodes: [] })
      })
      await receivePacket(wire, subscribeTo("a/#/b", "ok"))

      expect(onError).toHaveBeenCalledTimes(1)
      expect(sent()).toEqual([[0xe0, 0x01, 0x80]])
    })

    it("closes a 3.1.1 session for an invalid filter", async () => {
      const onSubscribe = vi.fn()
      const { wire, sent } = await connected("3.1.1", { onSubscribe })
      await receivePacket(wire, subscribeTo("ok/+", "a/#/b"), "3.1.1")

      expect(onSubscribe).not.toHaveBeenCalled()
      expect(wire.connectionState).toBe("disconnected")
      expect(sent()).toEqual([])
    })

    it("reads $share as a plain topic level on 3.1.1", async () => {
      const { wire, sent } = await connected("3.1.1")
      await receivePacket(wire, subscribeTo("$share//x"), "3.1.1")
      expect(sent()).toEqual([[0x90, 0x03, 0x00, 0x01, 0x01]])
    })
  })

  describe("UNSUBSCRIBE", () => {
    const packet: UnsubscribePacket = {
      type: PacketType.UNSUBSCRIBE,
      packetId: 1,
      topicFilters: ["a/#/b", "ok/+"]
    }

    it("answers invalid filters with 0x8F with no hook", async () => {
      const { wire, sent } = await connected("5.0")
      await receivePacket(wire, packet)
      expect(sent()).toEqual([[0xb0, 0x05, 0x00, 0x01, 0x00, 0x8f, 0x00]])
    })

    it("keeps invalid filters from the hook and merges its codes in order", async () => {
      const onUnsubscribe = vi.fn(
        ({ packetId }: UnsubscribePacket): UnsubackPacket => ({
          type: PacketType.UNSUBACK,
          packetId,
          reasonCodes: [0x11]
        })
      )
      const { wire, sent } = await connected("5.0", { onUnsubscribe })
      await receivePacket(wire, packet)

      expect(onUnsubscribe.mock.calls[0][0].topicFilters).toEqual(["ok/+"])
      expect(sent()).toEqual([[0xb0, 0x05, 0x00, 0x01, 0x00, 0x8f, 0x11]])
    })

    it("closes a 3.1.1 session for an invalid filter", async () => {
      const { wire, sent } = await connected("3.1.1")
      await receivePacket(wire, packet, "3.1.1")
      expect(wire.connectionState).toBe("disconnected")
      expect(sent()).toEqual([])
    })
  })
})

describe("MqttWire server capabilities", () => {
  type Properties = NonNullable<ConnackPacket["properties"]>

  /** Connect to a wire whose onConnect advertises `properties`. */
  async function connected(
    options: MqttWireOptions,
    properties?: Properties,
    connect: Partial<ConnectPacket> = {}
  ): Promise<{
    wire: MqttWire
    advertised: Properties | undefined
    sent: () => number[][]
    onPublish: Mock
  }> {
    const onPublish = vi.fn()
    const { wire, sentPackets } = createWire(
      {
        onPublish,
        onConnect: () => ({
          type: PacketType.CONNACK,
          sessionPresent: false,
          reasonCode: 0x00,
          properties
        })
      },
      options
    )
    await connectClient(wire, connect)
    const connack = decodePacket(sentPackets[0], connect.protocolVersion ?? "5.0")
    const packet = connack.ok ? (connack.value.packet as ConnackPacket) : undefined
    return {
      wire,
      advertised: packet?.properties,
      sent: () => sentPackets.slice(1).map((bytes) => [...bytes]),
      onPublish
    }
  }

  function publishing(fields: Partial<PublishPacket> = {}): PublishPacket {
    return {
      type: PacketType.PUBLISH,
      topic: "t",
      qos: 0,
      retain: false,
      dup: false,
      payload: new Uint8Array([1]),
      ...fields
    } as PublishPacket
  }

  const ALL = {
    receiveMaximum: 10,
    maximumQoS: 1,
    retainAvailable: false,
    topicAliasMaximum: 5,
    maximumPacketSize: 1000
  } as const

  it("advertises every option that limits the client", async () => {
    expect((await connected(ALL)).advertised).toEqual(ALL)
  })

  it("advertises nothing for the defaults, and keeps what the hook sent", async () => {
    expect((await connected({})).advertised).toBeUndefined()
    const hook = { receiveMaximum: 65535, retainAvailable: true, topicAliasMaximum: 0 }
    expect((await connected({}, { ...hook, reasonString: "hi" })).advertised).toEqual({
      ...hook,
      reasonString: "hi"
    })
  })

  it("lets the hook advertise less, but no more than an option", async () => {
    const less = {
      receiveMaximum: 2,
      maximumQoS: 0,
      retainAvailable: false,
      topicAliasMaximum: 1,
      maximumPacketSize: 100
    } as const
    expect((await connected(ALL, less)).advertised).toEqual(less)

    const more = {
      receiveMaximum: 20,
      retainAvailable: true,
      topicAliasMaximum: 50,
      maximumPacketSize: 10_000
    }
    expect((await connected(ALL, more)).advertised).toEqual(ALL)
  })

  it("leaves a refusing CONNACK and a 3.1.1 one alone", async () => {
    const { wire, sentPackets } = createWire(
      { onConnect: () => ({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x87 }) },
      ALL
    )
    await connectClient(wire)
    expect([...sentPackets[0]]).toEqual([0x20, 0x03, 0x00, 0x87, 0x00])

    const old = await connected(ALL, { maximumQoS: 0 }, { protocolVersion: "3.1.1" })
    expect(old.advertised).toBeUndefined()
    await receivePacket(old.wire, publishing({ qos: 1, packetId: 1 }), "3.1.1")
    expect(old.wire.isConnected).toBe(true)
    await receivePacket(old.wire, publishing({ retain: true }), "3.1.1")
    expect(old.wire.connectionState).toBe("disconnected")
  })

  it("accepts an alias advertised only in the CONNACK", async () => {
    const { wire, onPublish } = await connected({}, { topicAliasMaximum: 5 })
    await receivePacket(wire, publishing({ topic: "a/b", properties: { topicAlias: 1 } }))
    await receivePacket(wire, publishing({ topic: "", properties: { topicAlias: 1 } }))

    expect(wire.isConnected).toBe(true)
    expect(onPublish.mock.calls.map(([packet]) => (packet as PublishPacket).topic)).toEqual([
      "a/b",
      "a/b"
    ])
  })

  it.each([
    ["QoS above Maximum QoS", { maximumQoS: 1 } as const, { qos: 2, packetId: 1 } as const, 0x9b],
    ["a retained message", { retainAvailable: false }, { retain: true }, 0x9a],
    [
      "an alias above the maximum",
      { topicAliasMaximum: 1 },
      { properties: { topicAlias: 2 } },
      0x94
    ]
  ])("ends the session for %s, from the hook or the option", async (_name, limit, fields, code) => {
    for (const [options, properties] of [
      [limit, undefined],
      [{}, limit]
    ] as const) {
      const { wire, sent, onPublish } = await connected(options, properties)
      await receivePacket(wire, publishing(fields))
      expect(onPublish).not.toHaveBeenCalled()
      expect(sent()).toEqual([[0xe0, 0x01, code]])
    }
  })

  it("enforces a Receive Maximum the hook advertised", async () => {
    const { wire, sent } = await connected({}, { receiveMaximum: 1 })
    await receivePacket(wire, publishing({ qos: 2, packetId: 1 }))
    await receivePacket(wire, publishing({ qos: 2, packetId: 2 }))
    expect(sent()).toEqual([
      [0x50, 0x02, 0x00, 0x01],
      [0xe0, 0x01, 0x93]
    ])
  })

  it("accepts a packet over a smaller Maximum Packet Size the hook advertised", async () => {
    const { wire, onPublish } = await connected(
      { maximumPacketSize: 1000 },
      { maximumPacketSize: 50 }
    )
    await receivePacket(wire, publishing({ payload: new Uint8Array(200) }))
    expect(onPublish).toHaveBeenCalledTimes(1)
  })

  it.each([
    [{ maximumQoS: 1 } as const, { qos: 2 } as const, 0x9b],
    [{ retainAvailable: false }, { retain: true }, 0x9a]
  ])("refuses a will over %j with its code", async (limit, fields, code) => {
    const will = {
      topic: "t",
      payload: new Uint8Array(),
      qos: 0,
      retain: false,
      ...fields
    } as const
    const { wire, sentPackets } = createWire({}, limit)
    await connectClient(wire, { will })
    expect(sentPackets.map((bytes) => [...bytes])).toEqual([[0x20, 0x03, 0x00, code, 0x00]])
    expect(wire.connectionState).toBe("disconnected")
  })

  it("forgets a hook's values on reset()", async () => {
    let properties: Properties | undefined = { maximumQoS: 0 }
    const { wire } = createWire({
      onConnect: () => ({
        type: PacketType.CONNACK,
        sessionPresent: false,
        reasonCode: 0x00,
        properties
      })
    })
    await connectClient(wire)
    wire.reset()
    properties = undefined
    await connectClient(wire)
    await receivePacket(wire, publishing({ qos: 1, packetId: 1 }))
    expect(wire.isConnected).toBe(true)
  })

  it.each([{ topicAliasMaximum: -1 }, { topicAliasMaximum: 1.5 }, { maximumPacketSize: 0 }])(
    "refuses the option %j",
    (options) => {
      expect(() => createWire({}, options)).toThrow(RangeError)
    }
  )
})

describe("MqttWire Subscription Identifiers [MQTT-3.3.4-3]", () => {
  type Publish = (
    topic: string,
    properties?: PublishPacket["properties"]
  ) => Promise<readonly number[] | undefined>

  /** A connected wire, and a publish that reports the identifiers it sent. */
  async function connected(
    hooks: Partial<LifecycleHooks> = {}
  ): Promise<{ wire: MqttWire; publish: Publish; sentPackets: Uint8Array[] }> {
    const { wire, sentPackets } = createWire(hooks)
    await connectClient(wire)
    const publish: Publish = async (topic, properties) => {
      await wire.publish(topic, new Uint8Array([1]), { properties })
      const decoded = decodePacket(sentPackets[sentPackets.length - 1], "5.0")
      return decoded.ok
        ? (decoded.value.packet as PublishPacket).properties?.subscriptionIdentifiers
        : undefined
    }
    return { wire, publish, sentPackets }
  }

  async function subscribe(wire: MqttWire, filter: string, identifier?: number): Promise<void> {
    await receivePacket(wire, {
      type: PacketType.SUBSCRIBE,
      packetId: 1,
      subscriptions: [{ topicFilter: filter, options: { qos: 0 } }],
      properties: identifier === undefined ? undefined : { subscriptionIdentifier: identifier }
    })
  }

  it("puts a matching subscription's identifier on a PUBLISH", async () => {
    const { wire, publish } = await connected()
    await subscribe(wire, "command/#", 42)

    expect(await publish("command/x")).toEqual([42])
    expect(await publish("other")).toBeUndefined()
  })

  it("puts every matching identifier on it once", async () => {
    const { wire, publish } = await connected()
    await subscribe(wire, "a/#", 1)
    await subscribe(wire, "a/+", 2)
    await subscribe(wire, "a/b", 2)
    await subscribe(wire, "$share/g/a/b", 3)
    expect(await publish("a/b")).toEqual([1, 2, 3])
  })

  it("stops after UNSUBSCRIBE, or a new SUBSCRIBE without one", async () => {
    const { wire, publish } = await connected()
    await subscribe(wire, "a", 1)
    await subscribe(wire, "b", 2)
    await receivePacket(wire, { type: PacketType.UNSUBSCRIBE, packetId: 1, topicFilters: ["a"] })
    await subscribe(wire, "b")

    expect(await publish("a")).toBeUndefined()
    expect(await publish("b")).toBeUndefined()
  })

  it("records nothing for a refused filter, and keeps the one it would replace", async () => {
    let code: 0x00 | 0x87 = 0x87
    const { wire, publish } = await connected({
      onSubscribe: ({ packetId }) => ({ type: PacketType.SUBACK, packetId, reasonCodes: [code] })
    })
    await subscribe(wire, "a", 1)
    expect(await publish("a")).toBeUndefined()

    code = 0x00
    await subscribe(wire, "a", 2)
    code = 0x87
    await subscribe(wire, "a", 3)
    expect(await publish("a")).toEqual([2])
  })

  it("keeps an identifier whose UNSUBSCRIBE the hook refused", async () => {
    const { wire, publish } = await connected({
      onUnsubscribe: ({ packetId }) => ({
        type: PacketType.UNSUBACK,
        packetId,
        reasonCodes: [0x87]
      })
    })
    await subscribe(wire, "a", 1)
    await receivePacket(wire, { type: PacketType.UNSUBSCRIBE, packetId: 1, topicFilters: ["a"] })
    expect(await publish("a")).toEqual([1])
  })

  it("leaves identifiers the caller gives alone", async () => {
    const { wire, publish } = await connected()
    await subscribe(wire, "a", 1)
    expect(await publish("a", { subscriptionIdentifiers: [9] })).toEqual([9])
    expect(await publish("a", { subscriptionIdentifiers: [] })).toBeUndefined()
  })

  it("advertises nothing about them by default, which means available", async () => {
    const { sentPackets } = await connected()
    expect([...sentPackets[0]]).toEqual([0x20, 0x03, 0x00, 0x00, 0x00])
  })

  it("ends the session with 0xA1 for one when the CONNACK says none are available", async () => {
    const { wire, sentPackets } = await connected({
      onConnect: () => ({
        type: PacketType.CONNACK,
        sessionPresent: false,
        reasonCode: 0x00,
        properties: { subscriptionIdentifiersAvailable: false }
      })
    })
    await subscribe(wire, "a")
    expect(wire.isConnected).toBe(true)
    await subscribe(wire, "a", 1)
    expect([...sentPackets[sentPackets.length - 1]]).toEqual([0xe0, 0x01, 0xa1])
  })

  it("forgets them on reset()", async () => {
    const { wire, publish } = await connected()
    await subscribe(wire, "a", 1)
    wire.reset()
    await connectClient(wire)
    expect(await publish("a")).toBeUndefined()
  })
})

describe("MqttWire takeover() [MQTT-3.1.4-3]", () => {
  it.each([
    ["5.0", [[0xe0, 0x01, 0x8e]]],
    ["3.1.1", []]
  ] as const)("ends a %s session with a takeover cause", async (protocolVersion, sent) => {
    const onDisconnect = vi.fn()
    const onError = vi.fn()
    const { wire, sentPackets } = createWire({ onDisconnect, onError })
    await connectClient(wire, { protocolVersion })
    sentPackets.length = 0

    await wire.takeover()

    expect(sentPackets.map((bytes) => [...bytes])).toEqual(sent)
    expect(wire.connectionState).toBe("disconnected")
    expect(onDisconnect).toHaveBeenCalledTimes(1)
    expect(onDisconnect).toHaveBeenCalledWith(undefined, expect.any(SessionTakenOverError))
    expect((onDisconnect.mock.calls[0][1] as SessionTakenOverError).reasonCode).toBe(0x8e)
    expect(onError).not.toHaveBeenCalled()

    await wire.takeover()
    expect(onDisconnect).toHaveBeenCalledTimes(1)
  })

  it("ends a session whose onConnect is still running, which then sends no CONNACK", async () => {
    const onDisconnect = vi.fn()
    let accept: (connack: ConnackPacket) => void = () => undefined
    const { wire, sentPackets } = createWire({
      onDisconnect,
      onConnect: async () =>
        new Promise((resolve) => {
          accept = resolve
        })
    })
    const connecting = connectClient(wire)
    await wire.takeover()
    accept({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00 })
    await connecting

    expect(sentPackets).toEqual([])
    expect(wire.isConnected).toBe(false)
    expect(onDisconnect).toHaveBeenCalledWith(undefined, expect.any(SessionTakenOverError))
  })

  it("waits no longer than closeTimeoutMs for a half-open connection", async () => {
    let stalled = false
    const { wire } = createWire(
      {
        onSend: async () => {
          if (stalled) {
            await new Promise(() => undefined)
          }
        }
      },
      { closeTimeoutMs: 10 }
    )
    await connectClient(wire)
    stalled = true
    await wire.takeover()
    expect(wire.connectionState).toBe("disconnected")
  })
})

describe("MqttWire error codes", () => {
  /** What `call` rejected with. */
  async function rejection(call: Promise<unknown>): Promise<unknown> {
    return call.then(
      () => undefined,
      (error: unknown) => error
    )
  }

  const payload = new Uint8Array([1])

  it("codes every way publish() fails", async () => {
    const { wire } = createWire()
    const early = await rejection(wire.publish("t", payload))
    expect(early).toBeInstanceOf(StateError)

    await connectClient(wire, { properties: { receiveMaximum: 1, maximumPacketSize: 100 } })
    const badTopic = await rejection(wire.publish("a/+", payload))
    const tooLarge = await rejection(wire.publish("t", new Uint8Array(200)))
    const tooLong = await rejection(
      wire.publish("t", payload, { properties: { contentType: "x".repeat(65_536) } })
    )
    const outOfRange = await rejection(
      wire.publish("t", payload, { properties: { messageExpiryInterval: -1 } })
    )
    await wire.publish("t", payload, { qos: 1 })
    const full = await rejection(wire.publish("t", payload, { qos: 1 }))

    const errors = [early, badTopic, tooLarge, tooLong, outOfRange, full]
    for (const error of errors) {
      expect(error).toBeInstanceOf(MqttWireError)
    }
    expect(errors.map((error) => (error as MqttWireError).code)).toEqual([
      "NOT_CONNECTED",
      "INVALID_TOPIC",
      "MAXIMUM_PACKET_SIZE_EXCEEDED",
      "STRING_TOO_LONG",
      "VALUE_OUT_OF_RANGE",
      "RECEIVE_MAXIMUM_EXCEEDED"
    ])
    expect((tooLong as MqttWireError).cause).toBeInstanceOf(EncodeError)
  })

  it("codes a publish() with every packet identifier in use", async () => {
    const { wire } = createWire()
    await connectClient(wire)
    const { packetIds } = wire as unknown as { packetIds: PacketIdAllocator }
    packetIds.restore(Array.from({ length: 65_535 }, (_, index) => index + 1))

    const error = await rejection(wire.publish("t", payload, { qos: 1 }))
    expect(error).toBeInstanceOf(PacketIdExhaustedError)
    expect(error).toBeInstanceOf(MqttWireError)
    expect(error).toMatchObject({ code: "PACKET_ID_EXHAUSTED" })
  })

  it("keeps each class's name and fields on the shared base", () => {
    const errors: [MqttWireError, string, object][] = [
      [
        new ProtocolError("x", 0x81, "MALFORMED_UTF8"),
        "ProtocolError",
        { reasonCode: 0x81, code: "MALFORMED_UTF8" }
      ],
      [
        new ConnectTimeoutError(),
        "ConnectTimeoutError",
        { reasonCode: 0x8d, code: "CONNECT_TIMEOUT" }
      ],
      [
        new SessionTakenOverError(),
        "SessionTakenOverError",
        { reasonCode: 0x8e, code: "SESSION_TAKEN_OVER" }
      ],
      [
        new StateError("x", "connected"),
        "StateError",
        { state: "connected", code: "NOT_CONNECTED" }
      ],
      [new TopicAliasError(3, "x"), "TopicAliasError", { alias: 3, code: "TOPIC_ALIAS_INVALID" }],
      [new PacketTooLargeError(2, 1), "PacketTooLargeError", { size: 2, limit: 1 }],
      [new ReceiveMaximumExceededError(1), "ReceiveMaximumExceededError", { limit: 1 }]
    ]
    for (const [error, name, fields] of errors) {
      expect(error).toBeInstanceOf(MqttWireError)
      expect(error).toMatchObject({ name, ...fields })
    }
  })

  const refusingHooks: [string, Partial<LifecycleHooks>][] = [
    [
      "CONNECTION_REFUSED",
      { onConnect: () => ({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x87 }) }
    ],
    ["PUBLISH_REFUSED", { onPublish: () => ({ reasonCode: 0x87 }) }]
  ]
  it.each(refusingHooks)("ends a 3.1.1 session with %s", async (code, hooks) => {
    const onDisconnect = vi.fn()
    const { wire } = createWire({ onDisconnect, ...hooks }, { pubackAfterDelivery: true })
    await connectClient(wire, { protocolVersion: "3.1.1" })
    await receivePacket(
      wire,
      {
        type: PacketType.PUBLISH,
        topic: "t",
        qos: 1,
        packetId: 1,
        retain: false,
        dup: false,
        payload
      },
      "3.1.1"
    )
    expect(onDisconnect).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ code, reasonCode: 0x87 })
    )
  })
})

describe("MqttWire queued input", () => {
  const PUBLISH = encodePacket({
    type: PacketType.PUBLISH,
    topic: "t",
    qos: 0,
    retain: false,
    dup: false,
    payload: new Uint8Array(96)
  })

  /** A connected wire whose onPublish waits until released. */
  async function held(
    version: "3.1.1" | "5.0",
    options: MqttWireOptions
  ): Promise<{
    wire: MqttWire
    release: () => void
    onPublish: Mock
    onError: Mock
    onDisconnect: Mock
    sentPackets: Uint8Array[]
  }> {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const onPublish = vi.fn(async () => gate)
    const onError = vi.fn()
    const onDisconnect = vi.fn()
    const { wire, sentPackets } = createWire({ onPublish, onError, onDisconnect }, options)
    await connectClient(wire, { protocolVersion: version })
    sentPackets.length = 0
    return { wire, release, onPublish, onError, onDisconnect, sentPackets }
  }

  it.each([
    ["5.0", [[0xe0, 0x01, 0x97]]],
    ["3.1.1", []]
  ] as const)("ends a %s session past maximumQueuedBytes and drops it", async (version, sent) => {
    const { wire, release, onPublish, onError, onDisconnect, sentPackets } = await held(version, {
      maximumQueuedBytes: PUBLISH.length * 2
    })

    const calls = [1, 2, 3].map(async () => wire.receive(PUBLISH))
    expect(wire.queuedBytes).toBe(PUBLISH.length * 2)
    expect(wire.isConnected).toBe(true)
    calls.push(wire.receive(PUBLISH))
    await Promise.all(calls.slice(1))

    expect(wire.connectionState).toBe("disconnected")
    expect(wire.queuedBytes).toBe(0)
    expect(sentPackets.map((bytes) => [...bytes])).toEqual(sent)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ reasonCode: 0x97, code: "QUOTA_EXCEEDED" })
    )
    expect(onDisconnect).toHaveBeenCalledTimes(1)

    release()
    await Promise.all(calls)
    expect(onPublish).toHaveBeenCalledTimes(1)
  })

  it("handles what waited, in order, when it stays within the bound", async () => {
    const { wire, release, onPublish } = await held("5.0", {
      maximumQueuedBytes: PUBLISH.length * 2
    })
    const calls = [1, 2, 3].map(async () => wire.receive(PUBLISH))
    release()
    await Promise.all(calls)

    expect(onPublish).toHaveBeenCalledTimes(3)
    expect(wire.queuedBytes).toBe(0)
    expect(wire.isConnected).toBe(true)
  })

  it("doesn't count a chunk that nothing holds up", async () => {
    const { wire, release, onPublish } = await held("5.0", { maximumQueuedBytes: 1 })
    release()
    await wire.receive(PUBLISH)
    expect(onPublish).toHaveBeenCalledTimes(1)
    expect(wire.isConnected).toBe(true)
  })

  it("forgets the count on reset()", async () => {
    const { wire, release } = await held("5.0", {})
    const calls = [1, 2].map(async () => wire.receive(PUBLISH))
    expect(wire.queuedBytes).toBe(PUBLISH.length)
    wire.reset()
    expect(wire.queuedBytes).toBe(0)
    release()
    await Promise.all(calls)
    expect(wire.queuedBytes).toBe(0)
  })

  it("holds 16 MiB by default, or a larger maximumPacketSize", () => {
    const bound = (options: MqttWireOptions): number =>
      (createWire({}, options).wire as unknown as { options: { maximumQueuedBytes: number } })
        .options.maximumQueuedBytes
    expect(bound({})).toBe(16 * 1024 * 1024)
    expect(bound({ maximumPacketSize: 1024 })).toBe(16 * 1024 * 1024)
    expect(bound({ maximumPacketSize: 32 * 1024 * 1024 })).toBe(32 * 1024 * 1024)
    expect(bound({ maximumQueuedBytes: 100 })).toBe(100)
    expect(() => bound({ maximumQueuedBytes: 0 })).toThrow(RangeError)
  })
})

describe("MqttWire PublishOutcome.mqtt311", () => {
  /** A connected wire that refuses every publish, and the bytes it sends after CONNACK. */
  async function refusing(
    version: "3.1.1" | "5.0",
    mqtt311?: PublishOutcome["mqtt311"]
  ): Promise<{ wire: MqttWire; onPublish: Mock; sent: () => number[][] }> {
    const onPublish = vi.fn(() => ({ reasonCode: 0x90 as const, mqtt311 }))
    const { wire, sentPackets } = createWire({ onPublish }, { pubackAfterDelivery: true })
    await connectClient(wire, { protocolVersion: version })
    sentPackets.length = 0
    return { wire, onPublish, sent: () => sentPackets.map((bytes) => [...bytes]) }
  }

  function inbound(qos: 1 | 2, dup = false): PublishPacket {
    return {
      type: PacketType.PUBLISH,
      topic: "t",
      qos,
      packetId: 1,
      retain: false,
      dup,
      payload: new Uint8Array()
    }
  }

  const ACKS = [
    [1, [0x40, 0x02, 0x00, 0x01]],
    [2, [0x50, 0x02, 0x00, 0x01]]
  ] as const

  it.each(ACKS)("closes at QoS %i by default, with no acknowledgement", async (qos) => {
    for (const mqtt311 of [undefined, "close"] as const) {
      const { wire, sent } = await refusing("3.1.1", mqtt311)
      await receivePacket(wire, inbound(qos), "3.1.1")
      expect(sent()).toEqual([])
      expect(wire.connectionState).toBe("disconnected")
    }
  })

  it.each(ACKS)('acknowledges at QoS %i for "ack" and keeps the session', async (qos, ack) => {
    const { wire, sent } = await refusing("3.1.1", "ack")
    await receivePacket(wire, inbound(qos), "3.1.1")
    expect(sent()).toEqual([ack])
    expect(wire.isConnected).toBe(true)
  })

  it("finishes the QoS 2 flow it acknowledged, delivering the message once", async () => {
    const { wire, onPublish, sent } = await refusing("3.1.1", "ack")
    await receivePacket(wire, inbound(2), "3.1.1")
    await receivePacket(wire, inbound(2, true), "3.1.1")
    await receivePacket(wire, { type: PacketType.PUBREL, packetId: 1 }, "3.1.1")
    expect(onPublish).toHaveBeenCalledTimes(1)
    expect(sent()).toEqual([
      [0x50, 0x02, 0x00, 0x01],
      [0x50, 0x02, 0x00, 0x01],
      [0x70, 0x02, 0x00, 0x01]
    ])
  })

  it.each(ACKS)('sends nothing at QoS %i for "withhold" and keeps the session', async (qos) => {
    const { wire, onPublish, sent } = await refusing("3.1.1", "withhold")
    await receivePacket(wire, inbound(qos), "3.1.1")
    expect(sent()).toEqual([])
    expect(wire.isConnected).toBe(true)

    // Nothing is remembered, so a resend is delivered again
    await receivePacket(wire, inbound(qos, true), "3.1.1")
    expect(onPublish).toHaveBeenCalledTimes(2)
  })

  it.each(ACKS)("is ignored at QoS %i on 5.0, which sends the reason code", async (qos, ack) => {
    for (const mqtt311 of ["close", "ack", "withhold"] as const) {
      const { wire, sent } = await refusing("5.0", mqtt311)
      await receivePacket(wire, inbound(qos))
      expect(sent()).toEqual([[ack[0], 0x03, 0x00, 0x01, 0x90]])
      expect(wire.isConnected).toBe(true)
    }
  })
})

describe("MqttWire inbound topic aliases across a QoS 2 flow [§3.3.2.3.4]", () => {
  function publishing(fields: Partial<PublishPacket>): PublishPacket {
    return {
      type: PacketType.PUBLISH,
      topic: "",
      qos: 2,
      packetId: 1,
      retain: false,
      dup: false,
      payload: new Uint8Array([1]),
      ...fields
    } as PublishPacket
  }

  it.each([false, true])(
    "keeps an alias a QoS 2 publish set once PUBREL ends its flow (pubackAfterDelivery %s)",
    async (pubackAfterDelivery) => {
      const onPublish = vi.fn()
      const { wire } = createWire({ onPublish }, { topicAliasMaximum: 2, pubackAfterDelivery })
      await connectClient(wire)

      await receivePacket(wire, publishing({ topic: "a/b", properties: { topicAlias: 1 } }))
      await receivePacket(wire, { type: PacketType.PUBREL, packetId: 1 })
      await receivePacket(wire, publishing({ packetId: 2, properties: { topicAlias: 1 } }))

      expect(wire.isConnected).toBe(true)
      expect(onPublish.mock.calls.map(([packet]) => (packet as PublishPacket).topic)).toEqual([
        "a/b",
        "a/b"
      ])
    }
  )

  it.each([
    ["above topicAliasMaximum [MQTT-3.3.2-9]", { topic: "a/b", properties: { topicAlias: 3 } }],
    ["no publish has set", { properties: { topicAlias: 2 } }]
  ])("ends the session with 0x94 for an alias %s", async (_name, fields) => {
    const onPublish = vi.fn()
    const { wire, sentPackets } = createWire({ onPublish }, { topicAliasMaximum: 2 })
    await connectClient(wire)
    await receivePacket(wire, publishing(fields))

    expect(onPublish).not.toHaveBeenCalled()
    expect([...sentPackets[sentPackets.length - 1]]).toEqual([0xe0, 0x01, 0x94])
  })
})

describe("MqttWire empty client IDs", () => {
  it("refuses an empty 3.1.1 client ID without clean session with 0x02, before onConnect [MQTT-3.1.3-8]", async () => {
    const onDisconnect = vi.fn()
    const { wire, onConnect, sentPackets } = createWire({ onDisconnect })
    await connectClient(wire, { protocolVersion: "3.1.1", clientId: "", cleanStart: false })

    expect(onConnect).not.toHaveBeenCalled()
    expect(sentPackets.map((bytes) => [...bytes])).toEqual([[0x20, 0x02, 0x00, 0x02]])
    expect(wire.connectionState).toBe("disconnected")
    expect(onDisconnect).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ reasonCode: 0x85, code: "CONNECTION_REFUSED" })
    )
  })

  it("accepts an empty 3.1.1 client ID with clean session, and keeps the ID the client sent", async () => {
    const { wire } = createWire({
      onConnect: () => ({
        type: PacketType.CONNACK,
        sessionPresent: false,
        reasonCode: 0x00,
        properties: { assignedClientIdentifier: "assigned" }
      })
    })
    await connectClient(wire, { protocolVersion: "3.1.1", clientId: "", cleanStart: true })

    expect(wire.isConnected).toBe(true)
    // A 3.1.1 CONNACK carries no properties, so the client never learns "assigned".
    expect(wire.clientId).toBe("")
  })

  it("assigns a 5.0 client ID with assignClientId when onConnect gives none [MQTT-3.2.2-16]", async () => {
    const { wire, sentPackets } = createWire({}, { assignClientId: () => "made-up" })
    await connectClient(wire, { clientId: "" })

    expect(wire.clientId).toBe("made-up")
    const connack = decodePacket(sentPackets[0], "5.0")
    expect(connack.ok && connack.value.packet).toMatchObject({
      type: PacketType.CONNACK,
      reasonCode: 0x00,
      properties: { assignedClientIdentifier: "made-up" }
    })
  })

  it("keeps the 5.0 client ID onConnect assigned over assignClientId", async () => {
    const { wire } = createWire(
      {
        onConnect: () => ({
          type: PacketType.CONNACK,
          sessionPresent: false,
          reasonCode: 0x00,
          properties: { assignedClientIdentifier: "from-hook" }
        })
      },
      { assignClientId: () => "made-up" }
    )
    await connectClient(wire, { clientId: "" })
    expect(wire.clientId).toBe("from-hook")
  })

  it("refuses an empty 5.0 client ID with a TypeError when nothing assigns one", async () => {
    const onDisconnect = vi.fn()
    const { wire, sentPackets } = createWire({ onDisconnect })
    await connectClient(wire, { clientId: "" })

    expect(wire.connectionState).toBe("disconnected")
    expect(sentPackets.map((bytes) => [...bytes])).toEqual([[0x20, 0x03, 0x00, 0x80, 0x00]])
    expect(onDisconnect).toHaveBeenCalledWith(undefined, expect.any(TypeError))
  })
})

describe("MqttWire outbound topic aliases", () => {
  async function publishedAliases(
    options: MqttWireOptions,
    topics: string[]
  ): Promise<{ topic: string; alias: number | undefined }[]> {
    const { wire, sentPackets } = createWire({}, options)
    await connectClient(wire, { properties: { topicAliasMaximum: 65535 } })
    const before = sentPackets.length
    for (const topic of topics) {
      await wire.publish(topic, new Uint8Array([1]))
    }
    return sentPackets.slice(before).map((bytes) => {
      const decoded = decodePacket(bytes, "5.0")
      if (!decoded.ok || decoded.value.packet.type !== PacketType.PUBLISH) {
        throw new Error("sent something other than a PUBLISH")
      }
      return {
        topic: decoded.value.packet.topic,
        alias: decoded.value.packet.properties?.topicAlias
      }
    })
  }

  it("keeps at most 16 aliases by default, however many the client allows", async () => {
    const topics = Array.from({ length: 1000 }, (_, i) => `cmd/${String(i)}`)
    const sent = await publishedAliases({}, topics)
    expect(sent.every(({ topic, alias }) => topic !== "" && alias !== undefined)).toBe(true)
    expect(Math.max(...sent.map(({ alias }) => alias ?? 0))).toBe(16)
  })

  it("sends an aliased topic by alias alone until its alias is reassigned", async () => {
    const sent = await publishedAliases({ outboundTopicAliasMaximum: 2 }, ["a", "b", "a", "c", "b"])
    expect(sent).toEqual([
      { topic: "a", alias: 1 },
      { topic: "b", alias: 2 },
      { topic: "", alias: 1 },
      { topic: "c", alias: 2 }, // b was least recently used
      { topic: "b", alias: 1 } // a was then least recently used
    ])
  })

  it("sends no topic alias when outboundTopicAliasMaximum is 0", async () => {
    const sent = await publishedAliases({ outboundTopicAliasMaximum: 0 }, ["a", "a"])
    expect(sent).toEqual([
      { topic: "a", alias: undefined },
      { topic: "a", alias: undefined }
    ])
  })

  it("refuses a negative or fractional outboundTopicAliasMaximum", () => {
    expect(() => createWire({}, { outboundTopicAliasMaximum: -1 })).toThrow(RangeError)
    expect(() => createWire({}, { outboundTopicAliasMaximum: 1.5 })).toThrow(RangeError)
  })
})
