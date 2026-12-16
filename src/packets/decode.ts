/**
 * MQTT packet decoder.
 *
 * Decodes binary data into typed packet objects.
 *
 * @packageDocumentation
 */

import { BinaryReader } from "../codec/reader.js"
import { PacketType } from "../constants.js"
import {
  AUTH_REASON_CODES,
  type AuthReasonCode,
  CONNACK_REASON_CODES,
  type ConnackReasonCode,
  DISCONNECT_REASON_CODES,
  type DisconnectReasonCode,
  isReasonCodeIn,
  PUBACK_REASON_CODES,
  type PubackReasonCode,
  PUBREL_REASON_CODES,
  type PubrelReasonCode,
  SUBACK_REASON_CODES,
  SUBACK_RETURN_CODES_311,
  type SubackReasonCode,
  UNSUBACK_REASON_CODES,
  type UnsubackReasonCode
} from "../reason-codes.js"
import { SHARED_SUBSCRIPTION_PREFIX } from "../topic.js"
import {
  decodeError,
  type DecodeResult,
  err,
  ok,
  PROTOCOL_LEVEL,
  type ProtocolVersion,
  type QoS,
  type ReasonCode
} from "../types.js"
import {
  type DecodeOptions,
  decodeProperties,
  parseAuthProperties,
  parseConnackProperties,
  parseConnectProperties,
  parseDisconnectProperties,
  parsePubAckProperties,
  parsePublishProperties,
  parseSubackProperties,
  parseSubscribeProperties,
  parseUnsubackProperties,
  parseUnsubscribeProperties,
  parseWillProperties,
  WILL_PROPERTIES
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
  PublishDelivery,
  PublishPacket,
  PubrecPacket,
  PubrelPacket,
  SubackPacket,
  SubscribePacket,
  Subscription,
  SubscriptionOptions,
  UnsubackPacket,
  UnsubscribePacket,
  WillMessage
} from "./types.js"

// -----------------------------------------------------------------------------
// Fixed Header Parsing
// -----------------------------------------------------------------------------

/**
 * Parsed fixed header.
 */
type FixedHeader = {
  packetType: number
  flags: number
  remainingLength: number
}

/**
 * Parse the fixed header from a reader.
 */
function parseFixedHeader(reader: BinaryReader): DecodeResult<FixedHeader> {
  const byte1 = reader.readUint8()
  if (!byte1.ok) {
    return byte1
  }

  const packetType = (byte1.value >> 4) & 0x0f
  const flags = byte1.value & 0x0f

  const remainingLength = reader.readVariableByteInteger()
  if (!remainingLength.ok) {
    return remainingLength
  }

  return ok({
    packetType,
    flags,
    remainingLength: remainingLength.value
  })
}

/** Read a packet identifier, which is never 0 (5.0 [MQTT-2.2.1-3], 3.1.1 [MQTT-2.3.1-1]). */
function readPacketId(reader: BinaryReader): DecodeResult<number> {
  const packetId = reader.readUint16()
  if (packetId.ok && packetId.value === 0) {
    return err(decodeError("PROTOCOL_ERROR", "packet identifier must not be 0", "§2.2.1"))
  }
  return packetId
}

/** Read a reason code, refusing one the packet's table doesn't list. */
function readReasonCode<T extends ReasonCode>(
  reader: BinaryReader,
  table: readonly T[],
  specRef: string
): DecodeResult<T> {
  const code = reader.readUint8()
  if (!code.ok) {
    return code
  }
  const { value } = code
  if (!isReasonCodeIn(table, value)) {
    return err(
      decodeError(
        "MALFORMED_PACKET",
        `reason code 0x${value.toString(16).padStart(2, "0")} is not valid in this packet`,
        specRef
      )
    )
  }
  return ok(value)
}

/** The QoS a 2-bit field holds, or a decode error for the undefined value 3. */
function readQoS(bits: number, field: string, specRef: string): DecodeResult<QoS> {
  if (bits === 0 || bits === 1 || bits === 2) {
    return ok(bits)
  }
  return err(decodeError("MALFORMED_PACKET", `invalid ${field} value ${String(bits)}`, specRef))
}

// -----------------------------------------------------------------------------
// CONNECT Decoding (§3.1)
// -----------------------------------------------------------------------------

/**
 * Decode will message from CONNECT payload.
 *
 * Will properties are only present in MQTT 5.0. QoS and retain come from
 * the connect flags, not the will message itself.
 *
 * @see MQTT 5.0 §3.1.3.2
 */
function decodeWillMessage(
  reader: BinaryReader,
  protocolVersion: ProtocolVersion,
  qos: QoS,
  retain: boolean,
  options: DecodeOptions
): DecodeResult<WillMessage> {
  // Will properties (5.0 only)
  let willProperties: WillMessage["properties"]
  if (protocolVersion === "5.0") {
    const willPropsResult = decodeProperties(reader, WILL_PROPERTIES, options)
    if (!willPropsResult.ok) {
      return willPropsResult
    }
    if (willPropsResult.value.size > 0) {
      willProperties = parseWillProperties(willPropsResult.value)
    }
  }

  const willTopic = reader.readMqttString()
  if (!willTopic.ok) {
    return willTopic
  }

  const willPayload = reader.readMqttBinary()
  if (!willPayload.ok) {
    return willPayload
  }

  return ok({
    topic: willTopic.value,
    payload: willPayload.value,
    qos,
    retain,
    properties: willProperties
  })
}

/**
 * Decode a CONNECT packet from binary format.
 *
 * Reads the protocol name and level, which every version places first, then
 * the rest at that version. An error past the level carries it, so a server
 * can answer in the version the client speaks.
 *
 * @see MQTT 5.0 §3.1
 */
function decodeConnect(
  reader: BinaryReader,
  _remainingLength: number,
  options: DecodeOptions
): DecodeResult<ConnectPacket> {
  // Protocol name
  const protocolName = reader.readMqttString()
  if (!protocolName.ok) {
    return protocolName
  }
  const name = protocolName.value
  if (name !== "MQTT" && name !== "MQIsdp") {
    return err(decodeError("PROTOCOL_ERROR", "invalid protocol name", "§3.1.2.1"))
  }

  // Protocol level
  const protocolLevel = reader.readUint8()
  if (!protocolLevel.ok) {
    return protocolLevel
  }
  const level = protocolLevel.value

  const result = decodeConnectAtLevel(reader, name, level, options)
  return result.ok ? result : err({ ...result.error, protocolLevel: level })
}

/** Check the protocol name against the level, then decode the rest of the CONNECT. */
function decodeConnectAtLevel(
  reader: BinaryReader,
  name: "MQTT" | "MQIsdp",
  level: number,
  options: DecodeOptions
): DecodeResult<ConnectPacket> {
  if (level !== PROTOCOL_LEVEL["3.1.1"] && level !== PROTOCOL_LEVEL["5.0"]) {
    return err(
      decodeError(
        "UNSUPPORTED_PROTOCOL_VERSION",
        `unsupported protocol level: ${String(level)}`,
        "§3.1.2.2"
      )
    )
  }
  if (name !== "MQTT") {
    // "MQIsdp" names MQTT 3.1, which is level 3.
    return err(
      decodeError("PROTOCOL_ERROR", `invalid protocol name for level ${String(level)}`, "§3.1.2.1")
    )
  }
  const protocolVersion = level === PROTOCOL_LEVEL["5.0"] ? "5.0" : "3.1.1"
  return decodeConnectBody(reader, protocolVersion, options)
}

/** The CONNECT flags byte. */
type ConnectFlags = {
  cleanStart: boolean
  willFlag: boolean
  willQoS: QoS
  willRetain: boolean
  passwordFlag: boolean
  usernameFlag: boolean
}

/** Decode the CONNECT flags byte. @see MQTT 5.0 §3.1.2.3 */
function decodeConnectFlags(
  reader: BinaryReader,
  protocolVersion: ProtocolVersion
): DecodeResult<ConnectFlags> {
  const connectFlags = reader.readUint8()
  if (!connectFlags.ok) {
    return connectFlags
  }

  const flags = connectFlags.value
  // Reserved bit must be 0
  if (flags & 0x01) {
    return err(decodeError("MALFORMED_PACKET", "connect flags reserved bit must be 0", "§3.1.2.3"))
  }

  const cleanStart = (flags & 0x02) !== 0
  const willFlag = (flags & 0x04) !== 0
  // QoS 3 [MQTT-3.1.2-12]
  const willQoS = readQoS((flags >> 3) & 0x03, "will qos", "§3.1.2.6")
  if (!willQoS.ok) {
    return willQoS
  }
  const willRetain = (flags & 0x20) !== 0
  const passwordFlag = (flags & 0x40) !== 0
  const usernameFlag = (flags & 0x80) !== 0

  // With no will there is no will QoS or retain [MQTT-3.1.2-11, MQTT-3.1.2-13]
  if (!willFlag && (willQoS.value !== 0 || willRetain)) {
    return err(
      decodeError("MALFORMED_PACKET", "will qos and will retain must be 0 with no will", "§3.1.2.6")
    )
  }
  // 5.0 allows a password alone; 3.1.1 doesn't (3.1.1 [MQTT-3.1.2-22])
  if (protocolVersion === "3.1.1" && passwordFlag && !usernameFlag) {
    return err(decodeError("MALFORMED_PACKET", "connect password requires a username", "§3.1.2.9"))
  }

  return ok({
    cleanStart,
    willFlag,
    willQoS: willQoS.value,
    willRetain,
    passwordFlag,
    usernameFlag
  })
}

/**
 * Decode a CONNECT after its protocol level: connect flags (clean start, will,
 * credentials), keep alive, properties (5.0), and payload (client ID, will,
 * username, password).
 */
function decodeConnectBody(
  reader: BinaryReader,
  protocolVersion: ProtocolVersion,
  options: DecodeOptions
): DecodeResult<ConnectPacket> {
  const connectFlags = decodeConnectFlags(reader, protocolVersion)
  if (!connectFlags.ok) {
    return connectFlags
  }
  const { cleanStart, willFlag, willQoS, willRetain, passwordFlag, usernameFlag } =
    connectFlags.value

  // Keep alive
  const keepAlive = reader.readUint16()
  if (!keepAlive.ok) {
    return keepAlive
  }

  // Properties (5.0 only)
  let properties: ConnectPacket["properties"]
  if (protocolVersion === "5.0") {
    const propsResult = decodeProperties(reader, PacketType.CONNECT, options)
    if (!propsResult.ok) {
      return propsResult
    }
    if (propsResult.value.size > 0) {
      properties = parseConnectProperties(propsResult.value)
    }
  }

  // Payload - Client ID
  const clientId = reader.readMqttString()
  if (!clientId.ok) {
    return clientId
  }

  // Will message
  let will: WillMessage | undefined
  if (willFlag) {
    const willResult = decodeWillMessage(reader, protocolVersion, willQoS, willRetain, options)
    if (!willResult.ok) {
      return willResult
    }
    will = willResult.value
  }

  // Username
  let username: string | undefined
  if (usernameFlag) {
    const usernameResult = reader.readMqttString()
    if (!usernameResult.ok) {
      return usernameResult
    }
    username = usernameResult.value
  }

  // Password
  let password: Uint8Array | undefined
  if (passwordFlag) {
    const passwordResult = reader.readMqttBinary()
    if (!passwordResult.ok) {
      return passwordResult
    }
    password = passwordResult.value
  }

  const packet: ConnectPacket = {
    type: PacketType.CONNECT,
    protocolVersion,
    clientId: clientId.value,
    cleanStart,
    keepAlive: keepAlive.value,
    username,
    password,
    will,
    properties
  }

  return ok(packet)
}

// -----------------------------------------------------------------------------
// CONNACK Decoding (§3.2)
// -----------------------------------------------------------------------------

/**
 * The MQTT 5.0 reason code for an MQTT 3.1.1 CONNACK return code (§3.2.2.3), so a decoded
 * CONNACK always carries a 5.0 code.
 *
 * @param returnCode - the 3.1.1 return code on the wire
 * @returns the 5.0 reason code, or undefined for a reserved return code
 */
function connackReasonCode50(returnCode: number): ConnackReasonCode | undefined {
  switch (returnCode) {
    case 0x00: // Connection accepted
      return 0x00
    case 0x01: // Unacceptable protocol version
      return 0x84
    case 0x02: // Identifier rejected
      return 0x85
    case 0x03: // Server unavailable
      return 0x88
    case 0x04: // Bad user name or password
      return 0x86
    case 0x05: // Not authorized
      return 0x87
    default:
      return undefined
  }
}

/** Read an MQTT 3.1.1 CONNACK return code as its 5.0 reason code. */
function readConnackReturnCode(reader: BinaryReader): DecodeResult<ConnackReasonCode> {
  const returnCode = reader.readUint8()
  if (!returnCode.ok) {
    return returnCode
  }
  const mapped = connackReasonCode50(returnCode.value)
  if (mapped === undefined) {
    return err(
      decodeError(
        "MALFORMED_PACKET",
        `connack return code 0x${returnCode.value.toString(16)} is reserved`,
        "§3.2.2.3"
      )
    )
  }
  return ok(mapped)
}

/**
 * Decode a CONNACK packet from binary format.
 *
 * Parses session present flag, reason code, and properties (5.0).
 *
 * @see MQTT 5.0 §3.2
 */
function decodeConnack(
  reader: BinaryReader,
  _remainingLength: number,
  version: ProtocolVersion,
  options: DecodeOptions
): DecodeResult<ConnackPacket> {
  // Connect acknowledge flags
  const ackFlags = reader.readUint8()
  if (!ackFlags.ok) {
    return ackFlags
  }

  const sessionPresent = (ackFlags.value & 0x01) !== 0
  // Reserved bits must be 0
  if (ackFlags.value & 0xfe) {
    return err(decodeError("MALFORMED_PACKET", "connack flags reserved bits must be 0", "§3.2.2.1"))
  }

  // Reason code; a 3.1.1 return code is reported as its 5.0 equivalent
  const reasonCode =
    version === "5.0"
      ? readReasonCode(reader, CONNACK_REASON_CODES, "§3.2.2.2")
      : readConnackReturnCode(reader)
  if (!reasonCode.ok) {
    return reasonCode
  }

  // Properties (5.0 only)
  let properties: ConnackPacket["properties"]
  if (version === "5.0" && reader.remaining > 0) {
    const propsResult = decodeProperties(reader, PacketType.CONNACK, options)
    if (!propsResult.ok) {
      return propsResult
    }
    if (propsResult.value.size > 0) {
      properties = parseConnackProperties(propsResult.value)
    }
  }

  const packet: ConnackPacket = {
    type: PacketType.CONNACK,
    sessionPresent,
    reasonCode: reasonCode.value,
    properties
  }

  return ok(packet)
}

// -----------------------------------------------------------------------------
// PUBLISH Decoding (§3.3)
// -----------------------------------------------------------------------------

/**
 * Decode a PUBLISH packet from binary format.
 *
 * Fixed header flags contain DUP (bit 3), QoS (bits 2-1), and RETAIN (bit 0).
 * Packet ID is only present for QoS > 0. Payload is remaining bytes after
 * variable header.
 *
 * @see MQTT 5.0 §3.3
 */
function decodePublish(
  reader: BinaryReader,
  flags: number,
  remainingLength: number,
  version: ProtocolVersion,
  options: DecodeOptions
): DecodeResult<PublishPacket> {
  const startOffset = reader.offset

  const dup = (flags & 0x08) !== 0
  const qosResult = readQoS((flags >> 1) & 0x03, "qos", "§3.3.1.2")
  const retain = (flags & 0x01) !== 0

  if (!qosResult.ok) {
    return qosResult
  }
  const qos = qosResult.value
  // Only an acknowledged message is ever sent again [MQTT-3.3.1-2]
  if (dup && qos === 0) {
    return err(decodeError("MALFORMED_PACKET", "dup must be 0 at qos 0", "§3.3.1.1"))
  }

  // Topic name
  const topic = reader.readMqttString()
  if (!topic.ok) {
    return topic
  }

  // Packet identifier (QoS > 0 only)
  let delivery: PublishDelivery = { qos: 0 }
  if (qos !== 0) {
    const packetIdResult = readPacketId(reader)
    if (!packetIdResult.ok) {
      return packetIdResult
    }
    delivery = { qos, packetId: packetIdResult.value }
  }

  // Properties (5.0 only)
  let properties: PublishPacket["properties"]
  if (version === "5.0") {
    const propsResult = decodeProperties(reader, PacketType.PUBLISH, options)
    if (!propsResult.ok) {
      return propsResult
    }
    if (propsResult.value.size > 0) {
      properties = parsePublishProperties(propsResult.value)
    }
  }

  // Payload - remaining bytes
  const bytesRead = reader.offset - startOffset
  const payloadLength = remainingLength - bytesRead
  let payload: Uint8Array
  if (payloadLength > 0) {
    const payloadResult = reader.readBytes(payloadLength)
    if (!payloadResult.ok) {
      return payloadResult
    }
    payload = payloadResult.value
  } else {
    payload = new Uint8Array(0)
  }

  const packet: PublishPacket = {
    type: PacketType.PUBLISH,
    topic: topic.value,
    ...delivery,
    retain,
    dup,
    payload,
    properties
  }

  return ok(packet)
}

// -----------------------------------------------------------------------------
// PUBACK/PUBREC/PUBREL/PUBCOMP Decoding (§3.4-§3.7)
// -----------------------------------------------------------------------------

/**
 * Decode a PUBACK packet (QoS 1 publish acknowledgement).
 *
 * In 5.0, reason code and properties are optional; if remaining length is 2,
 * only packet ID is present and reason code defaults to 0x00 (success).
 *
 * @see MQTT 5.0 §3.4
 */
function decodePuback(
  reader: BinaryReader,
  remainingLength: number,
  version: ProtocolVersion,
  options: DecodeOptions
): DecodeResult<PubackPacket> {
  const packetIdResult = readPacketId(reader)
  if (!packetIdResult.ok) {
    return packetIdResult
  }

  let reasonCode: PubackReasonCode | undefined
  let properties: PubackPacket["properties"]

  // 5.0: reason code and properties are optional
  if (version === "5.0" && remainingLength > 2) {
    const reasonCodeResult = readReasonCode(reader, PUBACK_REASON_CODES, "§3.4.2.1")
    if (!reasonCodeResult.ok) {
      return reasonCodeResult
    }
    reasonCode = reasonCodeResult.value

    if (remainingLength > 3) {
      const propsResult = decodeProperties(reader, PacketType.PUBACK, options)
      if (!propsResult.ok) {
        return propsResult
      }
      if (propsResult.value.size > 0) {
        properties = parsePubAckProperties(propsResult.value)
      }
    }
  }

  return ok({
    type: PacketType.PUBACK,
    packetId: packetIdResult.value,
    reasonCode,
    properties
  })
}

/**
 * Decode a PUBREC packet (QoS 2 publish received).
 *
 * @see MQTT 5.0 §3.5
 */
function decodePubrec(
  reader: BinaryReader,
  remainingLength: number,
  version: ProtocolVersion,
  options: DecodeOptions
): DecodeResult<PubrecPacket> {
  const packetIdResult = readPacketId(reader)
  if (!packetIdResult.ok) {
    return packetIdResult
  }

  let reasonCode: PubackReasonCode | undefined
  let properties: PubrecPacket["properties"]

  if (version === "5.0" && remainingLength > 2) {
    const reasonCodeResult = readReasonCode(reader, PUBACK_REASON_CODES, "§3.5.2.1")
    if (!reasonCodeResult.ok) {
      return reasonCodeResult
    }
    reasonCode = reasonCodeResult.value

    if (remainingLength > 3) {
      const propsResult = decodeProperties(reader, PacketType.PUBREC, options)
      if (!propsResult.ok) {
        return propsResult
      }
      if (propsResult.value.size > 0) {
        properties = parsePubAckProperties(propsResult.value)
      }
    }
  }

  return ok({
    type: PacketType.PUBREC,
    packetId: packetIdResult.value,
    reasonCode,
    properties
  })
}

/**
 * Decode a PUBREL packet (QoS 2 publish release).
 *
 * @see MQTT 5.0 §3.6
 */
function decodePubrel(
  reader: BinaryReader,
  remainingLength: number,
  version: ProtocolVersion,
  options: DecodeOptions
): DecodeResult<PubrelPacket> {
  const packetIdResult = readPacketId(reader)
  if (!packetIdResult.ok) {
    return packetIdResult
  }

  let reasonCode: PubrelReasonCode | undefined
  let properties: PubrelPacket["properties"]

  if (version === "5.0" && remainingLength > 2) {
    const reasonCodeResult = readReasonCode(reader, PUBREL_REASON_CODES, "§3.6.2.1")
    if (!reasonCodeResult.ok) {
      return reasonCodeResult
    }
    reasonCode = reasonCodeResult.value

    if (remainingLength > 3) {
      const propsResult = decodeProperties(reader, PacketType.PUBREL, options)
      if (!propsResult.ok) {
        return propsResult
      }
      if (propsResult.value.size > 0) {
        properties = parsePubAckProperties(propsResult.value)
      }
    }
  }

  return ok({
    type: PacketType.PUBREL,
    packetId: packetIdResult.value,
    reasonCode,
    properties
  })
}

/**
 * Decode a PUBCOMP packet (QoS 2 publish complete).
 *
 * @see MQTT 5.0 §3.7
 */
function decodePubcomp(
  reader: BinaryReader,
  remainingLength: number,
  version: ProtocolVersion,
  options: DecodeOptions
): DecodeResult<PubcompPacket> {
  const packetIdResult = readPacketId(reader)
  if (!packetIdResult.ok) {
    return packetIdResult
  }

  let reasonCode: PubrelReasonCode | undefined
  let properties: PubcompPacket["properties"]

  if (version === "5.0" && remainingLength > 2) {
    const reasonCodeResult = readReasonCode(reader, PUBREL_REASON_CODES, "§3.7.2.1")
    if (!reasonCodeResult.ok) {
      return reasonCodeResult
    }
    reasonCode = reasonCodeResult.value

    if (remainingLength > 3) {
      const propsResult = decodeProperties(reader, PacketType.PUBCOMP, options)
      if (!propsResult.ok) {
        return propsResult
      }
      if (propsResult.value.size > 0) {
        properties = parsePubAckProperties(propsResult.value)
      }
    }
  }

  return ok({
    type: PacketType.PUBCOMP,
    packetId: packetIdResult.value,
    reasonCode,
    properties
  })
}

// -----------------------------------------------------------------------------
// SUBSCRIBE Decoding (§3.8)
// -----------------------------------------------------------------------------

/**
 * Decode the options byte after a topic filter. Its layout in 5.0: bits 0-1
 * QoS, bit 2 No Local, bit 3 Retain As Published, bits 4-5 Retain Handling,
 * bits 6-7 reserved. In 3.1.1 only bits 0-1 are used and the rest are reserved.
 *
 * @see MQTT 5.0 §3.8.3.1, MQTT 3.1.1 §3.8.3
 */
function decodeSubscriptionOptions(
  byte: number,
  topicFilter: string,
  version: ProtocolVersion
): DecodeResult<SubscriptionOptions> {
  const specRef = version === "5.0" ? "§3.8.3.1" : "§3.8.3"
  const qos = readQoS(byte & 0x03, "subscription qos", specRef)
  if (!qos.ok) {
    return qos
  }
  // 5.0 [MQTT-3.8.3-5], 3.1.1 [MQTT-3-8.3-4]
  if ((byte & (version === "5.0" ? 0xc0 : 0xfc)) !== 0) {
    return err(
      decodeError("MALFORMED_PACKET", "subscription options reserved bits must be 0", specRef)
    )
  }
  if (version !== "5.0") {
    return ok({ qos: qos.value })
  }

  const noLocal = (byte & 0x04) !== 0
  // [MQTT-3.8.3-4]
  if (noLocal && topicFilter.startsWith(SHARED_SUBSCRIPTION_PREFIX)) {
    return err(
      decodeError("PROTOCOL_ERROR", "no local must be 0 on a shared subscription", specRef)
    )
  }
  const retainHandling = (byte >> 4) & 0x03
  if (retainHandling !== 0 && retainHandling !== 1 && retainHandling !== 2) {
    return err(decodeError("PROTOCOL_ERROR", "invalid retain handling value 3", specRef))
  }
  return ok({
    qos: qos.value,
    noLocal,
    retainAsPublished: (byte & 0x08) !== 0,
    retainHandling
  })
}

/**
 * Decode a SUBSCRIBE packet from binary format.
 *
 * @see MQTT 5.0 §3.8
 */
function decodeSubscribe(
  reader: BinaryReader,
  remainingLength: number,
  version: ProtocolVersion,
  options: DecodeOptions
): DecodeResult<SubscribePacket> {
  const startOffset = reader.offset

  const packetIdResult = readPacketId(reader)
  if (!packetIdResult.ok) {
    return packetIdResult
  }

  // Properties (5.0 only)
  let properties: SubscribePacket["properties"]
  if (version === "5.0") {
    const propsResult = decodeProperties(reader, PacketType.SUBSCRIBE, options)
    if (!propsResult.ok) {
      return propsResult
    }
    if (propsResult.value.size > 0) {
      properties = parseSubscribeProperties(propsResult.value)
    }
  }

  // Payload - subscriptions
  const subscriptions: Subscription[] = []
  const endOffset = startOffset + remainingLength

  const { maximumSubscriptionsPerPacket } = options
  while (reader.offset < endOffset) {
    if (
      maximumSubscriptionsPerPacket !== undefined &&
      subscriptions.length >= maximumSubscriptionsPerPacket
    ) {
      return err(
        decodeError(
          "QUOTA_EXCEEDED",
          `subscriptions exceed maximum ${String(maximumSubscriptionsPerPacket)}`,
          "§3.8.3",
          reader.offset
        )
      )
    }

    const topicFilter = reader.readMqttString()
    if (!topicFilter.ok) {
      return topicFilter
    }

    const optionsByte = reader.readUint8()
    if (!optionsByte.ok) {
      return optionsByte
    }

    const subscriptionOptions = decodeSubscriptionOptions(
      optionsByte.value,
      topicFilter.value,
      version
    )
    if (!subscriptionOptions.ok) {
      return subscriptionOptions
    }

    subscriptions.push({
      topicFilter: topicFilter.value,
      options: subscriptionOptions.value
    })
  }

  if (subscriptions.length === 0) {
    return err(
      decodeError("MALFORMED_PACKET", "subscribe must have at least one subscription", "§3.8.3")
    )
  }

  return ok({
    type: PacketType.SUBSCRIBE,
    packetId: packetIdResult.value,
    subscriptions,
    properties
  })
}

// -----------------------------------------------------------------------------
// SUBACK Decoding (§3.9)
// -----------------------------------------------------------------------------

/**
 * Decode a SUBACK packet from binary format.
 *
 * Contains one reason code per subscription in the corresponding SUBSCRIBE.
 *
 * @see MQTT 5.0 §3.9
 */
function decodeSuback(
  reader: BinaryReader,
  remainingLength: number,
  version: ProtocolVersion,
  options: DecodeOptions
): DecodeResult<SubackPacket> {
  const startOffset = reader.offset

  const packetIdResult = readPacketId(reader)
  if (!packetIdResult.ok) {
    return packetIdResult
  }

  // Properties (5.0 only)
  let properties: SubackPacket["properties"]
  if (version === "5.0") {
    const propsResult = decodeProperties(reader, PacketType.SUBACK, options)
    if (!propsResult.ok) {
      return propsResult
    }
    if (propsResult.value.size > 0) {
      properties = parseSubackProperties(propsResult.value)
    }
  }

  // Payload - reason codes
  const reasonCodes: SubackReasonCode[] = []
  const endOffset = startOffset + remainingLength

  const table: readonly SubackReasonCode[] =
    version === "5.0" ? SUBACK_REASON_CODES : SUBACK_RETURN_CODES_311
  while (reader.offset < endOffset) {
    const code = readReasonCode(reader, table, "§3.9.3")
    if (!code.ok) {
      return code
    }
    reasonCodes.push(code.value)
  }

  return ok({
    type: PacketType.SUBACK,
    packetId: packetIdResult.value,
    reasonCodes,
    properties
  })
}

// -----------------------------------------------------------------------------
// UNSUBSCRIBE Decoding (§3.10)
// -----------------------------------------------------------------------------

/**
 * Decode an UNSUBSCRIBE packet from binary format.
 *
 * Payload contains topic filters to unsubscribe from.
 *
 * @see MQTT 5.0 §3.10
 */
function decodeUnsubscribe(
  reader: BinaryReader,
  remainingLength: number,
  version: ProtocolVersion,
  options: DecodeOptions
): DecodeResult<UnsubscribePacket> {
  const startOffset = reader.offset

  const packetIdResult = readPacketId(reader)
  if (!packetIdResult.ok) {
    return packetIdResult
  }

  // Properties (5.0 only)
  let properties: UnsubscribePacket["properties"]
  if (version === "5.0") {
    const propsResult = decodeProperties(reader, PacketType.UNSUBSCRIBE, options)
    if (!propsResult.ok) {
      return propsResult
    }
    if (propsResult.value.size > 0) {
      properties = parseUnsubscribeProperties(propsResult.value)
    }
  }

  // Payload - topic filters
  const topicFilters: string[] = []
  const endOffset = startOffset + remainingLength

  const { maximumSubscriptionsPerPacket } = options
  while (reader.offset < endOffset) {
    if (
      maximumSubscriptionsPerPacket !== undefined &&
      topicFilters.length >= maximumSubscriptionsPerPacket
    ) {
      return err(
        decodeError(
          "QUOTA_EXCEEDED",
          `topic filters exceed maximum ${String(maximumSubscriptionsPerPacket)}`,
          "§3.10.3",
          reader.offset
        )
      )
    }

    const filter = reader.readMqttString()
    if (!filter.ok) {
      return filter
    }
    topicFilters.push(filter.value)
  }

  if (topicFilters.length === 0) {
    return err(
      decodeError("MALFORMED_PACKET", "unsubscribe must have at least one topic filter", "§3.10.3")
    )
  }

  return ok({
    type: PacketType.UNSUBSCRIBE,
    packetId: packetIdResult.value,
    topicFilters,
    properties
  })
}

// -----------------------------------------------------------------------------
// UNSUBACK Decoding (§3.11)
// -----------------------------------------------------------------------------

/**
 * Decode an UNSUBACK packet from binary format.
 *
 * In 5.0, contains reason codes for each topic filter. In 3.1.1, only packet ID.
 *
 * @see MQTT 5.0 §3.11
 */
function decodeUnsuback(
  reader: BinaryReader,
  remainingLength: number,
  version: ProtocolVersion,
  options: DecodeOptions
): DecodeResult<UnsubackPacket> {
  const startOffset = reader.offset

  const packetIdResult = readPacketId(reader)
  if (!packetIdResult.ok) {
    return packetIdResult
  }

  // Properties (5.0 only)
  let properties: UnsubackPacket["properties"]
  let reasonCodes: UnsubackReasonCode[] | undefined

  if (version === "5.0") {
    const propsResult = decodeProperties(reader, PacketType.UNSUBACK, options)
    if (!propsResult.ok) {
      return propsResult
    }
    if (propsResult.value.size > 0) {
      properties = parseUnsubackProperties(propsResult.value)
    }

    // Payload - reason codes (5.0 only)
    reasonCodes = []
    const endOffset = startOffset + remainingLength

    while (reader.offset < endOffset) {
      const code = readReasonCode(reader, UNSUBACK_REASON_CODES, "§3.11.3")
      if (!code.ok) {
        return code
      }
      reasonCodes.push(code.value)
    }
  }

  return ok({
    type: PacketType.UNSUBACK,
    packetId: packetIdResult.value,
    reasonCodes,
    properties
  })
}

// -----------------------------------------------------------------------------
// PINGREQ Decoding (§3.12)
// -----------------------------------------------------------------------------

/** Decode a PINGREQ packet (zero-length body). @see MQTT 5.0 §3.12 */
function decodePingreq(): DecodeResult<PingreqPacket> {
  return ok({ type: PacketType.PINGREQ })
}

// -----------------------------------------------------------------------------
// PINGRESP Decoding (§3.13)
// -----------------------------------------------------------------------------

/** Decode a PINGRESP packet (zero-length body). @see MQTT 5.0 §3.13 */
function decodePingresp(): DecodeResult<PingrespPacket> {
  return ok({ type: PacketType.PINGRESP })
}

// -----------------------------------------------------------------------------
// DISCONNECT Decoding (§3.14)
// -----------------------------------------------------------------------------

/**
 * Decode a DISCONNECT packet from binary format.
 *
 * In 3.1.1, always zero-length. In 5.0, reason code and properties are optional;
 * if remaining length is 0, reason code defaults to 0x00 (normal).
 *
 * @see MQTT 5.0 §3.14
 */
function decodeDisconnect(
  reader: BinaryReader,
  remainingLength: number,
  version: ProtocolVersion,
  options: DecodeOptions
): DecodeResult<DisconnectPacket> {
  // 3.1.1: no variable header or payload
  if (version === "3.1.1" || remainingLength === 0) {
    return ok({ type: PacketType.DISCONNECT })
  }

  // 5.0: reason code and properties
  let reasonCode: DisconnectReasonCode | undefined
  let properties: DisconnectPacket["properties"]

  if (remainingLength > 0) {
    const reasonCodeResult = readReasonCode(reader, DISCONNECT_REASON_CODES, "§3.14.2.1")
    if (!reasonCodeResult.ok) {
      return reasonCodeResult
    }
    reasonCode = reasonCodeResult.value

    if (remainingLength > 1) {
      const propsResult = decodeProperties(reader, PacketType.DISCONNECT, options)
      if (!propsResult.ok) {
        return propsResult
      }
      if (propsResult.value.size > 0) {
        properties = parseDisconnectProperties(propsResult.value)
      }
    }
  }

  return ok({
    type: PacketType.DISCONNECT,
    reasonCode,
    properties
  })
}

// -----------------------------------------------------------------------------
// AUTH Decoding (§3.15) - MQTT 5.0 only
// -----------------------------------------------------------------------------

/**
 * Decode an AUTH packet from binary format (MQTT 5.0 only).
 *
 * Used for extended authentication. Default reason code is 0x00 (success).
 *
 * @see MQTT 5.0 §3.15
 */
function decodeAuth(
  reader: BinaryReader,
  remainingLength: number,
  options: DecodeOptions
): DecodeResult<AuthPacket> {
  let reasonCode: AuthReasonCode = 0x00
  let properties: AuthPacket["properties"]

  if (remainingLength > 0) {
    const reasonCodeResult = readReasonCode(reader, AUTH_REASON_CODES, "§3.15.2.1")
    if (!reasonCodeResult.ok) {
      return reasonCodeResult
    }
    reasonCode = reasonCodeResult.value

    if (remainingLength > 1) {
      const propsResult = decodeProperties(reader, PacketType.AUTH, options)
      if (!propsResult.ok) {
        return propsResult
      }
      if (propsResult.value.size > 0) {
        properties = parseAuthProperties(propsResult.value)
      }
    }
  }

  return ok({
    type: PacketType.AUTH,
    reasonCode,
    properties
  })
}

// -----------------------------------------------------------------------------
// Public API
// -----------------------------------------------------------------------------

/**
 * Decoded packet result with bytes read.
 */
export type DecodedPacket = {
  /** The decoded packet */
  readonly packet: MqttPacket
  /** Total bytes consumed */
  readonly bytesRead: number
}

/** What the fixed header of each packet type must hold. */
type FixedHeaderRule = {
  /** Packet name for error messages. */
  readonly name: string
  /** The reserved flag bits; PUBLISH has none, since its flags carry data. */
  readonly flags?: number
  /** The packet is its fixed header alone. */
  readonly empty?: boolean
  /** MQTT specification section. */
  readonly specRef: string
}

/** Fixed header rules per §2.1.3 and each packet's own section [MQTT-2.1.3-1]. */
const FIXED_HEADER_RULES: Readonly<Partial<Record<number, FixedHeaderRule>>> = {
  [PacketType.CONNECT]: { name: "connect", flags: 0x00, specRef: "§3.1.1" },
  [PacketType.CONNACK]: { name: "connack", flags: 0x00, specRef: "§3.2.1" },
  [PacketType.PUBLISH]: { name: "publish", specRef: "§3.3.1" },
  [PacketType.PUBACK]: { name: "puback", flags: 0x00, specRef: "§3.4.1" },
  [PacketType.PUBREC]: { name: "pubrec", flags: 0x00, specRef: "§3.5.1" },
  [PacketType.PUBREL]: { name: "pubrel", flags: 0x02, specRef: "§3.6.1" },
  [PacketType.PUBCOMP]: { name: "pubcomp", flags: 0x00, specRef: "§3.7.1" },
  [PacketType.SUBSCRIBE]: { name: "subscribe", flags: 0x02, specRef: "§3.8.1" },
  [PacketType.SUBACK]: { name: "suback", flags: 0x00, specRef: "§3.9.1" },
  [PacketType.UNSUBSCRIBE]: { name: "unsubscribe", flags: 0x02, specRef: "§3.10.1" },
  [PacketType.UNSUBACK]: { name: "unsuback", flags: 0x00, specRef: "§3.11.1" },
  [PacketType.PINGREQ]: { name: "pingreq", flags: 0x00, empty: true, specRef: "§3.12.1" },
  [PacketType.PINGRESP]: { name: "pingresp", flags: 0x00, empty: true, specRef: "§3.13.1" },
  [PacketType.DISCONNECT]: { name: "disconnect", flags: 0x00, specRef: "§3.14.1" },
  [PacketType.AUTH]: { name: "auth", flags: 0x00, specRef: "§3.15.1" }
}

/** Decoder context passed to individual decoders. */
type DecoderContext = {
  reader: BinaryReader
  flags: number
  remainingLength: number
  version: ProtocolVersion
  options: DecodeOptions
}

/** Standard decoder function signature. */
type PacketDecoder = (ctx: DecoderContext) => DecodeResult<MqttPacket>

/** Decoder lookup table. */
const PACKET_DECODERS: Readonly<Partial<Record<number, PacketDecoder>>> = {
  [PacketType.CONNECT]: (ctx) => decodeConnect(ctx.reader, ctx.remainingLength, ctx.options),
  [PacketType.CONNACK]: (ctx) =>
    decodeConnack(ctx.reader, ctx.remainingLength, ctx.version, ctx.options),
  [PacketType.PUBLISH]: (ctx) =>
    decodePublish(ctx.reader, ctx.flags, ctx.remainingLength, ctx.version, ctx.options),
  [PacketType.PUBACK]: (ctx) =>
    decodePuback(ctx.reader, ctx.remainingLength, ctx.version, ctx.options),
  [PacketType.PUBREC]: (ctx) =>
    decodePubrec(ctx.reader, ctx.remainingLength, ctx.version, ctx.options),
  [PacketType.PUBREL]: (ctx) =>
    decodePubrel(ctx.reader, ctx.remainingLength, ctx.version, ctx.options),
  [PacketType.PUBCOMP]: (ctx) =>
    decodePubcomp(ctx.reader, ctx.remainingLength, ctx.version, ctx.options),
  [PacketType.SUBSCRIBE]: (ctx) =>
    decodeSubscribe(ctx.reader, ctx.remainingLength, ctx.version, ctx.options),
  [PacketType.SUBACK]: (ctx) =>
    decodeSuback(ctx.reader, ctx.remainingLength, ctx.version, ctx.options),
  [PacketType.UNSUBSCRIBE]: (ctx) =>
    decodeUnsubscribe(ctx.reader, ctx.remainingLength, ctx.version, ctx.options),
  [PacketType.UNSUBACK]: (ctx) =>
    decodeUnsuback(ctx.reader, ctx.remainingLength, ctx.version, ctx.options),
  [PacketType.PINGREQ]: () => decodePingreq(),
  [PacketType.PINGRESP]: () => decodePingresp(),
  [PacketType.DISCONNECT]: (ctx) =>
    decodeDisconnect(ctx.reader, ctx.remainingLength, ctx.version, ctx.options),
  [PacketType.AUTH]: (ctx) => {
    if (ctx.version !== "5.0") {
      return err(decodeError("PROTOCOL_ERROR", "auth packet only valid for mqtt 5.0", "§3.15"))
    }
    return decodeAuth(ctx.reader, ctx.remainingLength, ctx.options)
  }
}

/**
 * Decode an MQTT packet from binary data.
 *
 * The version parameter is used for packets where the version affects
 * the encoding (e.g., properties in 5.0). For CONNECT packets, the
 * version is determined from the packet itself.
 *
 * @param buffer - Buffer containing the packet
 * @param version - Protocol version (default: "5.0")
 * @param offset - Starting offset in buffer (default: 0)
 * @param options - Per-packet bounds on user properties, property bytes and
 *   SUBSCRIBE/UNSUBSCRIBE entries (default: unbounded), and who sent the packet
 * @returns Decoded packet and bytes read, or a decode error;
 *   `PROPERTIES_TOO_LARGE` or `QUOTA_EXCEEDED` when the packet is over those bounds
 *
 * @example
 * ```ts
 * const result = decodePacket(buffer, "5.0")
 * if (result.ok) {
 *   console.log(result.value.packet.type)
 * }
 * ```
 */
export function decodePacket(
  buffer: Uint8Array,
  version: ProtocolVersion = "5.0",
  offset = 0,
  options: DecodeOptions = {}
): DecodeResult<DecodedPacket> {
  const reader = new BinaryReader(buffer, offset)
  const startOffset = reader.offset

  // Parse fixed header
  const header = parseFixedHeader(reader)
  if (!header.ok) {
    return header
  }

  const { packetType, flags, remainingLength } = header.value

  // Validate we have enough bytes for the remaining length
  if (!reader.hasRemaining(remainingLength)) {
    return err(
      decodeError("INCOMPLETE", "not enough bytes for packet payload", undefined, reader.offset)
    )
  }

  // Create a sub-reader constrained to the remaining length
  const payloadReader = reader.subReader(remainingLength)
  if (!payloadReader.ok) {
    return payloadReader
  }

  // Look up the rules and decoder for the packet type
  const rule = FIXED_HEADER_RULES[packetType]
  const decoder = PACKET_DECODERS[packetType]
  if (!rule || !decoder) {
    return err(
      decodeError("MALFORMED_PACKET", `unknown packet type: ${String(packetType)}`, "§2.1.2")
    )
  }

  if (rule.flags !== undefined && flags !== rule.flags) {
    return err(
      decodeError(
        "MALFORMED_PACKET",
        `${rule.name} flags must be 0x0${String(rule.flags)}`,
        rule.specRef
      )
    )
  }

  if (rule.empty === true && remainingLength !== 0) {
    return err(
      decodeError("MALFORMED_PACKET", `${rule.name} must have remaining length 0`, rule.specRef)
    )
  }

  const result = decoder({
    reader: payloadReader.value,
    flags,
    remainingLength,
    version,
    options
  })

  if (!result.ok) {
    return result
  }

  // The remaining length counts this packet's fields and nothing else.
  const unread = payloadReader.value.remaining
  if (unread > 0) {
    return err(
      decodeError(
        "MALFORMED_PACKET",
        `${rule.name} has ${String(unread)} bytes after its last field`,
        rule.specRef
      )
    )
  }

  const bytesRead = reader.offset - startOffset
  return ok({
    packet: result.value,
    bytesRead
  })
}
