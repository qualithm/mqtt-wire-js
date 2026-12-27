/**
 * State machine types for MQTT connection management (server-side).
 *
 * @packageDocumentation
 */

import { DEFAULT_MAXIMUM_PACKET_SIZE, DEFAULT_RECEIVE_MAXIMUM } from "../constants.js"
import type {
  ConnackPacket,
  ConnectPacket,
  DisconnectPacket,
  PubackPacket,
  PubcompPacket,
  PublishPacket,
  PubrecPacket,
  SubackPacket,
  SubscribePacket,
  UnsubackPacket,
  UnsubscribePacket
} from "../packets/types.js"
import type { PubackReasonCode } from "../reason-codes.js"
import type { QoS, ReasonCode } from "../types.js"

// -----------------------------------------------------------------------------
// Connection States
// -----------------------------------------------------------------------------

/**
 * Connection state machine states (server-side).
 *
 * @see MQTT 5.0 §4.1
 */
export type ConnectionState =
  | "awaiting-connect" // Waiting for client CONNECT
  | "connected" // CONNACK sent, session active
  | "disconnecting" // Ending: only the server's DISCONNECT may still go out
  | "disconnected" // Connection closed

/**
 * Connection state change event.
 */
export type ConnectionStateChange = {
  /** Previous connection state. */
  readonly previous: ConnectionState
  /** Current connection state. */
  readonly current: ConnectionState
  /** Reason code for the state change. */
  readonly reason?: ReasonCode
  /** Timestamp when the state change occurred. */
  readonly timestamp: number
}

// -----------------------------------------------------------------------------
// QoS Flow States
// -----------------------------------------------------------------------------

/**
 * QoS 1 outbound flow state (server → client).
 *
 * Server sends PUBLISH → awaits PUBACK from client.
 */
export type QoS1OutboundFlow = {
  /** Flow type discriminator. */
  readonly type: "qos1-outbound"
  /** Packet identifier. */
  readonly packetId: number
  /** The PUBLISH packet being tracked. */
  readonly packet: PublishPacket
  /** Timestamp when the packet was sent. */
  readonly sentAt: number
  /** Number of retransmission attempts. */
  readonly retryCount: number
}

/**
 * QoS 1 inbound flow state (client → server).
 *
 * Server receives PUBLISH → sends PUBACK to client.
 */
export type QoS1InboundFlow = {
  /** Flow type discriminator. */
  readonly type: "qos1-inbound"
  /** Packet identifier. */
  readonly packetId: number
  /** The PUBLISH packet being tracked. */
  readonly packet: PublishPacket
  /** Timestamp when the packet was received. */
  readonly receivedAt: number
}

/**
 * QoS 2 outbound flow states (server → client).
 *
 * Server sends PUBLISH → awaits PUBREC → sends PUBREL → awaits PUBCOMP.
 */
export type QoS2OutboundState =
  | "awaiting-pubrec" // PUBLISH sent, awaiting PUBREC
  | "awaiting-pubcomp" // PUBREL sent, awaiting PUBCOMP

/**
 * QoS 2 outbound flow state (server → client).
 *
 * Server sends PUBLISH → awaits PUBREC → sends PUBREL → awaits PUBCOMP.
 */
export type QoS2OutboundFlow = {
  /** Flow type discriminator. */
  readonly type: "qos2-outbound"
  /** Packet identifier. */
  readonly packetId: number
  /** The PUBLISH packet being tracked. */
  readonly packet: PublishPacket
  /** Current flow state. */
  readonly state: QoS2OutboundState
  /** Timestamp when the packet was sent. */
  readonly sentAt: number
  /** Number of retransmission attempts. */
  readonly retryCount: number
}

/**
 * QoS 2 inbound flow states (client → server).
 *
 * Server receives PUBLISH and delivers it → sends PUBREC → awaits PUBREL →
 * sends PUBCOMP.
 */
export type QoS2InboundState = "awaiting-pubrel" // PUBREC sent, awaiting PUBREL

/**
 * QoS 2 inbound flow state (client → server).
 *
 * The message was delivered when its PUBLISH arrived (MQTT 5.0 §4.3.3, method
 * A), so the flow keeps only its packet identifier until PUBREL, never the
 * payload. A resend of the same identifier on the same connection before
 * PUBREL is not delivered again.
 */
export type QoS2InboundFlow = {
  /** Flow type discriminator. */
  readonly type: "qos2-inbound"
  /** Packet identifier. */
  readonly packetId: number
  /** Current flow state. */
  readonly state: QoS2InboundState
  /** Timestamp when the packet was received. */
  readonly receivedAt: number
}

/**
 * Any QoS flow (outbound or inbound).
 */
export type QoSFlow = QoS1OutboundFlow | QoS1InboundFlow | QoS2OutboundFlow | QoS2InboundFlow

/**
 * Outbound flows (server → client).
 */
export type OutboundFlow = QoS1OutboundFlow | QoS2OutboundFlow

/**
 * Inbound flows (client → server).
 */
export type InboundFlow = QoS1InboundFlow | QoS2InboundFlow

/**
 * The client's packet that ends the flow of a message `publish()` sent: PUBACK
 * at QoS 1, PUBCOMP at QoS 2, or a PUBREC that refuses a QoS 2 message. A
 * `reasonCode` of 0x80 or above means the client refused the message; none
 * means success.
 */
export type PublishAcknowledgement = PubackPacket | PubrecPacket | PubcompPacket

// -----------------------------------------------------------------------------
// Lifecycle Hooks (Server-Side)
// -----------------------------------------------------------------------------

/**
 * What the wire passes a packet hook beside the packet.
 */
export type HookContext = {
  /**
   * Aborts when the session ends, however it ends (`reset()` included), while
   * the wire is waiting on the hook to answer: `onConnect`, `onSubscribe`,
   * `onUnsubscribe`, and `onPublish` for a QoS 1 or QoS 2 message under
   * `pubackAfterDelivery`. Pass it to the hook's own I/O. Whatever a hook
   * returns or throws after it aborts is discarded: no acknowledgement is sent
   * for it. For a delivery the wire doesn't wait on (QoS 0, or a message it has
   * already acknowledged) it never aborts, since the client won't resend it.
   */
  readonly signal: AbortSignal
}

/**
 * Hook called when client sends CONNECT.
 *
 * Validates the connection request and returns CONNACK. If this client ID is
 * already connected on another wire, call `takeover()` on that wire and await it
 * first: the server must disconnect the existing client [MQTT-3.1.4-3], and a
 * wire can't see any connection but its own.
 * Throw an error to reject the connection. A CONNACK the specification forbids,
 * such as one with a reason code CONNACK doesn't define, rejects it the same way.
 * A thrown `ProtocolError` refuses with its reason code when CONNACK can carry
 * it; any other throw, or a code CONNACK can't carry, refuses with 0x80.
 *
 * On MQTT 3.1.1 a refusal's 5.0 reason code becomes a return code by
 * `defaultConnackReturnCode311`: 0x84 is 1, 0x85 is 2, 0x86 is 4, 0x87, 0x8A
 * and 0x8C are 5, and every other code, 0x80 included, is 3 (server
 * unavailable). Set `connackReturnCode311` to choose another.
 */
export type OnConnectHook = (
  packet: ConnectPacket,
  context: HookContext
) => ConnackPacket | Promise<ConnackPacket>

/**
 * How a publish hook answers a QoS 1 or QoS 2 PUBLISH under `pubackAfterDelivery`.
 */
export type PublishOutcome = {
  /** PUBACK or PUBREC reason code; 0x80 or above tells the client the message was not accepted */
  readonly reasonCode: PubackReasonCode
  /** Human-readable reason, sent as the PUBACK's or PUBREC's reason string (5.0) */
  readonly reasonString?: string
  /**
   * What a failure `reasonCode` does on MQTT 3.1.1, whose PUBACK and PUBREC
   * can't carry it. MQTT 5.0 ignores this, and so does a success.
   *
   * - `"close"` (the default) ends the session with no acknowledgement, so the
   *   client resends the message when it reconnects. For a failure that may
   *   pass, such as a broker that is busy.
   * - `"ack"` acknowledges the message and drops it. For one that would fail
   *   every time, such as a topic the client may not use, which `"close"` would
   *   have the client reconnect and resend for ever.
   * - `"withhold"` sends nothing and keeps the session, so the client resends
   *   the message only when it next reconnects.
   */
  readonly mqtt311?: "close" | "ack" | "withhold"
}

/**
 * Hook called when client sends PUBLISH.
 *
 * QoS acknowledgements (PUBACK, PUBREC, PUBCOMP) are handled automatically.
 * Every QoS delivers when the PUBLISH arrives: within a connection, a QoS 2
 * message is delivered once per packet identifier, before PUBREL, and a resend
 * of that identifier before PUBREL gets PUBREC again without a second call.
 * `reset()` forgets the identifiers, so a resend on a new connection is
 * delivered again.
 *
 * With `pubackAfterDelivery`, the QoS 1 PUBACK and the QoS 2 PUBREC wait for
 * this hook: a hook that throws withholds the acknowledgement and ends the
 * session, so the client resends the message when it reconnects, and a
 * returned `PublishOutcome` sets its reason code. A QoS 2 failure outcome
 * (0x80 or above) ends that flow, so no PUBREL is expected for it. MQTT 3.1.1
 * has no PUBACK or PUBREC reason code, and a 3.1.1 client resends only after
 * it reconnects, so there a failure outcome ends the session like a throw:
 * no acknowledgement, no DISCONNECT, and `onError` and `onDisconnect` get a
 * `ProtocolError` carrying the outcome's reason code. Set the outcome's
 * `mqtt311` to `"ack"` to acknowledge and drop the message there instead, or to
 * `"withhold"` to send nothing and keep the session. Outside `pubackAfterDelivery` the
 * acknowledgement goes out first; outside `pubackAfterDelivery`, and for QoS
 * 0, a returned outcome is ignored.
 * The packet's topic is already resolved from topic alias if applicable, and
 * is a valid topic name: never empty, with no wildcard.
 */
export type OnPublishHook = (
  packet: PublishPacket,
  context: HookContext
  // void keeps existing hooks typed `Promise<void>` assignable.
  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type
) => void | PublishOutcome | Promise<void | PublishOutcome>

/**
 * Hook called when client sends SUBSCRIBE.
 *
 * Returns SUBACK with granted QoS or failure codes, one per subscription in
 * `packet`. The wire has already checked every topic filter: on MQTT 5.0 it
 * leaves an invalid one out of `packet` and answers it with 0x8F itself, and on
 * 3.1.1 it ends the session instead.
 */
export type OnSubscribeHook = (
  packet: SubscribePacket,
  context: HookContext
) => SubackPacket | Promise<SubackPacket>

/**
 * Hook called when client sends UNSUBSCRIBE.
 *
 * Returns UNSUBACK with success/failure codes, one per topic filter in
 * `packet`. Invalid filters are left out of it, as for `onSubscribe`.
 */
export type OnUnsubscribeHook = (
  packet: UnsubscribePacket,
  context: HookContext
) => UnsubackPacket | Promise<UnsubackPacket>

/**
 * Hook called once when a session ends, however it ends: a client DISCONNECT
 * (`packet`), a refused CONNECT, a protocol error, a connect or keepalive
 * timeout, a hook that threw (`reason`), a `takeover()` (`reason` is a
 * `SessionTakenOverError`), or a local `disconnect()` or `reset()`. It runs after `onSend` has taken any DISCONNECT the server sends
 * (after an error, after at most `closeTimeoutMs`), so it is the place to close
 * the transport. A session starts when `receive()` first gets bytes or the
 * connect timeout passes; `reset()` on a wire that has neither doesn't call it.
 */
export type OnDisconnectHook = (packet?: DisconnectPacket, reason?: Error) => void | Promise<void>

/**
 * Hook called when packet is ready to send to client. The wire awaits it, so resolve once every
 * byte is written, keeping what a short write leaves for the transport's drain.
 */
export type OnSendHook = (data: Uint8Array) => void | Promise<void>

/**
 * Hook called once when a protocol error, a connect or keepalive timeout or a throwing
 * hook ends the session, and for a throw from `onDisconnect` itself. On a
 * connected MQTT 5.0 session it runs after the wire has handed its
 * reason-coded DISCONNECT to `onSend` (or waited `closeTimeoutMs` for it), so the
 * hook may close the transport. `onDisconnect` runs after it. A throw from
 * this hook is caught and dropped.
 */
export type OnErrorHook = (error: Error) => void

/**
 * All lifecycle hooks (server-side). Each wire sees one connection, so what
 * spans connections is the server's: taking over an existing session with the
 * same client ID (see `onConnect`), stored sessions, and publishing wills.
 */
export type LifecycleHooks = {
  /** Called when client sends CONNECT; return CONNACK */
  onConnect: OnConnectHook
  /** Called when client sends PUBLISH */
  onPublish?: OnPublishHook
  /** Called when client sends SUBSCRIBE; return SUBACK */
  onSubscribe?: OnSubscribeHook
  /** Called when client sends UNSUBSCRIBE; return UNSUBACK */
  onUnsubscribe?: OnUnsubscribeHook
  /** Called when connection closed */
  onDisconnect?: OnDisconnectHook
  /** Called when packet ready to send to client (required) */
  onSend: OnSendHook
  /** Called when an error ends the session, after its DISCONNECT is sent */
  onError?: OnErrorHook
}

// -----------------------------------------------------------------------------
// Wire Options
// -----------------------------------------------------------------------------

/**
 * Options for MqttWire (server-side).
 */
export type MqttWireOptions = {
  /**
   * The largest packet, in bytes, the server accepts. A larger one ends the
   * session with 0x95 (Packet too large). An accepting 5.0 CONNACK advertises
   * it; `onConnect` may advertise a smaller Maximum Packet Size, which the wire
   * sends but doesn't enforce. An integer from 2 to `MAX_PACKET_SIZE`, or
   * `Infinity` to cap packets at the protocol's limit only; the constructor
   * throws a `RangeError` otherwise. Default: `MAX_PACKET_SIZE`.
   */
  readonly maximumPacketSize?: number
  /**
   * The most bytes `receive()` holds behind an earlier call that is still
   * waiting on a hook. Over it, the session ends with DISCONNECT 0x97 (Quota
   * exceeded) on a connected MQTT 5.0 session, and closes otherwise, and the
   * waiting bytes are dropped, so a client that keeps sending while a hook is
   * slow can't grow memory without limit. Read `queuedBytes` to pause the
   * transport before that. A positive integer or `Infinity`; the constructor
   * throws a `RangeError` otherwise. Default 16 MiB, or `maximumPacketSize` when
   * that is set higher.
   */
  readonly maximumQueuedBytes?: number
  /**
   * The highest topic alias the server accepts in a PUBLISH from the client;
   * the client's own Topic Alias Maximum, from its CONNECT, governs the aliases
   * the server sends. A PUBLISH above it ends the session with DISCONNECT 0x94
   * (Topic Alias invalid). An accepting 5.0 CONNACK advertises it, and
   * `onConnect` may advertise less. Left unset, a Topic Alias Maximum that
   * `onConnect` advertises is enforced as it is, and aliases are off when it
   * advertises none. A non-negative integer; 0 turns aliases off.
   */
  readonly topicAliasMaximum?: number
  /**
   * Make a client ID for a 5.0 client that connected with an empty one, when
   * `onConnect` accepts it without an `assignedClientIdentifier`. Left unset,
   * such a CONNACK refuses the client with a `TypeError`, since the client must
   * be told its ID [MQTT-3.2.2-16].
   */
  readonly assignClientId?: () => string
  /**
   * Choose the 3.1.1 return code, from 1 to 5, for a refusal: called with the
   * refusing CONNACK's 5.0 reason code, which is 0x80 when `onConnect` threw
   * anything but a `ProtocolError`. It may be called more than once for one
   * refusal, so keep it free of side effects. Left unset, or when it throws or
   * gives any other value, the wire uses `defaultConnackReturnCode311`, which
   * sends 3 (server unavailable) for every code with no 3.1.1 equivalent. The
   * codes the specification fixes, 1 for 0x84 and 2 for 0x85, are never
   * changed. MQTT 5.0 sessions are unaffected.
   */
  readonly connackReturnCode311?: (reasonCode: number) => number
  /**
   * The most topic aliases the server assigns to its own PUBLISHes, below the
   * Topic Alias Maximum in the client's CONNECT. When every one is in use, the
   * least recently used is reassigned and sent with its new topic. A
   * non-negative integer; 0 turns outbound aliases off. Default 16.
   */
  readonly outboundTopicAliasMaximum?: number
  /** Keepalive timeout multiplier (default 1.5 per spec) */
  readonly keepAliveMultiplier?: number
  /** Reserved: the wire doesn't retransmit, so this has no effect. */
  readonly retryInterval?: number
  /** Reserved: the wire doesn't retransmit, so this has no effect. */
  readonly maxRetries?: number
  /**
   * Send a QoS 1 PUBACK (or QoS 2 PUBREC) only after `onPublish` resolves,
   * instead of the server acknowledging data it failed to handle. A hook that
   * throws ends the session with no acknowledgement for that message, so the
   * client resends it when it reconnects. On MQTT 5.0, return a
   * `PublishOutcome` with a failure reason code to refuse it and keep the
   * session. On MQTT 3.1.1, which can't carry the reason code, a failure
   * outcome ends the session the same way as a throw, so the client resends
   * on reconnect. Off by default: the acknowledgement goes out before
   * delivery.
   */
  readonly pubackAfterDelivery?: boolean
  /**
   * The most QoS 1 and QoS 2 publishes the client may have unacknowledged at
   * once: QoS 1 messages awaiting their PUBACK plus QoS 2 packet identifiers
   * awaiting PUBREL. A PUBLISH beyond it ends the session with DISCONNECT 0x93
   * (Receive maximum exceeded). An accepting 5.0 CONNACK advertises it, and
   * `onConnect` may advertise less, which the wire then enforces. 1 to 65535;
   * default 65535.
   */
  readonly receiveMaximum?: number
  /**
   * The highest QoS the server accepts on an inbound PUBLISH. A PUBLISH above
   * it ends the session with DISCONNECT 0x9B (QoS not supported), and a 5.0
   * CONNECT whose will is above it is refused with the same code. An accepting
   * 5.0 CONNACK advertises it, and `onConnect` may advertise less, which the
   * wire then enforces. Default 2.
   */
  readonly maximumQoS?: QoS
  /**
   * Whether the server accepts retained messages. When false, a PUBLISH with
   * the retain flag ends the session with DISCONNECT 0x9A (Retain not
   * supported), and a 5.0 CONNECT with a retained will is refused with the same
   * code. An accepting 5.0 CONNACK advertises it, and `onConnect` may advertise
   * false where this is true, which the wire then enforces. Default true.
   */
  readonly retainAvailable?: boolean
  /**
   * How long, in milliseconds, a session that `disconnect()` or an error is
   * closing waits for `onSend` to take its final DISCONNECT before it ends
   * anyway. A transport
   * that never drains can't hold the session open.
   */
  readonly closeTimeoutMs?: number
  /**
   * How long, in milliseconds, a connection has to get its CONNECT accepted.
   * The deadline starts when the wire is created (after `reset()`, when the
   * next bytes arrive) and covers both receiving the CONNECT and `onConnect`
   * resolving: a peer that sends nothing, sends part of a CONNECT, or whose
   * `onConnect` is still pending when it passes, ends the session with a
   * `ConnectTimeoutError` (reason code 0x8D) through `onError` and
   * `onDisconnect`, and a pending `onConnect` sees its signal abort. A CONNACK
   * already handed to `onSend` gets up to `closeTimeoutMs` to go out first; an
   * accepting one keeps the session. Default 10000; 0 turns the deadline off.
   */
  readonly connectTimeoutMs?: number
  /**
   * The longest keepalive, in seconds, the server allows. A CONNECT asking
   * for 0 (no keepalive) or for more is held to this value instead: on MQTT
   * 5.0 the CONNACK carries it as Server Keep Alive, and the wire enforces it
   * on every version. MQTT 3.1.1 can't tell the client, so a 3.1.1 client
   * asking for 0 or more is timed out at this value without knowing it. A
   * Server Keep Alive the `onConnect` hook sets on a 5.0 CONNACK takes
   * precedence, and one of 0 turns keepalive off. An integer from 1 to 65535;
   * the constructor throws a `RangeError` otherwise. Unset by default, so the
   * client's value stands.
   */
  readonly serverKeepAlive?: number
  /**
   * The most user properties one property block may carry: a packet's own,
   * and separately a CONNECT's will properties. Over it, the packet is refused
   * before the next pair is decoded, so it never reaches a hook: the session
   * ends with DISCONNECT 0x97 (Quota exceeded) on a connected MQTT 5.0
   * session, or a CONNACK with that code for a 5.0 CONNECT, and closes
   * otherwise. A non-negative integer or `Infinity`; the
   * constructor throws a `RangeError` otherwise. Default `Infinity`
   * (unbounded).
   */
  readonly maximumUserProperties?: number
  /**
   * The longest property block, in bytes (its length prefix not counted).
   * Over it, the packet is refused before any property is decoded, so it never
   * reaches a hook: the session ends with DISCONNECT 0x95 (Packet too large) on
   * a connected MQTT 5.0 session, or a CONNACK with that code for a 5.0
   * CONNECT, and closes otherwise. A non-negative integer
   * or `Infinity`; the constructor throws a `RangeError` otherwise. Default
   * `Infinity` (unbounded).
   */
  readonly maximumPropertyBytes?: number
  /**
   * The most topic filters one SUBSCRIBE or UNSUBSCRIBE may carry. Over it,
   * the packet is refused before the next entry is decoded, so it never
   * reaches `onSubscribe` or `onUnsubscribe`: the session ends with DISCONNECT
   * 0x97 (Quota exceeded) on a connected MQTT 5.0 session, and closes
   * otherwise. A positive integer or `Infinity`; the constructor throws a
   * `RangeError` otherwise. Default `Infinity` (unbounded).
   */
  readonly maximumSubscriptionsPerPacket?: number
  /**
   * The most PINGREQs the wire answers per keepalive period: the session's
   * keepalive in seconds, or 60 seconds when keepalive is off. Past it,
   * `pingLimitAction` decides what happens to the extra PINGREQs. A positive
   * integer or `Infinity`; the constructor throws a `RangeError` otherwise.
   * Default 4.
   */
  readonly maximumPingsPerKeepAlive?: number
  /**
   * What the wire does with a PINGREQ past `maximumPingsPerKeepAlive`:
   * `"drop"` leaves it unanswered and keeps the session, since a PINGRESP only
   * signals liveness; `"disconnect"` ends the session with DISCONNECT 0x97
   * (Quota exceeded) on a connected MQTT 5.0 session, and closes it otherwise.
   * The constructor throws a `RangeError` for any other value. Default
   * `"drop"`.
   */
  readonly pingLimitAction?: PingLimitAction
  /**
   * Who keeps sessions. `"none"`: the wire keeps no session state beyond the
   * connection, so an accepting 5.0 CONNACK answering a non-zero Session Expiry
   * Interval sets it to 0, telling the client its session ends with the
   * connection. `"consumer"`: the caller keeps sessions, and the CONNACK keeps
   * whatever Session Expiry Interval `onConnect` returned. Either way Session
   * Present is 0 on a Clean Start and on a refusal. The constructor throws a
   * `RangeError` for any other value. Default `"none"`.
   */
  readonly sessionExpiry?: SessionExpiryKeeper
  /**
   * Collect the packets the wire sends while one `receive()` call is handling
   * its chunk, and hand them to `onSend` together, in order, once the chunk is
   * handled, instead of one `onSend` call per packet. A CONNACK still goes out
   * on its own, and a DISCONNECT the server ends the session with carries the
   * collected packets ahead of it. Sends outside `receive()` are unchanged.
   * Off by default.
   */
  readonly batchReplies?: boolean
}

/**
 * What the wire does with a PINGREQ past `maximumPingsPerKeepAlive`.
 */
export type PingLimitAction = "drop" | "disconnect"

/**
 * Who keeps sessions across connections: nobody (`"none"`) or the caller
 * (`"consumer"`). See `MqttWireOptions.sessionExpiry`.
 */
export type SessionExpiryKeeper = "none" | "consumer"

/**
 * Default options. `serverKeepAlive`, `topicAliasMaximum` and `assignClientId`
 * have none: leaving one unset has a meaning of its own.
 */
export const DEFAULT_WIRE_OPTIONS: Required<
  Omit<
    MqttWireOptions,
    "serverKeepAlive" | "topicAliasMaximum" | "assignClientId" | "connackReturnCode311"
  >
> = {
  maximumPacketSize: DEFAULT_MAXIMUM_PACKET_SIZE,
  maximumQueuedBytes: 16 * 1024 * 1024,
  outboundTopicAliasMaximum: 16,
  keepAliveMultiplier: 1.5,
  retryInterval: 5000,
  maxRetries: 3,
  pubackAfterDelivery: false,
  receiveMaximum: DEFAULT_RECEIVE_MAXIMUM,
  maximumQoS: 2,
  retainAvailable: true,
  closeTimeoutMs: 5000,
  connectTimeoutMs: 10_000,
  maximumUserProperties: Number.POSITIVE_INFINITY,
  maximumPropertyBytes: Number.POSITIVE_INFINITY,
  maximumSubscriptionsPerPacket: Number.POSITIVE_INFINITY,
  maximumPingsPerKeepAlive: 4,
  pingLimitAction: "drop",
  sessionExpiry: "none",
  batchReplies: false
}
