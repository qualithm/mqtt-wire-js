/**
 * MQTT 5.0 properties encoding and decoding.
 *
 * Properties are encoded as a variable byte integer length followed by
 * property identifier/value pairs.
 *
 * @packageDocumentation
 */

import { checkRange } from "../codec/errors.js"
import type { BinaryReader } from "../codec/reader.js"
import { utf8ByteLength } from "../codec/utf8.js"
import { variableByteIntegerLength } from "../codec/varint.js"
import type { BinaryWriter } from "../codec/writer.js"
import {
  MAX_VARIABLE_BYTE_INTEGER,
  PACKET_TYPE_NAME,
  PacketType,
  PROPERTY_ID_NAME,
  PropertyId
} from "../constants.js"
import { decodeError, type DecodeFailure, type DecodeResult, err, ok } from "../types.js"
import type {
  AuthProperties,
  ConnackProperties,
  ConnectProperties,
  DisconnectProperties,
  PubAckProperties,
  PublishProperties,
  SubackProperties,
  SubscribeProperties,
  UnsubackProperties,
  UnsubscribeProperties,
  UserProperty,
  WillProperties
} from "./types.js"

// -----------------------------------------------------------------------------
// Property Type Handlers
// -----------------------------------------------------------------------------

/**
 * Property data types per MQTT 5.0 spec.
 */
type PropertyType = "byte" | "uint16" | "uint32" | "varint" | "string" | "binary" | "stringPair"

/** The owner of a CONNECT's will property block, next to the packet types. */
export const WILL_PROPERTIES = 0

/** What carries a property block: a packet type, or a CONNECT's will message. */
export type PropertyOwner = PacketType | typeof WILL_PROPERTIES

/** A bit per owner a property may appear in. */
function inOwners(...owners: PropertyOwner[]): number {
  return owners.reduce<number>((mask, owner) => mask | (1 << owner), 0)
}

/**
 * Property metadata: where it may appear, its data type, whether it can appear
 * multiple times, and the range of a number narrower than its type carries.
 */
type PropertyMeta = {
  readonly type: PropertyType
  /** The packets that may carry it, as `inOwners` bits. */
  readonly owners: number
  readonly multiple?: boolean
  /** Least value the specification allows (default 0). */
  readonly min?: number
  /** Greatest value the specification allows (default: what the type carries). */
  readonly max?: number
  /** Where the specification sets `min` or `max`. */
  readonly rangeRef?: string
}

/** The greatest value each numeric property type carries. */
const TYPE_MAX: Partial<Record<PropertyType, number>> = {
  byte: 0xff,
  uint16: 0xffff,
  uint32: 0xffffffff,
  varint: MAX_VARIABLE_BYTE_INTEGER
}

const CONNECT = inOwners(PacketType.CONNECT)
const CONNACK = inOwners(PacketType.CONNACK)
const HANDSHAKE = CONNECT | CONNACK
const AUTHENTICATION = HANDSHAKE | inOwners(PacketType.AUTH)
const MESSAGE = inOwners(PacketType.PUBLISH, WILL_PROPERTIES)
/** The packets that carry a Reason String. */
const ANSWERS = inOwners(
  PacketType.CONNACK,
  PacketType.PUBACK,
  PacketType.PUBREC,
  PacketType.PUBREL,
  PacketType.PUBCOMP,
  PacketType.SUBACK,
  PacketType.UNSUBACK,
  PacketType.DISCONNECT,
  PacketType.AUTH
)
const ANY = ANSWERS | CONNECT | MESSAGE | inOwners(PacketType.SUBSCRIBE, PacketType.UNSUBSCRIBE)

/**
 * Property definitions per the table in §2.2.2.2.
 */
const PROPERTIES = {
  [PropertyId.PAYLOAD_FORMAT_INDICATOR]: {
    type: "byte",
    owners: MESSAGE,
    max: 1,
    rangeRef: "§3.3.2.3.2"
  },
  [PropertyId.MESSAGE_EXPIRY_INTERVAL]: { type: "uint32", owners: MESSAGE },
  [PropertyId.CONTENT_TYPE]: { type: "string", owners: MESSAGE },
  [PropertyId.RESPONSE_TOPIC]: { type: "string", owners: MESSAGE },
  [PropertyId.CORRELATION_DATA]: { type: "binary", owners: MESSAGE },
  [PropertyId.SUBSCRIPTION_IDENTIFIER]: {
    type: "varint",
    owners: inOwners(PacketType.PUBLISH, PacketType.SUBSCRIBE),
    multiple: true,
    min: 1,
    rangeRef: "§3.8.2.1.2"
  },
  [PropertyId.SESSION_EXPIRY_INTERVAL]: {
    type: "uint32",
    owners: inOwners(PacketType.CONNECT, PacketType.CONNACK, PacketType.DISCONNECT)
  },
  [PropertyId.ASSIGNED_CLIENT_IDENTIFIER]: { type: "string", owners: CONNACK },
  [PropertyId.SERVER_KEEP_ALIVE]: { type: "uint16", owners: CONNACK },
  [PropertyId.AUTHENTICATION_METHOD]: { type: "string", owners: AUTHENTICATION },
  [PropertyId.AUTHENTICATION_DATA]: { type: "binary", owners: AUTHENTICATION },
  [PropertyId.REQUEST_PROBLEM_INFORMATION]: {
    type: "byte",
    owners: CONNECT,
    max: 1,
    rangeRef: "§3.1.2.11.7"
  },
  [PropertyId.WILL_DELAY_INTERVAL]: { type: "uint32", owners: inOwners(WILL_PROPERTIES) },
  [PropertyId.REQUEST_RESPONSE_INFORMATION]: {
    type: "byte",
    owners: CONNECT,
    max: 1,
    rangeRef: "§3.1.2.11.6"
  },
  [PropertyId.RESPONSE_INFORMATION]: { type: "string", owners: CONNACK },
  [PropertyId.SERVER_REFERENCE]: {
    type: "string",
    owners: inOwners(PacketType.CONNACK, PacketType.DISCONNECT)
  },
  [PropertyId.REASON_STRING]: { type: "string", owners: ANSWERS },
  [PropertyId.RECEIVE_MAXIMUM]: {
    type: "uint16",
    owners: HANDSHAKE,
    min: 1,
    rangeRef: "§3.1.2.11.3"
  },
  [PropertyId.TOPIC_ALIAS_MAXIMUM]: { type: "uint16", owners: HANDSHAKE },
  [PropertyId.TOPIC_ALIAS]: {
    type: "uint16",
    owners: inOwners(PacketType.PUBLISH),
    min: 1,
    rangeRef: "§3.3.2.3.4"
  },
  [PropertyId.MAXIMUM_QOS]: { type: "byte", owners: CONNACK, max: 1, rangeRef: "§3.2.2.3.4" },
  [PropertyId.RETAIN_AVAILABLE]: { type: "byte", owners: CONNACK, max: 1, rangeRef: "§3.2.2.3.5" },
  [PropertyId.USER_PROPERTY]: { type: "stringPair", owners: ANY, multiple: true },
  [PropertyId.MAXIMUM_PACKET_SIZE]: {
    type: "uint32",
    owners: HANDSHAKE,
    min: 1,
    rangeRef: "§3.1.2.11.4"
  },
  [PropertyId.WILDCARD_SUBSCRIPTION_AVAILABLE]: {
    type: "byte",
    owners: CONNACK,
    max: 1,
    rangeRef: "§3.2.2.3.11"
  },
  [PropertyId.SUBSCRIPTION_IDENTIFIER_AVAILABLE]: {
    type: "byte",
    owners: CONNACK,
    max: 1,
    rangeRef: "§3.2.2.3.12"
  },
  [PropertyId.SHARED_SUBSCRIPTION_AVAILABLE]: {
    type: "byte",
    owners: CONNACK,
    max: 1,
    rangeRef: "§3.2.2.3.13"
  }
} as const satisfies Record<PropertyId, PropertyMeta>

/** `PROPERTIES` by an identifier read off the wire, which may be unknown. */
const PROPERTY_META: Partial<Record<number, PropertyMeta>> = PROPERTIES

// -----------------------------------------------------------------------------
// Raw Property Map
// -----------------------------------------------------------------------------

/**
 * Raw property value types.
 */
type RawPropertyValue = number | string | Uint8Array | UserProperty | number[]

/**
 * Raw property map for intermediate decode.
 */
export type RawProperties = Map<number, RawPropertyValue | RawPropertyValue[]>

// -----------------------------------------------------------------------------
// Property Size Calculation
// -----------------------------------------------------------------------------

/**
 * Calculate the encoded size of a property value.
 */
function propertyValueSize(type: PropertyType, value: RawPropertyValue): number {
  switch (type) {
    case "byte":
      return 1
    case "uint16":
      return 2
    case "uint32":
      return 4
    case "varint":
      return variableByteIntegerLength(value as number)
    case "string":
      return 2 + utf8ByteLength(value as string)
    case "binary":
      return 2 + (value as Uint8Array).length
    case "stringPair": {
      const [key, val] = value as UserProperty
      return 2 + utf8ByteLength(key) + 2 + utf8ByteLength(val)
    }
  }
}

/**
 * Calculate total size of encoded properties (excluding length prefix).
 */
export function calculatePropertiesSize(properties: RawProperties): number {
  let size = 0
  for (const [id, value] of properties) {
    const meta = PROPERTY_META[id]
    if (!meta) {
      continue
    }

    if (Array.isArray(value)) {
      for (const v of value) {
        size += variableByteIntegerLength(id) + propertyValueSize(meta.type, v)
      }
    } else {
      size += variableByteIntegerLength(id) + propertyValueSize(meta.type, value)
    }
  }
  return size
}

// -----------------------------------------------------------------------------
// Property Encoding
// -----------------------------------------------------------------------------

/**
 * Write a single property value.
 */
function writePropertyValue(
  writer: BinaryWriter,
  type: PropertyType,
  value: RawPropertyValue
): void {
  switch (type) {
    case "byte":
      writer.writeUint8(value as number)
      break
    case "uint16":
      writer.writeUint16(value as number)
      break
    case "uint32":
      writer.writeUint32(value as number)
      break
    case "varint":
      writer.writeVariableByteInteger(value as number)
      break
    case "string":
      writer.writeMqttString(value as string)
      break
    case "binary":
      writer.writeMqttBinary(value as Uint8Array)
      break
    case "stringPair": {
      const [key, val] = value as UserProperty
      writer.writeMqttString(key)
      writer.writeMqttString(val)
      break
    }
  }
}

/** Check every number against what its property may carry. */
function checkPropertyRanges(properties: RawProperties): void {
  for (const [id, value] of properties) {
    const meta = PROPERTY_META[id]
    const typeMax = meta && TYPE_MAX[meta.type]
    if (typeMax === undefined) {
      continue
    }
    for (const number of (Array.isArray(value) ? value : [value]) as number[]) {
      checkRange(PROPERTY_ID_NAME[id as PropertyId], number, meta?.min ?? 0, meta?.max ?? typeMax)
    }
  }
}

/**
 * Encode properties to a writer.
 *
 * @throws {EncodeError} when a number isn't one its property may carry; nothing is written
 */
export function encodeProperties(writer: BinaryWriter, properties: RawProperties): void {
  checkPropertyRanges(properties)
  const size = calculatePropertiesSize(properties)
  writer.writeVariableByteInteger(size)

  for (const [id, value] of properties) {
    const meta = PROPERTY_META[id]
    if (!meta) {
      continue
    }

    if (Array.isArray(value)) {
      for (const v of value) {
        writer.writeVariableByteInteger(id)
        writePropertyValue(writer, meta.type, v)
      }
    } else {
      writer.writeVariableByteInteger(id)
      writePropertyValue(writer, meta.type, value)
    }
  }
}

/**
 * Write empty properties (just length = 0).
 */
export function encodeEmptyProperties(writer: BinaryWriter): void {
  writer.writeVariableByteInteger(0)
}

// -----------------------------------------------------------------------------
// Property Decoding
// -----------------------------------------------------------------------------

/**
 * Read a single property value.
 */
function readPropertyValue(
  reader: BinaryReader,
  type: PropertyType
): DecodeResult<RawPropertyValue> {
  switch (type) {
    case "byte":
      return reader.readUint8()
    case "uint16":
      return reader.readUint16()
    case "uint32":
      return reader.readUint32()
    case "varint":
      return reader.readVariableByteInteger()
    case "string":
      return reader.readMqttString()
    case "binary":
      return reader.readMqttBinary()
    case "stringPair": {
      const key = reader.readMqttString()
      if (!key.ok) {
        return key
      }
      const val = reader.readMqttString()
      if (!val.ok) {
        return val
      }
      return ok([key.value, val.value] as const)
    }
  }
}

/**
 * Per-packet bounds on what the decoder allocates. Each is unbounded when
 * unset; a packet over one is refused before the decoder allocates past it.
 */
export type DecodeLimits = {
  /**
   * The most USER_PROPERTY pairs in one property block. Over it, decoding
   * fails with `QUOTA_EXCEEDED` before the next pair is read.
   */
  readonly maximumUserProperties?: number
  /**
   * The longest property block, in bytes, not counting its length prefix.
   * Over it, decoding fails with `PROPERTIES_TOO_LARGE` before any property
   * is read.
   */
  readonly maximumPropertyBytes?: number
  /**
   * The most entries in one SUBSCRIBE (topic filter and options) or
   * UNSUBSCRIBE (topic filter). Over it, decoding fails with
   * `QUOTA_EXCEEDED` before the next entry is read.
   */
  readonly maximumSubscriptionsPerPacket?: number
}

/**
 * Options for `decodePacket`: its bounds, and who sent the packet.
 */
export type DecodeOptions = DecodeLimits & {
  /**
   * Which side sent the packet. A rule that binds only one side is checked
   * only when this names it: a client's PUBLISH must not carry a Subscription
   * Identifier [MQTT-3.3.4-6]. `MqttWire` always decodes as from the client.
   */
  readonly sender?: "client" | "server"
}

/** The error for a property `owner` must not carry. */
function checkPlacement(
  id: number,
  meta: PropertyMeta,
  owner: PropertyOwner,
  sender: DecodeOptions["sender"],
  offset: number
): DecodeFailure | undefined {
  const name = PROPERTY_ID_NAME[id as PropertyId]
  if ((meta.owners & (1 << owner)) === 0) {
    const place = owner === WILL_PROPERTIES ? "will properties" : PACKET_TYPE_NAME[owner]
    return err(
      decodeError("MALFORMED_PACKET", `${name} is not allowed in ${place}`, "§2.2.2.2", offset)
    )
  }
  if (
    id === PropertyId.SUBSCRIPTION_IDENTIFIER &&
    owner === PacketType.PUBLISH &&
    sender === "client"
  ) {
    return err(
      decodeError("PROTOCOL_ERROR", `${name} is not allowed from a client`, "§3.3.4", offset)
    )
  }
  return undefined
}

/** The error for a number outside what its property may carry. */
function checkValue(
  id: number,
  meta: PropertyMeta,
  value: RawPropertyValue,
  offset: number
): DecodeFailure | undefined {
  const { min = 0, max = Number.POSITIVE_INFINITY } = meta
  if (typeof value !== "number" || (value >= min && value <= max)) {
    return undefined
  }
  const name = PROPERTY_ID_NAME[id as PropertyId]
  return err(
    decodeError("PROTOCOL_ERROR", `${name} must not be ${String(value)}`, meta.rangeRef, offset)
  )
}

/**
 * Decode properties from a reader.
 *
 * @param reader - Reader positioned at the property length
 * @param owner - The packet type the block is in, or `WILL_PROPERTIES`
 * @param options - Bounds on the block's size and user property count, and
 *   who sent the packet
 * @returns The properties by id, or a decode error: `MALFORMED_PACKET` for a
 *   property `owner` doesn't carry, `PROTOCOL_ERROR` for a repeated property or
 *   a value the specification forbids, and `PROPERTIES_TOO_LARGE` or
 *   `QUOTA_EXCEEDED` when the block is over its bounds
 */
export function decodeProperties(
  reader: BinaryReader,
  owner: PropertyOwner,
  options: DecodeOptions = {}
): DecodeResult<RawProperties> {
  const lengthResult = reader.readVariableByteInteger()
  if (!lengthResult.ok) {
    return lengthResult
  }

  const length = lengthResult.value
  const { maximumPropertyBytes, maximumUserProperties, sender } = options
  if (maximumPropertyBytes !== undefined && length > maximumPropertyBytes) {
    return err(
      decodeError(
        "PROPERTIES_TOO_LARGE",
        `property length ${String(length)} exceeds maximum ${String(maximumPropertyBytes)}`,
        "§2.2.2.1",
        reader.offset
      )
    )
  }
  const properties: RawProperties = new Map()
  let userProperties = 0

  if (length === 0) {
    return ok(properties)
  }

  // Properties are read inside their declared length: one that runs past it
  // is MALFORMED_PACKET, never a read of the fields that follow (§2.2.2.1).
  const sectionResult = reader.subReader(length)
  if (!sectionResult.ok) {
    return sectionResult
  }
  const section = sectionResult.value

  while (!section.isAtEnd) {
    const idResult = section.readVariableByteInteger()
    if (!idResult.ok) {
      return idResult
    }

    const id = idResult.value
    const meta = PROPERTY_META[id]

    if (!meta) {
      return err(
        decodeError(
          "INVALID_PROPERTY_ID",
          `unknown property id: ${String(id)}`,
          "§2.2.2.2",
          section.offset
        )
      )
    }

    const misplaced = checkPlacement(id, meta, owner, sender, section.offset)
    if (misplaced) {
      return misplaced
    }

    if (id === PropertyId.USER_PROPERTY && maximumUserProperties !== undefined) {
      if (userProperties >= maximumUserProperties) {
        return err(
          decodeError(
            "QUOTA_EXCEEDED",
            `user properties exceed maximum ${String(maximumUserProperties)}`,
            "§3.3.2.3.7",
            section.offset
          )
        )
      }
      userProperties++
    }

    const valueResult = readPropertyValue(section, meta.type)
    if (!valueResult.ok) {
      return valueResult
    }
    const forbidden = checkValue(id, meta, valueResult.value, section.offset)
    if (forbidden) {
      return forbidden
    }

    if (meta.multiple === true) {
      const existing = properties.get(id)
      if (
        existing !== undefined &&
        id !== PropertyId.USER_PROPERTY &&
        owner !== PacketType.PUBLISH
      ) {
        // Only a PUBLISH repeats the Subscription Identifier.
        return err(
          decodeError(
            "PROTOCOL_ERROR",
            `duplicate property id: ${String(id)}`,
            "§3.8.2.1.2",
            section.offset
          )
        )
      }
      if (existing !== undefined) {
        if (Array.isArray(existing)) {
          ;(existing as RawPropertyValue[]).push(valueResult.value)
        } else {
          properties.set(id, [existing, valueResult.value])
        }
      } else {
        properties.set(id, [valueResult.value])
      }
    } else {
      if (properties.has(id)) {
        return err(
          decodeError(
            "PROTOCOL_ERROR",
            `duplicate property id: ${String(id)}`,
            "§2.2.2.2",
            section.offset
          )
        )
      }
      properties.set(id, valueResult.value)
    }
  }

  return ok(properties)
}

// -----------------------------------------------------------------------------
// Property Builders
// -----------------------------------------------------------------------------

/**
 * Build RawProperties from ConnectProperties.
 */
export function buildConnectProperties(props: ConnectProperties): RawProperties {
  const raw: RawProperties = new Map()

  if (props.sessionExpiryInterval !== undefined) {
    raw.set(PropertyId.SESSION_EXPIRY_INTERVAL, props.sessionExpiryInterval)
  }
  if (props.receiveMaximum !== undefined) {
    raw.set(PropertyId.RECEIVE_MAXIMUM, props.receiveMaximum)
  }
  if (props.maximumPacketSize !== undefined) {
    raw.set(PropertyId.MAXIMUM_PACKET_SIZE, props.maximumPacketSize)
  }
  if (props.topicAliasMaximum !== undefined) {
    raw.set(PropertyId.TOPIC_ALIAS_MAXIMUM, props.topicAliasMaximum)
  }
  if (props.requestResponseInformation !== undefined) {
    raw.set(PropertyId.REQUEST_RESPONSE_INFORMATION, props.requestResponseInformation ? 1 : 0)
  }
  if (props.requestProblemInformation !== undefined) {
    raw.set(PropertyId.REQUEST_PROBLEM_INFORMATION, props.requestProblemInformation ? 1 : 0)
  }
  if (props.authenticationMethod !== undefined) {
    raw.set(PropertyId.AUTHENTICATION_METHOD, props.authenticationMethod)
  }
  if (props.authenticationData !== undefined) {
    raw.set(PropertyId.AUTHENTICATION_DATA, props.authenticationData)
  }
  if (props.userProperties !== undefined && props.userProperties.length > 0) {
    raw.set(PropertyId.USER_PROPERTY, [...props.userProperties])
  }

  return raw
}

/**
 * Build RawProperties from WillProperties.
 */
export function buildWillProperties(props: WillProperties): RawProperties {
  const raw: RawProperties = new Map()

  if (props.willDelayInterval !== undefined) {
    raw.set(PropertyId.WILL_DELAY_INTERVAL, props.willDelayInterval)
  }
  if (props.payloadFormatIndicator !== undefined) {
    raw.set(PropertyId.PAYLOAD_FORMAT_INDICATOR, props.payloadFormatIndicator)
  }
  if (props.messageExpiryInterval !== undefined) {
    raw.set(PropertyId.MESSAGE_EXPIRY_INTERVAL, props.messageExpiryInterval)
  }
  if (props.contentType !== undefined) {
    raw.set(PropertyId.CONTENT_TYPE, props.contentType)
  }
  if (props.responseTopic !== undefined) {
    raw.set(PropertyId.RESPONSE_TOPIC, props.responseTopic)
  }
  if (props.correlationData !== undefined) {
    raw.set(PropertyId.CORRELATION_DATA, props.correlationData)
  }
  if (props.userProperties !== undefined && props.userProperties.length > 0) {
    raw.set(PropertyId.USER_PROPERTY, [...props.userProperties])
  }

  return raw
}

// -----------------------------------------------------------------------------
// Property Builder Helpers
// -----------------------------------------------------------------------------

/** Set property if value is defined. */
function setIfDefined(
  raw: RawProperties,
  id: PropertyId,
  value: RawPropertyValue | undefined
): void {
  if (value !== undefined) {
    raw.set(id, value)
  }
}

/** Set boolean property as 0/1 if defined. */
function setBoolIfDefined(raw: RawProperties, id: PropertyId, value: boolean | undefined): void {
  if (value !== undefined) {
    raw.set(id, value ? 1 : 0)
  }
}

/** Set user properties if non-empty. */
function setUserProperties(
  raw: RawProperties,
  userProperties: readonly (readonly [string, string])[] | undefined
): void {
  if (userProperties !== undefined && userProperties.length > 0) {
    raw.set(PropertyId.USER_PROPERTY, [...userProperties])
  }
}

/**
 * Build RawProperties from ConnackProperties.
 */
export function buildConnackProperties(props: ConnackProperties): RawProperties {
  const raw: RawProperties = new Map()

  setIfDefined(raw, PropertyId.SESSION_EXPIRY_INTERVAL, props.sessionExpiryInterval)
  setIfDefined(raw, PropertyId.RECEIVE_MAXIMUM, props.receiveMaximum)
  setIfDefined(raw, PropertyId.MAXIMUM_QOS, props.maximumQoS)
  setBoolIfDefined(raw, PropertyId.RETAIN_AVAILABLE, props.retainAvailable)
  setIfDefined(raw, PropertyId.MAXIMUM_PACKET_SIZE, props.maximumPacketSize)
  setIfDefined(raw, PropertyId.ASSIGNED_CLIENT_IDENTIFIER, props.assignedClientIdentifier)
  setIfDefined(raw, PropertyId.TOPIC_ALIAS_MAXIMUM, props.topicAliasMaximum)
  setIfDefined(raw, PropertyId.REASON_STRING, props.reasonString)
  setBoolIfDefined(
    raw,
    PropertyId.WILDCARD_SUBSCRIPTION_AVAILABLE,
    props.wildcardSubscriptionAvailable
  )
  setBoolIfDefined(
    raw,
    PropertyId.SUBSCRIPTION_IDENTIFIER_AVAILABLE,
    props.subscriptionIdentifiersAvailable
  )
  setBoolIfDefined(raw, PropertyId.SHARED_SUBSCRIPTION_AVAILABLE, props.sharedSubscriptionAvailable)
  setIfDefined(raw, PropertyId.SERVER_KEEP_ALIVE, props.serverKeepAlive)
  setIfDefined(raw, PropertyId.RESPONSE_INFORMATION, props.responseInformation)
  setIfDefined(raw, PropertyId.SERVER_REFERENCE, props.serverReference)
  setIfDefined(raw, PropertyId.AUTHENTICATION_METHOD, props.authenticationMethod)
  setIfDefined(raw, PropertyId.AUTHENTICATION_DATA, props.authenticationData)
  setUserProperties(raw, props.userProperties)

  return raw
}

/**
 * Build RawProperties from PublishProperties.
 */
export function buildPublishProperties(props: PublishProperties): RawProperties {
  const raw: RawProperties = new Map()

  if (props.payloadFormatIndicator !== undefined) {
    raw.set(PropertyId.PAYLOAD_FORMAT_INDICATOR, props.payloadFormatIndicator)
  }
  if (props.messageExpiryInterval !== undefined) {
    raw.set(PropertyId.MESSAGE_EXPIRY_INTERVAL, props.messageExpiryInterval)
  }
  if (props.topicAlias !== undefined) {
    raw.set(PropertyId.TOPIC_ALIAS, props.topicAlias)
  }
  if (props.responseTopic !== undefined) {
    raw.set(PropertyId.RESPONSE_TOPIC, props.responseTopic)
  }
  if (props.correlationData !== undefined) {
    raw.set(PropertyId.CORRELATION_DATA, props.correlationData)
  }
  if (props.subscriptionIdentifiers !== undefined && props.subscriptionIdentifiers.length > 0) {
    raw.set(PropertyId.SUBSCRIPTION_IDENTIFIER, [...props.subscriptionIdentifiers])
  }
  if (props.contentType !== undefined) {
    raw.set(PropertyId.CONTENT_TYPE, props.contentType)
  }
  if (props.userProperties !== undefined && props.userProperties.length > 0) {
    raw.set(PropertyId.USER_PROPERTY, [...props.userProperties])
  }

  return raw
}

/**
 * Build RawProperties from PubAckProperties (shared by PUBACK/PUBREC/PUBREL/PUBCOMP).
 */
export function buildPubAckProperties(props: PubAckProperties): RawProperties {
  const raw: RawProperties = new Map()

  if (props.reasonString !== undefined) {
    raw.set(PropertyId.REASON_STRING, props.reasonString)
  }
  if (props.userProperties !== undefined && props.userProperties.length > 0) {
    raw.set(PropertyId.USER_PROPERTY, [...props.userProperties])
  }

  return raw
}

/**
 * Build RawProperties from SubscribeProperties.
 */
export function buildSubscribeProperties(props: SubscribeProperties): RawProperties {
  const raw: RawProperties = new Map()

  if (props.subscriptionIdentifier !== undefined) {
    raw.set(PropertyId.SUBSCRIPTION_IDENTIFIER, [props.subscriptionIdentifier])
  }
  if (props.userProperties !== undefined && props.userProperties.length > 0) {
    raw.set(PropertyId.USER_PROPERTY, [...props.userProperties])
  }

  return raw
}

/**
 * Build RawProperties from SubackProperties.
 */
export function buildSubackProperties(props: SubackProperties): RawProperties {
  const raw: RawProperties = new Map()

  if (props.reasonString !== undefined) {
    raw.set(PropertyId.REASON_STRING, props.reasonString)
  }
  if (props.userProperties !== undefined && props.userProperties.length > 0) {
    raw.set(PropertyId.USER_PROPERTY, [...props.userProperties])
  }

  return raw
}

/**
 * Build RawProperties from UnsubscribeProperties.
 */
export function buildUnsubscribeProperties(props: UnsubscribeProperties): RawProperties {
  const raw: RawProperties = new Map()

  if (props.userProperties !== undefined && props.userProperties.length > 0) {
    raw.set(PropertyId.USER_PROPERTY, [...props.userProperties])
  }

  return raw
}

/**
 * Build RawProperties from UnsubackProperties.
 */
export function buildUnsubackProperties(props: UnsubackProperties): RawProperties {
  const raw: RawProperties = new Map()

  if (props.reasonString !== undefined) {
    raw.set(PropertyId.REASON_STRING, props.reasonString)
  }
  if (props.userProperties !== undefined && props.userProperties.length > 0) {
    raw.set(PropertyId.USER_PROPERTY, [...props.userProperties])
  }

  return raw
}

/**
 * Build RawProperties from DisconnectProperties.
 */
export function buildDisconnectProperties(props: DisconnectProperties): RawProperties {
  const raw: RawProperties = new Map()

  if (props.sessionExpiryInterval !== undefined) {
    raw.set(PropertyId.SESSION_EXPIRY_INTERVAL, props.sessionExpiryInterval)
  }
  if (props.reasonString !== undefined) {
    raw.set(PropertyId.REASON_STRING, props.reasonString)
  }
  if (props.serverReference !== undefined) {
    raw.set(PropertyId.SERVER_REFERENCE, props.serverReference)
  }
  if (props.userProperties !== undefined && props.userProperties.length > 0) {
    raw.set(PropertyId.USER_PROPERTY, [...props.userProperties])
  }

  return raw
}

/**
 * Build RawProperties from AuthProperties.
 */
export function buildAuthProperties(props: AuthProperties): RawProperties {
  const raw: RawProperties = new Map()

  if (props.authenticationMethod !== undefined) {
    raw.set(PropertyId.AUTHENTICATION_METHOD, props.authenticationMethod)
  }
  if (props.authenticationData !== undefined) {
    raw.set(PropertyId.AUTHENTICATION_DATA, props.authenticationData)
  }
  if (props.reasonString !== undefined) {
    raw.set(PropertyId.REASON_STRING, props.reasonString)
  }
  if (props.userProperties !== undefined && props.userProperties.length > 0) {
    raw.set(PropertyId.USER_PROPERTY, [...props.userProperties])
  }

  return raw
}

// -----------------------------------------------------------------------------
// Property Parsers
// -----------------------------------------------------------------------------

type Mutable<T> = { -readonly [K in keyof T]: T[K] }

/** The value each property type decodes to. */
type TypeValue = {
  byte: number
  uint16: number
  uint32: number
  varint: number
  string: string
  binary: Uint8Array
  stringPair: UserProperty
}

/** The value property `Id` decodes to. */
type ValueOf<Id extends PropertyId> = TypeValue[(typeof PROPERTIES)[Id]["type"]]

/** The properties that decode to a list. */
type ListId = typeof PropertyId.USER_PROPERTY | typeof PropertyId.SUBSCRIPTION_IDENTIFIER

/** The properties whose value is checked to be 0 or 1. */
type BitId = {
  [Id in PropertyId]: (typeof PROPERTIES)[Id] extends { readonly max: 1 } ? Id : never
}[PropertyId]

// decodeProperties stores each value under its id as PROPERTIES types it, so
// these reads are the only casts the parsers need.

function readValue<Id extends Exclude<PropertyId, ListId>>(
  raw: RawProperties,
  id: Id
): ValueOf<Id> | undefined {
  return raw.get(id) as ValueOf<Id> | undefined
}

function readList<Id extends ListId>(raw: RawProperties, id: Id): ValueOf<Id>[] | undefined {
  return raw.get(id) as ValueOf<Id>[] | undefined
}

function readBit(raw: RawProperties, id: BitId): 0 | 1 | undefined {
  return raw.get(id) as 0 | 1 | undefined
}

function readBoolean(raw: RawProperties, id: BitId): boolean | undefined {
  const bit = readBit(raw, id)
  return bit === undefined ? undefined : bit === 1
}

/** Set `key` unless `value` is undefined, so an absent property leaves no key. */
function setDefined<T, K extends keyof T>(props: T, key: K, value: T[K] | undefined): void {
  if (value !== undefined) {
    props[key] = value
  }
}

/**
 * Parse RawProperties to ConnectProperties.
 */
export function parseConnectProperties(raw: RawProperties): ConnectProperties {
  const props: Mutable<ConnectProperties> = {}
  setDefined(props, "sessionExpiryInterval", readValue(raw, PropertyId.SESSION_EXPIRY_INTERVAL))
  setDefined(props, "receiveMaximum", readValue(raw, PropertyId.RECEIVE_MAXIMUM))
  setDefined(props, "maximumPacketSize", readValue(raw, PropertyId.MAXIMUM_PACKET_SIZE))
  setDefined(props, "topicAliasMaximum", readValue(raw, PropertyId.TOPIC_ALIAS_MAXIMUM))
  setDefined(
    props,
    "requestResponseInformation",
    readBoolean(raw, PropertyId.REQUEST_RESPONSE_INFORMATION)
  )
  setDefined(
    props,
    "requestProblemInformation",
    readBoolean(raw, PropertyId.REQUEST_PROBLEM_INFORMATION)
  )
  setDefined(props, "authenticationMethod", readValue(raw, PropertyId.AUTHENTICATION_METHOD))
  setDefined(props, "authenticationData", readValue(raw, PropertyId.AUTHENTICATION_DATA))
  setDefined(props, "userProperties", readList(raw, PropertyId.USER_PROPERTY))
  return props
}

/**
 * Parse RawProperties to WillProperties.
 */
export function parseWillProperties(raw: RawProperties): WillProperties {
  const props: Mutable<WillProperties> = {}
  setDefined(props, "willDelayInterval", readValue(raw, PropertyId.WILL_DELAY_INTERVAL))
  setDefined(props, "payloadFormatIndicator", readBit(raw, PropertyId.PAYLOAD_FORMAT_INDICATOR))
  setDefined(props, "messageExpiryInterval", readValue(raw, PropertyId.MESSAGE_EXPIRY_INTERVAL))
  setDefined(props, "contentType", readValue(raw, PropertyId.CONTENT_TYPE))
  setDefined(props, "responseTopic", readValue(raw, PropertyId.RESPONSE_TOPIC))
  setDefined(props, "correlationData", readValue(raw, PropertyId.CORRELATION_DATA))
  setDefined(props, "userProperties", readList(raw, PropertyId.USER_PROPERTY))
  return props
}

/**
 * Parse RawProperties to ConnackProperties.
 */
export function parseConnackProperties(raw: RawProperties): ConnackProperties {
  const props: Mutable<ConnackProperties> = {}
  setDefined(props, "sessionExpiryInterval", readValue(raw, PropertyId.SESSION_EXPIRY_INTERVAL))
  setDefined(props, "receiveMaximum", readValue(raw, PropertyId.RECEIVE_MAXIMUM))
  setDefined(props, "maximumQoS", readBit(raw, PropertyId.MAXIMUM_QOS))
  setDefined(props, "retainAvailable", readBoolean(raw, PropertyId.RETAIN_AVAILABLE))
  setDefined(props, "maximumPacketSize", readValue(raw, PropertyId.MAXIMUM_PACKET_SIZE))
  setDefined(
    props,
    "assignedClientIdentifier",
    readValue(raw, PropertyId.ASSIGNED_CLIENT_IDENTIFIER)
  )
  setDefined(props, "topicAliasMaximum", readValue(raw, PropertyId.TOPIC_ALIAS_MAXIMUM))
  setDefined(props, "reasonString", readValue(raw, PropertyId.REASON_STRING))
  setDefined(
    props,
    "wildcardSubscriptionAvailable",
    readBoolean(raw, PropertyId.WILDCARD_SUBSCRIPTION_AVAILABLE)
  )
  setDefined(
    props,
    "subscriptionIdentifiersAvailable",
    readBoolean(raw, PropertyId.SUBSCRIPTION_IDENTIFIER_AVAILABLE)
  )
  setDefined(
    props,
    "sharedSubscriptionAvailable",
    readBoolean(raw, PropertyId.SHARED_SUBSCRIPTION_AVAILABLE)
  )
  setDefined(props, "serverKeepAlive", readValue(raw, PropertyId.SERVER_KEEP_ALIVE))
  setDefined(props, "responseInformation", readValue(raw, PropertyId.RESPONSE_INFORMATION))
  setDefined(props, "serverReference", readValue(raw, PropertyId.SERVER_REFERENCE))
  setDefined(props, "authenticationMethod", readValue(raw, PropertyId.AUTHENTICATION_METHOD))
  setDefined(props, "authenticationData", readValue(raw, PropertyId.AUTHENTICATION_DATA))
  setDefined(props, "userProperties", readList(raw, PropertyId.USER_PROPERTY))
  return props
}

/**
 * Parse RawProperties to PublishProperties.
 */
export function parsePublishProperties(raw: RawProperties): PublishProperties {
  const props: Mutable<PublishProperties> = {}
  setDefined(props, "payloadFormatIndicator", readBit(raw, PropertyId.PAYLOAD_FORMAT_INDICATOR))
  setDefined(props, "messageExpiryInterval", readValue(raw, PropertyId.MESSAGE_EXPIRY_INTERVAL))
  setDefined(props, "topicAlias", readValue(raw, PropertyId.TOPIC_ALIAS))
  setDefined(props, "responseTopic", readValue(raw, PropertyId.RESPONSE_TOPIC))
  setDefined(props, "correlationData", readValue(raw, PropertyId.CORRELATION_DATA))
  setDefined(props, "subscriptionIdentifiers", readList(raw, PropertyId.SUBSCRIPTION_IDENTIFIER))
  setDefined(props, "contentType", readValue(raw, PropertyId.CONTENT_TYPE))
  setDefined(props, "userProperties", readList(raw, PropertyId.USER_PROPERTY))
  return props
}

/**
 * Parse RawProperties to PubAckProperties.
 */
export function parsePubAckProperties(raw: RawProperties): PubAckProperties {
  const props: Mutable<PubAckProperties> = {}
  setDefined(props, "reasonString", readValue(raw, PropertyId.REASON_STRING))
  setDefined(props, "userProperties", readList(raw, PropertyId.USER_PROPERTY))
  return props
}

/**
 * Parse RawProperties to SubscribeProperties.
 */
export function parseSubscribeProperties(raw: RawProperties): SubscribeProperties {
  const props: Mutable<SubscribeProperties> = {}
  setDefined(
    props,
    "subscriptionIdentifier",
    readList(raw, PropertyId.SUBSCRIPTION_IDENTIFIER)?.[0]
  )
  setDefined(props, "userProperties", readList(raw, PropertyId.USER_PROPERTY))
  return props
}

/**
 * Parse RawProperties to SubackProperties.
 */
export function parseSubackProperties(raw: RawProperties): SubackProperties {
  const props: Mutable<SubackProperties> = {}
  setDefined(props, "reasonString", readValue(raw, PropertyId.REASON_STRING))
  setDefined(props, "userProperties", readList(raw, PropertyId.USER_PROPERTY))
  return props
}

/**
 * Parse RawProperties to UnsubscribeProperties.
 */
export function parseUnsubscribeProperties(raw: RawProperties): UnsubscribeProperties {
  const props: Mutable<UnsubscribeProperties> = {}
  setDefined(props, "userProperties", readList(raw, PropertyId.USER_PROPERTY))
  return props
}

/**
 * Parse RawProperties to UnsubackProperties.
 */
export function parseUnsubackProperties(raw: RawProperties): UnsubackProperties {
  const props: Mutable<UnsubackProperties> = {}
  setDefined(props, "reasonString", readValue(raw, PropertyId.REASON_STRING))
  setDefined(props, "userProperties", readList(raw, PropertyId.USER_PROPERTY))
  return props
}

/**
 * Parse RawProperties to DisconnectProperties.
 */
export function parseDisconnectProperties(raw: RawProperties): DisconnectProperties {
  const props: Mutable<DisconnectProperties> = {}
  setDefined(props, "sessionExpiryInterval", readValue(raw, PropertyId.SESSION_EXPIRY_INTERVAL))
  setDefined(props, "reasonString", readValue(raw, PropertyId.REASON_STRING))
  setDefined(props, "serverReference", readValue(raw, PropertyId.SERVER_REFERENCE))
  setDefined(props, "userProperties", readList(raw, PropertyId.USER_PROPERTY))
  return props
}

/**
 * Parse RawProperties to AuthProperties.
 */
export function parseAuthProperties(raw: RawProperties): AuthProperties {
  const props: Mutable<AuthProperties> = {}
  setDefined(props, "authenticationMethod", readValue(raw, PropertyId.AUTHENTICATION_METHOD))
  setDefined(props, "authenticationData", readValue(raw, PropertyId.AUTHENTICATION_DATA))
  setDefined(props, "reasonString", readValue(raw, PropertyId.REASON_STRING))
  setDefined(props, "userProperties", readList(raw, PropertyId.USER_PROPERTY))
  return props
}
