/**
 * MQTT packet encoder.
 *
 * Encodes typed packet objects into binary format.
 *
 * @packageDocumentation
 */

import { checkRange, EncodeError } from "../codec/errors.js"
import { BinaryWriter } from "../codec/writer.js"
import { MAX_PACKET_ID, MIN_PACKET_ID, PacketType } from "../constants.js"
import {
  AUTH_REASON_CODES,
  CONNACK_REASON_CODES,
  DISCONNECT_REASON_CODES,
  isReasonCodeIn,
  PUBACK_REASON_CODES,
  PUBREL_REASON_CODES,
  type ReasonCode,
  SUBACK_REASON_CODES,
  UNSUBACK_REASON_CODES
} from "../reason-codes.js"
import { PROTOCOL_LEVEL, type ProtocolVersion } from "../types.js"
import {
  buildAuthProperties,
  buildConnackProperties,
  buildConnectProperties,
  buildDisconnectProperties,
  buildPubAckProperties,
  buildPublishProperties,
  buildSubackProperties,
  buildSubscribeProperties,
  buildUnsubackProperties,
  buildUnsubscribeProperties,
  buildWillProperties,
  encodeEmptyProperties,
  encodeProperties
} from "./properties.js"
import type {
  AuthPacket,
  ConnackPacket,
  ConnectPacket,
  DisconnectPacket,
  MqttPacket,
  PingreqPacket,
  PingrespPacket,
  PubackPacket,
  PubcompPacket,
  PublishPacket,
  PubrecPacket,
  PubrelPacket,
  SubackPacket,
  SubscribePacket,
  UnsubackPacket,
  UnsubscribePacket
} from "./types.js"

// -----------------------------------------------------------------------------
// Validation
// -----------------------------------------------------------------------------

/** Throw an `INVALID_PACKET` error unless `valid`. */
function requirePacket(valid: boolean, message: string, specRef: string): void {
  if (!valid) {
    throw new EncodeError("INVALID_PACKET", message, specRef)
  }
}

/** A packet's reason codes, its name, and the section that lists them. */
type ReasonCodeTable = {
  readonly codes: readonly ReasonCode[]
  readonly name: string
  readonly specRef: string
}

const CONNACK_TABLE = { codes: CONNACK_REASON_CODES, name: "connack", specRef: "§3.2.2.2" }
const ACK_TABLES = {
  [PacketType.PUBACK]: { codes: PUBACK_REASON_CODES, name: "puback", specRef: "§3.4.2.1" },
  [PacketType.PUBREC]: { codes: PUBACK_REASON_CODES, name: "pubrec", specRef: "§3.5.2.1" },
  [PacketType.PUBREL]: { codes: PUBREL_REASON_CODES, name: "pubrel", specRef: "§3.6.2.1" },
  [PacketType.PUBCOMP]: { codes: PUBREL_REASON_CODES, name: "pubcomp", specRef: "§3.7.2.1" }
}
const SUBACK_TABLE = { codes: SUBACK_REASON_CODES, name: "suback", specRef: "§3.9.3" }
const UNSUBACK_TABLE = { codes: UNSUBACK_REASON_CODES, name: "unsuback", specRef: "§3.11.3" }
const DISCONNECT_TABLE = {
  codes: DISCONNECT_REASON_CODES,
  name: "disconnect",
  specRef: "§3.14.2.1"
}
const AUTH_TABLE = { codes: AUTH_REASON_CODES, name: "auth", specRef: "§3.15.2.1" }

/**
 * Refuse a reason code the packet's 5.0 table doesn't list. Packets hold 5.0
 * codes at both versions, so a 3.1.1 one is checked before it is mapped.
 */
function requireReasonCode(table: ReasonCodeTable, code: number): void {
  requirePacket(
    isReasonCodeIn(table.codes, code),
    `reasonCode ${String(code)} is not valid in ${table.name}`,
    table.specRef
  )
}

/** Write a packet identifier, which is never 0 [MQTT-2.2.1-3]. */
function writePacketId(writer: BinaryWriter, packetId: number): void {
  checkRange("packetId", packetId, MIN_PACKET_ID, MAX_PACKET_ID)
  writer.writeUint16(packetId)
}

// -----------------------------------------------------------------------------
// Fixed Header Encoding
// -----------------------------------------------------------------------------

/**
 * Write the fixed header (packet type + flags + remaining length).
 */
function writeFixedHeader(
  writer: BinaryWriter,
  packetType: number,
  flags: number,
  remainingLength: number
): void {
  writer.writeUint8((packetType << 4) | (flags & 0x0f))
  writer.writeVariableByteInteger(remainingLength)
}

// -----------------------------------------------------------------------------
// CONNECT Encoding (§3.1)
// -----------------------------------------------------------------------------

/**
 * Encode a CONNECT packet to binary format.
 *
 * Encodes protocol name, level, connect flags, keep alive, properties (5.0),
 * and payload (client ID, will, username, password).
 *
 * @see MQTT 5.0 §3.1
 */
function encodeConnect(packet: ConnectPacket, version: ProtocolVersion): Uint8Array {
  const writer = new BinaryWriter()

  // Variable header
  const protocolName = "MQTT"
  const protocolLevel = PROTOCOL_LEVEL[version]

  // 5.0 allows a password alone; 3.1.1 doesn't [MQTT-3.1.2-22]
  requirePacket(
    version === "5.0" || packet.password === undefined || packet.username !== undefined,
    "mqtt 3.1.1 connect password requires a username",
    "§3.1.2.9"
  )

  // Connect flags
  let connectFlags = 0
  if (packet.cleanStart) {
    connectFlags |= 0x02
  }
  if (packet.will) {
    checkRange("will qos", packet.will.qos, 0, 2)
    connectFlags |= 0x04
    connectFlags |= packet.will.qos << 3
    if (packet.will.retain) {
      connectFlags |= 0x20
    }
  }
  if (packet.password !== undefined) {
    connectFlags |= 0x40
  }
  if (packet.username !== undefined) {
    connectFlags |= 0x80
  }

  // Calculate remaining length
  const tempWriter = new BinaryWriter()
  tempWriter.writeMqttString(protocolName)
  tempWriter.writeUint8(protocolLevel)
  tempWriter.writeUint8(connectFlags)
  tempWriter.writeUint16(packet.keepAlive, "keepAlive")

  // Properties (5.0 only)
  if (version === "5.0") {
    if (packet.properties) {
      const rawProps = buildConnectProperties(packet.properties)
      encodeProperties(tempWriter, rawProps)
    } else {
      encodeEmptyProperties(tempWriter)
    }
  }

  // Payload
  tempWriter.writeMqttString(packet.clientId)

  if (packet.will) {
    // Will properties (5.0 only)
    if (version === "5.0") {
      if (packet.will.properties) {
        const willProps = buildWillProperties(packet.will.properties)
        encodeProperties(tempWriter, willProps)
      } else {
        encodeEmptyProperties(tempWriter)
      }
    }
    tempWriter.writeMqttString(packet.will.topic)
    tempWriter.writeMqttBinary(packet.will.payload)
  }

  if (packet.username !== undefined) {
    tempWriter.writeMqttString(packet.username)
  }
  if (packet.password !== undefined) {
    tempWriter.writeMqttBinary(packet.password)
  }

  const remainingLength = tempWriter.length

  // Write fixed header
  writeFixedHeader(writer, PacketType.CONNECT, 0, remainingLength)

  // Write variable header and payload
  writer.writeBytes(tempWriter.toUint8Array())

  return writer.toUint8Array()
}

// -----------------------------------------------------------------------------
// CONNACK Encoding (§3.2)
// -----------------------------------------------------------------------------

/**
 * The default MQTT 3.1.1 CONNACK return code for an MQTT 5.0 CONNACK reason
 * code (§3.2.2.3). Only 0x00 maps to 0x00 (accepted). The input is always read
 * as a 5.0 code, never as a 3.1.1 return code, so every other code refuses:
 *
 * | 5.0 reason code          | 3.1.1 return code             |
 * | ------------------------ | ----------------------------- |
 * | 0x00                     | 0 (accepted)                  |
 * | 0x84                     | 1 (unacceptable version)      |
 * | 0x85                     | 2 (identifier rejected)       |
 * | 0x86                     | 4 (bad user name or password) |
 * | 0x87, 0x8A, 0x8C         | 5 (not authorized)            |
 * | any other, 0x80 included | 3 (server unavailable)        |
 *
 * Pass `connackReturnCode311` to `MqttWire` or `encodePacket` to choose
 * another code for a refusal.
 *
 * @param reasonCode - an MQTT 5.0 CONNACK reason code
 * @returns the 3.1.1 return code
 */
export function defaultConnackReturnCode311(reasonCode: number): number {
  switch (reasonCode) {
    case 0x00: // Success
      return 0x00
    case 0x84: // Unsupported protocol version
      return 0x01
    case 0x85: // Client identifier not valid
      return 0x02
    case 0x86: // Bad user name or password
      return 0x04
    case 0x87: // Not authorized
    case 0x8a: // Banned
    case 0x8c: // Bad authentication method
      return 0x05
    default:
      return 0x03
  }
}

/** The 3.1.1 return code for `reasonCode`: 0 for success, else what `map` gives, from 1 to 5. */
function connackReturnCode(reasonCode: number, map: (reasonCode: number) => number): number {
  if (reasonCode === 0x00) {
    return 0x00
  }
  const code = map(reasonCode)
  requirePacket(
    Number.isInteger(code) && code >= 1 && code <= 5,
    `connack 3.1.1 return code for a refusal must be 1 to 5, got ${String(code)}`,
    "§3.2.2.3"
  )
  return code
}

/**
 * Encode a CONNACK packet to binary format.
 *
 * Encodes session present flag, reason code, and properties (5.0).
 *
 * @see MQTT 5.0 §3.2
 */
function encodeConnack(
  packet: ConnackPacket,
  version: ProtocolVersion,
  returnCode311: (reasonCode: number) => number = defaultConnackReturnCode311
): Uint8Array {
  const writer = new BinaryWriter()
  const tempWriter = new BinaryWriter()

  requireReasonCode(CONNACK_TABLE, packet.reasonCode)
  // A refusal never reports a session (5.0 [MQTT-3.2.2-6], 3.1.1 [MQTT-3.2.2-4])
  requirePacket(
    !packet.sessionPresent || packet.reasonCode === 0x00,
    "connack session present must be 0 with a non-zero reason code",
    "§3.2.2.1"
  )
  const maximumQoS: number | undefined = packet.properties?.maximumQoS
  requirePacket(
    maximumQoS === undefined || maximumQoS === 0 || maximumQoS === 1,
    "connack maximum qos must be 0 or 1; omit it to allow qos 2",
    "§3.2.2.3.4"
  )

  // Connect acknowledge flags
  tempWriter.writeUint8(packet.sessionPresent ? 0x01 : 0x00)
  // Reason code
  tempWriter.writeUint8(
    version === "5.0" ? packet.reasonCode : connackReturnCode(packet.reasonCode, returnCode311)
  )

  // Properties (5.0 only)
  if (version === "5.0") {
    if (packet.properties) {
      const rawProps = buildConnackProperties(packet.properties)
      encodeProperties(tempWriter, rawProps)
    } else {
      encodeEmptyProperties(tempWriter)
    }
  }

  const remainingLength = tempWriter.length
  writeFixedHeader(writer, PacketType.CONNACK, 0, remainingLength)
  writer.writeBytes(tempWriter.toUint8Array())

  return writer.toUint8Array()
}

// -----------------------------------------------------------------------------
// PUBLISH Encoding (§3.3)
// -----------------------------------------------------------------------------

/**
 * Encode a PUBLISH packet to binary format.
 *
 * Fixed header flags encode DUP (bit 3), QoS (bits 2-1), and RETAIN (bit 0).
 * Packet ID is only present for QoS > 0.
 *
 * @see MQTT 5.0 §3.3
 */
function encodePublish(packet: PublishPacket, version: ProtocolVersion): Uint8Array {
  const writer = new BinaryWriter()
  const tempWriter = new BinaryWriter()

  // Fixed header flags
  let flags = 0
  if (packet.dup) {
    flags |= 0x08
  }
  checkRange("qos", packet.qos, 0, 2)
  flags |= packet.qos << 1
  if (packet.retain) {
    flags |= 0x01
  }

  // Variable header
  tempWriter.writeMqttString(packet.topic)

  // Packet identifier (QoS > 0 only)
  if (packet.qos > 0) {
    const { packetId } = packet as { packetId?: number }
    if (packetId === undefined) {
      throw new EncodeError(
        "INVALID_PACKET",
        `publish with qos ${String(packet.qos)} requires a packet identifier`,
        "§2.2.1"
      )
    }
    writePacketId(tempWriter, packetId)
  }

  // Properties (5.0 only)
  if (version === "5.0") {
    if (packet.properties) {
      const rawProps = buildPublishProperties(packet.properties)
      encodeProperties(tempWriter, rawProps)
    } else {
      encodeEmptyProperties(tempWriter)
    }
  }

  // Payload
  tempWriter.writeBytes(packet.payload)

  const remainingLength = tempWriter.length
  writeFixedHeader(writer, PacketType.PUBLISH, flags, remainingLength)
  writer.writeBytes(tempWriter.toUint8Array())

  return writer.toUint8Array()
}

// -----------------------------------------------------------------------------
// PUBACK/PUBREC/PUBREL/PUBCOMP Encoding (§3.4-§3.7)
// -----------------------------------------------------------------------------

/**
 * Encode PUBACK, PUBREC, PUBREL, or PUBCOMP packets.
 *
 * Shared encoder for QoS acknowledgement packets. PUBREL requires fixed header
 * flags of 0x02; others use 0x00. In 5.0, reason code and properties are omitted
 * if reason code is 0x00 (success) and no properties are present.
 *
 * @see MQTT 5.0 §3.4-§3.7
 */
function encodePubAckType(
  packetType:
    | typeof PacketType.PUBACK
    | typeof PacketType.PUBREC
    | typeof PacketType.PUBREL
    | typeof PacketType.PUBCOMP,
  packet: PubackPacket | PubrecPacket | PubrelPacket | PubcompPacket,
  version: ProtocolVersion
): Uint8Array {
  const writer = new BinaryWriter()
  const tempWriter = new BinaryWriter()

  // PUBREL has fixed header flags of 0x02
  const flags = packetType === PacketType.PUBREL ? 0x02 : 0x00

  const reasonCode = packet.reasonCode ?? 0x00
  requireReasonCode(ACK_TABLES[packetType], reasonCode)

  // Packet identifier
  writePacketId(tempWriter, packet.packetId)

  // For 5.0, include reason code and properties if present
  if (version === "5.0") {
    const hasProperties =
      packet.properties !== undefined &&
      (packet.properties.reasonString !== undefined ||
        (packet.properties.userProperties !== undefined &&
          packet.properties.userProperties.length > 0))

    // Only include reason code if non-zero or has properties
    if (reasonCode !== 0x00 || hasProperties) {
      tempWriter.writeUint8(reasonCode)

      if (hasProperties) {
        const rawProps = buildPubAckProperties(packet.properties)
        encodeProperties(tempWriter, rawProps)
      }
    }
  }

  const remainingLength = tempWriter.length
  writeFixedHeader(writer, packetType, flags, remainingLength)
  writer.writeBytes(tempWriter.toUint8Array())

  return writer.toUint8Array()
}

/** Encode PUBACK (QoS 1 publish acknowledgement). @see MQTT 5.0 §3.4 */
function encodePuback(packet: PubackPacket, version: ProtocolVersion): Uint8Array {
  return encodePubAckType(PacketType.PUBACK, packet, version)
}

/** Encode PUBREC (QoS 2 publish received). @see MQTT 5.0 §3.5 */
function encodePubrec(packet: PubrecPacket, version: ProtocolVersion): Uint8Array {
  return encodePubAckType(PacketType.PUBREC, packet, version)
}

/** Encode PUBREL (QoS 2 publish release). @see MQTT 5.0 §3.6 */
function encodePubrel(packet: PubrelPacket, version: ProtocolVersion): Uint8Array {
  return encodePubAckType(PacketType.PUBREL, packet, version)
}

/** Encode PUBCOMP (QoS 2 publish complete). @see MQTT 5.0 §3.7 */
function encodePubcomp(packet: PubcompPacket, version: ProtocolVersion): Uint8Array {
  return encodePubAckType(PacketType.PUBCOMP, packet, version)
}

// -----------------------------------------------------------------------------
// SUBSCRIBE Encoding (§3.8)
// -----------------------------------------------------------------------------

/**
 * Encode a SUBSCRIBE packet to binary format.
 *
 * Fixed header flags must be 0x02. Subscription options byte layout (5.0):
 * bits 0-1: QoS, bit 2: No Local, bit 3: Retain As Published, bits 4-5: Retain Handling.
 *
 * @see MQTT 5.0 §3.8
 */
function encodeSubscribe(packet: SubscribePacket, version: ProtocolVersion): Uint8Array {
  const writer = new BinaryWriter()
  const tempWriter = new BinaryWriter()

  requirePacket(
    packet.subscriptions.length > 0,
    "subscribe must have at least one subscription",
    "§3.8.3"
  )

  // SUBSCRIBE has fixed header flags of 0x02
  const flags = 0x02

  // Packet identifier
  writePacketId(tempWriter, packet.packetId)

  // Properties (5.0 only)
  if (version === "5.0") {
    if (packet.properties) {
      const rawProps = buildSubscribeProperties(packet.properties)
      encodeProperties(tempWriter, rawProps)
    } else {
      encodeEmptyProperties(tempWriter)
    }
  }

  // Payload - subscriptions
  for (const sub of packet.subscriptions) {
    tempWriter.writeMqttString(sub.topicFilter)
    checkRange("qos", sub.options.qos, 0, 2)

    if (version === "5.0") {
      // Subscription options byte
      let options: number = sub.options.qos
      if (sub.options.noLocal === true) {
        options |= 0x04
      }
      if (sub.options.retainAsPublished === true) {
        options |= 0x08
      }
      const retainHandling = sub.options.retainHandling ?? 0
      checkRange("retainHandling", retainHandling, 0, 2)
      options |= retainHandling << 4
      tempWriter.writeUint8(options)
    } else {
      // 3.1.1 - just QoS
      tempWriter.writeUint8(sub.options.qos)
    }
  }

  const remainingLength = tempWriter.length
  writeFixedHeader(writer, PacketType.SUBSCRIBE, flags, remainingLength)
  writer.writeBytes(tempWriter.toUint8Array())

  return writer.toUint8Array()
}

// -----------------------------------------------------------------------------
// SUBACK Encoding (§3.9)
// -----------------------------------------------------------------------------

/**
 * Encode a SUBACK packet to binary format.
 *
 * Contains one reason code per subscription in the corresponding SUBSCRIBE.
 *
 * @see MQTT 5.0 §3.9
 */
function encodeSuback(packet: SubackPacket, version: ProtocolVersion): Uint8Array {
  const writer = new BinaryWriter()
  const tempWriter = new BinaryWriter()

  // Packet identifier
  writePacketId(tempWriter, packet.packetId)

  // Properties (5.0 only)
  if (version === "5.0") {
    if (packet.properties) {
      const rawProps = buildSubackProperties(packet.properties)
      encodeProperties(tempWriter, rawProps)
    } else {
      encodeEmptyProperties(tempWriter)
    }
  }

  // Payload - reason codes; 3.1.1 has a single failure code, 0x80 (§3.9.3)
  for (const code of packet.reasonCodes) {
    requireReasonCode(SUBACK_TABLE, code)
    tempWriter.writeUint8(version !== "5.0" && code >= 0x80 ? 0x80 : code)
  }

  const remainingLength = tempWriter.length
  writeFixedHeader(writer, PacketType.SUBACK, 0, remainingLength)
  writer.writeBytes(tempWriter.toUint8Array())

  return writer.toUint8Array()
}

// -----------------------------------------------------------------------------
// UNSUBSCRIBE Encoding (§3.10)
// -----------------------------------------------------------------------------

/**
 * Encode an UNSUBSCRIBE packet to binary format.
 *
 * Fixed header flags must be 0x02. Payload contains topic filters to unsubscribe.
 *
 * @see MQTT 5.0 §3.10
 */
function encodeUnsubscribe(packet: UnsubscribePacket, version: ProtocolVersion): Uint8Array {
  const writer = new BinaryWriter()
  const tempWriter = new BinaryWriter()

  requirePacket(
    packet.topicFilters.length > 0,
    "unsubscribe must have at least one topic filter",
    "§3.10.3"
  )

  // UNSUBSCRIBE has fixed header flags of 0x02
  const flags = 0x02

  // Packet identifier
  writePacketId(tempWriter, packet.packetId)

  // Properties (5.0 only)
  if (version === "5.0") {
    if (packet.properties) {
      const rawProps = buildUnsubscribeProperties(packet.properties)
      encodeProperties(tempWriter, rawProps)
    } else {
      encodeEmptyProperties(tempWriter)
    }
  }

  // Payload - topic filters
  for (const filter of packet.topicFilters) {
    tempWriter.writeMqttString(filter)
  }

  const remainingLength = tempWriter.length
  writeFixedHeader(writer, PacketType.UNSUBSCRIBE, flags, remainingLength)
  writer.writeBytes(tempWriter.toUint8Array())

  return writer.toUint8Array()
}

// -----------------------------------------------------------------------------
// UNSUBACK Encoding (§3.11)
// -----------------------------------------------------------------------------

/**
 * Encode an UNSUBACK packet to binary format.
 *
 * In 5.0, contains reason codes for each topic filter. In 3.1.1, only packet ID.
 *
 * @see MQTT 5.0 §3.11
 */
function encodeUnsuback(packet: UnsubackPacket, version: ProtocolVersion): Uint8Array {
  const writer = new BinaryWriter()
  const tempWriter = new BinaryWriter()

  // Packet identifier
  writePacketId(tempWriter, packet.packetId)

  // Properties and reason codes (5.0 only)
  if (version === "5.0") {
    if (packet.properties) {
      const rawProps = buildUnsubackProperties(packet.properties)
      encodeProperties(tempWriter, rawProps)
    } else {
      encodeEmptyProperties(tempWriter)
    }

    // Reason codes (5.0 only), one per topic filter in the UNSUBSCRIBE
    const reasonCodes = packet.reasonCodes ?? []
    requirePacket(
      reasonCodes.length > 0,
      "mqtt 5.0 unsuback must have at least one reason code",
      "§3.11.3"
    )
    for (const code of reasonCodes) {
      requireReasonCode(UNSUBACK_TABLE, code)
      tempWriter.writeUint8(code)
    }
  }

  const remainingLength = tempWriter.length
  writeFixedHeader(writer, PacketType.UNSUBACK, 0, remainingLength)
  writer.writeBytes(tempWriter.toUint8Array())

  return writer.toUint8Array()
}

// -----------------------------------------------------------------------------
// PINGREQ Encoding (§3.12)
// -----------------------------------------------------------------------------

/**
 * Encode a PINGREQ packet (fixed 2 bytes: 0xC0 0x00).
 *
 * @see MQTT 5.0 §3.12
 */
function encodePingreq(_packet: PingreqPacket): Uint8Array {
  return new Uint8Array([0xc0, 0x00])
}

// -----------------------------------------------------------------------------
// PINGRESP Encoding (§3.13)
// -----------------------------------------------------------------------------

/**
 * Encode a PINGRESP packet (fixed 2 bytes: 0xD0 0x00).
 *
 * @see MQTT 5.0 §3.13
 */
function encodePingresp(_packet: PingrespPacket): Uint8Array {
  return new Uint8Array([0xd0, 0x00])
}

// -----------------------------------------------------------------------------
// DISCONNECT Encoding (§3.14)
// -----------------------------------------------------------------------------

/**
 * Encode a DISCONNECT packet to binary format.
 *
 * In 3.1.1, always fixed 2 bytes (0xE0 0x00). In 5.0, reason code and properties
 * are omitted if reason code is 0x00 (normal) and no properties present.
 *
 * @see MQTT 5.0 §3.14
 */
function encodeDisconnect(
  packet: DisconnectPacket,
  version: ProtocolVersion,
  sender: EncodeOptions["sender"]
): Uint8Array {
  const writer = new BinaryWriter()

  if (version === "3.1.1") {
    // 3.1.1 DISCONNECT is fixed: 0xE0 0x00
    return new Uint8Array([0xe0, 0x00])
  }

  // [MQTT-3.14.2-2]
  requirePacket(
    sender !== "server" || packet.properties?.sessionExpiryInterval === undefined,
    "a server must not send a session expiry interval in disconnect",
    "§3.14.2.2.2"
  )
  // Only a client sends 0x04 Disconnect with Will Message.
  requirePacket(
    sender !== "server" || packet.reasonCode !== 0x04,
    "a server must not send disconnect reason code 0x04",
    "§3.14.2.1"
  )

  // 5.0 DISCONNECT
  const tempWriter = new BinaryWriter()
  const reasonCode = packet.reasonCode ?? 0x00
  requireReasonCode(DISCONNECT_TABLE, reasonCode)
  const hasProperties =
    packet.properties !== undefined &&
    (packet.properties.sessionExpiryInterval !== undefined ||
      packet.properties.reasonString !== undefined ||
      packet.properties.serverReference !== undefined ||
      (packet.properties.userProperties !== undefined &&
        packet.properties.userProperties.length > 0))

  // Omit reason code and properties if both are default
  if (reasonCode !== 0x00 || hasProperties) {
    tempWriter.writeUint8(reasonCode)

    if (hasProperties) {
      const rawProps = buildDisconnectProperties(packet.properties)
      encodeProperties(tempWriter, rawProps)
    }
  }

  const remainingLength = tempWriter.length
  writeFixedHeader(writer, PacketType.DISCONNECT, 0, remainingLength)
  if (remainingLength > 0) {
    writer.writeBytes(tempWriter.toUint8Array())
  }

  return writer.toUint8Array()
}

// -----------------------------------------------------------------------------
// AUTH Encoding (§3.15) - MQTT 5.0 only
// -----------------------------------------------------------------------------

/**
 * Encode an AUTH packet to binary format (MQTT 5.0 only).
 *
 * Used for extended authentication. Reason code and properties can be omitted
 * if reason code is 0x00 (success) and no properties present.
 *
 * @see MQTT 5.0 §3.15
 */
function encodeAuth(packet: AuthPacket, version: ProtocolVersion): Uint8Array {
  requirePacket(version === "5.0", "auth packet only valid for mqtt 5.0", "§3.15")

  const writer = new BinaryWriter()
  const tempWriter = new BinaryWriter()

  const { reasonCode } = packet
  requireReasonCode(AUTH_TABLE, reasonCode)
  const hasProperties =
    packet.properties !== undefined &&
    (packet.properties.authenticationMethod !== undefined ||
      packet.properties.authenticationData !== undefined ||
      packet.properties.reasonString !== undefined ||
      (packet.properties.userProperties !== undefined &&
        packet.properties.userProperties.length > 0))

  // Can omit reason code and properties if reason code is 0x00 and no properties
  if (reasonCode !== 0x00 || hasProperties) {
    tempWriter.writeUint8(reasonCode)

    if (hasProperties) {
      const rawProps = buildAuthProperties(packet.properties)
      encodeProperties(tempWriter, rawProps)
    } else if (reasonCode !== 0x00) {
      // Need empty properties if reason code is present
      encodeEmptyProperties(tempWriter)
    }
  }

  const remainingLength = tempWriter.length
  writeFixedHeader(writer, PacketType.AUTH, 0, remainingLength)
  if (remainingLength > 0) {
    writer.writeBytes(tempWriter.toUint8Array())
  }

  return writer.toUint8Array()
}

// -----------------------------------------------------------------------------
// Public API
// -----------------------------------------------------------------------------

/**
 * Options for `encodePacket`.
 */
export type EncodeOptions = {
  /**
   * Which side sends the packet. A rule that binds only one side is checked
   * only when this names it: a server must not put a Session Expiry Interval
   * in DISCONNECT [MQTT-3.14.2-2]. `MqttWire` always encodes as the server.
   */
  readonly sender?: "client" | "server"
  /**
   * The 3.1.1 return code, from 1 to 5, for a refusing CONNACK's 5.0 reason
   * code. Default {@link defaultConnackReturnCode311}. A success is always 0.
   */
  readonly connackReturnCode311?: (reasonCode: number) => number
}

/**
 * Encode an MQTT packet to binary format.
 *
 * @param packet - The packet to encode
 * @param version - Protocol version. A CONNECT is always encoded at its own
 *   `protocolVersion`; any other packet defaults to "5.0", so pass the session's version
 * @param options - Who sends the packet, for the rules that bind one side
 * @returns Encoded packet bytes
 * @throws {EncodeError} when the packet is one the specification forbids sending, such as a
 *   QoS 1 or 2 PUBLISH with no packet identifier or an empty SUBSCRIBE, or a number isn't an
 *   integer its field can carry, a reason code isn't in the packet's table, or `version` disagrees with a CONNECT's `protocolVersion`
 *
 * @example
 * ```ts
 * const packet: ConnectPacket = {
 *   type: PacketType.CONNECT,
 *   protocolVersion: "5.0",
 *   clientId: "client-123",
 *   cleanStart: true,
 *   keepAlive: 60
 * }
 * const bytes = encodePacket(packet)
 * ```
 */
export function encodePacket(
  packet: MqttPacket,
  version: ProtocolVersion = packet.type === PacketType.CONNECT ? packet.protocolVersion : "5.0",
  options: EncodeOptions = {}
): Uint8Array {
  switch (packet.type) {
    case PacketType.CONNECT:
      requirePacket(
        version === packet.protocolVersion,
        `connect protocol version ${packet.protocolVersion} can't be encoded as ${version}`,
        "§3.1.2.2"
      )
      return encodeConnect(packet, version)
    case PacketType.CONNACK:
      return encodeConnack(packet, version, options.connackReturnCode311)
    case PacketType.PUBLISH:
      return encodePublish(packet, version)
    case PacketType.PUBACK:
      return encodePuback(packet, version)
    case PacketType.PUBREC:
      return encodePubrec(packet, version)
    case PacketType.PUBREL:
      return encodePubrel(packet, version)
    case PacketType.PUBCOMP:
      return encodePubcomp(packet, version)
    case PacketType.SUBSCRIBE:
      return encodeSubscribe(packet, version)
    case PacketType.SUBACK:
      return encodeSuback(packet, version)
    case PacketType.UNSUBSCRIBE:
      return encodeUnsubscribe(packet, version)
    case PacketType.UNSUBACK:
      return encodeUnsuback(packet, version)
    case PacketType.PINGREQ:
      return encodePingreq(packet)
    case PacketType.PINGRESP:
      return encodePingresp(packet)
    case PacketType.DISCONNECT:
      return encodeDisconnect(packet, version, options.sender)
    case PacketType.AUTH:
      return encodeAuth(packet, version)
  }
}
