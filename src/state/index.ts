/**
 * State machine module exports.
 *
 * @packageDocumentation
 */

// Types
export type {
  ConnectionState,
  ConnectionStateChange,
  HookContext,
  InboundFlow,
  LifecycleHooks,
  MqttWireOptions,
  OnConnectHook,
  OnDisconnectHook,
  OnErrorHook,
  OnPublishHook,
  OnSendHook,
  OnSubscribeHook,
  OnUnsubscribeHook,
  OutboundFlow,
  PingLimitAction,
  PublishAcknowledgement,
  PublishOutcome,
  QoS1InboundFlow,
  QoS1OutboundFlow,
  QoS2InboundFlow,
  QoS2InboundState,
  QoS2OutboundFlow,
  QoS2OutboundState,
  QoSFlow,
  SessionExpiryKeeper
} from "./types.js"
export { DEFAULT_WIRE_OPTIONS } from "./types.js"

// Packet ID allocator
export { PacketIdAllocator, PacketIdExhaustedError } from "./packet-id.js"

// Topic aliases
export type { OutboundAliasResult } from "./topic-alias.js"
export { TopicAliasError, TopicAliasManager, TopicAliasMap } from "./topic-alias.js"

// QoS flow tracking
export type { AckResult } from "./qos-flow.js"
export { QoSFlowTracker } from "./qos-flow.js"
