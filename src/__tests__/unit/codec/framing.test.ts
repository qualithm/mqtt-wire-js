/**
 * Stream framing tests.
 */

import { describe, expect, it, vi } from "vitest"

import {
  type FrameResult,
  parsePacketFrame,
  readPacketFrame,
  StreamFramer
} from "../../../codec/framing.js"
import { MAX_PACKET_SIZE } from "../../../constants.js"

describe("readPacketFrame", () => {
  describe("complete packets", () => {
    it("reads a minimal packet (PINGREQ)", () => {
      // PINGREQ: type 12, flags 0, remaining length 0
      const buffer = new Uint8Array([0xc0, 0x00])
      const result = readPacketFrame(buffer, 0)

      expect(result.status).toBe("complete")
      if (result.status === "complete") {
        expect(Array.from(result.packetData)).toEqual([0xc0, 0x00])
        expect(result.bytesConsumed).toBe(2)
      }
    })

    it("reads a packet with payload", () => {
      // PUBLISH: type 3, remaining length 5, payload "hello"
      const buffer = new Uint8Array([0x30, 0x05, 0x68, 0x65, 0x6c, 0x6c, 0x6f])
      const result = readPacketFrame(buffer, 0)

      expect(result.status).toBe("complete")
      if (result.status === "complete") {
        expect(result.bytesConsumed).toBe(7)
      }
    })

    it("reads a packet with multi-byte remaining length", () => {
      // Create a packet with remaining length 128 (requires 2 bytes: 0x80 0x01)
      const payload = new Uint8Array(128)
      const buffer = new Uint8Array([0x30, 0x80, 0x01, ...payload])
      const result = readPacketFrame(buffer, 0)

      expect(result.status).toBe("complete")
      if (result.status === "complete") {
        expect(result.bytesConsumed).toBe(3 + 128) // header + remaining length + payload
      }
    })

    it("reads from offset", () => {
      const buffer = new Uint8Array([0x00, 0x00, 0xc0, 0x00])
      const result = readPacketFrame(buffer, 2)

      expect(result.status).toBe("complete")
      if (result.status === "complete") {
        expect(Array.from(result.packetData)).toEqual([0xc0, 0x00])
      }
    })
  })

  describe("incomplete packets", () => {
    it("returns incomplete for empty buffer", () => {
      const result = readPacketFrame(new Uint8Array([]), 0)
      expect(result.status).toBe("incomplete")
    })

    it("returns incomplete when remaining length is incomplete", () => {
      // First byte says continuation, but no second byte
      const buffer = new Uint8Array([0x30, 0x80])
      const result = readPacketFrame(buffer, 0)
      expect(result.status).toBe("incomplete")
    })

    it("returns incomplete when payload is incomplete", () => {
      // Says 5 bytes of payload, only has 3
      const buffer = new Uint8Array([0x30, 0x05, 0x01, 0x02, 0x03])
      const result = readPacketFrame(buffer, 0)
      expect(result.status).toBe("incomplete")
    })
  })

  describe("errors", () => {
    it("returns error for invalid packet type 0", () => {
      const buffer = new Uint8Array([0x00, 0x00])
      const result = readPacketFrame(buffer, 0)

      expect(result.status).toBe("error")
      if (result.status === "error") {
        expect(result.error.code).toBe("MALFORMED_PACKET")
        expect(result.error.message).toContain("invalid packet type")
      }
    })

    it("returns error for malformed remaining length", () => {
      // All 4 bytes have continuation bit set
      const buffer = new Uint8Array([0x30, 0x80, 0x80, 0x80, 0x80])
      const result = readPacketFrame(buffer, 0)

      expect(result.status).toBe("error")
      if (result.status === "error") {
        expect(result.error.code).toBe("MALFORMED_VARINT")
      }
    })

    it("returns error when packet exceeds max size", () => {
      // Remaining length = 268435455 (max varint), exceeds small max
      const buffer = new Uint8Array([0x30, 0xff, 0xff, 0xff, 0x7f])
      const result = readPacketFrame(buffer, 0, 1000)

      expect(result.status).toBe("error")
      if (result.status === "error") {
        expect(result.error.code).toBe("PACKET_TOO_LARGE")
      }
    })
  })
})

describe("parsePacketFrame", () => {
  it("parses frame information from complete packet", () => {
    // CONNECT packet start: type 1, flags 0, remaining length 12
    const buffer = new Uint8Array([0x10, 0x0c])
    const result = parsePacketFrame(buffer)

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.packetType).toBe(1)
      expect(result.value.flags).toBe(0)
      expect(result.value.remainingLength).toBe(12)
      expect(result.value.headerSize).toBe(2)
      expect(result.value.totalSize).toBe(14)
    }
  })

  it("extracts flags correctly", () => {
    // PUBLISH with DUP=1, QoS=2, RETAIN=1: 0x3D = 0011 1101
    const buffer = new Uint8Array([0x3d, 0x00])
    const result = parsePacketFrame(buffer)

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.packetType).toBe(3)
      expect(result.value.flags).toBe(0x0d) // 1101
    }
  })

  it("returns error for empty buffer", () => {
    const result = parsePacketFrame(new Uint8Array([]))

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe("INCOMPLETE")
    }
  })

  it("returns error for invalid packet type 0", () => {
    const result = parsePacketFrame(new Uint8Array([0x00, 0x00])) // Type 0 is invalid

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe("MALFORMED_PACKET")
    }
  })

  it("returns error for malformed remaining length", () => {
    // 5 continuation bytes (invalid per §1.5.5)
    const result = parsePacketFrame(new Uint8Array([0x10, 0x80, 0x80, 0x80, 0x80, 0x80]))

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe("MALFORMED_VARINT")
    }
  })
})

describe("StreamFramer", () => {
  describe("basic operation", () => {
    it("extracts complete packets", () => {
      const framer = new StreamFramer()
      framer.push(new Uint8Array([0xc0, 0x00])) // PINGREQ

      const result = framer.read()

      expect(result.status).toBe("complete")
      if (result.status === "complete") {
        expect(Array.from(result.packetData)).toEqual([0xc0, 0x00])
      }
    })

    it("buffers incomplete packets", () => {
      const framer = new StreamFramer()
      framer.push(new Uint8Array([0x30, 0x05, 0x01, 0x02])) // Incomplete

      let result = framer.read()
      expect(result.status).toBe("incomplete")

      // Complete the packet
      framer.push(new Uint8Array([0x03, 0x04, 0x05]))

      result = framer.read()
      expect(result.status).toBe("complete")
      if (result.status === "complete") {
        expect(result.packetData.length).toBe(7)
      }
    })

    it("handles multiple packets in one chunk", () => {
      const framer = new StreamFramer()
      // Two PINGREQ packets
      framer.push(new Uint8Array([0xc0, 0x00, 0xc0, 0x00]))

      const result1 = framer.read()
      expect(result1.status).toBe("complete")

      const result2 = framer.read()
      expect(result2.status).toBe("complete")

      const result3 = framer.read()
      expect(result3.status).toBe("incomplete")
    })

    it("handles packets split across multiple chunks", () => {
      const framer = new StreamFramer()

      // PUBLISH with 5-byte payload, split into single bytes
      const packet = [0x30, 0x05, 0x01, 0x02, 0x03, 0x04, 0x05]

      for (let i = 0; i < packet.length - 1; i++) {
        framer.push(new Uint8Array([packet[i]]))
        expect(framer.read().status).toBe("incomplete")
      }

      // Last byte completes the packet
      framer.push(new Uint8Array([packet[packet.length - 1]]))
      const result = framer.read()
      expect(result.status).toBe("complete")
    })
  })

  describe("bufferedLength", () => {
    it("tracks buffered bytes", () => {
      const framer = new StreamFramer()

      expect(framer.bufferedLength).toBe(0)

      framer.push(new Uint8Array([0x30, 0x05, 0x01]))
      expect(framer.bufferedLength).toBe(3)

      framer.push(new Uint8Array([0x02, 0x03, 0x04, 0x05]))
      expect(framer.bufferedLength).toBe(7)

      framer.read() // Consume the packet
      expect(framer.bufferedLength).toBe(0)
    })

    it("tracks buffered bytes before consolidation", () => {
      const framer = new StreamFramer()

      // Push multiple chunks without reading (no consolidation yet)
      framer.push(new Uint8Array([0x30]))
      framer.push(new Uint8Array([0x05]))

      // bufferedLength should return totalLength when buffer is null
      expect(framer.bufferedLength).toBe(2)
    })
  })

  describe("compaction", () => {
    it("compacts buffer when more than half consumed", () => {
      const framer = new StreamFramer()

      // Push a large buffer with multiple packets
      // First packet: PINGREQ (2 bytes), then more data
      framer.push(
        new Uint8Array([
          0xc0,
          0x00, // PINGREQ
          0xc0,
          0x00, // PINGREQ
          0xc0,
          0x00, // PINGREQ
          0xc0,
          0x00 // PINGREQ
        ])
      )

      // Read first packet (consumes 2 of 8 bytes = 25%)
      let result = framer.read()
      expect(result.status).toBe("complete")

      // Read second packet (consumes 4 of 8 bytes = 50%)
      result = framer.read()
      expect(result.status).toBe("complete")

      // Read third packet (consumes 6 of 8 bytes = 75% - triggers compaction)
      result = framer.read()
      expect(result.status).toBe("complete")

      // Read fourth packet (should still work after compaction)
      result = framer.read()
      expect(result.status).toBe("complete")

      // No more data
      result = framer.read()
      expect(result.status).toBe("incomplete")
    })
  })

  describe("clear", () => {
    it("clears all buffered data", () => {
      const framer = new StreamFramer()
      framer.push(new Uint8Array([0x30, 0x05, 0x01, 0x02]))

      framer.clear()

      expect(framer.bufferedLength).toBe(0)
      expect(framer.read().status).toBe("incomplete")
    })
  })

  describe("max packet size", () => {
    it("enforces max packet size", () => {
      const framer = new StreamFramer(10) // Max 10 bytes
      // Packet with remaining length 20
      framer.push(new Uint8Array([0x30, 0x14]))

      const result = framer.read()

      expect(result.status).toBe("error")
      if (result.status === "error") {
        expect(result.error.code).toBe("PACKET_TOO_LARGE")
      }
    })
  })

  describe("empty chunks", () => {
    it("ignores empty chunks", () => {
      const framer = new StreamFramer()
      framer.push(new Uint8Array([]))
      expect(framer.bufferedLength).toBe(0)

      framer.push(new Uint8Array([0xc0, 0x00]))
      expect(framer.bufferedLength).toBe(2)
    })
  })

  describe("packet data isolation", () => {
    it("returns copies of packet data", () => {
      const framer = new StreamFramer()
      const original = new Uint8Array([0xc0, 0x00])
      framer.push(original)

      const result = framer.read()
      expect(result.status).toBe("complete")
      if (result.status === "complete") {
        // Modify returned data
        result.packetData[0] = 0xff

        // Push same packet again
        framer.push(new Uint8Array([0xc0, 0x00]))
        const result2 = framer.read()
        expect(result2.status).toBe("complete")
        if (result2.status === "complete") {
          // Should be unaffected
          expect(result2.packetData[0]).toBe(0xc0)
        }
      }
    })
  })

  describe("bufferedLength", () => {
    it("returns 0 for empty framer", () => {
      const framer = new StreamFramer()
      expect(framer.bufferedLength).toBe(0)
    })

    it("returns correct length after push", () => {
      const framer = new StreamFramer()
      framer.push(new Uint8Array([0x30, 0x05, 0x01]))
      expect(framer.bufferedLength).toBe(3)
    })

    it("returns remaining length after partial read", () => {
      const framer = new StreamFramer()
      // Push a complete packet followed by incomplete data
      framer.push(new Uint8Array([0xc0, 0x00, 0x30, 0x05, 0x01]))

      // Read complete packet
      const result = framer.read()
      expect(result.status).toBe("complete")

      // Should have 3 bytes remaining (incomplete packet)
      expect(framer.bufferedLength).toBe(3)
    })

    it("tracks length across multiple pushes", () => {
      const framer = new StreamFramer()
      framer.push(new Uint8Array([0x30]))
      framer.push(new Uint8Array([0x05]))
      framer.push(new Uint8Array([0x01, 0x02]))
      expect(framer.bufferedLength).toBe(4)
    })
  })

  describe("compaction", () => {
    it("compacts buffer after consuming more than half", () => {
      const framer = new StreamFramer()

      // Push multiple small packets
      for (let i = 0; i < 10; i++) {
        framer.push(new Uint8Array([0xc0, 0x00])) // PINGREQ
      }

      // Read all packets
      for (let i = 0; i < 10; i++) {
        const result = framer.read()
        expect(result.status).toBe("complete")
      }

      // Buffer should be empty and compacted
      expect(framer.bufferedLength).toBe(0)
    })

    it("handles large packet followed by small packet", () => {
      const framer = new StreamFramer()

      // Create a larger packet (PUBLISH with data)
      const largePacket = new Uint8Array(100)
      largePacket[0] = 0x30 // PUBLISH QoS 0
      largePacket[1] = 98 // remaining length
      largePacket[2] = 0x00
      largePacket[3] = 0x04
      largePacket[4] = 0x74 // t
      largePacket[5] = 0x65 // e
      largePacket[6] = 0x73 // s
      largePacket[7] = 0x74 // t
      largePacket[8] = 0x00 // empty properties for 5.0
      // Rest is payload

      framer.push(largePacket)
      framer.push(new Uint8Array([0xc0, 0x00])) // PINGREQ

      // Read both packets
      let result = framer.read()
      expect(result.status).toBe("complete")

      result = framer.read()
      expect(result.status).toBe("complete")

      expect(framer.bufferedLength).toBe(0)
    })
  })
})

/** A PUBLISH frame of exactly `totalSize` bytes, with a patterned payload. */
function publishFrame(totalSize: number): Uint8Array {
  let lengthBytes = 1
  while (lengthBytes < 4 && totalSize - 1 - lengthBytes >= 128 ** lengthBytes) {
    lengthBytes++
  }
  let remaining = totalSize - 1 - lengthBytes
  const frame = new Uint8Array(totalSize)
  frame[0] = 0x30
  for (let i = 1; i <= lengthBytes; i++) {
    frame[i] = (remaining & 0x7f) | (i < lengthBytes ? 0x80 : 0)
    remaining = Math.floor(remaining / 128)
  }
  for (let i = 1 + lengthBytes; i < totalSize; i++) {
    frame[i] = i % 251
  }
  return frame
}

/** Pushes each chunk, reading every complete packet after each push. */
function frameAll(framer: StreamFramer, chunks: Uint8Array[]): Uint8Array[] {
  const packets: Uint8Array[] = []
  for (const chunk of chunks) {
    framer.push(chunk)
    for (let result = framer.read(); result.status !== "incomplete"; result = framer.read()) {
      if (result.status === "error") {
        throw new Error(result.error.message)
      }
      packets.push(result.packetData)
    }
  }
  return packets
}

/** Splits `bytes` into 1-byte chunks. */
function bytewise(bytes: Uint8Array): Uint8Array[] {
  return Array.from({ length: bytes.length }, (_, i) => bytes.subarray(i, i + 1))
}

/**
 * Runs `fn` while counting the bytes typed arrays copy through `set`, `slice`
 * and `copyWithin`, and the calls to those and to `subarray`.
 */
function countCopies(fn: () => void): { bytes: number; calls: number } {
  const proto = Object.getPrototypeOf(Uint8Array.prototype) as Uint8Array
  const set = vi.spyOn(proto, "set")
  const slice = vi.spyOn(proto, "slice")
  const copyWithin = vi.spyOn(proto, "copyWithin")
  const subarray = vi.spyOn(proto, "subarray")
  try {
    fn()
    const setBytes = set.mock.calls.reduce((sum, [source]) => sum + source.length, 0)
    const sliceBytes = slice.mock.results.reduce(
      (sum, { value }) => sum + (value as Uint8Array).length,
      0
    )
    const movedBytes = copyWithin.mock.calls.reduce(
      (sum, [, begin, end], i) =>
        sum + (end ?? (copyWithin.mock.contexts[i] as Uint8Array).length) - begin,
      0
    )
    return {
      bytes: setBytes + sliceBytes + movedBytes,
      calls:
        set.mock.calls.length +
        slice.mock.calls.length +
        copyWithin.mock.calls.length +
        subarray.mock.calls.length
    }
  } finally {
    for (const spy of [set, slice, copyWithin, subarray]) {
      spy.mockRestore()
    }
  }
}

describe("StreamFramer reassembly cost", () => {
  it("copies a maximum-size packet trickled 1 byte at a time linearly in its size", () => {
    const copied = new Map<number, number>()
    for (const size of [64 * 1024, 256 * 1024]) {
      const packet = publishFrame(size)
      const chunks = bytewise(packet)
      const framer = new StreamFramer(size)
      let packets: Uint8Array[] = []

      const { bytes } = countCopies(() => {
        packets = frameAll(framer, chunks)
      })

      expect(packets).toHaveLength(1)
      expect(packets[0]).toEqual(packet)
      expect(framer.bufferedLength).toBe(0)
      // Each byte is copied in once and out once; growth adds less than that again.
      expect(bytes).toBeGreaterThanOrEqual(2 * size)
      expect(bytes).toBeLessThanOrEqual(4 * size)
      copied.set(size, bytes)
    }
    // Quadrupling the packet quadruples the copying (quadratic would be 16x).
    expect(copied.get(256 * 1024)! / copied.get(64 * 1024)!).toBeLessThan(5)
  })

  it("copies nothing on read while fewer bytes than the declared packet are buffered", () => {
    const packet = publishFrame(1000)
    const framer = new StreamFramer()
    framer.push(packet.subarray(0, 10))
    expect(framer.read().status).toBe("incomplete")

    const chunks = bytewise(packet.subarray(10, 110))
    const results = new Set<FrameResult>()
    const counts = countCopies(() => {
      for (const chunk of chunks) {
        framer.push(chunk)
        results.add(framer.read())
      }
    })

    // Every incomplete read returns the same object: none is allocated.
    expect([...results]).toEqual([{ status: "incomplete" }])

    // Only each push's own 1-byte copy in: no merge, re-slice or view per read.
    expect(counts).toEqual({ bytes: 100, calls: 100 })
    framer.push(packet.subarray(110))
    const result = framer.read()
    expect(result.status).toBe("complete")
    if (result.status === "complete") {
      expect(result.packetData).toEqual(packet)
    }
  })
})

describe("StreamFramer chunk boundaries", () => {
  const stream = new Uint8Array([
    ...[0xc0, 0x00], // PINGREQ
    ...publishFrame(203), // 2-byte remaining length
    ...[0xe0, 0x00] // DISCONNECT
  ])
  const expected = [stream.slice(0, 2), stream.slice(2, 205), stream.slice(205)]

  it("reassembles packets split at every byte boundary", () => {
    for (let split = 0; split <= stream.length; split++) {
      const packets = frameAll(new StreamFramer(), [
        stream.subarray(0, split),
        stream.subarray(split)
      ])
      expect(packets).toEqual(expected)
    }
  })

  it("reassembles packets trickled 1 byte at a time", () => {
    expect(frameAll(new StreamFramer(), bytewise(stream))).toEqual(expected)
  })

  it("returns every packet in one chunk and keeps the partial tail for the next", () => {
    const framer = new StreamFramer()
    const packets = frameAll(framer, [stream.subarray(0, 100)])
    expect(packets).toEqual([expected[0]])
    expect(framer.bufferedLength).toBe(98)

    expect(frameAll(framer, [stream.subarray(100)])).toEqual(expected.slice(1))
    expect(framer.bufferedLength).toBe(0)
  })

  it("keeps a returned packet intact while later pushes reuse the buffer", () => {
    const framer = new StreamFramer()
    // 124 PINGREQs and the first 2 bytes of a 5-byte PUBLISH fill 250 bytes.
    const pings = new Uint8Array(248).fill(0).map((_, i) => (i % 2 === 0 ? 0xc0 : 0x00))
    const first = frameAll(framer, [new Uint8Array([...pings, 0x30, 0x03])])
    expect(first).toHaveLength(124)

    // Sliding the tail to the front must not touch the packets already returned.
    const rest = frameAll(framer, [new Uint8Array([0x00, 0x01, 0x61, 0xc0, 0x00, 0xe0, 0x00])])
    expect(rest).toEqual([
      new Uint8Array([0x30, 0x03, 0x00, 0x01, 0x61]),
      new Uint8Array([0xc0, 0x00]),
      new Uint8Array([0xe0, 0x00])
    ])
    expect(first.every((p) => p[0] === 0xc0 && p[1] === 0x00)).toBe(true)
  })
})

describe("StreamFramer oversize packets", () => {
  it("rejects an oversize packet once its trickled header declares the size", () => {
    const framer = new StreamFramer(100)
    framer.push(new Uint8Array([0x30]))
    expect(framer.read().status).toBe("incomplete")
    framer.push(new Uint8Array([0xc8])) // remaining length continues
    expect(framer.read().status).toBe("incomplete")
    framer.push(new Uint8Array([0x01])) // remaining length 200

    const result = framer.read()
    expect(result.status).toBe("error")
    if (result.status === "error") {
      expect(result.error.code).toBe("PACKET_TOO_LARGE")
      expect(result.error.message).toBe("packet size 203 exceeds maximum 100")
    }
    expect(framer.bufferedLength).toBe(3)
  })

  it("rejects an oversize packet without buffering its body", () => {
    const framer = new StreamFramer(1024)
    const oversize = publishFrame(64 * 1024)
    const chunks = bytewise(oversize)

    let error: string | undefined
    for (const chunk of chunks) {
      framer.push(chunk)
      const result = framer.read()
      if (result.status === "error") {
        error = result.error.code
        break
      }
    }

    expect(error).toBe("PACKET_TOO_LARGE")
    expect(framer.bufferedLength).toBe(4)
  })

  it("accepts a packet of exactly the maximum size trickled 1 byte at a time", () => {
    const packet = publishFrame(1024)
    expect(frameAll(new StreamFramer(1024), bytewise(packet))).toEqual([packet])
  })

  it("keeps the unread tail when a large buffer shrinks after its packet", () => {
    const large = publishFrame(100 * 1024)
    const framer = new StreamFramer()
    const first = frameAll(framer, [new Uint8Array([...large, 0x30, 0x03, 0x00])])
    expect(first).toEqual([large])
    expect(framer.bufferedLength).toBe(3)

    expect(frameAll(framer, [new Uint8Array([0x01, 0x61, 0xc0, 0x00])])).toEqual([
      new Uint8Array([0x30, 0x03, 0x00, 0x01, 0x61]),
      new Uint8Array([0xc0, 0x00])
    ])
  })
})

describe("packet size cap", () => {
  it.each([Number.NaN, 0, 1, -1, 1.5, MAX_PACKET_SIZE + 1, Number.POSITIVE_INFINITY])(
    "refuses a cap of %s",
    (cap) => {
      expect(() => new StreamFramer(cap)).toThrow(RangeError)
      expect(() => readPacketFrame(new Uint8Array([0xc0, 0x00]), 0, cap)).toThrow(RangeError)
    }
  )

  it("frames a header for the largest remaining length under the default cap", () => {
    const framer = new StreamFramer()
    framer.push(new Uint8Array([0x30, 0xff, 0xff, 0xff, 0x7f]))
    expect(framer.read().status).toBe("incomplete")
    expect(readPacketFrame(new Uint8Array([0x30, 0xff, 0xff, 0xff, 0x7f]), 0).status).toBe(
      "incomplete"
    )
  })

  it("cites the receiver's Maximum Packet Size for an oversize packet", () => {
    const result = readPacketFrame(new Uint8Array([0x30, 0x05]), 0, 4)
    expect(result.status).toBe("error")
    if (result.status === "error") {
      expect(result.error.specRef).toBe("§3.2.2.3.6, §4.13")
    }
  })
})
