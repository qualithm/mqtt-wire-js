import fc from "fast-check"
import { describe, expect, it } from "vitest"

import { PacketArrivals, StreamFramer } from "../../../codec/framing.js"
import { encodePacket } from "../../../packets/encode.js"
import { arbMqttPacket, arbWithChunkSplits } from "../../../testing/generators.js"

describe("PacketArrivals", () => {
  it("sees a packet complete in the chunk where StreamFramer reads it", () => {
    const stream = arbWithChunkSplits(
      fc.array(arbMqttPacket, { minLength: 1, maxLength: 4 }),
      (packets) => {
        const bytes = packets.flatMap((packet) => [...encodePacket(packet)])
        return new Uint8Array(bytes)
      }
    )
    fc.assert(
      fc.property(stream, ({ chunks }) => {
        const arrivals = new PacketArrivals()
        const framer = new StreamFramer()
        for (const chunk of chunks) {
          framer.push(chunk)
          let completed = false
          while (framer.read().status === "complete") {
            completed = true
          }
          expect(arrivals.push(chunk)).toBe(completed)
        }
      })
    )
  })

  it("sees no packet after a malformed remaining length until cleared", () => {
    const arrivals = new PacketArrivals()
    expect(arrivals.push(new Uint8Array([0xc0, 0x80, 0x80, 0x80, 0x80]))).toBe(false)
    expect(arrivals.push(new Uint8Array([0xc0, 0x00]))).toBe(false)

    arrivals.clear()
    expect(arrivals.push(new Uint8Array([0xc0, 0x00]))).toBe(true)
  })
})
