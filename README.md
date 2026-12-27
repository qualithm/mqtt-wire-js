# MQTT Wire

[![CI](https://github.com/qualithm/mqtt-wire-js/actions/workflows/ci.yaml/badge.svg)](https://github.com/qualithm/mqtt-wire-js/actions/workflows/ci.yaml)
[![codecov](https://codecov.io/gh/qualithm/mqtt-wire-js/graph/badge.svg)](https://codecov.io/gh/qualithm/mqtt-wire-js)
[![npm](https://img.shields.io/npm/v/@qualithm/mqtt-wire)](https://www.npmjs.com/package/@qualithm/mqtt-wire)

Server-side MQTT protocol codec and connection state machine for JavaScript and TypeScript runtimes.
Accepts connections from MQTT clients, parses bytes into typed packets, encodes packets into bytes,
and manages per-connection protocol state.

## Features

- **MqttWire** — Connection state machine with lifecycle hooks for CONNECT, PUBLISH, SUBSCRIBE, etc.
- **Protocol Support** — every MQTT 3.1.1 and 5.0 packet type except enhanced authentication: an
  inbound AUTH ends the session
- **Codec Utilities** — BinaryReader, BinaryWriter, StreamFramer for low-level protocol handling
- **QoS Tracking** — QoSFlowTracker and PacketIdAllocator track each QoS 1 and 2 flow and its packet
  ID
- **Topic Aliases** — MQTT 5.0 topic aliases in both directions, within the limits each side
  advertises
- **Multi-runtime** — Works with Bun, Node.js 22+, and Deno

Your code owns what the wire leaves to the server around it:

- **Retransmission** — the wire tracks unacknowledged QoS 1 and 2 messages but never resends them.
- **The Will** — the wire checks a CONNECT's Will against your capabilities; publishing it when the
  session ends without DISCONNECT is yours.
- **Session state** — the wire keeps nothing across connections, and `reset()` clears it; keeping a
  reconnecting client's subscriptions and in-flight messages is yours.

## Installation

```bash
bun add @qualithm/mqtt-wire
# or
npm install @qualithm/mqtt-wire
```

It supports Node.js 22 and later, the versions that still get security fixes. CI tests Node.js 22,
the lowest, and Node.js 24, the newest long-term support release.

## Quick Start

```ts
import * as net from "node:net"
import { MqttWire, PacketType } from "@qualithm/mqtt-wire"

const server = net.createServer((socket) => {
  const wire = new MqttWire({
    // Resolve once the bytes are handed to the kernel: the wire awaits this, so a
    // publish() resolves only once its packet is written.
    onSend: async (data) =>
      new Promise<void>((resolve, reject) => {
        socket.write(data, (error) => (error ? reject(error) : resolve()))
      }),

    onConnect: (connect) => {
      console.log(`Client connected: ${connect.clientId}`)
      return {
        type: PacketType.CONNACK,
        sessionPresent: false,
        reasonCode: 0x00
      }
    },

    onPublish: (packet) => {
      const payload = new TextDecoder().decode(packet.payload)
      console.log(`[${packet.topic}] ${payload}`)
    },

    onSubscribe: (packet) => ({
      type: PacketType.SUBACK,
      packetId: packet.packetId,
      reasonCodes: packet.subscriptions.map((s) => s.options.qos)
    }),

    // The wire has ended the session (a client DISCONNECT, a protocol error or a
    // hook that threw): close the socket too.
    onDisconnect: () => {
      socket.end()
    }
  })

  // receive() resolves even when a hook throws; a rejection is a bug in the wire,
  // so close the socket rather than let it go unhandled. Calls are serialized:
  // overlapping calls are processed in arrival order, so there's no need to
  // await one before the next chunk.
  socket.on("data", (chunk: Buffer) => {
    wire.receive(chunk).catch(() => socket.destroy())
  })
  socket.on("close", () => wire.reset())
})

server.listen(1883, () => console.log("MQTT server on port 1883"))
```

`onSend` may return a promise, and the wire waits for it before it counts a packet as sent. Make it
resolve only once every byte is written. Node's `socket.write` buffers what the kernel won't take
yet, so its callback is enough. A transport whose `write` takes only part of the data and returns
how much, such as a Bun TCP or TLS socket, must keep the rest, write it from the socket's `drain`
handler, and resolve once the last byte is out. Bound what it keeps, and reject when the socket
closes, so a peer that stops reading can't hold memory or a send forever.

## Usage

### Low-Level Codec

```ts
import {
  BinaryReader,
  BinaryWriter,
  decodeVariableByteInteger,
  encodeVariableByteIntegerToArray
} from "@qualithm/mqtt-wire"

// Encode a variable byte integer
const encoded = encodeVariableByteIntegerToArray(16384)
console.log(encoded) // Uint8Array [0x80, 0x80, 0x01]

// Decode it back
const decoded = decodeVariableByteInteger(encoded, 0)
if (decoded.ok) {
  console.log(decoded.value.value) // 16384
}

// Build a packet manually
const writer = new BinaryWriter()
writer
  .writeUint8(0x10) // CONNECT packet type
  .writeVariableByteInteger(7) // Remaining length: the 7 bytes below (a partial header)
  .writeMqttString("MQTT") // Protocol name
  .writeUint8(5) // Protocol version

const packet = writer.toUint8Array()
```

`decodePacket` returns a Result for bytes a peer sent. It refuses a property in a packet the
specification's table doesn't list it for, and a property value the specification forbids. Pass
`{ sender: "client" }` in its options to check the rules that bind only a client too: no
Subscription Identifier in PUBLISH. `encodePacket` throws an `EncodeError` (a `RangeError` with a
stable `code`) for a packet the MQTT specification forbids sending, and writes nothing: a QoS 1 or 2
PUBLISH with no packet identifier, an empty SUBSCRIBE or UNSUBSCRIBE, a 3.1.1 password with no
username, a refusing CONNACK that reports a session, Maximum QoS 2 in a CONNACK, an AUTH on 3.1.1,
or a 5.0 UNSUBACK with no reason codes. A string holding U+0000, a control character MQTT refuses or
a lone surrogate throws one with code `INVALID_STRING`, so the encoder never writes what the decoder
refuses. A number its field can't carry (too large, negative, fractional, or 0 where the
specification forbids it) throws one too, with code `VALUE_OUT_OF_RANGE` and the field's name,
instead of wrapping to another value. Pass `{ sender: "server" }` as its third argument to check the
rules that bind only a server too: no Session Expiry Interval in DISCONNECT. `MqttWire` always does.

Each packet type carries only the reason codes its table in the specification lists. The packet
types name them (`PubackReasonCode`, `DisconnectReasonCode` and so on), and both `encodePacket` and
`decodePacket` refuse any other. `ReasonCode` holds every code by name, such as
`ReasonCode.NOT_AUTHORIZED`.

```ts
import { encodePacket, PacketType } from "@qualithm/mqtt-wire"

const bytes = encodePacket({ type: PacketType.DISCONNECT, reasonCode: 0x8b }, "5.0", {
  sender: "server"
})
```

### Acknowledge after delivery

`onPublish` runs when a PUBLISH arrives, at every QoS. Within a connection, a QoS 2 message is
delivered once per packet identifier: the wire keeps only that identifier until PUBREL, answers a
resend before then with PUBREC alone, and sends PUBCOMP only after delivery. `reset()` forgets the
identifiers, so a resend on a new connection is delivered again.

By default the QoS 1 PUBACK and the QoS 2 PUBREC are sent before `onPublish` runs. Set
`pubackAfterDelivery` to acknowledge only once the hook resolves. A hook that throws ends the
session with no PUBACK or PUBREC for that message, so the client resends it when it reconnects. To
refuse one message and keep the session, return a `PublishOutcome` with a `reasonCode` of 0x80 or
above instead of throwing; it goes out as the PUBACK's or PUBREC's reason code, and a refused QoS 2
message keeps no state. MQTT 3.1.1 has no reason code there, and a 3.1.1 client resends only after
it reconnects, so on 3.1.1 a refusal ends the session like a throw: no acknowledgement, no
DISCONNECT, and `onError` and `onDisconnect` get a `ProtocolError` with the outcome's reason code.
Close the transport in `onDisconnect` so the client reconnects and resends.

A message that would be refused every time would then have a 3.1.1 client reconnect and resend it
for ever. The outcome's `mqtt311` field chooses what a refusal does there; MQTT 5.0 ignores it:

| `mqtt311`           | On MQTT 3.1.1                                 | Use it for                                 |
| ------------------- | --------------------------------------------- | ------------------------------------------ |
| `"close"` (default) | Closes the connection with no acknowledgement | A failure that may pass, such as an outage |
| `"ack"`             | Sends PUBACK or PUBREC, and drops the message | A permanent one, such as a forbidden topic |
| `"withhold"`        | Sends nothing and keeps the session           | A message to have again on reconnect       |

```ts
const onPublish: OnPublishHook = (packet) =>
  isAllowed(packet.topic) ? store(packet) : { reasonCode: 0x90, mqtt311: "ack" }
```

```ts
const wire = new MqttWire(hooks, { pubackAfterDelivery: true })
```

### Inbound topics

The wire checks every topic a client sends before your hooks see it, so `onPublish` never gets an
empty topic or one with a wildcard, and `onSubscribe` and `onUnsubscribe` never get a malformed
filter.

| From the client                                  | MQTT 5.0                                  | MQTT 3.1.1        |
| ------------------------------------------------ | ----------------------------------------- | ----------------- |
| PUBLISH to a topic with `+` or `#`               | DISCONNECT 0x90                           | Connection closes |
| PUBLISH with an empty topic                      | DISCONNECT 0x82, unless an alias is given | Connection closes |
| SUBSCRIBE or UNSUBSCRIBE with a malformed filter | 0x8F for that filter; the others go ahead | Connection closes |

On MQTT 5.0 the packet your hook gets leaves the malformed filters out. Answer the ones in it, and
the wire puts 0x8F in the others' places.

### Take over an existing session

When a client connects with a client ID that is already connected, the server must disconnect the
existing client. A device that loses its route and reconnects does this while its old socket still
looks open. Each wire sees only its own connection, so this part is yours: keep the wire for each
client ID, and call `takeover()` on the old one before you accept the new one.

```ts
import * as net from "node:net"

import { MqttWire, PacketType } from "@qualithm/mqtt-wire"

const sessions = new Map<string, MqttWire>()

function serve(socket: net.Socket): void {
  let clientId: string | undefined
  const wire = new MqttWire({
    onSend: (data) => {
      socket.write(data)
    },
    onConnect: async (connect) => {
      // Authenticate the client first, so a stranger can't end someone's session.
      const existing = sessions.get(connect.clientId)
      clientId = connect.clientId
      sessions.set(clientId, wire)
      await existing?.takeover()
      return { type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00 }
    },
    onDisconnect: (packet, reason) => {
      // reason is a SessionTakenOverError after a takeover
      if (clientId !== undefined && sessions.get(clientId) === wire) {
        sessions.delete(clientId)
      }
      socket.end()
    }
  })
  socket.on("data", (chunk: Buffer) => void wire.receive(chunk))
  socket.on("close", () => wire.reset())
}
```

`takeover()` sends DISCONNECT 0x8E (Session taken over) on MQTT 5.0 and only closes on 3.1.1, then
runs the old wire's `onDisconnect`. It waits at most `closeTimeoutMs` for a dead socket to take the
DISCONNECT. The client didn't disconnect itself, so publish its will as for any lost connection.
With more than one server process, the process that holds the old connection has to make the call.

### Subscription Identifiers

An MQTT 5.0 client may give a SUBSCRIBE an identifier, and the server must put it on every PUBLISH
that matches the subscription. The wire does this for you: it records the identifier of each filter
your SUBACK grants, drops it when the client unsubscribes or subscribes again without one, and
`publish()` adds every identifier the topic matches. A shared subscription matches by the filter
after its group.

The wire knows only the subscriptions made on its own connection. When you resume a stored session
(a CONNACK with `sessionPresent` true), or deliver for a subscription it can't see, pass
`properties.subscriptionIdentifiers` to `publish()`; it then adds none of its own.

The wire keeps no session past the connection, so by default an accepting 5.0 CONNACK sets the
Session Expiry Interval to 0 when the client asked for more. If you store sessions yourself, pass
`sessionExpiry: "consumer"` and return your own interval from `onConnect`. Session Present is 0 on a
Clean Start and on a refusal, whatever `onConnect` returns.

To turn identifiers off, advertise `subscriptionIdentifiersAvailable: false` in your `onConnect`
CONNACK. A SUBSCRIBE that carries one then ends the session with DISCONNECT 0xA1.

### Server capabilities

These options say what the server accepts. The wire enforces each one, and advertises it in the MQTT
5.0 CONNACK your `onConnect` accepts with, so you don't repeat it there:

| Option              | CONNACK property    | A client over it gets                                |
| ------------------- | ------------------- | ---------------------------------------------------- |
| `receiveMaximum`    | Receive Maximum     | DISCONNECT 0x93                                      |
| `maximumQoS`        | Maximum QoS         | DISCONNECT 0x9B, or a CONNACK with 0x9B for its will |
| `retainAvailable`   | Retain Available    | DISCONNECT 0x9A, or a CONNACK with 0x9A for its will |
| `topicAliasMaximum` | Topic Alias Maximum | DISCONNECT 0x94                                      |
| `maximumPacketSize` | Maximum Packet Size | DISCONNECT 0x95                                      |

`receiveMaximum` counts the QoS 1 and QoS 2 publishes a client may leave unacknowledged: QoS 1
messages awaiting PUBACK plus QoS 2 identifiers awaiting PUBREL.

Your `onConnect` can advertise less for one client, and the wire then holds that session to it. It
can't advertise more: a higher value is lowered to the option. Two cases differ. A
`topicAliasMaximum` you leave unset takes whatever `onConnect` advertises, and aliases are off when
that is nothing. A smaller Maximum Packet Size is advertised but not enforced, so
`maximumPacketSize` stays the limit that closes the connection.

An MQTT 3.1.1 CONNACK can't carry any of this, so a 3.1.1 session is held to the options alone, and
closes with no reason given when a client goes over one.

Aliases the other way, on the PUBLISHes the server sends, are capped by `outboundTopicAliasMaximum`
as well as by the client's own Topic Alias Maximum. It defaults to 16, and 0 turns them off. Once
every alias is in use, the least recently used one is reassigned and sent with its new topic, so a
server publishing on many topics keeps a bounded table.

```ts
const wire = new MqttWire(hooks, {
  receiveMaximum: 32,
  maximumQoS: 1,
  retainAvailable: false,
  topicAliasMaximum: 10
})
```

### Bound decode memory

`maximumPacketSize` caps a packet's bytes, but inside one packet a decoded element can cost far more
memory than its wire bytes. Three options bound what the wire decodes from a single packet:

- `maximumUserProperties`: user properties in one property block (a packet's own, and separately a
  CONNECT's will properties).
- `maximumPropertyBytes`: bytes in one property block, not counting its length prefix.
- `maximumSubscriptionsPerPacket`: topic filters in one SUBSCRIBE or UNSUBSCRIBE.

All three are unbounded by default. A packet over one is refused before the decoder allocates past
the limit, so it never reaches a hook. On a connected MQTT 5.0 session the wire sends DISCONNECT
0x95 (Packet too large) for `maximumPropertyBytes`, a byte limit, and 0x97 (Quota exceeded) for the
two count limits, whose packets fit the size limit but ask for more than the server allows. A 5.0
CONNECT gets a CONNACK with that code, and an MQTT 3.1.1 session is closed without one. Either way
`onError` gets a `ProtocolError` with code `PROPERTIES_TOO_LARGE` or `QUOTA_EXCEEDED`, then
`onDisconnect` runs. `decodePacket` and `decodeProperties` take the same bounds as a `DecodeLimits`
argument.

```ts
const wire = new MqttWire(hooks, {
  maximumUserProperties: 8,
  maximumPropertyBytes: 4096,
  maximumSubscriptionsPerPacket: 8
})
```

### Bound queued input

The wire handles one chunk at a time, so what arrives while a hook is running waits in memory. It
holds at most `maximumQueuedBytes` (16 MiB by default, or `maximumPacketSize` when you set that
higher). More than that ends the session with DISCONNECT 0x97 (Quota exceeded) on MQTT 5.0, and a
plain close otherwise, and drops what was waiting. `onError` gets a `ProtocolError` with code
`QUOTA_EXCEEDED`.

To slow a client down instead, stop reading from the transport while `queuedBytes` is high:

```ts
socket.on("data", (chunk: Buffer) => {
  const handled = wire.receive(chunk)
  if (wire.queuedBytes > 1024 * 1024) {
    socket.pause()
    void handled.finally(() => socket.resume())
  }
})
```

### Bound idle connections

A connection must get its CONNECT accepted within `connectTimeoutMs` (10000 ms by default). The
deadline starts when the wire is created and covers both receiving the CONNECT and `onConnect`
resolving, so a peer that sends nothing, sends part of a CONNECT, or stalls your `onConnect` ends
with a `ConnectTimeoutError` through `onError` and `onDisconnect`, and the pending `onConnect` sees
its signal abort. Its reason code is 0x8D, as for a keepalive timeout; check
`error instanceof ConnectTimeoutError` to tell them apart. A CONNACK already handed to `onSend` gets
up to `closeTimeoutMs` to go out first, and an accepting one keeps the session. `reset()` clears the
deadline; a wire reused afterwards starts a new one when it next receives bytes. 0 turns the
deadline off. The wire's timers never keep the process alive.

Any packet other than CONNECT before it ends the session as a protocol error (0x82), with nothing
sent back. A packet that arrives while `onConnect` is still running waits for it, and is handled
only if the CONNECT is accepted.

The keepalive window, 1.5 times the session's keepalive, restarts only when a whole packet arrives
from the client. What the server sends and the bytes of an unfinished packet don't restart it, so a
half-open connection times out however much you publish to it.

A client's keepAlive of 0 turns keepalive off. Set `serverKeepAlive` (in seconds, an integer from 1
to 65535) to hold every session to a keepalive: a CONNECT asking for 0 or for more gets this value
instead, sent as Server Keep Alive in the MQTT 5.0 CONNACK and enforced on every version. A Server
Keep Alive your `onConnect` sets on a 5.0 CONNACK takes precedence; one of 0 turns keepalive off.

MQTT 3.1.1 has no Server Keep Alive, so a 3.1.1 client asking for 0 or for more than the cap isn't
told it: it keeps its own interval and is disconnected after 1.5 times the cap of silence. Only
3.1.1 clients that ask for a keepAlive at or below the cap work well under it.

```ts
const wire = new MqttWire(hooks, { connectTimeoutMs: 10_000, serverKeepAlive: 60 })
```

### Bound PINGREQ replies

A PINGREQ is 2 bytes, so one read can carry thousands. The wire answers at most
`maximumPingsPerKeepAlive` PINGREQs (4 by default) per keepalive period: the session's keepalive, or
60 seconds when keepalive is off. `pingLimitAction` decides what happens past it: `"drop"` (the
default) leaves the extra PINGREQs unanswered and keeps the session, since a PINGRESP only signals
liveness; `"disconnect"` ends the session with DISCONNECT 0x97 (Quota exceeded) on a connected MQTT
5.0 session, and closes it otherwise. `Infinity` answers every PINGREQ.

Set `batchReplies` to hand everything the wire sends while handling one `receive()` chunk to
`onSend` in a single call, in order, once the chunk is handled, instead of one call per packet. A
CONNACK still goes out on its own, a DISCONNECT the server ends the session with carries the
collected replies ahead of it, and sends outside `receive()` are unchanged. A `publish()` always
goes to `onSend` on its own and resolves once that call does, or rejects if it fails, so one made
while a chunk is being handled, such as from a pending hook, goes out ahead of the replies still
being collected. It is off by default.

```ts
const wire = new MqttWire(hooks, {
  maximumPingsPerKeepAlive: 4,
  pingLimitAction: "disconnect",
  batchReplies: true
})
```

### Cancel hook work when the session ends

`onConnect`, `onPublish`, `onSubscribe` and `onUnsubscribe` receive a second argument with a
`signal`. While the wire waits on a hook to answer (a CONNECT, a SUBSCRIBE, an UNSUBSCRIBE, or a QoS
1 or QoS 2 PUBLISH under `pubackAfterDelivery`), the signal aborts when the session ends, however it
ends. Pass it to the hook's own I/O. Whatever a hook returns or throws after the signal aborts is
discarded, so no CONNACK or acknowledgement goes out for it. A delivery the wire doesn't wait on
(QoS 0, or a message already acknowledged) gets a signal that never aborts, since the client won't
resend it. The next session gets a fresh signal.

```ts
import { MqttWire, PacketType } from "@qualithm/mqtt-wire"

// lookUpDevice is your own data access; it takes the signal to cancel its request.
const wire = new MqttWire({
  onConnect: async (connect, { signal }) => {
    const device = await lookUpDevice(connect.clientId, { signal })
    return { type: PacketType.CONNACK, sessionPresent: false, reasonCode: device ? 0x00 : 0x87 }
  },
  onSend: (data) => {
    socket.write(data)
  }
})
```

### Refused CONNECTs

The wire answers a CONNECT it can't accept before your `onConnect` runs, then closes:

| CONNECT                                                | Answer                                                |
| ------------------------------------------------------ | ----------------------------------------------------- |
| A protocol level other than 4 or 5, such as MQTT 3.1's | An MQTT 3.1.1 CONNACK with return code 0x01           |
| MQTT 5.0 that is malformed or breaks the protocol      | A 5.0 CONNACK with 0x81, 0x82, 0x95 or 0x97           |
| MQTT 3.1.1 that is malformed                           | None: MQTT 3.1.1 has the server close without CONNACK |

`onError` gets the `ProtocolError` in each case, with code `UNSUPPORTED_PROTOCOL_VERSION` and reason
0x84 for a level the wire doesn't support.

MQTT 5.0 enhanced authentication (the AUTH exchange) is unsupported. An AUTH from a connected client
ends the session with DISCONNECT 0x82, or 0x87 (Not authorized) when its CONNECT named an
authentication method.

### Error Handling

MqttWire uses lifecycle hooks for error reporting. `receive()` does not reject on protocol errors or
on a hook that throws: either one goes to `onError` and ends the session, with DISCONNECT on MQTT
5.0 (0x80 for a hook error) and a plain close on 3.1.1, and then `onDisconnect` runs with the error
as its second argument. Close the transport there.

When an error ends the session, the hooks run in this order: `onSend` with the DISCONNECT (MQTT 5.0
only), then `onError`, then `onDisconnect`. The wire waits up to `closeTimeoutMs` (5000 ms by
default) for that `onSend`, so a transport that never drains can't hold the session open. A throw
from `onDisconnect` goes to `onError`, and a throw from `onError` is dropped. An error that arrives
while the session is closing doesn't start a second close.

While a session ends, `connectionState` reads `disconnecting`: the wire sends its DISCONNECT and
nothing else. `publish()` rejects with a `StateError`, and acknowledgements for hooks still running
are dropped. The state is `disconnected` by the time `onDisconnect` runs.

`onDisconnect` runs exactly once per session, on every version and however the session ends: a
client DISCONNECT (passed as the first argument), a refused CONNECT, a protocol error, a connect or
keepalive timeout, a hook that threw (the error as the second argument), or your own `disconnect()`
or `reset()`. It runs after the last bytes the wire sends.

The wire keeps to the limits an MQTT 5.0 client sets in CONNECT. `publish()` sends nothing and
throws `ReceiveMaximumExceededError` at QoS 1 or 2 while the client holds its Receive Maximum of
unacknowledged messages, or `PacketTooLargeError` when the PUBLISH is over its Maximum Packet Size.
Any other packet over that size drops its Reason String and User Properties; one that still doesn't
fit ends the session like a hook error, with `PacketTooLargeError`.

### Know when the client has a message

`publish()` resolves once the message is sent. At QoS 1 or 2, pass `onAcknowledged` to learn that
the client has it:

```ts
await wire.publish("topic", payload, {
  qos: 1,
  onAcknowledged: (ack) => {
    const refused = (ack.reasonCode ?? 0) >= 0x80
    console.log(refused ? "the client refused it" : "the client has it")
  }
})
```

It runs once, and may run before `publish()` resolves. It never runs if the session ends first, so
set a time limit on any wait for it.

Every error the wire throws or reports is an `MqttWireError`, unless your own hook threw it. Branch
on its `code`: the codes are stable, and messages may change in any release.

| Code                           | When                                                             | What to do                                        |
| ------------------------------ | ---------------------------------------------------------------- | ------------------------------------------------- |
| `NOT_CONNECTED`                | The session isn't connected (`StateError`)                       | Wait for the client to connect                    |
| `RECEIVE_MAXIMUM_EXCEEDED`     | The client holds its Receive Maximum of unacknowledged messages  | Retry once a PUBACK or PUBCOMP frees a slot       |
| `MAXIMUM_PACKET_SIZE_EXCEEDED` | A packet is over the client's Maximum Packet Size                | Send less; `size` and `limit` say how much        |
| `PACKET_ID_EXHAUSTED`          | All 65535 packet identifiers are in use                          | End the session; the client isn't answering       |
| `INVALID_TOPIC`                | A topic name or filter breaks the topic rules                    | Fix the topic; from a client, it ends the session |
| `INVALID_PACKET`               | A packet, or a hook's answer, breaks a rule for its sender       | Fix the caller                                    |
| `VALUE_OUT_OF_RANGE`           | A number its field can't carry                                   | Fix the caller                                    |
| `STRING_TOO_LONG`              | A string over 65,535 bytes                                       | Fix the caller                                    |
| `BINARY_TOO_LONG`              | Binary data over 65,535 bytes                                    | Fix the caller                                    |
| `PROTOCOL_ERROR`               | The client broke a rule of the protocol; `reasonCode` says which | None: the session has ended                       |
| `TOPIC_ALIAS_INVALID`          | The client used a topic alias that is out of range or unknown    | None: the session has ended                       |
| `CONNECTION_REFUSED`           | Your `onConnect` refused the client                              | None: the session has ended                       |
| `PUBLISH_REFUSED`              | Your `onPublish` refused an MQTT 3.1.1 publish                   | None: the client resends when it reconnects       |
| `CONNECT_TIMEOUT`              | No CONNECT was accepted in time                                  | None: the session has ended                       |
| `KEEP_ALIVE_TIMEOUT`           | The client went silent                                           | None: the session has ended                       |
| `SESSION_TAKEN_OVER`           | `takeover()` ended the session                                   | None: the new connection carries on               |

A client's bytes that don't decode end the session with a `ProtocolError` whose code is the
decoder's: `MALFORMED_PACKET`, `MALFORMED_VARINT`, `MALFORMED_UTF8`, `INVALID_PROPERTY_ID`,
`PROTOCOL_ERROR`, `UNSUPPORTED_PROTOCOL_VERSION`, `PACKET_TOO_LARGE`, `PROPERTIES_TOO_LARGE` or
`QUOTA_EXCEEDED`. `decodePacket` returns the same codes in its Result, and `INCOMPLETE` when it
needs more bytes. `encodePacket` and the codec functions throw an `EncodeError`, a `RangeError` that
carries one of the encode codes above; the wire rethrows it as an `MqttWireError` with the same
code.

```ts
import {
  decodeVariableByteInteger,
  MqttWire,
  MqttWireError,
  PacketType,
  ProtocolError,
  type DecodeResult,
  type VarintDecodeValue
} from "@qualithm/mqtt-wire"

// Protocol errors from receive() are reported via the onError hook
const wire = new MqttWire({
  onSend: (data) => {
    socket.write(data)
  },
  onConnect: () => ({ type: PacketType.CONNACK, sessionPresent: false, reasonCode: 0x00 }),

  onError: (error) => {
    // A ProtocolError carries an MQTT reason code as well as its code. For
    // bytes that don't decode: an oversized frame has code
    // "PACKET_TOO_LARGE" and reason 0x95, a packet over a decode limit has
    // "PROPERTIES_TOO_LARGE" (0x95) or "QUOTA_EXCEEDED" (0x97), bytes the
    // protocol doesn't allow there have "PROTOCOL_ERROR" (0x82), and other
    // malformed input has 0x81.
    if (error instanceof ProtocolError) {
      console.error(`protocol error: ${error.message}`, {
        reasonCode: error.reasonCode,
        code: error.code
      })
    }
  },

  // Runs after the DISCONNECT is written, so ending the socket here doesn't drop it
  onDisconnect: () => {
    socket.end()
  }
})

// receive() handles protocol and hook errors itself; a rejection is a bug in the wire
socket.on("data", (chunk: Buffer) => {
  wire.receive(chunk).catch((err) => {
    console.error("unexpected receive error", err)
    socket.destroy()
  })
})

// publish() sends nothing when it throws
try {
  await wire.publish("topic", payload, { qos: 1 })
} catch (error) {
  if (!(error instanceof MqttWireError)) {
    throw error // your own onSend threw it
  }
  switch (error.code) {
    case "RECEIVE_MAXIMUM_EXCEEDED":
      // Transient: retry after a PUBACK or PUBCOMP frees a slot
      break
    case "NOT_CONNECTED":
    case "PACKET_ID_EXHAUSTED":
      // This session can't take the message
      break
    default:
      // The message itself is wrong, so a retry fails the same way
      console.error(`${error.code}: ${error.message}`)
  }
}

// Codec functions return Result types (no exceptions)
const result: DecodeResult<VarintDecodeValue> = decodeVariableByteInteger(data, 0)
if (result.ok) {
  console.log(result.value.value)
} else {
  console.error(`[${result.error.code}] ${result.error.message}`)
}
```

### Test code that uses MQTT Wire

`@qualithm/mqtt-wire/testing` has packet builders, fixtures and a `TestHarness`, and needs nothing
else installed:

```typescript
import { createTestHarness } from "@qualithm/mqtt-wire/testing"
```

The [fast-check](https://fast-check.dev/) generators have their own entry point. `fast-check` is an
optional peer dependency, so install it to use them:

```bash
npm install --save-dev fast-check
```

```typescript
import { arbMqttPacketFor } from "@qualithm/mqtt-wire/testing/generators"
```

## API Reference

The API reference for the latest release is at
[qualithm.github.io/mqtt-wire-js](https://qualithm.github.io/mqtt-wire-js/). To build it from a
checkout with [TypeDoc](https://typedoc.org/):

```bash
bun run docs
# Output in docs/
```

## Examples

See the [`examples/`](examples/README.md) directory for runnable examples:

| Example                                               | Description                         |
| ----------------------------------------------------- | ----------------------------------- |
| [`node-tcp.ts`](examples/node-tcp.ts)                 | Node.js TCP server                  |
| [`bun-tcp.ts`](examples/bun-tcp.ts)                   | Bun TCP server                      |
| [`deno-tcp.ts`](examples/deno-tcp.ts)                 | Deno TCP server                     |
| [`websocket.ts`](examples/websocket.ts)               | WebSocket server                    |
| [`basic-usage.ts`](examples/basic-usage.ts)           | Low-level codec utilities           |
| [`batch-processing.ts`](examples/batch-processing.ts) | Stream framing of chunked MQTT data |
| [`error-handling.ts`](examples/error-handling.ts)     | Result type patterns                |

Bun runs any example from the source:

```bash
bun run examples/bun-tcp.ts
```

Node.js and Deno run them against the build; the [examples README](examples/README.md) has each
command.

## Development

### Prerequisites

- [Bun](https://bun.sh/) (recommended), Node.js 22+, or [Deno](https://deno.land/)
- [mosquitto](https://mosquitto.org/) — provides `mosquitto_pub` / `mosquitto_sub` for conformance
  tests (`brew install mosquitto`)

### Setup

```bash
bun install
```

### Building

```bash
bun run build
```

### Testing

```bash
bun run test              # unit tests
bun run test:coverage     # with coverage report
```

### Linting & Formatting

```bash
bun run lint
bun run format
bun run typecheck
```

### Benchmarks

```bash
bun run bench
```

## License

Apache-2.0
