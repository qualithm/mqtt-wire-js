/**
 * Stream framing for MQTT packet reassembly.
 *
 * Handles accumulation of bytes from a transport stream and extraction
 * of complete MQTT packets. Supports arbitrary chunk boundaries.
 *
 * @packageDocumentation
 */

import { MAX_PACKET_SIZE } from "../constants.js"
import { decodeError, type DecodeResult, err, ok } from "../types.js"
import { BinaryReader } from "./reader.js"
import { hasCompleteVariableByteInteger } from "./varint.js"

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

/**
 * Result of attempting to read a packet frame from the buffer.
 */
export type FrameResult =
  | {
      /** Frame was successfully extracted. */
      status: "complete"
      /** The complete packet data. */
      packetData: Uint8Array
      /** Number of bytes consumed from the buffer. */
      bytesConsumed: number
    }
  | {
      /** More data needed to complete the frame. */
      status: "incomplete"
    }
  | {
      /** Frame parsing failed with an error. */
      status: "error"
      /** The decode error with details. */
      error: ReturnType<typeof decodeError>
    }

/**
 * Packet frame information extracted from the fixed header.
 */
export type PacketFrame = {
  /** Packet type (1-15) from fixed header */
  packetType: number
  /** Flags from fixed header (lower 4 bits) */
  flags: number
  /** Remaining length from fixed header */
  remainingLength: number
  /** Total header size (1 byte + variable length integer) */
  headerSize: number
  /** Total packet size (header + remaining length) */
  totalSize: number
}

/** Shared result for "more data needed", so polling a partial packet allocates nothing. */
const INCOMPLETE: Extract<FrameResult, { status: "incomplete" }> = Object.freeze({
  status: "incomplete"
})

// -----------------------------------------------------------------------------
// Frame Parsing
// -----------------------------------------------------------------------------

/**
 * Checks a packet size cap: a safe integer from 2, the smallest packet, to
 * `MAX_PACKET_SIZE`.
 *
 * @param maxPacketSize - The cap, in bytes, header included
 * @throws {RangeError} when the cap is outside that range or not an integer
 */
function checkMaxPacketSize(maxPacketSize: number): void {
  if (
    !Number.isSafeInteger(maxPacketSize) ||
    maxPacketSize < 2 ||
    maxPacketSize > MAX_PACKET_SIZE
  ) {
    throw new RangeError(
      `maxPacketSize must be an integer from 2 to ${String(MAX_PACKET_SIZE)}, got ${String(maxPacketSize)}`
    )
  }
}

/**
 * Attempts to read a packet frame from a buffer.
 *
 * Returns frame information if a complete packet is available,
 * or indicates if more data is needed or an error occurred.
 *
 * @param buffer - The buffer to read from
 * @param offset - Starting offset in the buffer
 * @param maxPacketSize - Maximum allowed packet size, header included (default: spec max)
 * @returns Frame result indicating complete, incomplete, or error
 * @throws {RangeError} when `maxPacketSize` isn't an integer from 2 to `MAX_PACKET_SIZE`
 */
export function readPacketFrame(
  buffer: Uint8Array,
  offset: number,
  maxPacketSize = MAX_PACKET_SIZE
): FrameResult {
  checkMaxPacketSize(maxPacketSize)
  const header = readFrameHeader(buffer, offset, maxPacketSize)
  if (header.status !== "header") {
    return header
  }
  const { totalSize } = header

  // Check if we have the complete packet
  if (offset + totalSize > buffer.length) {
    return INCOMPLETE
  }

  // Extract the complete packet data
  const packetData = buffer.subarray(offset, offset + totalSize)

  return {
    status: "complete",
    packetData,
    bytesConsumed: totalSize
  }
}

/** Result of reading a fixed header: the packet's total size once it is known. */
type FrameHeaderResult =
  | { status: "header"; totalSize: number }
  | Extract<FrameResult, { status: "incomplete" | "error" }>

/**
 * Reads the fixed header at `offset` and checks the declared packet size
 * against the cap, without needing the rest of the packet.
 */
function readFrameHeader(
  buffer: Uint8Array,
  offset: number,
  maxPacketSize: number
): FrameHeaderResult {
  // Need at least 2 bytes (fixed header byte + at least 1 remaining length byte)
  if (offset >= buffer.length) {
    return INCOMPLETE
  }

  // Check if we have a complete variable byte integer for remaining length
  if (!hasCompleteVariableByteInteger(buffer, offset + 1)) {
    return INCOMPLETE
  }

  const frame = parsePacketFrame(buffer, offset)
  if (!frame.ok) {
    return { status: "error", error: frame.error }
  }
  const { totalSize } = frame.value

  // Check packet size limit
  if (totalSize > maxPacketSize) {
    return {
      status: "error",
      error: decodeError(
        "PACKET_TOO_LARGE",
        `packet size ${String(totalSize)} exceeds maximum ${String(maxPacketSize)}`,
        "§3.2.2.3.6, §4.13",
        offset
      )
    }
  }

  return { status: "header", totalSize }
}

/** A packet's fixed header: its type, its flags and the length of the rest. */
export type FixedHeader = {
  packetType: number
  flags: number
  remainingLength: number
}

/**
 * Reads a fixed header at the reader's position: the one place the type byte
 * and remaining length are parsed. It doesn't check the type, so a caller can
 * report a truncated packet as incomplete before refusing its type.
 *
 * @param reader - Reader positioned at the packet's first byte
 * @returns The header, with the reader moved past it, or an error
 */
export function readFixedHeader(reader: BinaryReader): DecodeResult<FixedHeader> {
  const byte1 = reader.readUint8()
  if (!byte1.ok) {
    return byte1
  }

  const remainingLength = reader.readVariableByteInteger()
  if (!remainingLength.ok) {
    return remainingLength
  }

  return ok({
    packetType: (byte1.value >> 4) & 0x0f,
    flags: byte1.value & 0x0f,
    remainingLength: remainingLength.value
  })
}

/**
 * Parses packet frame information from a complete packet.
 *
 * Unlike {@link readPacketFrame}, this assumes the packet is complete
 * and returns structured frame information.
 *
 * @param buffer - Buffer containing a complete packet
 * @param offset - Starting offset
 * @returns Decoded frame information or error
 */
export function parsePacketFrame(buffer: Uint8Array, offset = 0): DecodeResult<PacketFrame> {
  if (offset >= buffer.length) {
    return err(decodeError("INCOMPLETE", "no bytes for packet frame"))
  }

  const firstByte = buffer[offset]
  const packetType = (firstByte >> 4) & 0x0f

  if (packetType < 1 || packetType > 15) {
    return err(
      decodeError(
        "MALFORMED_PACKET",
        `invalid packet type: ${String(packetType)}`,
        "§2.1.2",
        offset
      )
    )
  }

  const reader = new BinaryReader(buffer, offset)
  const header = readFixedHeader(reader)
  if (!header.ok) {
    return header
  }

  const { flags, remainingLength } = header.value
  const headerSize = reader.offset - offset
  const totalSize = headerSize + remainingLength

  return ok({
    packetType,
    flags,
    remainingLength,
    headerSize,
    totalSize
  })
}

// -----------------------------------------------------------------------------
// Packet Arrival
// -----------------------------------------------------------------------------

/** Longest fixed header: 1 type byte plus a 4-byte remaining length. */
const MAX_FIXED_HEADER_SIZE = 5

/**
 * Follows packet boundaries through a byte stream, keeping none of the bytes,
 * to tell when a chunk completes a packet. `StreamFramer` finds that out only
 * once the chunk is handled, which may be long after it arrived.
 */
export class PacketArrivals {
  /** Bytes of the fixed header seen so far; 0 between packets and in a body. */
  private headerBytes = 0
  private remainingLength = 0
  private multiplier = 1
  /** Bytes of the current packet's body still to come. */
  private body = 0
  /** The stream had a malformed length, so no boundary after it is known. */
  private lost = false

  /**
   * Follow one chunk.
   *
   * @param chunk - The bytes, in arrival order
   * @returns Whether the chunk holds the last byte of at least one packet
   */
  push(chunk: Uint8Array): boolean {
    let completed = false
    let offset = 0
    while (offset < chunk.length && !this.lost) {
      if (this.body > 0) {
        const taken = Math.min(this.body, chunk.length - offset)
        this.body -= taken
        offset += taken
        completed ||= this.body === 0
        continue
      }
      const byte = chunk[offset++]
      this.headerBytes++
      if (this.headerBytes === 1) {
        continue // the packet type and flags
      }
      this.remainingLength += (byte & 0x7f) * this.multiplier
      this.multiplier *= 128
      if ((byte & 0x80) === 0) {
        this.body = this.remainingLength
        completed ||= this.body === 0
        this.startHeader()
      } else {
        this.lost = this.headerBytes === MAX_FIXED_HEADER_SIZE
      }
    }
    return completed
  }

  /** Forget the stream, ready for a new one. */
  clear(): void {
    this.startHeader()
    this.body = 0
    this.lost = false
  }

  private startHeader(): void {
    this.headerBytes = 0
    this.remainingLength = 0
    this.multiplier = 1
  }
}

// -----------------------------------------------------------------------------
// Stream Buffer
// -----------------------------------------------------------------------------

/** Smallest receive buffer allocated once data arrives. */
const MIN_CAPACITY = 256

/** An idle receive buffer above this size is released rather than kept. */
const RETAIN_CAPACITY = 64 * 1024

const EMPTY = new Uint8Array(0)

/**
 * A buffer that accumulates chunks and extracts complete packets.
 *
 * This class handles the complexity of MQTT framing over a byte stream:
 * - Accumulates incoming chunks in one growable buffer, so reassembling a
 *   packet costs time linear in its size however it is split
 * - Rejects a packet whose declared size exceeds the cap as soon as its fixed
 *   header is buffered
 * - Returns each packet as its own copy, so a later push never changes it
 *
 * @example
 * ```ts
 * const framer = new StreamFramer()
 *
 * // Receive chunks from transport
 * for (const chunk of chunks) {
 *   framer.push(chunk)
 *
 *   // Extract all complete packets
 *   while (true) {
 *     const result = framer.read()
 *     if (result.status === 'incomplete') break
 *     if (result.status === 'error') throw new Error(result.error.message)
 *
 *     handlePacket(result.packetData)
 *   }
 * }
 * ```
 */
export class StreamFramer {
  /** Owned receive buffer; live bytes are `[start, end)`. */
  private buffer: Uint8Array = EMPTY
  private start = 0
  private end = 0
  /** Total size of the packet at `start` once its fixed header is parsed, else 0. */
  private needed = 0
  private readonly maxPacketSize: number

  /**
   * Creates a new stream framer.
   *
   * @param maxPacketSize - Maximum allowed packet size, header included
   * @throws {RangeError} when `maxPacketSize` isn't an integer from 2 to `MAX_PACKET_SIZE`
   */
  constructor(maxPacketSize = MAX_PACKET_SIZE) {
    checkMaxPacketSize(maxPacketSize)
    this.maxPacketSize = maxPacketSize
  }

  /**
   * Gets the number of buffered bytes.
   */
  get bufferedLength(): number {
    return this.end - this.start
  }

  /**
   * Pushes a chunk of data into the buffer.
   *
   * The chunk is copied, so the caller may reuse it afterwards.
   *
   * @param chunk - The data chunk to add
   */
  push(chunk: Uint8Array): void {
    if (chunk.length === 0) {
      return
    }

    if (this.end + chunk.length > this.buffer.length) {
      this.makeRoom(chunk.length)
    }

    this.buffer.set(chunk, this.end)
    this.end += chunk.length
  }

  /**
   * Attempts to read a complete packet from the buffer.
   *
   * If a complete packet is available, it is removed from the buffer
   * and returned as a copy. If not enough data is available, returns
   * incomplete without copying anything. If the data is malformed, or the
   * fixed header declares a packet larger than the maximum, returns an error.
   *
   * @returns Frame result
   */
  read(): FrameResult {
    const buffered = this.end - this.start
    if (buffered === 0 || buffered < this.needed) {
      return INCOMPLETE
    }

    if (this.needed === 0) {
      const headerEnd = Math.min(this.end, this.start + MAX_FIXED_HEADER_SIZE)
      const header = readFrameHeader(
        this.buffer.subarray(this.start, headerEnd),
        0,
        this.maxPacketSize
      )
      if (header.status !== "header") {
        return header
      }
      this.needed = header.totalSize
      if (buffered < this.needed) {
        return INCOMPLETE
      }
    }

    const bytesConsumed = this.needed
    // A copy, not a view: decoded packets keep subarrays of it, and the
    // buffer is overwritten by later pushes.
    const packetData = this.buffer.slice(this.start, this.start + bytesConsumed)
    this.start += bytesConsumed
    this.needed = 0

    const live = this.end - this.start
    if (live === 0) {
      this.start = 0
      this.end = 0
      if (this.buffer.length > RETAIN_CAPACITY) {
        this.buffer = EMPTY
      }
    } else if (this.buffer.length > RETAIN_CAPACITY && live * 4 <= this.buffer.length) {
      // Shrink once a large packet is gone, so it doesn't pin its buffer.
      const shrunk = new Uint8Array(Math.max(MIN_CAPACITY, live * 2))
      shrunk.set(this.buffer.subarray(this.start, this.end))
      this.buffer = shrunk
      this.start = 0
      this.end = live
    }

    return {
      status: "complete",
      packetData,
      bytesConsumed
    }
  }

  /**
   * Clears all buffered data.
   */
  clear(): void {
    this.buffer = EMPTY
    this.start = 0
    this.end = 0
    this.needed = 0
  }

  /**
   * Makes room for `incoming` more bytes after `end`.
   *
   * Live bytes slide to the front only when the consumed prefix is at least as
   * long as them, and otherwise the buffer at least doubles, so the bytes
   * moved stay linear in the bytes pushed.
   */
  private makeRoom(incoming: number): void {
    const live = this.end - this.start
    const required = live + incoming

    if (this.start >= live && required <= this.buffer.length) {
      this.buffer.copyWithin(0, this.start, this.end)
    } else {
      const doubled = Math.max(MIN_CAPACITY, this.buffer.length * 2)
      const capacity = Math.max(required, Math.min(doubled, this.maxPacketSize + incoming))
      const grown = new Uint8Array(capacity)
      grown.set(this.buffer.subarray(this.start, this.end))
      this.buffer = grown
    }

    this.start = 0
    this.end = live
  }
}
