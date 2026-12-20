/**
 * MQTT packet types, encoding, and decoding.
 *
 * @packageDocumentation
 */

// Packet types
export type {
  AuthPacket,
  AuthProperties,
  ConnackPacket,
  ConnackProperties,
  ConnectPacket,
  ConnectProperties,
  DisconnectPacket,
  DisconnectProperties,
  MqttPacket,
  PacketOfType,
  PingreqPacket,
  PingrespPacket,
  PubackPacket,
  PubAckProperties,
  PubcompPacket,
  PublishDelivery,
  PublishPacket,
  PublishProperties,
  PubrecPacket,
  PubrelPacket,
  SubackPacket,
  SubackProperties,
  SubscribePacket,
  SubscribeProperties,
  Subscription,
  SubscriptionOptions,
  UnsubackPacket,
  UnsubackProperties,
  UnsubscribePacket,
  UnsubscribeProperties,
  UserProperty,
  WillMessage,
  WillProperties
} from "./types.js"

// Encoding
export { defaultConnackReturnCode311, type EncodeOptions, encodePacket } from "./encode.js"

// Decoding
export { type DecodedPacket, decodePacket } from "./decode.js"

// Properties (for advanced use)
export {
  type DecodeLimits,
  type DecodeOptions,
  decodeProperties,
  encodeEmptyProperties,
  encodeProperties,
  type RawProperties
} from "./properties.js"
