import { describe, expect, it, vi } from "vitest"

import { EncodeError } from "../../../codec/errors.js"
import { PacketType } from "../../../constants.js"
import { defaultConnackReturnCode311, encodePacket } from "../../../packets/encode.js"
import type { ConnackPacket, ConnectPacket } from "../../../packets/types.js"
import type { MqttWireOptions } from "../../../state/types.js"
import type { ProtocolVersion } from "../../../types.js"
import { MqttWire, ProtocolError } from "../../../wire.js"

describe("defaultConnackReturnCode311", () => {
  it.each([
    [0x00, 0],
    [0x84, 1],
    [0x85, 2],
    [0x86, 4],
    [0x87, 5],
    [0x8a, 5],
    [0x8c, 5],
    [0x80, 3],
    [0x88, 3],
    [0x9c, 3],
    [0x9d, 3],
    [0x9f, 3]
  ])("maps reason code %i to return code %i", (reasonCode, returnCode) => {
    expect(defaultConnackReturnCode311(reasonCode)).toBe(returnCode)
  })
})

describe("encodePacket connackReturnCode311", () => {
  const refusal: ConnackPacket = {
    type: PacketType.CONNACK,
    sessionPresent: false,
    reasonCode: 0x9f
  }

  it("uses the chosen code for a 3.1.1 refusal", () => {
    expect([...encodePacket(refusal, "3.1.1", { connackReturnCode311: () => 5 })]).toEqual([
      0x20, 0x02, 0x00, 0x05
    ])
  })

  it("always sends 0 for a success", () => {
    const accepted: ConnackPacket = { ...refusal, reasonCode: 0x00 }
    expect([...encodePacket(accepted, "3.1.1", { connackReturnCode311: () => 5 })]).toEqual([
      0x20, 0x02, 0x00, 0x00
    ])
  })

  it.each([0, 6, 1.5])("refuses a chosen code of %s", (code) => {
    expect(() => encodePacket(refusal, "3.1.1", { connackReturnCode311: () => code })).toThrow(
      EncodeError
    )
  })
})

/** Connect on `version` and return the CONNACK bytes sent. */
async function connackBytes(
  version: ProtocolVersion,
  onConnect: () => ConnackPacket,
  options: MqttWireOptions = {}
): Promise<number[]> {
  const sent: Uint8Array[] = []
  const wire = new MqttWire(
    {
      onSend: vi.fn(async (data: Uint8Array) => {
        sent.push(data)
        return Promise.resolve()
      }),
      onConnect
    },
    options
  )
  const connect: ConnectPacket = {
    type: PacketType.CONNECT,
    protocolVersion: version,
    clientId: "device-1",
    cleanStart: true,
    keepAlive: 30
  }
  await wire.receive(encodePacket(connect, version))
  return [...sent[0]]
}

const refuse = (reasonCode: ConnackPacket["reasonCode"]) => (): ConnackPacket => ({
  type: PacketType.CONNACK,
  sessionPresent: false,
  reasonCode
})

const fail = (): ConnackPacket => {
  throw new Error("backend down")
}

/** Throttle and faults as 5 (not authorized), redirects kept as 3. */
const choose = (code: number): number =>
  code === 0x9c || code === 0x9d
    ? 3
    : code === 0x9f || code === 0x80
      ? 5
      : defaultConnackReturnCode311(code)

describe("MqttWire connackReturnCode311", () => {
  it("sends 3 for a refusal and for a hook throw by default", async () => {
    expect(await connackBytes("3.1.1", refuse(0x9f))).toEqual([0x20, 0x02, 0x00, 0x03])
    expect(await connackBytes("3.1.1", fail)).toEqual([0x20, 0x02, 0x00, 0x03])
  })

  it("sends the chosen code for a refusal", async () => {
    const bytes = await connackBytes("3.1.1", refuse(0x9f), { connackReturnCode311: choose })
    expect(bytes).toEqual([0x20, 0x02, 0x00, 0x05])
  })

  it("sends the chosen code when the hook throws", async () => {
    const bytes = await connackBytes("3.1.1", fail, { connackReturnCode311: choose })
    expect(bytes).toEqual([0x20, 0x02, 0x00, 0x05])
  })

  it("sends the chosen code for a thrown ProtocolError", async () => {
    const redirect = (): ConnackPacket => {
      throw new ProtocolError("use another server", 0x9d)
    }
    const bytes = await connackBytes("3.1.1", redirect, { connackReturnCode311: choose })
    expect(bytes).toEqual([0x20, 0x02, 0x00, 0x03])
  })

  it("falls back to the default table for a code outside 1 to 5", async () => {
    const bytes = await connackBytes("3.1.1", refuse(0x87), { connackReturnCode311: () => 9 })
    expect(bytes).toEqual([0x20, 0x02, 0x00, 0x05])
  })

  it("falls back to the default table when the chooser throws", async () => {
    const throws = (): number => {
      throw new Error("chooser fault")
    }
    const bytes = await connackBytes("3.1.1", refuse(0x87), { connackReturnCode311: throws })
    expect(bytes).toEqual([0x20, 0x02, 0x00, 0x05])
  })

  it("falls back to the default table for a NaN", async () => {
    const bytes = await connackBytes("3.1.1", fail, { connackReturnCode311: () => Number.NaN })
    expect(bytes).toEqual([0x20, 0x02, 0x00, 0x03])
  })

  it.each([
    [0x84, 1],
    [0x85, 2]
  ])(
    "keeps the code the specification fixes for reason code %i",
    async (reasonCode, returnCode) => {
      const bytes = await connackBytes("3.1.1", refuse(reasonCode as ConnackPacket["reasonCode"]), {
        connackReturnCode311: () => 5
      })
      expect(bytes).toEqual([0x20, 0x02, 0x00, returnCode])
    }
  )

  it("keeps 2 for an empty client ID without clean session, refused before the hook", async () => {
    const sent: Uint8Array[] = []
    const wire = new MqttWire(
      {
        onSend: vi.fn(async (data: Uint8Array) => {
          sent.push(data)
          return Promise.resolve()
        }),
        onConnect: refuse(0x00)
      },
      { connackReturnCode311: () => 5 }
    )
    const connect: ConnectPacket = {
      type: PacketType.CONNECT,
      protocolVersion: "3.1.1",
      clientId: "",
      cleanStart: false,
      keepAlive: 30
    }
    await wire.receive(encodePacket(connect, "3.1.1"))
    expect([...sent[0]]).toEqual([0x20, 0x02, 0x00, 0x02])
  })

  it("leaves a 5.0 refusal's reason code as it is", async () => {
    const bytes = await connackBytes("5.0", refuse(0x9f), { connackReturnCode311: () => 5 })
    expect(bytes.slice(0, 4)).toEqual([0x20, 0x03, 0x00, 0x9f])
  })
})
