/**
 * MQTT protocol connection state machine (server-side).
 *
 * MqttWire handles incoming client connections, protocol parsing, encoding,
 * QoS flows, keepalive, and lifecycle hooks. It's transport-agnostic: you
 * provide bytes via `receive()` and handle outbound bytes via the `onSend` hook.
 *
 * @packageDocumentation
 */

import { EncodeError } from "./codec/errors.js"
import { PacketArrivals, StreamFramer } from "./codec/framing.js"
import {
  DEFAULT_RECEIVE_MAXIMUM,
  MAX_KEEP_ALIVE,
  MAX_PACKET_SIZE,
  MAX_TOPIC_ALIAS,
  PacketType
} from "./constants.js"
import { MqttWireError, type MqttWireErrorCode } from "./errors.js"
import {
  type DecodeOptions,
  decodePacket,
  defaultConnackReturnCode311,
  type EncodeOptions,
  encodePacket
} from "./packets/index.js"
import type {
  ConnackPacket,
  ConnackProperties,
  ConnectPacket,
  DisconnectPacket,
  MqttPacket,
  PubackPacket,
  PubcompPacket,
  PublishPacket,
  PubrecPacket,
  PubrelPacket,
  SubackPacket,
  SubscribePacket,
  UnsubackPacket,
  UnsubscribePacket
} from "./packets/types.js"
import {
  CONNACK_REASON_CODES,
  type ConnackReasonCode,
  DISCONNECT_REASON_CODES,
  isReasonCodeIn,
  type ServerDisconnectReasonCode
} from "./reason-codes.js"
import { PacketIdAllocator } from "./state/packet-id.js"
import { QoSFlowTracker } from "./state/qos-flow.js"
import { SubscriptionIdentifiers } from "./state/subscription-ids.js"
import { TopicAliasError, TopicAliasManager } from "./state/topic-alias.js"
import {
  type ConnectionState,
  DEFAULT_WIRE_OPTIONS,
  type HookContext,
  type LifecycleHooks,
  type MqttWireOptions,
  type PublishAcknowledgement,
  type PublishOutcome
} from "./state/types.js"
import {
  isSharedSubscription,
  parseSharedSubscription,
  validateTopicFilter,
  validateTopicName
} from "./topic.js"
import {
  type DecodeError,
  type DecodeErrorCode,
  PROTOCOL_LEVEL,
  type ProtocolVersion,
  type QoS,
  type ReasonCode
} from "./types.js"

// -----------------------------------------------------------------------------
// Errors
// -----------------------------------------------------------------------------

/**
 * Error thrown for protocol violations.
 */
export class ProtocolError extends MqttWireError {
  /** MQTT reason code associated with this error. */
  readonly reasonCode: ReasonCode

  /**
   * @param message - What happened, for a person
   * @param reasonCode - MQTT reason code to tell the client
   * @param code - Stable code to branch on; the decode error's own when the
   *   client's bytes didn't decode
   */
  constructor(
    message: string,
    reasonCode: ReasonCode = 0x82,
    code: MqttWireErrorCode = "PROTOCOL_ERROR"
  ) {
    super(code, message)
    this.name = "ProtocolError"
    this.reasonCode = reasonCode
  }
}

/** Decode error codes that end the session with a reason other than 0x81. */
const DECODE_REASON_CODES: Partial<Record<DecodeErrorCode, ReasonCode>> = {
  PACKET_TOO_LARGE: 0x95,
  PROPERTIES_TOO_LARGE: 0x95,
  PROTOCOL_ERROR: 0x82,
  QUOTA_EXCEEDED: 0x97,
  UNSUPPORTED_PROTOCOL_VERSION: 0x84
}

/**
 * Build a ProtocolError from a decode error, keeping its code.
 *
 * - `PACKET_TOO_LARGE` and `PROPERTIES_TOO_LARGE`, over a byte limit: 0x95
 *   (Packet too large, §3.1.2.11.4 / §4.13)
 * - `PROTOCOL_ERROR`, well-formed bytes the protocol doesn't allow there, such
 *   as a repeated property: 0x82 (Protocol Error, §4.13)
 * - `QUOTA_EXCEEDED`, over a count limit (user properties, subscription
 *   entries): 0x97 (Quota exceeded), since its size is within bounds but it
 *   asks for more of a resource than the server grants
 * - `UNSUPPORTED_PROTOCOL_VERSION`, a CONNECT at a level other than 4 or 5:
 *   0x84 (Unsupported Protocol Version, §3.1.2.2)
 * - any other code: 0x81 (Malformed Packet)
 */
function protocolErrorFromDecode(error: DecodeError): ProtocolError {
  return new ProtocolError(error.message, DECODE_REASON_CODES[error.code] ?? 0x81, error.code)
}

/** `code` if a CONNACK can carry it, otherwise 0x80 (Unspecified error). */
function connackReasonCode(code: ReasonCode): ConnackReasonCode {
  return isReasonCodeIn(CONNACK_REASON_CODES, code) ? code : 0x80
}

/** Check `maximumPacketSize`: an integer from 2 to `MAX_PACKET_SIZE`, or `Infinity`. */
function checkPacketSizeLimit(value: number): void {
  if (
    value !== Number.POSITIVE_INFINITY &&
    (!Number.isSafeInteger(value) || value < 2 || value > MAX_PACKET_SIZE)
  ) {
    throw new RangeError(
      `maximumPacketSize must be an integer from 2 to ${String(MAX_PACKET_SIZE)} or Infinity, got ${String(value)}`
    )
  }
}

/** Throw a `RangeError` unless `value` is an integer of at least `min`, or `Infinity`. */
function checkLimit(name: string, value: number, min: number): void {
  if (value !== Number.POSITIVE_INFINITY && (!Number.isInteger(value) || value < min)) {
    throw new RangeError(
      `${name} must be an integer of at least ${String(min)} or Infinity, got ${String(value)}`
    )
  }
}

/**
 * The protocol error that ends a session whose CONNECT isn't accepted within
 * `connectTimeoutMs`. Its reason code is 0x8D (Keep Alive timeout), the same
 * as a keepalive timeout's; tell the two apart by this class.
 */
export class ConnectTimeoutError extends ProtocolError {
  constructor() {
    super("connect timeout", 0x8d, "CONNECT_TIMEOUT")
    this.name = "ConnectTimeoutError"
  }
}

/**
 * Why a session that `takeover()` ended is over: the same client ID connected
 * again. `onDisconnect` gets it as its reason.
 */
export class SessionTakenOverError extends ProtocolError {
  constructor() {
    super("session taken over", 0x8e, "SESSION_TAKEN_OVER")
    this.name = "SessionTakenOverError"
  }
}

/**
 * Error thrown when a packet for the client would exceed the Maximum Packet
 * Size it sent in CONNECT. Nothing is sent [MQTT-3.1.2-24].
 */
export class PacketTooLargeError extends MqttWireError {
  /** The encoded size of the packet, in bytes. */
  readonly size: number

  /** The client's Maximum Packet Size, in bytes. */
  readonly limit: number

  constructor(size: number, limit: number) {
    super(
      "MAXIMUM_PACKET_SIZE_EXCEEDED",
      `packet of ${String(size)} bytes exceeds the client maximum packet size of ${String(limit)}`
    )
    this.name = "PacketTooLargeError"
    this.size = size
    this.limit = limit
  }
}

/**
 * Error thrown by `publish()` when the client already holds as many
 * unacknowledged QoS 1 and 2 messages as the Receive Maximum it sent in
 * CONNECT [MQTT-3.3.4-9]. Nothing is sent; retry once an acknowledgement frees
 * a slot.
 */
export class ReceiveMaximumExceededError extends MqttWireError {
  /** The client's Receive Maximum. */
  readonly limit: number

  constructor(limit: number) {
    super(
      "RECEIVE_MAXIMUM_EXCEEDED",
      `client receive maximum of ${String(limit)} unacknowledged messages reached`
    )
    this.name = "ReceiveMaximumExceededError"
    this.limit = limit
  }
}

/** Client Receive Maximum when CONNECT doesn't set one. */
const DEFAULT_CLIENT_RECEIVE_MAXIMUM = DEFAULT_RECEIVE_MAXIMUM

/** Client Maximum Packet Size when CONNECT doesn't set one: the protocol's own limit. */
const DEFAULT_CLIENT_MAXIMUM_PACKET_SIZE = MAX_PACKET_SIZE

/**
 * Error thrown for invalid state transitions.
 */
export class StateError extends MqttWireError {
  /** The connection state when the error occurred. */
  readonly state: ConnectionState

  constructor(message: string, state: ConnectionState) {
    super("NOT_CONNECTED", message)
    this.name = "StateError"
    this.state = state
  }
}

/**
 * The context for a delivery the wire doesn't wait on (QoS 0, or one already
 * acknowledged): its signal never aborts, since the client won't send it again.
 */
const DELIVERED: HookContext = { signal: new AbortController().signal }

/** What the server accepts from the client, as its CONNACK says (§3.2.2.3). */
type ServerCapabilities = {
  readonly receiveMaximum: number
  readonly maximumQoS: QoS
  readonly retainAvailable: boolean
  readonly topicAliasMaximum: number
  readonly subscriptionIdentifiersAvailable: boolean
}

/** The CONNACK properties in `asked` with `capabilities` stated in them. */
function advertise(asked: ConnackProperties, capabilities: ServerCapabilities): ConnackProperties {
  const { receiveMaximum, maximumQoS, retainAvailable, topicAliasMaximum } = capabilities
  // A value the protocol assumes anyway is sent only when the hook sent it.
  return {
    ...asked,
    ...((receiveMaximum !== DEFAULT_RECEIVE_MAXIMUM || asked.receiveMaximum !== undefined) && {
      receiveMaximum
    }),
    ...(maximumQoS !== 2 && { maximumQoS }),
    ...((!retainAvailable || asked.retainAvailable !== undefined) && { retainAvailable }),
    ...((topicAliasMaximum !== 0 || asked.topicAliasMaximum !== undefined) && {
      topicAliasMaximum
    })
  }
}

/**
 * Session Present is 0 on a Clean Start and on a refusal, whatever the hook
 * returned [MQTT-3.2.2-2], [MQTT-3.2.2-6].
 */
function noSessionWhereNoneCanBe(connack: ConnackPacket, packet: ConnectPacket): ConnackPacket {
  return connack.sessionPresent && (packet.cleanStart || connack.reasonCode !== 0x00)
    ? { ...connack, sessionPresent: false }
    : connack
}

/**
 * The caller's 3.1.1 refusal codes. The codes the specification fixes, 1 for
 * an unsupported protocol level [MQTT-3.1.2-2] and 2 for a rejected client
 * identifier [MQTT-3.1.3-9], stay as they are; for any other code the default
 * table answers when the caller's function throws or gives a code outside 1 to
 * 5, so a refusal always reaches the client.
 */
function returnCode311(
  choose: ((reasonCode: number) => number) | undefined
): (reasonCode: number) => number {
  if (choose === undefined) {
    return defaultConnackReturnCode311
  }
  return (reasonCode) => {
    const fallback = defaultConnackReturnCode311(reasonCode)
    if (reasonCode === 0x84 || reasonCode === 0x85) {
      return fallback
    }
    let code: number
    try {
      code = choose(reasonCode)
    } catch {
      return fallback
    }
    return Number.isInteger(code) && code >= 1 && code <= 5 ? code : fallback
  }
}

/** The lower of two QoS levels. */
function lowerQoS(a: QoS, b: QoS): QoS {
  return a < b ? a : b
}

type OptionWithoutDefault =
  | "serverKeepAlive"
  | "topicAliasMaximum"
  | "assignClientId"
  | "connackReturnCode311"

/** Options with their defaults applied, but for the ones that have none. */
type ResolvedWireOptions = Required<Omit<MqttWireOptions, OptionWithoutDefault>> &
  Pick<MqttWireOptions, OptionWithoutDefault>

/** Apply the defaults to `options`; an option set to undefined keeps its default. */
function resolveOptions(options: MqttWireOptions): ResolvedWireOptions {
  const set = Object.fromEntries(
    (Object.entries(options) as [string, unknown][]).filter(([, value]) => value !== undefined)
  ) as MqttWireOptions
  const resolved = {
    ...DEFAULT_WIRE_OPTIONS,
    // A packet the server chose to accept always fits in the queue.
    maximumQueuedBytes: Math.max(
      DEFAULT_WIRE_OPTIONS.maximumQueuedBytes,
      set.maximumPacketSize ?? 0
    ),
    ...set
  }
  const { serverKeepAlive } = resolved
  if (
    serverKeepAlive !== undefined &&
    (!Number.isInteger(serverKeepAlive) || serverKeepAlive < 1 || serverKeepAlive > MAX_KEEP_ALIVE)
  ) {
    throw new RangeError(
      `serverKeepAlive must be an integer from 1 to ${String(MAX_KEEP_ALIVE)}, got ${String(serverKeepAlive)}`
    )
  }
  checkPacketSizeLimit(resolved.maximumPacketSize)
  checkLimit("maximumQueuedBytes", resolved.maximumQueuedBytes, 1)
  checkLimit("topicAliasMaximum", resolved.topicAliasMaximum ?? 0, 0)
  checkLimit("outboundTopicAliasMaximum", resolved.outboundTopicAliasMaximum, 0)
  checkLimit("maximumUserProperties", resolved.maximumUserProperties, 0)
  checkLimit("maximumPropertyBytes", resolved.maximumPropertyBytes, 0)
  checkLimit("maximumSubscriptionsPerPacket", resolved.maximumSubscriptionsPerPacket, 1)
  checkLimit("maximumPingsPerKeepAlive", resolved.maximumPingsPerKeepAlive, 1)
  const action: unknown = resolved.pingLimitAction
  if (action !== "drop" && action !== "disconnect") {
    throw new RangeError(`pingLimitAction must be "drop" or "disconnect", got ${String(action)}`)
  }
  const keeper: unknown = resolved.sessionExpiry
  if (keeper !== "none" && keeper !== "consumer") {
    throw new RangeError(`sessionExpiry must be "none" or "consumer", got ${String(keeper)}`)
  }
  return resolved
}

/** The PINGREQ count window, in milliseconds, for a session with keepalive off. */
const PING_WINDOW_WITHOUT_KEEPALIVE_MS = 60_000

/** Join `parts` into one buffer, in order. */
function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 1) {
    return parts[0]
  }
  let length = 0
  for (const part of parts) {
    length += part.length
  }
  const joined = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    joined.set(part, offset)
    offset += part.length
  }
  return joined
}

/**
 * `packet` without its Reason String and User Properties, or undefined when it
 * has none to drop or is a PUBLISH, whose properties belong to the message.
 */
function withoutDiagnostics(packet: MqttPacket): MqttPacket | undefined {
  if (packet.type === PacketType.PUBLISH || !("properties" in packet)) {
    return undefined
  }
  const { properties } = packet
  if (
    properties === undefined ||
    !("reasonString" in properties || "userProperties" in properties)
  ) {
    return undefined
  }
  const {
    reasonString: _reason,
    userProperties: _user,
    ...rest
  } = properties as {
    reasonString?: unknown
    userProperties?: unknown
  }
  return { ...packet, properties: rest }
}

/**
 * The reason codes for a whole SUBSCRIBE or UNSUBSCRIBE: 0x8F (Topic Filter
 * invalid) where `allowed` is false, and `codes`, given for the allowed
 * filters alone, in the other places.
 */
function withRefusedFilters<T extends ReasonCode>(
  allowed: readonly boolean[],
  codes: readonly T[]
): (T | 0x8f)[] {
  if (!allowed.includes(false)) {
    return [...codes]
  }
  const remaining = codes[Symbol.iterator]()
  const merged: (T | 0x8f)[] = []
  for (const isAllowed of allowed) {
    if (!isAllowed) {
      merged.push(0x8f)
      continue
    }
    const next = remaining.next()
    if (next.done === true) {
      throw new MqttWireError(
        "INVALID_PACKET",
        `hook answered with ${String(codes.length)} reason codes, too few`
      )
    }
    merged.push(next.value)
  }
  return merged
}

/** Let a timer not keep the process alive, where the runtime supports it. */
function unref(timer: ReturnType<typeof setTimeout>): void {
  // Deno's timers are numbers, with no unref.
  ;(timer as unknown as { unref?: () => void }).unref?.()
}

// -----------------------------------------------------------------------------
// MqttWire (Server-Side)
// -----------------------------------------------------------------------------

/**
 * MQTT protocol connection state machine (server-side).
 *
 * Handles incoming MQTT client connections, protocol parsing, encoding,
 * QoS flows, keepalive, and connection lifecycle. Transport-agnostic:
 * bytes in via `receive()`, bytes out via `onSend` hook.
 *
 * @example
 * ```ts
 * const wire = new MqttWire({
 *   // Resolve once every byte is written: see the README on backpressure.
 *   onSend: async (data) =>
 *     new Promise<void>((resolve, reject) => {
 *       socket.write(data, (error) => (error ? reject(error) : resolve()))
 *     }),
 *   onConnect: (connect) => ({
 *     type: PacketType.CONNACK,
 *     sessionPresent: false,
 *     reasonCode: 0x00
 *   }),
 *   onPublish: (packet) => console.log(packet.topic, packet.payload),
 *   onSubscribe: (packet) => ({
 *     type: PacketType.SUBACK,
 *     packetId: packet.packetId,
 *     reasonCodes: packet.subscriptions.map(s => s.options.qos)
 *   }),
 *   onDisconnect: () => {
 *     socket.end()
 *   },
 *   onError: (err) => console.error(err)
 * })
 *
 * // Receive data from transport. A hook error ends the session through
 * // onDisconnect; a rejection here is a bug in the wire.
 * socket.on('data', (chunk: Buffer) => {
 *   wire.receive(chunk).catch(() => socket.destroy())
 * })
 *
 * // Publish to client
 * await wire.publish('topic', payload, { qos: 1 })
 *
 * // Disconnect client
 * await wire.disconnect()
 * ```
 */
export class MqttWire {
  // Connection state
  private state: ConnectionState = "awaiting-connect"
  private protocolVersion: ProtocolVersion = "5.0"

  // Options (merged with defaults)
  private readonly options: ResolvedWireOptions

  // Lifecycle hooks
  private readonly hooks: LifecycleHooks

  // Stream framing
  private readonly framer: StreamFramer

  /** Tells the keepalive when a chunk completes a packet, before it is handled. */
  private readonly arrivals = new PacketArrivals()

  // Packet ID allocation (for server → client messages)
  private readonly packetIds: PacketIdAllocator = new PacketIdAllocator()

  // QoS flow tracking
  private readonly qosFlows: QoSFlowTracker
  /** What `publish()` calls once the client acknowledges a message, by packet ID. */
  private readonly acknowledging = new Map<number, (packet: PublishAcknowledgement) => void>()

  // Topic alias management
  private topicAliases: TopicAliasManager | null = null

  /** Identifiers of the subscriptions granted on this connection. */
  private readonly subscriptionIds = new SubscriptionIdentifiers()

  // Keepalive timer
  private keepAliveTimer: ReturnType<typeof setTimeout> | null = null
  /** Ends a session whose CONNECT isn't accepted within `connectTimeoutMs`. */
  private connectTimer: ReturnType<typeof setTimeout> | null = null
  /** A CONNECT has arrived this session, so a second one is a protocol error. */
  private connectReceived = false
  /**
   * Settles once the CONNECT in flight is accepted or refused, so a packet a
   * concurrent `receive()` decodes meanwhile waits for it.
   */
  private connecting: Promise<void> | null = null
  /** Settles once the CONNACK handed to `onSend` is sent or its send fails. */
  private connackSend: Promise<void> | null = null
  /** When the last complete packet from the client arrived (ms since epoch). */
  private lastActivity = 0
  /** The last error `onSend` threw, so a hook-error close skips sending. */
  private lastSendError: unknown = undefined
  /** The wire has received bytes since the last reset, so a session exists to end. */
  private sessionStarted = false
  /** `onDisconnect` has run for this session. */
  private sessionEnded = false
  /** A protocol error or hook error is ending the session; later closes are no-ops. */
  private closing = false
  /** Bumped by `reset()`, so a close still awaiting from an earlier session gives up. */
  private generation = 0
  /** Aborts the hooks in flight when the session ends; replaced by `reset()`. */
  private hookAbort = new AbortController()
  private clientKeepAlive = 0
  /** The Authentication Method the client's CONNECT named, if any. */
  private clientAuthenticationMethod: string | undefined
  /** When the current PINGREQ count window started (ms since epoch). */
  private pingWindowStart = 0
  /** PINGREQs answered in the current window. */
  private pingsInWindow = 0
  /**
   * Encoded packets waiting to go out together when the `receive()` call that
   * owns this batch finishes; null when no batch is collecting.
   */
  private replyBatch: Uint8Array[] | null = null
  /**
   * Inbound publishes holding a Receive Maximum slot that no PUBACK sent or
   * QoS 2 id recorded accounts for yet.
   */
  private inboundUnacknowledged = 0
  /**
   * QoS 2 packet ids whose delivery is in flight. Each resolves once it ends:
   * false when the delivery threw, since the session is closing.
   */
  private readonly qos2Deliveries = new Map<number, Promise<boolean>>()
  /** Settles once every `receive()` call so far has been handled; replaced by `reset()`. */
  private receiveChain: Promise<void> = Promise.resolve()
  /** `receive()` calls of this session not yet settled. */
  private receivesInFlight = 0
  /** Bytes in `receive()` calls waiting behind an earlier one. */
  private waitingBytes = 0
  /** The server's Receive Maximum for inbound publishes. */
  private readonly serverReceiveMaximum: number
  /** What the server told this session's client it accepts; enforced on its publishes. */
  private capabilities: ServerCapabilities
  /** Per-packet decode bounds from the options; every inbound packet is the client's. */
  private readonly decodeOptions: DecodeOptions
  /** How this wire encodes: as the server, with the caller's 3.1.1 refusal codes. */
  private readonly encodeOptions: EncodeOptions

  // Client info from CONNECT
  private _clientId: string | null = null

  // Client-provided values from CONNECT
  private clientReceiveMaximum = DEFAULT_CLIENT_RECEIVE_MAXIMUM
  private clientMaximumPacketSize = DEFAULT_CLIENT_MAXIMUM_PACKET_SIZE
  private clientTopicAliasMaximum = 0

  /**
   * Create a new MqttWire instance for a client connection.
   *
   * @param hooks - Lifecycle hooks (onSend and onConnect are required)
   * @param options - Configuration options; one set to undefined keeps its default
   * @throws {RangeError} when `serverKeepAlive` isn't an integer from 1 to 65535, or a
   *   `maximumPacketSize`, `topicAliasMaximum`, `maximumUserProperties`, `maximumPropertyBytes` or `maximumSubscriptionsPerPacket` is
   *   out of range
   */
  constructor(hooks: LifecycleHooks, options: MqttWireOptions = {}) {
    this.hooks = hooks
    this.options = resolveOptions(options)
    this.framer = new StreamFramer(Math.min(this.options.maximumPacketSize, MAX_PACKET_SIZE))
    this.serverReceiveMaximum = Math.max(
      1,
      Math.min(DEFAULT_RECEIVE_MAXIMUM, this.options.receiveMaximum)
    )
    this.capabilities = this.optionCapabilities()
    this.encodeOptions = {
      sender: "server",
      connackReturnCode311: returnCode311(this.options.connackReturnCode311)
    }
    this.decodeOptions = {
      sender: "client",
      maximumUserProperties: this.options.maximumUserProperties,
      maximumPropertyBytes: this.options.maximumPropertyBytes,
      maximumSubscriptionsPerPacket: this.options.maximumSubscriptionsPerPacket
    }
    this.qosFlows = new QoSFlowTracker(DEFAULT_CLIENT_RECEIVE_MAXIMUM)
    this.startConnectTimer()
  }

  // ---------------------------------------------------------------------------
  // Public Properties
  // ---------------------------------------------------------------------------

  /**
   * Get current connection state.
   */
  get connectionState(): ConnectionState {
    return this.state
  }

  /**
   * Check if connected.
   */
  get isConnected(): boolean {
    return this.state === "connected"
  }

  /**
   * Get protocol version (negotiated from client CONNECT).
   */
  get version(): ProtocolVersion {
    return this.protocolVersion
  }

  /**
   * Get client's receive maximum (from CONNECT).
   */
  get receiveMaximum(): number {
    return this.clientReceiveMaximum
  }

  /**
   * Get client's maximum packet size (from CONNECT).
   */
  get maximumPacketSize(): number {
    return this.clientMaximumPacketSize
  }

  /**
   * Get client ID (from CONNECT or assigned by server).
   */
  get clientId(): string | null {
    return this._clientId
  }

  /**
   * Bytes from the client waiting in memory behind a `receive()` call that a
   * hook is holding up. A transport can stop reading while this is high, which
   * slows the client down instead of reaching `maximumQueuedBytes`.
   */
  get queuedBytes(): number {
    return this.waitingBytes
  }

  // ---------------------------------------------------------------------------
  // Receive Data
  // ---------------------------------------------------------------------------

  /**
   * Process incoming data from transport.
   *
   * Call this method with chunks of data received from the transport
   * (TCP socket, WebSocket, etc.). Complete packets will be parsed
   * and appropriate hooks called.
   *
   * Calls are serialized: a call made while an earlier one is still awaiting
   * a hook waits for it, so overlapping calls are processed in arrival order
   * and `void wire.receive(chunk)` per transport chunk is safe. The returned
   * promise settles once this chunk's frames are handled; a call that
   * rejects doesn't hold up later ones. Once the waiting chunks hold more than
   * `maximumQueuedBytes`, the session ends with 0x97 (Quota exceeded) and they
   * are dropped.
   *
   * Resolves even when a hook throws: the error goes to `onError`, the
   * session ends (DISCONNECT 0x80 on 5.0) and `onDisconnect` runs with it.
   * Frames after the failing one are dropped.
   *
   * @param data - Incoming data chunk
   */
  async receive(data: Uint8Array): Promise<void> {
    const { generation } = this
    // Only a whole control packet from the client restarts the keepalive
    // [MQTT-3.1.2-22], and it does so on arrival: this chunk may wait for an
    // earlier one whose hook is slow.
    if (this.arrivals.push(data)) {
      this.lastActivity = Date.now()
    }
    const waits = this.receivesInFlight > 0
    if (waits && !this.isClosed()) {
      if (this.waitingBytes + data.length > this.options.maximumQueuedBytes) {
        await this.handleProtocolError(
          new ProtocolError(
            `input queued behind a hook exceeds ${String(this.options.maximumQueuedBytes)} bytes`,
            0x97,
            "QUOTA_EXCEEDED"
          )
        )
        return
      }
      this.waitingBytes += data.length
    }
    // With no call in flight, start at once, so the chunk's handling begins
    // before this returns, as it did before calls were serialized.
    const queued = waits
      ? this.afterEarlierReceives().then(async () => {
          if (generation === this.generation) {
            this.waitingBytes = Math.max(0, this.waitingBytes - data.length)
            await this.receiveNow(data)
          }
        })
      : this.receiveNow(data)
    this.receivesInFlight += 1
    const run = queued.finally(() => {
      if (generation === this.generation) {
        this.receivesInFlight -= 1
      }
    })
    this.receiveChain = run.catch(() => undefined)
    return run
  }

  /**
   * Settles once every earlier `receive()` call has finished, or once the
   * session ends, so a hook that ignores its signal can't hold later calls.
   */
  private async afterEarlierReceives(): Promise<void> {
    const { signal } = this.hookAbort
    if (signal.aborted) {
      return
    }
    let onAbort: () => void = () => undefined
    const aborted = new Promise<void>((resolve) => {
      onAbort = resolve
      signal.addEventListener("abort", onAbort, { once: true })
    })
    try {
      await Promise.race([this.receiveChain, aborted])
    } finally {
      signal.removeEventListener("abort", onAbort)
    }
  }

  /** Handle one chunk, once every earlier `receive()` call has finished. */
  private async receiveNow(data: Uint8Array): Promise<void> {
    if (this.sessionEnded || this.closing) {
      return
    }
    if (this.connectTimer === null && this.state === "awaiting-connect" && !this.connectReceived) {
      // A wire reused after reset(): the new connection gets its own deadline.
      this.startConnectTimer()
    }
    this.sessionStarted = true
    this.framer.push(data)
    const { generation } = this

    if (!this.options.batchReplies || this.replyBatch !== null) {
      // Unbatched, or a hook's own receive() call joins the batch already collecting.
      await this.handleFrames(generation)
      return
    }
    const batch: Uint8Array[] = []
    this.replyBatch = batch
    try {
      await this.handleFrames(generation)
    } finally {
      if (this.replyBatch === batch) {
        this.replyBatch = null
      }
    }
    if (batch.length === 0 || generation !== this.generation) {
      // Nothing to send, or reset() ended the session that owned the replies.
      return
    }
    try {
      await this.transmit(batch.splice(0))
    } catch (error) {
      await this.closeOnHookError(error)
    }
  }

  /** Decode and handle every complete frame the framer holds. */
  private async handleFrames(generation: number): Promise<void> {
    for (
      let frame = this.framer.read();
      frame.status !== "incomplete";
      frame = this.framer.read()
    ) {
      if (frame.status === "error") {
        await this.handleProtocolError(protocolErrorFromDecode(frame.error))
        break
      }

      // Decode the packet
      const decodeResult = decodePacket(
        frame.packetData,
        this.protocolVersion,
        0,
        this.decodeOptions
      )
      if (!decodeResult.ok) {
        await this.handleDecodeError(decodeResult.error)
        break
      }

      try {
        await this.handlePacket(decodeResult.value.packet)
      } catch (error) {
        if (generation !== this.generation) {
          // reset() ended this session while the hook ran; its error is discarded.
          return
        }
        // A hook threw. End the session rather than reject: the rest of this
        // chunk belongs to a connection the consumer can no longer trust.
        await this.closeOnHookError(error)
        break
      }
      if (this.isClosed() || generation !== this.generation) {
        // Another call closed the session while this one awaited a hook.
        break
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Publishing (Server → Client)
  // ---------------------------------------------------------------------------

  /**
   * Publish a message to the client.
   *
   * Nothing is sent, and no packet ID or topic alias is used, when the
   * message breaks a limit the client set in CONNECT.
   *
   * On MQTT 5.0 the PUBLISH carries the Subscription Identifier of every
   * subscription granted on this connection that `topic` matches
   * [MQTT-3.3.4-3], unless `options.properties.subscriptionIdentifiers` gives
   * them.
   *
   * It resolves once the packet is sent, before the client acknowledges it. To
   * learn that the client has a QoS 1 or 2 message, give `onAcknowledged`: it
   * runs once, with the packet that ends the message's flow (a PUBACK, a
   * PUBCOMP, or a PUBREC that refuses it). A Reason Code of 0x80 or above
   * means the client refused the message. It may run before `publish()`
   * resolves. It never runs at QoS 0, after `publish()` rejects, or once the
   * session ends, so bound any wait on it. One that throws ends the session, as
   * a hook that throws does.
   *
   * @param topic - Topic name
   * @param payload - Message payload
   * @param options - Publish options
   * @returns Packet ID for QoS > 0, undefined for QoS 0
   * @throws {StateError} when the session isn't connected
   * @throws {ReceiveMaximumExceededError} at QoS 1 or 2 when the client's
   *   Receive Maximum of unacknowledged messages is already reached
   * @throws {PacketTooLargeError} when the encoded PUBLISH exceeds the
   *   client's Maximum Packet Size
   * @throws {MqttWireError} for any other reason, told apart by `code`:
   *   `INVALID_TOPIC`, or an `EncodeErrorCode` when the message can't be encoded
   */
  async publish(
    topic: string,
    payload: Uint8Array,
    options: {
      qos?: QoS
      retain?: boolean
      properties?: PublishPacket["properties"]
      onAcknowledged?: (packet: PublishAcknowledgement) => void
    } = {}
  ): Promise<number | undefined> {
    if (this.state !== "connected") {
      throw new StateError(`cannot publish in state ${this.state}`, this.state)
    }

    // Validate topic
    const topicResult = validateTopicName(topic)
    if (!topicResult.ok) {
      throw new MqttWireError("INVALID_TOPIC", `invalid topic: ${topicResult.error.message}`)
    }

    const qos = options.qos ?? 0
    if (qos > 0 && !this.qosFlows.canSendOutbound()) {
      throw new ReceiveMaximumExceededError(this.qosFlows.outboundLimit)
    }

    // Pick the topic alias without assigning it until the packet is known to fit.
    let resolvedTopic = topic
    let topicAlias: number | undefined
    const aliases = this.protocolVersion === "5.0" ? this.topicAliases : null
    const alias = aliases?.peekOutbound(topic)
    if (alias !== undefined) {
      topicAlias = alias.alias
      if (!alias.sendTopic) {
        resolvedTopic = "" // Use alias, don't send topic
      }
    }

    const message = {
      type: PacketType.PUBLISH,
      topic: resolvedTopic,
      retain: options.retain ?? false,
      // Every publish is a first send under a fresh packet ID, never a resend.
      dup: false,
      payload,
      properties: this.publishProperties(topic, topicAlias, options.properties)
    }

    // Any id encodes to the same two bytes, so the size check needs no real one.
    const sized: PublishPacket = qos === 0 ? { ...message, qos } : { ...message, qos, packetId: 1 }
    const size = this.encode(sized).length
    if (size > this.clientMaximumPacketSize) {
      throw new PacketTooLargeError(size, this.clientMaximumPacketSize)
    }

    const outbound: PublishPacket =
      qos === 0 ? sized : { ...message, qos, packetId: this.packetIds.allocate() }
    const assigned = aliases?.getOrAssignOutbound(topic)

    // Track QoS flow before sending
    this.startOutbound(outbound, options.onAcknowledged)

    try {
      await this.sendPacket(outbound, true)
    } catch (error) {
      // Nothing reached the client, so nothing it could acknowledge or refer to stays held.
      this.cancelOutbound(outbound)
      if (assigned?.sendTopic === true) {
        aliases?.releaseOutbound(topic, assigned.alias)
      }
      throw error
    }
    return outbound.packetId
  }

  /**
   * The caller's properties with the topic alias and Subscription Identifiers added. The wire owns
   * topic aliases, so a caller's `topicAlias` is dropped.
   */
  private publishProperties(
    topic: string,
    topicAlias: number | undefined,
    caller: PublishPacket["properties"]
  ): PublishPacket["properties"] {
    const { topicAlias: _callerAlias, ...rest } = caller ?? {}
    const given = caller === undefined ? undefined : rest
    const subscriptionIdentifiers =
      this.protocolVersion === "5.0" && given?.subscriptionIdentifiers === undefined
        ? this.subscriptionIds.matching(topic)
        : []
    if (topicAlias === undefined && subscriptionIdentifiers.length === 0) {
      return given
    }
    return {
      ...given,
      ...(topicAlias !== undefined && { topicAlias }),
      ...(subscriptionIdentifiers.length > 0 && { subscriptionIdentifiers })
    }
  }

  // ---------------------------------------------------------------------------
  // Disconnect
  // ---------------------------------------------------------------------------

  /**
   * Disconnect the client.
   *
   * Sends DISCONNECT packet (MQTT 5.0), waiting at most `closeTimeoutMs` for
   * `onSend`, and cleans up state. While an error is
   * already closing the session, it returns at once and leaves the close to
   * finish, so `onDisconnect` may run after it resolves.
   *
   * @param reasonCode - Disconnect reason (default: 0x00 normal)
   * @param properties - DISCONNECT properties. A server must not send a Session
   *   Expiry Interval [MQTT-3.14.2-2]
   * @throws {MqttWireError} when the DISCONNECT can't be encoded; the session
   *   stays connected
   */
  async disconnect(
    reasonCode: ServerDisconnectReasonCode = 0x00,
    properties?: DisconnectPacket["properties"]
  ): Promise<void> {
    const packet: DisconnectPacket = { type: PacketType.DISCONNECT, reasonCode, properties }
    // Refuse a bad argument here, before the close starts: sendFinal drops errors.
    this.encode(packet)
    await this.closeLocally(packet)
  }

  /**
   * End this session because its client ID has connected on another wire.
   *
   * A server must disconnect the existing client before it accepts the new one
   * [MQTT-3.1.4-3], and only it sees both connections: call this on the older
   * wire from the newer one's `onConnect`, and await it before you return the
   * CONNACK. Sends DISCONNECT 0x8E (Session taken over) on MQTT 5.0 and nothing
   * on 3.1.1, then runs `onDisconnect` with a `SessionTakenOverError`. The
   * client didn't send DISCONNECT, so publish its will there as for any other
   * lost connection. Waits at most `closeTimeoutMs` for `onSend`, so a
   * half-open connection can't hold up the new one. Safe to call in any state;
   * a session already ending is left to finish.
   */
  async takeover(): Promise<void> {
    await this.closeLocally(
      { type: PacketType.DISCONNECT, reasonCode: 0x8e },
      new SessionTakenOverError()
    )
  }

  /** End the session from this side, sending `packet` if it is connected on 5.0. */
  private async closeLocally(packet: DisconnectPacket, reason?: Error): Promise<void> {
    if (this.closing) {
      // An error or an earlier disconnect() is already ending the session.
      return
    }
    if (this.state !== "connected") {
      await this.endSession(undefined, reason)
      return
    }
    this.closing = true
    this.hookAbort.abort()
    this.stopKeepalive()
    this.state = "disconnecting"
    const { generation } = this

    if (this.protocolVersion === "5.0") {
      await this.sendFinal(packet)
    }

    if (generation !== this.generation) {
      // reset() ended this session while the DISCONNECT was in flight.
      return
    }
    await this.endSession(undefined, reason)
  }

  // ---------------------------------------------------------------------------
  // Packet Handling
  // ---------------------------------------------------------------------------

  /**
   * Whether a packet other than CONNECT, received before the session is
   * connected, may be handled. Before any CONNECT it is a protocol error; one
   * sent after a CONNECT whose `onConnect` is still running waits for it and
   * is handled only if it was accepted.
   */
  private async admitBeforeConnect(packet: MqttPacket): Promise<boolean> {
    if (this.connecting === null) {
      // The first packet must be CONNECT [MQTT-3.1.0-1].
      await this.handleProtocolError(
        new ProtocolError(`protocol error: packet type ${String(packet.type)} before CONNECT`, 0x82)
      )
      return false
    }
    // Stop waiting when the session ends, even if onConnect ignores its signal.
    const { generation } = this
    const { signal } = this.hookAbort
    let onAbort: () => void = () => undefined
    const aborted = new Promise<void>((resolve) => {
      onAbort = resolve
      signal.addEventListener("abort", onAbort, { once: true })
    })
    try {
      await Promise.race([this.connecting, aborted])
    } finally {
      signal.removeEventListener("abort", onAbort)
    }
    return generation === this.generation && this.isConnected
  }

  private async handlePacket(packet: MqttPacket): Promise<void> {
    if (
      this.state === "awaiting-connect" &&
      packet.type !== PacketType.CONNECT &&
      !(await this.admitBeforeConnect(packet))
    ) {
      return
    }
    switch (packet.type) {
      case PacketType.CONNECT:
        await this.handleConnect(packet)
        break

      case PacketType.PUBLISH:
        await this.handlePublish(packet)
        break

      case PacketType.PUBACK:
        this.handlePuback(packet)
        break

      case PacketType.PUBREC:
        await this.handlePubrec(packet)
        break

      case PacketType.PUBREL:
        await this.handlePubrel(packet)
        break

      case PacketType.PUBCOMP:
        this.handlePubcomp(packet)
        break

      case PacketType.SUBSCRIBE:
        await this.handleSubscribe(packet)
        break

      case PacketType.UNSUBSCRIBE:
        await this.handleUnsubscribe(packet)
        break

      case PacketType.PINGREQ:
        await this.handlePingreq()
        break

      case PacketType.DISCONNECT:
        await this.handleDisconnect(packet)
        break

      case PacketType.AUTH:
        // Enhanced authentication is unsupported, so no AUTH exchange is ever under way. DISCONNECT
        // can't carry 0x8C Bad authentication method, so a client that named one is refused with
        // 0x87 Not authorized.
        await this.handleProtocolError(
          this.clientAuthenticationMethod === undefined
            ? new ProtocolError("protocol error: AUTH without an authentication method", 0x82)
            : new ProtocolError(
                `not authorized: authentication method ${this.clientAuthenticationMethod} is unsupported`,
                0x87
              )
        )
        break

      case PacketType.CONNACK:
      case PacketType.SUBACK:
      case PacketType.UNSUBACK:
      case PacketType.PINGRESP:
        // These are server-to-client packets, we should never receive them
        await this.handleProtocolError(
          new ProtocolError(`unexpected packet type ${String(packet.type)}`, 0x82)
        )
        break
    }
  }

  private async handleConnect(packet: ConnectPacket): Promise<void> {
    if (this.state !== "awaiting-connect" || this.connectReceived) {
      await this.handleProtocolError(new ProtocolError("protocol error: unexpected CONNECT", 0x82))
      return
    }
    this.connectReceived = true
    const accepting = this.acceptConnect(packet)
    this.connecting = accepting.then(
      () => undefined,
      () => undefined
    )
    await accepting
  }

  private async acceptConnect(packet: ConnectPacket): Promise<void> {
    // Store protocol version from client
    this.protocolVersion = packet.protocolVersion

    // Store client properties
    if (packet.properties) {
      if (packet.properties.receiveMaximum !== undefined) {
        this.clientReceiveMaximum = packet.properties.receiveMaximum
      }
      if (packet.properties.maximumPacketSize !== undefined) {
        this.clientMaximumPacketSize = packet.properties.maximumPacketSize
      }
      if (packet.properties.topicAliasMaximum !== undefined) {
        this.clientTopicAliasMaximum = packet.properties.topicAliasMaximum
      }
    }

    this.clientAuthenticationMethod = packet.properties?.authenticationMethod

    // Store keepalive
    this.clientKeepAlive = packet.keepAlive

    if (await this.refusedEmptyClientId(packet)) {
      return
    }

    // Call onConnect hook to get CONNACK
    const { generation } = this
    const { signal } = this.hookAbort
    let connack: ConnackPacket
    try {
      connack = noSessionWhereNoneCanBe(
        this.assignClientIdentifier(packet, await this.hooks.onConnect(packet, { signal })),
        packet
      )
      // A CONNACK that can't be encoded refuses the client like a throw does.
      this.encode(connack)
    } catch (err) {
      // Hook rejected the connection
      const reasonCode = err instanceof ProtocolError ? connackReasonCode(err.reasonCode) : 0x80
      const errorConnack: ConnackPacket = {
        type: PacketType.CONNACK,
        sessionPresent: false,
        reasonCode
      }
      if (signal.aborted || generation !== this.generation) {
        // The session ended while onConnect ran; the refusal has no one to reach.
        return
      }
      await this.sendConnack(errorConnack)
      await this.endSession(undefined, err instanceof Error ? err : new Error(String(err)))
      return
    }

    if (signal.aborted || generation !== this.generation) {
      // The session ended while onConnect ran; don't revive it.
      return
    }

    connack = this.applyServerKeepAlive(connack, packet.keepAlive)
    connack = this.applyCapabilities(connack)
    if (connack.reasonCode === 0x00 && this.protocolVersion === "5.0") {
      connack = this.refuseWill(packet) ?? connack
    }
    connack = this.applySessionExpiry(connack, packet)

    // Send CONNACK
    await this.sendConnack(connack)
    if (this.isClosed() || generation !== this.generation) {
      // disconnect() or reset() ended the session while the CONNACK was sent.
      return
    }

    // Only 0x00 accepts; any other code refuses and closes the connection [MQTT-3.2.2-5]
    if (connack.reasonCode !== 0x00) {
      await this.endSession(
        undefined,
        new ProtocolError(
          `connection refused: 0x${connack.reasonCode.toString(16)}`,
          connack.reasonCode,
          "CONNECTION_REFUSED"
        )
      )
      return
    }

    // Connection successful
    this.stopConnectTimer()
    this.state = "connected"
    this._clientId = this.toldClientId(packet, connack)

    this.qosFlows.setReceiveMaximum(this.clientReceiveMaximum)

    // Initialize topic alias manager
    this.topicAliases = new TopicAliasManager(
      // server → client, as the client allows and no more than the server keeps
      Math.min(this.clientTopicAliasMaximum, this.options.outboundTopicAliasMaximum),
      this.capabilities.topicAliasMaximum // client → server, as the CONNACK allows
    )

    // Start keepalive timer
    this.startKeepalive()
  }

  /**
   * Refuse an empty 3.1.1 client ID without clean session before `onConnect`
   * runs [MQTT-3.1.3-8].
   *
   * @returns whether the CONNECT was refused
   */
  private async refusedEmptyClientId(packet: ConnectPacket): Promise<boolean> {
    if (packet.protocolVersion !== "3.1.1" || packet.clientId !== "" || packet.cleanStart) {
      return false
    }
    await this.sendConnack({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x85 })
    await this.endSession(
      undefined,
      new ProtocolError(
        "client identifier rejected: an empty client id needs clean session",
        0x85,
        "CONNECTION_REFUSED"
      )
    )
    return true
  }

  /**
   * The client ID the client was told: a 3.1.1 CONNACK carries no properties,
   * so a 3.1.1 client keeps the ID it sent.
   */
  private toldClientId(packet: ConnectPacket, connack: ConnackPacket): string {
    return this.protocolVersion === "5.0"
      ? (connack.properties?.assignedClientIdentifier ?? packet.clientId)
      : packet.clientId
  }

  /**
   * The hook's CONNACK, with an Assigned Client Identifier for a 5.0 client
   * that sent an empty ID and was accepted without one [MQTT-3.2.2-16].
   *
   * @throws {TypeError} when neither the hook nor `assignClientId` gives one
   */
  private assignClientIdentifier(packet: ConnectPacket, connack: ConnackPacket): ConnackPacket {
    if (
      packet.protocolVersion !== "5.0" ||
      packet.clientId !== "" ||
      connack.reasonCode !== 0x00 ||
      connack.properties?.assignedClientIdentifier !== undefined
    ) {
      return connack
    }
    const { assignClientId } = this.options
    if (assignClientId === undefined) {
      throw new TypeError(
        "onConnect accepted an empty client id without an assignedClientIdentifier: return one or set assignClientId"
      )
    }
    return {
      ...connack,
      properties: { ...connack.properties, assignedClientIdentifier: assignClientId() }
    }
  }

  /** Send a CONNACK, noting the send so a connect timeout can wait for it. */
  private async sendConnack(connack: ConnackPacket): Promise<void> {
    const sending = this.sendPacket(connack)
    this.connackSend = sending.then(
      () => undefined,
      () => undefined
    )
    await sending
  }

  /**
   * Set the keepalive this session enforces and return the CONNACK that tells
   * the client. A Server Keep Alive from `onConnect` stands; otherwise
   * `serverKeepAlive` replaces a requested 0 or anything above it, and an
   * accepting 5.0 CONNACK carries it.
   */
  private applyServerKeepAlive(connack: ConnackPacket, requested: number): ConnackPacket {
    const fromHook = connack.properties?.serverKeepAlive
    if (fromHook !== undefined && this.protocolVersion === "5.0") {
      this.clientKeepAlive = fromHook
      return connack
    }
    const ceiling = this.options.serverKeepAlive
    if (ceiling === undefined || (requested !== 0 && requested <= ceiling)) {
      this.clientKeepAlive = requested
      return connack
    }
    this.clientKeepAlive = ceiling
    if (this.protocolVersion !== "5.0" || connack.reasonCode !== 0x00) {
      return connack
    }
    return { ...connack, properties: { ...connack.properties, serverKeepAlive: ceiling } }
  }

  /**
   * Under `sessionExpiry: "none"`, an accepting 5.0 CONNACK never promises a
   * session: it answers a non-zero request with 0, and drops an interval the
   * hook set when the client asked for none.
   */
  private applySessionExpiry(connack: ConnackPacket, packet: ConnectPacket): ConnackPacket {
    if (
      this.options.sessionExpiry !== "none" ||
      this.protocolVersion !== "5.0" ||
      connack.reasonCode !== 0x00
    ) {
      return connack
    }
    const requested = packet.properties?.sessionExpiryInterval ?? 0
    if (requested !== 0) {
      return { ...connack, properties: { ...connack.properties, sessionExpiryInterval: 0 } }
    }
    if ((connack.properties?.sessionExpiryInterval ?? 0) === 0) {
      return connack
    }
    const { sessionExpiryInterval: _promised, ...properties } = connack.properties ?? {}
    return { ...connack, properties }
  }

  /** The capabilities the options alone give. */
  private optionCapabilities(): ServerCapabilities {
    return {
      receiveMaximum: this.serverReceiveMaximum,
      maximumQoS: this.options.maximumQoS,
      retainAvailable: this.options.retainAvailable,
      topicAliasMaximum: Math.min(MAX_TOPIC_ALIAS, this.options.topicAliasMaximum ?? 0),
      subscriptionIdentifiersAvailable: true
    }
  }

  /**
   * Settle what this session accepts and return the CONNACK that tells the
   * client. An option is a ceiling: `onConnect` may advertise less, and a
   * higher value is lowered to it. An unset `topicAliasMaximum` sets no
   * ceiling, so the hook's value stands. A 3.1.1 CONNACK carries none of this,
   * so there the options hold alone.
   */
  private applyCapabilities(connack: ConnackPacket): ConnackPacket {
    const limits = this.optionCapabilities()
    this.capabilities = limits
    if (this.protocolVersion !== "5.0" || connack.reasonCode !== 0x00) {
      return connack
    }
    const asked = connack.properties ?? {}
    const aliasCeiling =
      this.options.topicAliasMaximum === undefined ? MAX_TOPIC_ALIAS : limits.topicAliasMaximum
    const maximumPacketSize = Math.min(
      asked.maximumPacketSize ?? Number.POSITIVE_INFINITY,
      this.options.maximumPacketSize
    )
    this.capabilities = {
      receiveMaximum: Math.min(
        asked.receiveMaximum ?? DEFAULT_RECEIVE_MAXIMUM,
        limits.receiveMaximum
      ),
      maximumQoS: lowerQoS(asked.maximumQoS ?? 2, limits.maximumQoS),
      retainAvailable: (asked.retainAvailable ?? true) && limits.retainAvailable,
      topicAliasMaximum: Math.min(
        asked.topicAliasMaximum ?? limits.topicAliasMaximum,
        aliasCeiling
      ),
      subscriptionIdentifiersAvailable: asked.subscriptionIdentifiersAvailable ?? true
    }
    const properties = {
      ...advertise(asked, this.capabilities),
      ...(maximumPacketSize < DEFAULT_WIRE_OPTIONS.maximumPacketSize && { maximumPacketSize })
    }
    return Object.keys(properties).length === 0 ? connack : { ...connack, properties }
  }

  /**
   * The CONNACK refusing a will the server said it can't accept: one above its
   * Maximum QoS [MQTT-3.2.2-12] or a retained one with Retain Available false
   * [MQTT-3.2.2-13].
   */
  private refuseWill({ will }: ConnectPacket): ConnackPacket | undefined {
    if (will === undefined) {
      return undefined
    }
    const { maximumQoS, retainAvailable } = this.capabilities
    const refused = { type: PacketType.CONNACK, sessionPresent: false } as const
    if (will.qos > maximumQoS) {
      return { ...refused, reasonCode: 0x9b }
    }
    if (will.retain && !retainAvailable) {
      return { ...refused, reasonCode: 0x9a }
    }
    return undefined
  }

  /**
   * The PUBACK or PUBREC answering a delivered publish, or undefined when
   * there is none to send. MQTT 3.1.1 can't carry a reason code, so there a
   * failure outcome has a plain one only when its `mqtt311` asks for it, and
   * `refuse311` handles the rest.
   */
  private ackFor<T extends PubackPacket | PubrecPacket>(
    ack: T,
    outcome: PublishOutcome | undefined
  ): T | undefined {
    if (outcome === undefined) {
      return ack
    }
    if (this.protocolVersion !== "5.0") {
      return outcome.reasonCode < 0x80 || outcome.mqtt311 === "ack" ? ack : undefined
    }
    return {
      ...ack,
      reasonCode: outcome.reasonCode,
      ...(outcome.reasonString !== undefined && {
        properties: { reasonString: outcome.reasonString }
      })
    }
  }

  /**
   * Run `onPublish` for a message whose acknowledgement waits on it. Resolves
   * undefined with no hook, and to the hook's outcome otherwise.
   */
  private async deliverAwaited(
    packet: PublishPacket,
    signal: AbortSignal
  ): Promise<PublishOutcome | undefined> {
    if (!this.hooks.onPublish) {
      return undefined
    }
    return (await this.hooks.onPublish(packet, { signal })) ?? undefined
  }

  private async handlePublish(packet: PublishPacket): Promise<void> {
    if (this.state !== "connected") {
      return // Ignore if not connected
    }

    const { maximumQoS, retainAvailable, receiveMaximum } = this.capabilities
    // [MQTT-3.2.2-11]
    if (packet.qos > maximumQoS) {
      await this.handleProtocolError(
        new ProtocolError(
          `publish qos ${String(packet.qos)} exceeds maximum qos ${String(maximumQoS)}`,
          0x9b
        )
      )
      return
    }
    // [MQTT-3.2.2-14]
    if (packet.retain && !retainAvailable) {
      await this.handleProtocolError(
        new ProtocolError("retained publish with retain not available", 0x9a)
      )
      return
    }

    const badTopic = this.checkTopicName(packet)
    if (badTopic !== undefined) {
      await this.handleProtocolError(badTopic)
      return
    }

    // Resolve topic alias
    let resolvedTopic = packet.topic
    if (this.protocolVersion === "5.0" && this.topicAliases) {
      try {
        const alias = packet.properties?.topicAlias
        resolvedTopic = this.topicAliases.resolveInbound(packet.topic, alias)
      } catch (e) {
        if (e instanceof TopicAliasError) {
          await this.handleProtocolError(new ProtocolError(e.message, 0x94, e.code))
          return
        }
        throw e
      }
    }

    // Create packet with resolved topic for the hook
    const resolvedPacket: PublishPacket =
      resolvedTopic !== packet.topic ? { ...packet, topic: resolvedTopic } : packet

    if (packet.qos === 0) {
      // QoS 0: Deliver immediately
      if (this.hooks.onPublish) {
        await this.hooks.onPublish(resolvedPacket, DELIVERED)
      }
      return
    }

    const { packetId } = packet
    if (packet.qos === 2 && (await this.answerQoS2Resend(packetId))) {
      return
    }

    if (this.inboundUnacknowledged + this.qosFlows.inboundCount >= receiveMaximum) {
      await this.handleProtocolError(
        new ProtocolError(`receive maximum ${String(receiveMaximum)} exceeded`, 0x93)
      )
      return
    }

    if (packet.qos === 1) {
      await this.handleQoS1Publish(resolvedPacket, packetId)
    } else {
      await this.handleQoS2Publish(resolvedPacket, packetId)
    }
  }

  /**
   * The error for a PUBLISH topic a client must not send. It is checked before
   * an alias is set, so an alias never stands for a bad topic.
   */
  private checkTopicName(packet: PublishPacket): ProtocolError | undefined {
    if (packet.topic === "" && this.protocolVersion === "5.0") {
      // Empty means "use the alias"; with none it is a Protocol Error (§3.3.2.1).
      return packet.properties?.topicAlias === undefined
        ? new ProtocolError("publish has neither a topic name nor a topic alias", 0x82)
        : undefined
    }
    // Wildcards [MQTT-3.3.2-2] and, on 3.1.1, an empty topic [MQTT-4.7.3-1]
    const result = validateTopicName(packet.topic)
    return result.ok ? undefined : new ProtocolError(result.error.message, 0x90, "INVALID_TOPIC")
  }

  /** Whether a client may subscribe to `filter` in this session's version. */
  private isFilterAllowed(filter: string): boolean {
    // Shared subscriptions exist only in 5.0; 3.1.1 reads "$share" as a plain level.
    return this.protocolVersion === "5.0" && isSharedSubscription(filter)
      ? parseSharedSubscription(filter).ok
      : validateTopicFilter(filter).ok
  }

  /**
   * Check the topic filters of a SUBSCRIBE or UNSUBSCRIBE before its hook runs.
   * Resolves to whether each is allowed, or to undefined once a bad one has
   * ended an MQTT 3.1.1 session, whose acknowledgements can't name it.
   */
  private async checkFilters(filters: readonly string[]): Promise<boolean[] | undefined> {
    const allowed = filters.map((filter) => this.isFilterAllowed(filter))
    if (this.protocolVersion !== "5.0" && allowed.includes(false)) {
      await this.handleProtocolError(
        new ProtocolError("invalid topic filter", 0x8f, "INVALID_TOPIC")
      )
      return undefined
    }
    return allowed
  }

  /**
   * Answer a QoS 2 PUBLISH whose id this connection already holds, without
   * delivering it again. A resend while the first copy is still being
   * delivered waits for that delivery, then gets PUBREC only if it was
   * accepted. Resolves false when the id is new.
   */
  private async answerQoS2Resend(packetId: number): Promise<boolean> {
    if (!this.qosFlows.hasInbound(packetId)) {
      const delivering = this.qos2Deliveries.get(packetId)
      if (delivering === undefined) {
        return false
      }
      const { generation } = this
      if (
        !(await delivering) ||
        generation !== this.generation ||
        !this.isConnected ||
        !this.qosFlows.hasInbound(packetId)
      ) {
        return true
      }
    }
    await this.sendPacket({ type: PacketType.PUBREC, packetId })
    return true
  }

  /**
   * Hold a Receive Maximum slot for an inbound publish until the returned
   * function releases it; later calls, and calls after `reset()`, do nothing.
   */
  private holdInboundSlot(): () => void {
    const { generation } = this
    this.inboundUnacknowledged += 1
    let held = true
    return () => {
      if (held && generation === this.generation) {
        this.inboundUnacknowledged -= 1
      }
      held = false
    }
  }

  private async handleQoS1Publish(packet: PublishPacket, packetId: number): Promise<void> {
    const puback: PubackPacket = { type: PacketType.PUBACK, packetId }
    if (this.options.pubackAfterDelivery) {
      // Deliver, then acknowledge: a hook that throws skips the PUBACK and
      // ends the session, so the client resends the message on reconnect.
      const release = this.holdInboundSlot()
      try {
        const { signal } = this.hookAbort
        const outcome = await this.deliverAwaited(packet, signal)
        const answer = this.ackFor(puback, outcome)
        release()
        // The hook may have ended the session; nothing follows its DISCONNECT.
        if (signal.aborted || !this.isConnected) {
          return
        }
        if (answer === undefined) {
          await this.refuse311(packetId, outcome)
          return
        }
        await this.sendPacket(answer)
      } finally {
        release()
      }
    } else {
      // QoS 1: Send PUBACK, then deliver
      await this.sendPacket(puback)
      if (this.hooks.onPublish) {
        await this.hooks.onPublish(packet, DELIVERED)
      }
    }
  }

  /**
   * Deliver a new QoS 2 message (MQTT 5.0 §4.3.3, method A): only its packet
   * id is kept until PUBREL, so a resend isn't delivered twice. Until the
   * delivery ends, a resend or PUBREL for the id waits on it.
   */
  private async handleQoS2Publish(packet: PublishPacket, packetId: number): Promise<void> {
    const { generation } = this
    let settle: (delivered: boolean) => void = () => undefined
    const delivery = new Promise<boolean>((resolve) => {
      settle = resolve
    })
    let delivered = false
    this.qos2Deliveries.set(packetId, delivery)
    const pubrec: PubrecPacket = { type: PacketType.PUBREC, packetId }
    try {
      if (this.options.pubackAfterDelivery) {
        await this.deliverQoS2ThenAck(packet, pubrec)
      } else {
        this.qosFlows.startQoS2Inbound(packetId, Date.now())
        await this.sendPacket(pubrec)
        if (this.hooks.onPublish) {
          await this.hooks.onPublish(packet, DELIVERED)
        }
      }
      delivered = true
    } finally {
      if (generation === this.generation && this.qos2Deliveries.get(packetId) === delivery) {
        this.qos2Deliveries.delete(packetId)
      }
      settle(delivered)
    }
  }

  /**
   * Deliver, then acknowledge: a hook that throws skips the PUBREC, so the
   * client still holds the message and resends it. A failure reason code ends
   * the flow, so no id is kept for it.
   */
  private async deliverQoS2ThenAck(packet: PublishPacket, pubrec: PubrecPacket): Promise<void> {
    const release = this.holdInboundSlot()
    try {
      const { signal } = this.hookAbort
      const outcome = await this.deliverAwaited(packet, signal)
      const answer = this.ackFor(pubrec, outcome)
      release()
      if (signal.aborted || !this.isConnected) {
        return
      }
      if (answer === undefined) {
        await this.refuse311(pubrec.packetId, outcome)
        return
      }
      if ((answer.reasonCode ?? 0x00) < 0x80) {
        this.qosFlows.startQoS2Inbound(pubrec.packetId, Date.now())
      }
      await this.sendPacket(answer)
    } finally {
      release()
    }
  }

  /**
   * Handle an MQTT 3.1.1 publish the hook refused and gave no acknowledgement.
   * 3.1.1 has no reason code to send and a client resends an unacknowledged
   * publish only on reconnect [MQTT-4.4.0-1], so unless the outcome withholds
   * the acknowledgement and keeps the session, the connection closes with no
   * acknowledgement and no DISCONNECT, through `onError` and `onDisconnect`.
   */
  private async refuse311(packetId: number, outcome: PublishOutcome | undefined): Promise<void> {
    if (outcome?.mqtt311 === "withhold") {
      return
    }
    const reasonCode = outcome?.reasonCode ?? 0x80
    await this.handleProtocolError(
      new ProtocolError(
        `publish ${String(packetId)} refused with 0x${reasonCode.toString(16)}`,
        reasonCode,
        "PUBLISH_REFUSED"
      )
    )
  }

  /** Track a QoS 1 or 2 message about to be sent, until its flow ends. */
  private startOutbound(
    packet: PublishPacket,
    onAcknowledged?: (packet: PublishAcknowledgement) => void
  ): void {
    if (packet.packetId === undefined) {
      return
    }
    if (packet.qos === 1) {
      this.qosFlows.startQoS1Outbound(packet, Date.now())
    } else {
      this.qosFlows.startQoS2Outbound(packet, Date.now())
    }
    if (onAcknowledged !== undefined) {
      this.acknowledging.set(packet.packetId, onAcknowledged)
    }
  }

  /** Forget a QoS 1 or 2 message that was never sent. */
  private cancelOutbound({ packetId }: PublishPacket): void {
    if (packetId !== undefined) {
      this.qosFlows.cancelOutbound(packetId)
      this.acknowledging.delete(packetId)
      this.packetIds.release(packetId)
    }
  }

  /** Free the packet ID of a message whose flow has ended, and tell its publisher. */
  private finishOutbound(packet: PublishAcknowledgement): void {
    const onAcknowledged = this.acknowledging.get(packet.packetId)
    this.acknowledging.delete(packet.packetId)
    this.packetIds.release(packet.packetId)
    onAcknowledged?.(packet)
  }

  private handlePuback(packet: PubackPacket): void {
    const result = this.qosFlows.handlePuback(packet)
    if (result.success && result.flow) {
      this.finishOutbound(packet)
    }
  }

  private async handlePubrec(packet: PubrecPacket): Promise<void> {
    if (!this.isConnected) {
      return
    }
    const result = this.qosFlows.handlePubrec(packet, Date.now())
    if (result.success) {
      // Send PUBREL
      const pubrel: PubrelPacket = {
        type: PacketType.PUBREL,
        packetId: packet.packetId
      }
      await this.sendPacket(pubrel)
    } else if (result.flow) {
      // A failure reason code ends the flow, so its packet ID is free again.
      this.finishOutbound(packet)
    }
  }

  private async handlePubrel(packet: PubrelPacket): Promise<void> {
    if (!this.isConnected) {
      return
    }
    const delivering = this.qos2Deliveries.get(packet.packetId)
    if (delivering !== undefined) {
      // PUBCOMP never precedes delivery: wait for the delivery in flight.
      const { generation } = this
      if (!(await delivering) || generation !== this.generation || this.isClosed()) {
        return
      }
    }
    // The message was delivered at PUBLISH; PUBREL only releases its id.
    const flow = this.qosFlows.handlePubrel(packet)
    const pubcomp: PubcompPacket = {
      type: PacketType.PUBCOMP,
      packetId: packet.packetId,
      ...(flow === undefined && this.protocolVersion === "5.0" && { reasonCode: 0x92 })
    }
    await this.sendPacket(pubcomp)
  }

  private handlePubcomp(packet: PubcompPacket): void {
    const result = this.qosFlows.handlePubcomp(packet)
    if (result.success && result.flow) {
      this.finishOutbound(packet)
    }
  }

  private async handleSubscribe(packet: SubscribePacket): Promise<void> {
    if (this.state !== "connected") {
      return
    }
    const identifier = packet.properties?.subscriptionIdentifier
    if (identifier !== undefined && !this.capabilities.subscriptionIdentifiersAvailable) {
      // §3.2.2.3.12
      await this.handleProtocolError(
        new ProtocolError("subscription identifier sent with none available", 0xa1)
      )
      return
    }
    const allowed = await this.checkFilters(packet.subscriptions.map((s) => s.topicFilter))
    if (allowed === undefined) {
      return
    }

    const subscriptions = packet.subscriptions.filter((_, index) => allowed[index])
    let suback: SubackPacket = {
      type: PacketType.SUBACK,
      packetId: packet.packetId,
      // With no hook, grant each at its requested QoS
      reasonCodes: subscriptions.map((s) => s.options.qos)
    }
    if (this.hooks.onSubscribe && subscriptions.length > 0) {
      const { signal } = this.hookAbort
      suback = await this.hooks.onSubscribe({ ...packet, subscriptions }, { signal })
      if (signal.aborted || !this.isConnected) {
        return
      }
    }
    const reasonCodes = withRefusedFilters(allowed, suback.reasonCodes)
    // Recorded first: a publish may go out while the SUBACK is being sent.
    for (const [index, { topicFilter }] of packet.subscriptions.entries()) {
      if (reasonCodes[index] < 0x80) {
        this.subscriptionIds.granted(topicFilter, identifier)
      }
    }
    await this.sendPacket({ ...suback, reasonCodes })
  }

  private async handleUnsubscribe(packet: UnsubscribePacket): Promise<void> {
    if (this.state !== "connected") {
      return
    }
    const allowed = await this.checkFilters(packet.topicFilters)
    if (allowed === undefined) {
      return
    }

    const topicFilters = packet.topicFilters.filter((_, index) => allowed[index])
    let unsuback: UnsubackPacket = {
      type: PacketType.UNSUBACK,
      packetId: packet.packetId,
      // With no hook, succeed for each
      reasonCodes: topicFilters.map(() => 0x00 as const)
    }
    if (this.hooks.onUnsubscribe && topicFilters.length > 0) {
      const { signal } = this.hookAbort
      unsuback = await this.hooks.onUnsubscribe({ ...packet, topicFilters }, { signal })
      if (signal.aborted || !this.isConnected) {
        return
      }
    }
    const reasonCodes = withRefusedFilters(allowed, unsuback.reasonCodes ?? [])
    for (const [index, topicFilter] of packet.topicFilters.entries()) {
      // A 3.1.1 hook may leave the codes out, since its UNSUBACK has none.
      if ((reasonCodes[index] ?? 0x00) < 0x80) {
        this.subscriptionIds.removed(topicFilter)
      }
    }
    await this.sendPacket({ ...unsuback, reasonCodes })
  }

  private async handlePingreq(): Promise<void> {
    if (this.state !== "connected") {
      return
    }

    const now = Date.now()
    const windowMs =
      this.clientKeepAlive === 0 ? PING_WINDOW_WITHOUT_KEEPALIVE_MS : this.clientKeepAlive * 1000
    if (now - this.pingWindowStart >= windowMs) {
      this.pingWindowStart = now
      this.pingsInWindow = 0
    }
    if (this.pingsInWindow >= this.options.maximumPingsPerKeepAlive) {
      if (this.options.pingLimitAction === "disconnect") {
        await this.handleProtocolError(
          new ProtocolError(
            `pingreq rate exceeds ${String(this.options.maximumPingsPerKeepAlive)} per keepalive`,
            0x97
          )
        )
      }
      return
    }
    this.pingsInWindow++

    await this.sendPacket({ type: PacketType.PINGRESP })
  }

  private async handleDisconnect(packet: DisconnectPacket): Promise<void> {
    await this.endSession(packet)
  }

  // ---------------------------------------------------------------------------
  // Error Handling
  // ---------------------------------------------------------------------------

  /**
   * End the session after a hook threw: send DISCONNECT 0x80 on 5.0 unless
   * sending is what failed, then report the error, clear state, and tell the
   * consumer the connection is closed. The client resends unacknowledged QoS
   * messages when it reconnects.
   */
  private async closeOnHookError(thrown: unknown): Promise<void> {
    const error = thrown instanceof Error ? thrown : new Error(String(thrown))
    const sendFailed = thrown === this.lastSendError
    this.lastSendError = undefined
    await this.closeWithError(error, sendFailed ? undefined : 0x80)
  }

  private async handleProtocolError(error: ProtocolError): Promise<void> {
    await this.closeWithError(error, error.reasonCode)
  }

  /**
   * End the session for a packet that didn't decode. The connection's first
   * CONNECT is answered with a CONNACK where its version provides one: return
   * code 0x01 for a level the server doesn't support (3.1.1 [MQTT-3.1.2-2]),
   * or the reason code for a 5.0 CONNECT. A 3.1.1 CONNECT that doesn't conform
   * gets none (3.1.1 [MQTT-3.1.4-1]).
   */
  private async handleDecodeError(decoding: DecodeError): Promise<void> {
    const error = protocolErrorFromDecode(decoding)
    const { code, protocolLevel } = decoding
    const unsupported = code === "UNSUPPORTED_PROTOCOL_VERSION"
    if (
      this.state !== "awaiting-connect" ||
      this.connectReceived ||
      !(unsupported || protocolLevel === PROTOCOL_LEVEL["5.0"])
    ) {
      // Past the first CONNECT, another is a Protocol Error whatever its level
      // [MQTT-3.1.0-2], and DISCONNECT has no 0x84.
      await this.handleProtocolError(
        unsupported ? new ProtocolError(error.message, 0x82, code) : error
      )
      return
    }
    // A client of an unknown version reads the CONNACK in its oldest form.
    this.protocolVersion = unsupported ? "3.1.1" : "5.0"
    await this.closeWithError(error, {
      type: PacketType.CONNACK,
      sessionPresent: false,
      reasonCode: connackReasonCode(error.reasonCode)
    })
  }

  /**
   * End the session for `error`, once. The wire stops the keepalive and stops
   * reading before its first await, so a timer tick or a late chunk can't start
   * a second close. On a connected 5.0 session it sends DISCONNECT with the
   * reason code in `answer`; an `answer` that is a CONNACK goes out as it is.
   * Either waits at most `closeTimeoutMs` for `onSend`. Only then does
   * `onError` run, so the hook may close the transport, and `onDisconnect`
   * runs last. Neither hook's throw escapes.
   */
  private async closeWithError(
    error: Error,
    answer: ReasonCode | ConnackPacket | undefined
  ): Promise<void> {
    if (this.closing || this.sessionEnded) {
      return
    }
    this.closing = true
    this.hookAbort.abort()
    const { generation } = this
    const final = typeof answer === "number" ? this.disconnectFor(answer) : answer
    this.stopKeepalive()
    this.state = "disconnecting"

    if (final !== undefined) {
      await this.sendFinal(final)
      if (generation !== this.generation) {
        // reset() ended this session while its last packet was in flight.
        return
      }
    }

    this.reportHookError(error)

    try {
      await this.endSession(undefined, error)
    } catch (hookError) {
      this.reportHookError(hookError)
    }
  }

  /** The DISCONNECT that gives the client `reasonCode`, or undefined when it can't be told. */
  private disconnectFor(reasonCode: ReasonCode): DisconnectPacket | undefined {
    if (this.state !== "connected" || this.protocolVersion !== "5.0") {
      return undefined
    }
    return {
      type: PacketType.DISCONNECT,
      reasonCode: isReasonCodeIn(DISCONNECT_REASON_CODES, reasonCode) ? reasonCode : 0x80
    }
  }

  /** Send the session's last packet, giving up after `closeTimeoutMs`; errors are dropped. */
  private async sendFinal(packet: DisconnectPacket | ConnackPacket): Promise<void> {
    try {
      // A refusing CONNACK is the only packet of its session, so no batch holds any before it.
      const sending =
        packet.type === PacketType.CONNACK
          ? this.transmit([this.encodeWithinClientLimit(packet)])
          : this.sendPacket(packet)
      await this.withinCloseTimeout(sending)
    } catch {
      // The transport is going away; the close still happens.
    }
  }

  /** Wait for `work`, but no longer than `closeTimeoutMs`. */
  private async withinCloseTimeout(work: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.options.closeTimeoutMs)
    })
    try {
      await Promise.race([work, timedOut])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * End the session: clear state, then call `onDisconnect` once per session,
   * after any DISCONNECT the server sent. `packet` is the client's DISCONNECT;
   * `reason` is the error that ended the session.
   */
  private async endSession(packet?: DisconnectPacket, reason?: Error): Promise<void> {
    this.cleanup()
    if (!this.sessionStarted || this.sessionEnded) {
      return
    }
    this.sessionEnded = true
    if (this.replyBatch !== null && this.replyBatch.length > 0) {
      // Replies collected before the session ended go out before onDisconnect.
      try {
        await this.withinCloseTimeout(this.transmit(this.replyBatch.splice(0)))
      } catch {
        // The transport is going away; the session still ends.
      }
    }
    if (this.hooks.onDisconnect) {
      // Pass only what this end has, as each path did before.
      if (reason !== undefined) {
        await this.hooks.onDisconnect(packet, reason)
      } else if (packet !== undefined) {
        await this.hooks.onDisconnect(packet)
      } else {
        await this.hooks.onDisconnect()
      }
    }
  }

  /** The session has ended or is closing. A method, so a check after an await isn't narrowed away. */
  private isClosed(): boolean {
    return this.closing || this.sessionEnded
  }

  private reportHookError(thrown: unknown): void {
    try {
      this.hooks.onError?.(thrown instanceof Error ? thrown : new Error(String(thrown)))
    } catch {
      // Nothing further can report it.
    }
  }

  // ---------------------------------------------------------------------------
  // Keepalive
  // ---------------------------------------------------------------------------

  private startKeepalive(): void {
    this.stopKeepalive()

    if (this.clientKeepAlive === 0) {
      return // Keepalive disabled
    }

    // Keepalive is based on client's requested value
    const intervalMs = this.clientKeepAlive * 1000
    this.lastActivity = Date.now()

    // Server checks for timeout at 1.5x keepalive interval (per spec)
    const timeout = intervalMs * this.options.keepAliveMultiplier

    this.keepAliveTimer = setInterval(
      () => {
        // The server's own sends don't count: a half-open connection takes them.
        const elapsed = Date.now() - this.lastActivity

        // If no packet for 1.5x keepalive, consider connection dead
        if (elapsed >= timeout) {
          this.handleProtocolError(
            new ProtocolError("keepalive timeout", 0x8d, "KEEP_ALIVE_TIMEOUT")
          ).catch((error: unknown) => {
            this.reportHookError(error)
          })
        }
      },
      Math.floor(intervalMs / 2)
    )
    unref(this.keepAliveTimer)
  }

  /**
   * Arm the CONNECT deadline. It ends the session like a protocol error, so a
   * close already under way, or one that starts later, happens once.
   */
  private startConnectTimer(): void {
    const ms = this.options.connectTimeoutMs
    if (!Number.isFinite(ms) || ms <= 0) {
      return
    }
    this.connectTimer = setTimeout(() => {
      void this.expireConnect()
    }, ms)
    unref(this.connectTimer)
  }

  /**
   * End a session whose CONNECT wasn't accepted in time. A CONNACK already
   * handed to `onSend` gets up to `closeTimeoutMs` to go out first, so
   * `onDisconnect` still follows the last bytes sent; if it was accepting, the
   * session stands.
   */
  private async expireConnect(): Promise<void> {
    this.connectTimer = null
    // A peer that sent nothing still holds a connection to end.
    this.sessionStarted = true
    if (this.connackSend !== null) {
      const { generation } = this
      await this.withinCloseTimeout(this.connackSend)
      if (generation !== this.generation || this.state !== "awaiting-connect") {
        return
      }
    }
    await this.handleProtocolError(new ConnectTimeoutError())
  }

  private stopConnectTimer(): void {
    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
  }

  private stopKeepalive(): void {
    if (this.keepAliveTimer !== null) {
      clearInterval(this.keepAliveTimer)
      this.keepAliveTimer = null
    }
  }

  // ---------------------------------------------------------------------------
  // Packet Sending
  // ---------------------------------------------------------------------------

  /**
   * Hand a packet to `onSend`. Only a live session sends freely: before it, the
   * CONNACK alone may go out, and while it ends, the server's DISCONNECT alone.
   *
   * @throws {StateError} when the state allows no such packet
   */
  /**
   * Send `packet`, or add it to the reply batch while one is collecting.
   *
   * @param ownSend - Send it on its own even while a batch collects, so the
   *   promise settles with its own `onSend`, as a publish needs. Waiting on the
   *   batch instead would never settle for a hook that awaits its own publish.
   */
  private async sendPacket(packet: MqttPacket, ownSend = false): Promise<void> {
    if (!this.maySend(packet)) {
      throw new StateError(
        `cannot send packet type ${String(packet.type)} in state ${this.state}`,
        this.state
      )
    }
    const data = this.encodeWithinClientLimit(packet)
    const batch = this.replyBatch
    if (batch === null || ownSend) {
      await this.transmit([data])
      return
    }
    if (packet.type === PacketType.CONNACK) {
      // A connect timeout waits on the CONNACK's own send.
      await this.transmit([data])
      return
    }
    batch.push(data)
    if (packet.type === PacketType.DISCONNECT) {
      // The session's last packet: the collected replies go out ahead of it.
      await this.transmit(batch.splice(0))
    }
  }

  /**
   * Encode `packet` in this session's version, as the server.
   *
   * @throws {MqttWireError} with an `EncodeErrorCode` when it can't be encoded
   */
  private encode(packet: MqttPacket): Uint8Array {
    try {
      return encodePacket(packet, this.protocolVersion, this.encodeOptions)
    } catch (error) {
      throw error instanceof EncodeError
        ? new MqttWireError(error.code, error.message, { cause: error })
        : error
    }
  }

  /**
   * Encode `packet` for the client. One over the client's Maximum Packet Size
   * loses its Reason String and User Properties first, as each packet's
   * property rules allow (MQTT-3.4.2-2 and its siblings); a PUBLISH keeps
   * them, since they belong to the message.
   *
   * @throws {PacketTooLargeError} when the packet still doesn't fit; nothing
   *   is sent, and a caller handling inbound packets ends the session
   */
  private encodeWithinClientLimit(packet: MqttPacket): Uint8Array {
    const limit = this.clientMaximumPacketSize
    const data = this.encode(packet)
    if (data.length <= limit) {
      return data
    }
    const trimmed = withoutDiagnostics(packet)
    if (trimmed !== undefined) {
      const smaller = this.encode(trimmed)
      if (smaller.length <= limit) {
        return smaller
      }
      throw new PacketTooLargeError(smaller.length, limit)
    }
    throw new PacketTooLargeError(data.length, limit)
  }

  /** Hand `parts` to `onSend` as one buffer. */
  private async transmit(parts: readonly Uint8Array[]): Promise<void> {
    try {
      await this.hooks.onSend(concatBytes(parts))
    } catch (error) {
      // Remembered so a hook-error close doesn't send through a failed transport.
      this.lastSendError = error
      throw error
    }
  }

  private maySend(packet: MqttPacket): boolean {
    switch (this.state) {
      case "connected":
        return true
      case "awaiting-connect":
        return packet.type === PacketType.CONNACK
      case "disconnecting":
        return packet.type === PacketType.DISCONNECT
      case "disconnected":
        return false
    }
  }

  // ---------------------------------------------------------------------------
  // Cleanup
  // ---------------------------------------------------------------------------

  private cleanup(): void {
    this.hookAbort.abort()
    this.state = "disconnected"
    this.stopKeepalive()
    this.stopConnectTimer()
    this.framer.clear()
    this.arrivals.clear()
    this.topicAliases?.clear()
    this.subscriptionIds.clear()
  }

  /**
   * Force cleanup of all state, ready for a new connection. Ends a live
   * session first, so `onDisconnect` runs once for it; a session that has
   * already ended doesn't fire it again. Clears the CONNECT deadline; the next
   * bytes `receive()` gets start a new one.
   */
  reset(): void {
    // A reset drops the replies collected for the session it ends.
    this.replyBatch = null
    // endSession calls the hook synchronously, before its first await, so the
    // flags below are cleared only after it has seen them.
    this.endSession().catch((error: unknown) => {
      this.reportHookError(error)
    })
    this.generation += 1
    this.hookAbort = new AbortController()
    this.sessionStarted = false
    this.sessionEnded = false
    this.closing = false
    this.inboundUnacknowledged = 0
    this.qos2Deliveries.clear()
    this.qosFlows.clear()
    this.acknowledging.clear()
    this.packetIds.reset()
    this.clientReceiveMaximum = DEFAULT_CLIENT_RECEIVE_MAXIMUM
    this.clientMaximumPacketSize = DEFAULT_CLIENT_MAXIMUM_PACKET_SIZE
    this.qosFlows.setReceiveMaximum(DEFAULT_CLIENT_RECEIVE_MAXIMUM)
    this.clientTopicAliasMaximum = 0
    this.clientKeepAlive = 0
    this.clientAuthenticationMethod = undefined
    this.capabilities = this.optionCapabilities()
    this.pingWindowStart = 0
    this.pingsInWindow = 0
    this.connectReceived = false
    this.connecting = null
    this.connackSend = null
    this.receiveChain = Promise.resolve()
    this.receivesInFlight = 0
    this.waitingBytes = 0
    this._clientId = null
    this.protocolVersion = "5.0"
    this.topicAliases = null
    this.lastActivity = 0
    this.lastSendError = undefined
    this.state = "awaiting-connect"
  }
}
