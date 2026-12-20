import { describe, expect, it, vi } from "vitest"

import { PacketType } from "../../../constants.js"
import { decodePacket } from "../../../packets/decode.js"
import { encodePacket } from "../../../packets/encode.js"
import type { ConnackPacket, ConnectPacket } from "../../../packets/types.js"
import type { MqttWireOptions } from "../../../state/types.js"
import type { ProtocolVersion } from "../../../types.js"
import { MqttWire } from "../../../wire.js"

/** Connect with a hook that returns `answer`, and decode the CONNACK sent. */
async function connackFor(
  version: ProtocolVersion,
  connect: Partial<ConnectPacket>,
  answer: Partial<ConnackPacket>,
  options: MqttWireOptions = {}
): Promise<ConnackPacket> {
  const sent: Uint8Array[] = []
  const wire = new MqttWire(
    {
      onSend: vi.fn(async (data: Uint8Array) => {
        sent.push(data)
        return Promise.resolve()
      }),
      onConnect: (): ConnackPacket => ({
        type: PacketType.CONNACK,
        sessionPresent: false,
        reasonCode: 0x00,
        ...answer
      })
    },
    options
  )
  const packet: ConnectPacket = {
    type: PacketType.CONNECT,
    protocolVersion: version,
    clientId: "device-1",
    cleanStart: false,
    keepAlive: 30,
    ...connect
  }
  await wire.receive(encodePacket(packet, version))
  const decoded = decodePacket(sent[0], version)
  if (!decoded.ok || decoded.value.packet.type !== PacketType.CONNACK) {
    throw new Error("no CONNACK sent")
  }
  return decoded.value.packet
}

describe.each(["5.0", "3.1.1"] as const)("Session Present on MQTT %s", (version) => {
  it("is 0 on a Clean Start, whatever the hook returns", async () => {
    const connack = await connackFor(version, { cleanStart: true }, { sessionPresent: true })
    expect(connack.sessionPresent).toBe(false)
  })

  it("is 0 on a refusal, whatever the hook returns, and keeps the hook's code", async () => {
    const connack = await connackFor(version, {}, { sessionPresent: true, reasonCode: 0x87 })
    expect(connack.sessionPresent).toBe(false)
    expect(connack.reasonCode).toBe(0x87)
  })

  it("keeps the hook's 1 when the client resumes and is accepted", async () => {
    const connack = await connackFor(version, {}, { sessionPresent: true })
    expect(connack.sessionPresent).toBe(true)
  })
})

describe("Session Expiry Interval", () => {
  const asked = { properties: { sessionExpiryInterval: 3600 } }

  it("tells a 5.0 client that asked for a session that none is kept, by default", async () => {
    const connack = await connackFor("5.0", asked, {})
    expect(connack.properties?.sessionExpiryInterval).toBe(0)
  })

  it("overrides the hook's interval under none", async () => {
    const connack = await connackFor(
      "5.0",
      asked,
      { properties: { sessionExpiryInterval: 60 } },
      { sessionExpiry: "none" }
    )
    expect(connack.properties?.sessionExpiryInterval).toBe(0)
  })

  it("adds nothing when the client asked for no session", async () => {
    const connack = await connackFor("5.0", {}, {})
    expect(connack.properties?.sessionExpiryInterval).toBeUndefined()
  })

  it("drops an interval the hook set when the client asked for none, under none", async () => {
    const connack = await connackFor("5.0", {}, { properties: { sessionExpiryInterval: 60 } })
    expect(connack.properties?.sessionExpiryInterval ?? 0).toBe(0)
  })

  it("adds nothing to a refusal", async () => {
    const connack = await connackFor("5.0", asked, { reasonCode: 0x87 })
    expect(connack.properties?.sessionExpiryInterval).toBeUndefined()
  })

  it("keeps the hook's interval under consumer", async () => {
    const connack = await connackFor(
      "5.0",
      asked,
      { properties: { sessionExpiryInterval: 60 } },
      { sessionExpiry: "consumer" }
    )
    expect(connack.properties?.sessionExpiryInterval).toBe(60)
  })

  it("throws a RangeError for an unknown sessionExpiry", () => {
    expect(
      () =>
        new MqttWire(
          { onSend: async () => Promise.resolve(), onConnect: vi.fn() },
          { sessionExpiry: "server" as never }
        )
    ).toThrow(RangeError)
  })
})
