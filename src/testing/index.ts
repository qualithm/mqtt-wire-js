/**
 * Test helpers for code that uses MQTT Wire, exported at
 * `@qualithm/mqtt-wire/testing`.
 *
 * The fast-check generators are at `@qualithm/mqtt-wire/testing/generators`,
 * so that nothing here needs fast-check installed.
 *
 * @packageDocumentation
 */

// Packet builders
export {
  // Factory functions
  auth,
  // Builder classes
  AuthBuilder,
  connack,
  ConnackBuilder,
  connect,
  ConnectBuilder,
  disconnect,
  DisconnectBuilder,
  pingreq,
  pingresp,
  puback,
  PubackBuilder,
  pubcomp,
  PubcompBuilder,
  publish,
  PublishBuilder,
  pubrec,
  PubrecBuilder,
  pubrel,
  PubrelBuilder,
  suback,
  SubackBuilder,
  subscribe,
  SubscribeBuilder,
  unsuback,
  UnsubackBuilder,
  unsubscribe,
  UnsubscribeBuilder,
  WillBuilder
} from "./builders.js"

// Test harness
export type {
  DisconnectRecord,
  HookCallRecords,
  ReceivedPacketRecord,
  SentPacketRecord,
  TestHarnessOptions
} from "./harness.js"
export { createTestHarness, TestHarness } from "./harness.js"

// Fixtures
export type {
  EdgeCaseFixture,
  FixturesCollection,
  MalformedFixture,
  PacketFixture
} from "./fixtures.js"
export {
  allValidFixtures,
  connackFixtures,
  connectFixtures,
  decodeOnlyFixtures,
  disconnectFixtures,
  edgeCaseFixtures,
  fixtures,
  fromAscii,
  fromHex,
  malformedFixtures,
  pingreqFixtures,
  pingrespFixtures,
  pubackFixtures,
  pubcompFixtures,
  publishFixtures,
  pubrecFixtures,
  pubrelFixtures,
  subackFixtures,
  subscribeFixtures,
  unsubackFixtures,
  unsubscribeFixtures
} from "./fixtures.js"
