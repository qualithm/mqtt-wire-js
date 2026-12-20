import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { MAX_PACKET_SIZE, PacketType } from "../../../constants.js"
import { encodePacket } from "../../../packets/encode.js"
import type { ConnackPacket, ConnectPacket } from "../../../packets/types.js"
import type { LifecycleHooks, MqttWireOptions } from "../../../state/types.js"
import { MqttWire } from "../../../wire.js"

const hooks: LifecycleHooks = {
  onSend: vi.fn(async () => Promise.resolve()),
  onConnect: (): ConnackPacket => ({
    type: PacketType.CONNACK,
    sessionPresent: false,
    reasonCode: 0x00
  })
}

const options: MqttWireOptions = { topicAliasMaximum: 10 }

function connect(version: "3.1.1" | "5.0"): Uint8Array {
  const packet: ConnectPacket = {
    type: PacketType.CONNECT,
    protocolVersion: version,
    clientId: "device-1",
    cleanStart: true,
    keepAlive: 30,
    ...(version === "5.0" && {
      properties: { receiveMaximum: 5, maximumPacketSize: 1024, topicAliasMaximum: 4 }
    })
  }
  return encodePacket(packet, version)
}

/**
 * The wire's own fields, less two that differ on purpose: the reset counter,
 * and the CONNECT deadline, which a new wire starts and a reset one starts on
 * its next `receive()`.
 */
function fields(wire: MqttWire): Record<string, unknown> {
  const {
    generation: _generation,
    connectTimer: _connectTimer,
    ...rest
  } = wire as unknown as Record<string, unknown>
  return Object.fromEntries(Object.entries(rest).map(([key, value]) => [key, comparable(value)]))
}

/**
 * Runtime objects whose internals differ between two equal instances on some
 * engines (Deno's promises and abort controllers) compare by kind and state.
 */
function comparable(value: unknown): unknown {
  if (value instanceof Promise) {
    return "Promise"
  }
  if (value instanceof AbortController) {
    return { aborted: value.signal.aborted }
  }
  return value
}

describe("MqttWire reset()", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it.each(["5.0", "3.1.1"] as const)(
    "leaves a wire equal to a new one after an MQTT %s session",
    async (version) => {
      const used = new MqttWire(hooks, options)
      await used.receive(connect(version))
      expect(used.isConnected).toBe(true)
      // PINGREQ, so the ping rate window has state to clear.
      await used.receive(new Uint8Array([0xc0, 0x00]))

      used.reset()
      await Promise.resolve()

      expect(fields(used)).toEqual(fields(new MqttWire(hooks, options)))
    }
  )

  it("forgets the protocol version of the session it ended", async () => {
    const wire = new MqttWire(hooks, options)
    await wire.receive(connect("3.1.1"))
    wire.reset()

    expect(wire.version).toBe("5.0")
  })
})

describe("MqttWire maximumPacketSize", () => {
  it.each([Number.NaN, 0, 1, -1, 1.5, MAX_PACKET_SIZE + 1])(
    "throws a RangeError for %s",
    (value) => {
      expect(() => new MqttWire(hooks, { maximumPacketSize: value })).toThrow(RangeError)
    }
  )

  it.each([2, 1024, MAX_PACKET_SIZE, Number.POSITIVE_INFINITY])("accepts %s", (value) => {
    expect(() => new MqttWire(hooks, { maximumPacketSize: value })).not.toThrow()
  })

  it("frames a header for the largest remaining length under the defaults", async () => {
    const onError = vi.fn()
    const onSend = vi.fn(async () => Promise.resolve())
    const wire = new MqttWire({ ...hooks, onSend, onError })
    await wire.receive(connect("5.0"))
    onSend.mockClear()

    // PUBLISH QoS 0 declaring a 268,435,455-byte remaining length: legal, so the
    // wire waits for the body rather than refusing it as too large.
    await wire.receive(new Uint8Array([0x30, 0xff, 0xff, 0xff, 0x7f]))

    expect(onError).not.toHaveBeenCalled()
    expect(onSend).not.toHaveBeenCalled()
    expect(wire.isConnected).toBe(true)
  })
})
