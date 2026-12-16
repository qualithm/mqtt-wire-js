/**
 * Conformance tests using mqtt.js client.
 *
 * Tests the server-side MqttWire implementation against a real MQTT client
 * (mqtt.js) to verify protocol conformance.
 *
 * @packageDocumentation
 */

import mqtt, { type MqttClient } from "mqtt"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  PacketTooLargeError,
  ReceiveMaximumExceededError,
  SessionTakenOverError
} from "../../wire.js"
import { TestServer } from "./test-server.js"

describe("mqtt.js conformance", () => {
  let server: TestServer
  let client: MqttClient | null = null

  beforeEach(async () => {
    server = new TestServer()
    await server.start()
  })

  afterEach(async () => {
    if (client) {
      await new Promise<void>((resolve) => {
        client!.end(true, () => {
          resolve()
        })
      })
      client = null
    }
    await server.stop()
  })

  describe("limits the client sets in CONNECT [§3.1.2.11]", () => {
    it("keeps to its Receive Maximum and Maximum Packet Size", async () => {
      client = mqtt.connect(server.url, {
        clientId: "limited-client",
        protocolVersion: 5,
        properties: { receiveMaximum: 1, maximumPacketSize: 64 }
      })
      // mqtt.js sends PUBACK once this calls back, so holding it fills the window
      const held: (() => void)[] = []
      const topics: string[] = []
      client.handleMessage = (packet, callback) => {
        topics.push(packet.topic)
        held.push(callback)
      }
      const errors: Error[] = []
      client.on("error", (error) => errors.push(error))
      await new Promise<void>((resolve) =>
        client!.once("connect", () => {
          resolve()
        })
      )
      const wire = server.getWire("limited-client")!

      const acknowledged = new Promise<void>((resolve) => {
        client!.on("packetsend", (packet) => {
          if (packet.cmd === "puback") {
            resolve()
          }
        })
      })
      await wire.publish("first", new Uint8Array(1), { qos: 1 })
      await expect(wire.publish("second", new Uint8Array(1), { qos: 1 })).rejects.toBeInstanceOf(
        ReceiveMaximumExceededError
      )
      await expect(wire.publish("large", new Uint8Array(64))).rejects.toBeInstanceOf(
        PacketTooLargeError
      )
      // QoS 0 takes no slot
      await wire.publish("zero", new Uint8Array(1))

      await expect.poll(() => held.length).toBeGreaterThan(0)
      held.shift()!()
      await acknowledged
      await expect
        .poll(async () =>
          wire.publish("third", new Uint8Array(1), { qos: 1 }).then(
            () => "sent",
            () => "refused"
          )
        )
        .toBe("sent")
      await expect
        .poll(() => {
          held.splice(0).forEach((callback) => {
            callback()
          })
          return topics
        })
        .toEqual(["first", "zero", "third"])
      expect(client.connected).toBe(true)
      expect(errors).toEqual([])
    })
  })

  describe("CONNECT/CONNACK [§3.1, §3.2]", () => {
    it("accepts MQTT 5.0 connection", async () => {
      client = mqtt.connect(server.url, {
        clientId: "test-mqtt5-client",
        protocolVersion: 5
      })

      await server.waitForEvent("connect")

      expect(server.events).toContainEqual(
        expect.objectContaining({
          type: "connect",
          clientId: "test-mqtt5-client"
        })
      )

      const connectEvent = server.events.find((e) => e.type === "connect")
      if (connectEvent?.type === "connect") {
        expect(connectEvent.packet.protocolVersion).toBe("5.0")
      }
    })

    it("accepts MQTT 3.1.1 connection", async () => {
      client = mqtt.connect(server.url, {
        clientId: "test-mqtt311-client",
        protocolVersion: 4
      })

      await server.waitForEvent("connect")

      const connectEvent = server.events.find((e) => e.type === "connect")
      if (connectEvent?.type === "connect") {
        expect(connectEvent.packet.protocolVersion).toBe("3.1.1")
      }
    })

    it.each([
      [5, 0x8e],
      [4, undefined]
    ] as const)(
      "disconnects the existing client when its client ID connects again (level %i) [MQTT-3.1.4-3]",
      async (protocolVersion, reasonCode) => {
        const options = { clientId: "same-id", protocolVersion, reconnectPeriod: 0 }
        const first = mqtt.connect(server.url, options)
        let disconnectCode: number | undefined
        first.on("disconnect", (packet) => {
          disconnectCode = packet.reasonCode
        })
        const firstClosed = new Promise<void>((resolve) => first.once("close", resolve))
        await new Promise<void>((resolve) =>
          first.once("connect", () => {
            resolve()
          })
        )

        client = mqtt.connect(server.url, options)
        await new Promise<void>((resolve) =>
          client!.once("connect", () => {
            resolve()
          })
        )
        await firstClosed

        expect(disconnectCode).toBe(reasonCode)
        expect(first.connected).toBe(false)
        expect(client.connected).toBe(true)
        expect(server.events.filter((event) => event.type === "disconnect")).toEqual([
          { type: "disconnect", clientId: "same-id", reason: expect.any(SessionTakenOverError) }
        ])

        // The client ID now names the second connection alone
        const received = new Promise<string>((resolve) =>
          client!.once("message", (topic) => {
            resolve(topic)
          })
        )
        await server.serverPublish("same-id", "command", "x")
        expect(await received).toBe("command")
      }
    )

    it("generates client ID if not provided", async () => {
      client = mqtt.connect(server.url, {
        clientId: "",
        protocolVersion: 5
      })

      await server.waitForEvent("connect")

      const connectEvent = server.events.find((e) => e.type === "connect")
      expect(connectEvent?.type).toBe("connect")
    })

    it("handles cleanStart flag", async () => {
      client = mqtt.connect(server.url, {
        clientId: "clean-start-client",
        protocolVersion: 5,
        clean: true
      })

      await server.waitForEvent("connect")

      const connectEvent = server.events.find((e) => e.type === "connect")
      if (connectEvent?.type === "connect") {
        expect(connectEvent.packet.cleanStart).toBe(true)
      }
    })

    it("handles keepAlive setting", async () => {
      client = mqtt.connect(server.url, {
        clientId: "keepalive-client",
        protocolVersion: 5,
        keepalive: 30
      })

      await server.waitForEvent("connect")

      const connectEvent = server.events.find((e) => e.type === "connect")
      if (connectEvent?.type === "connect") {
        expect(connectEvent.packet.keepAlive).toBe(30)
      }
    })
  })

  describe("PUBLISH [§3.3]", () => {
    it("receives QoS 0 publish", async () => {
      client = mqtt.connect(server.url, {
        clientId: "publish-qos0-client",
        protocolVersion: 5
      })

      await new Promise<void>((resolve) => {
        client!.on("connect", () => {
          resolve()
        })
      })

      client.publish("test/topic", "hello world", { qos: 0 })

      await server.waitForPublishes(1)

      expect(server.publishedMessages).toContainEqual({
        topic: "test/topic",
        payload: "hello world"
      })
    })

    it("receives QoS 1 publish with PUBACK", async () => {
      client = mqtt.connect(server.url, {
        clientId: "publish-qos1-client",
        protocolVersion: 5
      })

      await new Promise<void>((resolve) => {
        client!.on("connect", () => {
          resolve()
        })
      })

      // QoS 1 publish should complete when PUBACK received
      await new Promise<void>((resolve, reject) => {
        client!.publish("test/qos1", "qos1 message", { qos: 1 }, (err) => {
          if (err) {
            reject(err)
          } else {
            resolve()
          }
        })
      })

      await server.waitForPublishes(1)

      expect(server.publishedMessages).toContainEqual({
        topic: "test/qos1",
        payload: "qos1 message"
      })
    })

    it("receives QoS 2 publish with full flow", async () => {
      client = mqtt.connect(server.url, {
        clientId: "publish-qos2-client",
        protocolVersion: 5
      })

      await new Promise<void>((resolve) => {
        client!.on("connect", () => {
          resolve()
        })
      })

      // QoS 2 publish completes after PUBREC → PUBREL → PUBCOMP
      await new Promise<void>((resolve, reject) => {
        client!.publish("test/qos2", "qos2 message", { qos: 2 }, (err) => {
          if (err) {
            reject(err)
          } else {
            resolve()
          }
        })
      })

      await server.waitForPublishes(1)

      expect(server.publishedMessages).toContainEqual({
        topic: "test/qos2",
        payload: "qos2 message"
      })
    })

    it("handles retained messages", async () => {
      client = mqtt.connect(server.url, {
        clientId: "publish-retain-client",
        protocolVersion: 5
      })

      await new Promise<void>((resolve) => {
        client!.on("connect", () => {
          resolve()
        })
      })

      client.publish("test/retained", "retained message", { qos: 0, retain: true })

      await server.waitForPublishes(1)

      const publishEvent = server.events.find((e) => e.type === "publish")
      if (publishEvent?.type === "publish") {
        expect(publishEvent.packet.retain).toBe(true)
      }
    })
  })

  describe("refused publish on MQTT 3.1.1 [MQTT-4.4.0-1]", () => {
    it("closes the connection so the client resends after reconnect", async () => {
      await server.stop()
      let refusals = 0
      server = new TestServer({
        wireOptions: { pubackAfterDelivery: true },
        publishOutcome: () => {
          if (refusals === 0) {
            refusals += 1
            return { reasonCode: 0x80 }
          }
          return undefined
        }
      })
      await server.start()

      client = mqtt.connect(server.url, {
        clientId: "refused-311-client",
        protocolVersion: 4,
        clean: false,
        reconnectPeriod: 100
      })
      await new Promise<void>((resolve) => {
        client!.once("connect", () => {
          resolve()
        })
      })

      const acknowledged = new Promise<void>((resolve, reject) => {
        client!.publish("test/refused", "reading", { qos: 1 }, (error) => {
          if (error) {
            reject(error)
          } else {
            resolve()
          }
        })
      })

      await acknowledged

      const publishes = server.events.filter((e) => e.type === "publish")
      expect(publishes).toHaveLength(2)
      expect(server.events.filter((e) => e.type === "connect")).toHaveLength(2)
      expect(refusals).toBe(1)
    })
  })

  describe("SUBSCRIBE/SUBACK [§3.8, §3.9]", () => {
    it("handles single topic subscription", async () => {
      client = mqtt.connect(server.url, {
        clientId: "subscribe-single-client",
        protocolVersion: 5
      })

      await new Promise<void>((resolve) => {
        client!.on("connect", () => {
          resolve()
        })
      })

      await new Promise<void>((resolve, reject) => {
        client!.subscribe("test/topic", { qos: 1 }, (err) => {
          if (err) {
            reject(err)
          } else {
            resolve()
          }
        })
      })

      const subEvent = server.events.find((e) => e.type === "subscribe")
      if (subEvent?.type === "subscribe") {
        expect(subEvent.packet.subscriptions).toHaveLength(1)
        expect(subEvent.packet.subscriptions[0].topicFilter).toBe("test/topic")
        expect(subEvent.packet.subscriptions[0].options.qos).toBe(1)
      }
    })

    it("handles wildcard subscriptions", async () => {
      client = mqtt.connect(server.url, {
        clientId: "subscribe-wildcard-client",
        protocolVersion: 5
      })

      await new Promise<void>((resolve) => {
        client!.on("connect", () => {
          resolve()
        })
      })

      await new Promise<void>((resolve, reject) => {
        client!.subscribe("test/#", { qos: 0 }, (err) => {
          if (err) {
            reject(err)
          } else {
            resolve()
          }
        })
      })

      const subEvent = server.events.find((e) => e.type === "subscribe")
      if (subEvent?.type === "subscribe") {
        expect(subEvent.packet.subscriptions[0].topicFilter).toBe("test/#")
      }
    })

    it("handles multiple topic subscription", async () => {
      client = mqtt.connect(server.url, {
        clientId: "subscribe-multi-client",
        protocolVersion: 5
      })

      await new Promise<void>((resolve) => {
        client!.on("connect", () => {
          resolve()
        })
      })

      await new Promise<void>((resolve, reject) => {
        client!.subscribe(
          {
            "topic/a": { qos: 0 },
            "topic/b": { qos: 1 },
            "topic/c": { qos: 2 }
          },
          (err) => {
            if (err) {
              reject(err)
            } else {
              resolve()
            }
          }
        )
      })

      const subEvent = server.events.find((e) => e.type === "subscribe")
      if (subEvent?.type === "subscribe") {
        expect(subEvent.packet.subscriptions).toHaveLength(3)
      }
    })
  })

  describe("UNSUBSCRIBE/UNSUBACK [§3.10, §3.11]", () => {
    it("handles unsubscription", async () => {
      client = mqtt.connect(server.url, {
        clientId: "unsubscribe-client",
        protocolVersion: 5
      })

      await new Promise<void>((resolve) => {
        client!.on("connect", () => {
          resolve()
        })
      })

      // Subscribe first
      await new Promise<void>((resolve, reject) => {
        client!.subscribe("test/topic", (err) => {
          if (err) {
            reject(err)
          } else {
            resolve()
          }
        })
      })

      // Then unsubscribe
      await new Promise<void>((resolve, reject) => {
        client!.unsubscribe("test/topic", (err) => {
          if (err) {
            reject(err)
          } else {
            resolve()
          }
        })
      })

      const unsubEvent = server.events.find((e) => e.type === "unsubscribe")
      if (unsubEvent?.type === "unsubscribe") {
        expect(unsubEvent.packet.topicFilters).toContain("test/topic")
      }
    })
  })

  describe("DISCONNECT [§3.14]", () => {
    it("handles graceful disconnect", async () => {
      client = mqtt.connect(server.url, {
        clientId: "disconnect-client",
        protocolVersion: 5
      })

      await new Promise<void>((resolve) => {
        client!.on("connect", () => {
          resolve()
        })
      })

      await new Promise<void>((resolve) => {
        client!.end(false, () => {
          resolve()
        })
      })
      client = null

      await server.waitForEvent("disconnect")

      expect(server.events).toContainEqual(
        expect.objectContaining({
          type: "disconnect",
          clientId: "disconnect-client"
        })
      )
    })
  })

  describe("server-to-client publish", () => {
    it("delivers QoS 0 message to subscribed client", async () => {
      const receivedMessages: { topic: string; payload: string }[] = []

      client = mqtt.connect(server.url, {
        clientId: "receive-qos0-client",
        protocolVersion: 5
      })

      await new Promise<void>((resolve) => {
        client!.on("connect", () => {
          resolve()
        })
      })

      client.on("message", (topic, payload) => {
        receivedMessages.push({ topic, payload: payload.toString() })
      })

      await new Promise<void>((resolve, reject) => {
        client!.subscribe("server/messages", { qos: 0 }, (err) => {
          if (err) {
            reject(err)
          } else {
            resolve()
          }
        })
      })

      // Server sends message to client
      await server.serverPublish("receive-qos0-client", "server/messages", "hello from server")

      // Wait for client to receive
      await new Promise<void>((resolve) => {
        const checkInterval = setInterval(() => {
          if (receivedMessages.length >= 1) {
            clearInterval(checkInterval)
            resolve()
          }
        }, 50)
        setTimeout(() => {
          clearInterval(checkInterval)
          resolve()
        }, 2000)
      })

      expect(receivedMessages).toContainEqual({
        topic: "server/messages",
        payload: "hello from server"
      })
    })
  })

  describe("MQTT 5.0 features", () => {
    it("handles user properties", async () => {
      client = mqtt.connect(server.url, {
        clientId: "user-props-client",
        protocolVersion: 5
      })

      await new Promise<void>((resolve) => {
        client!.on("connect", () => {
          resolve()
        })
      })

      client.publish("test/props", "message with props", {
        qos: 0,
        properties: {
          userProperties: {
            key1: "value1",
            key2: "value2"
          }
        }
      })

      await server.waitForPublishes(1)

      const publishEvent = server.events.find((e) => e.type === "publish")
      if (publishEvent?.type === "publish") {
        expect(publishEvent.packet.properties?.userProperties).toBeDefined()
      }
    })

    it("handles content type property", async () => {
      client = mqtt.connect(server.url, {
        clientId: "content-type-client",
        protocolVersion: 5
      })

      await new Promise<void>((resolve) => {
        client!.on("connect", () => {
          resolve()
        })
      })

      client.publish("test/json", JSON.stringify({ data: "test" }), {
        qos: 0,
        properties: {
          contentType: "application/json"
        }
      })

      await server.waitForPublishes(1)

      const publishEvent = server.events.find((e) => e.type === "publish")
      if (publishEvent?.type === "publish") {
        expect(publishEvent.packet.properties?.contentType).toBe("application/json")
      }
    })

    it("handles response topic and correlation data", async () => {
      client = mqtt.connect(server.url, {
        clientId: "request-response-client",
        protocolVersion: 5
      })

      await new Promise<void>((resolve) => {
        client!.on("connect", () => {
          resolve()
        })
      })

      const correlationData = Buffer.from("request-123")

      client.publish("request/topic", "request data", {
        qos: 0,
        properties: {
          responseTopic: "response/topic",
          correlationData
        }
      })

      await server.waitForPublishes(1)

      const publishEvent = server.events.find((e) => e.type === "publish")
      if (publishEvent?.type === "publish") {
        expect(publishEvent.packet.properties?.responseTopic).toBe("response/topic")
        expect(publishEvent.packet.properties?.correlationData).toBeDefined()
      }
    })

    it("handles message expiry interval", async () => {
      client = mqtt.connect(server.url, {
        clientId: "expiry-client",
        protocolVersion: 5
      })

      await new Promise<void>((resolve) => {
        client!.on("connect", () => {
          resolve()
        })
      })

      client.publish("test/expiring", "expiring message", {
        qos: 0,
        properties: {
          messageExpiryInterval: 60
        }
      })

      await server.waitForPublishes(1)

      const publishEvent = server.events.find((e) => e.type === "publish")
      if (publishEvent?.type === "publish") {
        expect(publishEvent.packet.properties?.messageExpiryInterval).toBe(60)
      }
    })
  })
})
