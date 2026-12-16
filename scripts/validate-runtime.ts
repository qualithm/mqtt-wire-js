#!/usr/bin/env bun
/**
 * Checks the package as its consumers get it.
 *
 * Packs the build, installs the tarball into an empty project, and imports
 * every `exports` entry by package name under Bun, Node.js and Deno, then
 * type-checks those imports. So a wrong `exports` path, a file left out of
 * `files`, an undeclared dependency or a broken declaration file fails here
 * rather than on npm.
 *
 * Run with: bun run build && bun run validate:runtime
 */

import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** Entries that need an optional peer dependency; every other one must load without any. */
const NEEDS_OPTIONAL_PEERS = new Set(["./testing/generators"])

type Manifest = {
  name: string
  exports: Record<string, unknown>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
}

// ── Test Code ─────────────────────────────────────────────────────────

function getBehaviourTest(packageName: string): string {
  return `
import {
  // Core types and utilities
  decodeError,
  err,
  ok,
  PROTOCOL_LEVEL,
  
  // Constants
  PacketType,
  PropertyId,
  PACKET_TYPE_NAME,
  MAX_PACKET_SIZE,
  
  // Codec utilities
  BinaryReader,
  BinaryWriter,
  StreamFramer,
  PacketSizeCalculator,
  encodeVariableByteInteger,
  decodeVariableByteInteger,
  
  // Packet codec
  encodePacket,
  decodePacket,
  
  // Topic utilities
  isValidTopicName,
  isValidTopicFilter,
  topicMatches,
  
  // State machine
  MqttWire,
  ProtocolError,
  ConnectTimeoutError,
  PacketTooLargeError,
  ReceiveMaximumExceededError,
  StateError,
  PacketIdAllocator,
  QoSFlowTracker,
  TopicAliasManager,
} from "${packageName}";

// Verify exports exist
const checks = [
  // Types and utilities
  ["decodeError", typeof decodeError === "function"],
  ["err", typeof err === "function"],
  ["ok", typeof ok === "function"],
  ["PROTOCOL_LEVEL", typeof PROTOCOL_LEVEL === "object"],
  
  // Constants
  ["PacketType", typeof PacketType === "object"],
  ["PropertyId", typeof PropertyId === "object"],
  ["PACKET_TYPE_NAME", typeof PACKET_TYPE_NAME === "object"],
  ["MAX_PACKET_SIZE", typeof MAX_PACKET_SIZE === "number"],
  
  // Codec utilities
  ["BinaryReader", typeof BinaryReader === "function"],
  ["BinaryWriter", typeof BinaryWriter === "function"],
  ["StreamFramer", typeof StreamFramer === "function"],
  ["PacketSizeCalculator", typeof PacketSizeCalculator === "function"],
  ["encodeVariableByteInteger", typeof encodeVariableByteInteger === "function"],
  ["decodeVariableByteInteger", typeof decodeVariableByteInteger === "function"],
  
  // Packet codec
  ["encodePacket", typeof encodePacket === "function"],
  ["decodePacket", typeof decodePacket === "function"],
  
  // Topic utilities
  ["isValidTopicName", typeof isValidTopicName === "function"],
  ["isValidTopicFilter", typeof isValidTopicFilter === "function"],
  ["topicMatches", typeof topicMatches === "function"],
  
  // State machine
  ["MqttWire", typeof MqttWire === "function"],
  ["ProtocolError", typeof ProtocolError === "function"],
  ["ConnectTimeoutError", typeof ConnectTimeoutError === "function"],
  ["PacketTooLargeError", typeof PacketTooLargeError === "function"],
  ["ReceiveMaximumExceededError", typeof ReceiveMaximumExceededError === "function"],
  ["StateError", typeof StateError === "function"],
  ["PacketIdAllocator", typeof PacketIdAllocator === "function"],
  ["QoSFlowTracker", typeof QoSFlowTracker === "function"],
  ["TopicAliasManager", typeof TopicAliasManager === "function"],
];

let passed = 0;
let failed = 0;

for (const [name, ok] of checks) {
  if (ok) {
    passed++;
  } else {
    failed++;
    console.error(\`FAIL: \${name} not exported correctly\`);
  }
}

// Test BinaryWriter/Reader round-trip
try {
  const writer = new BinaryWriter();
  writer.writeUint8(0x10);
  writer.writeVariableByteInteger(12);
  writer.writeMqttString("MQTT");
  const bytes = writer.toUint8Array();
  
  const reader = new BinaryReader(bytes);
  const byte1 = reader.readUint8();
  const varint = reader.readVariableByteInteger();
  const str = reader.readMqttString();
  
  if (byte1.ok && varint.ok && str.ok && str.value === "MQTT") {
    passed++;
  } else {
    throw new Error("BinaryWriter/Reader round-trip failed");
  }
} catch (error) {
  failed++;
  console.error("FAIL: BinaryWriter/Reader threw:", error);
}

// Test StreamFramer
try {
  const framer = new StreamFramer();
  // Build a minimal PINGREQ packet (0xC0 0x00)
  framer.push(new Uint8Array([0xC0, 0x00]));
  const result = framer.read();
  if (result.status === "complete") {
    passed++;
  } else {
    throw new Error("StreamFramer failed to frame PINGREQ");
  }
} catch (error) {
  failed++;
  console.error("FAIL: StreamFramer threw:", error);
}

// Test topic matching
try {
  if (
    topicMatches("sensors/temp", "sensors/#") &&
    topicMatches("sensors/1/data", "sensors/+/data") &&
    !topicMatches("other/topic", "sensors/temp")
  ) {
    passed++;
  } else {
    throw new Error("topicMatches returned incorrect results");
  }
} catch (error) {
  failed++;
  console.error("FAIL: topicMatches threw:", error);
}

// Test MqttWire creation
try {
  let sentData = null;
  const wire = new MqttWire({
    onSend: (data) => { sentData = data; },
    onConnect: (connect) => ({
      type: PacketType.CONNACK,
      sessionPresent: false,
      reasonCode: 0x00
    })
  });
  
  if (wire.connectionState === "awaiting-connect") {
    passed++;
  } else {
    throw new Error("MqttWire initial state incorrect");
  }
} catch (error) {
  failed++;
  console.error("FAIL: MqttWire threw:", error);
}

// Test error classes
try {
  const protoError = new ProtocolError("test error", 0x80);
  const stateError = new StateError("state error", "disconnected");
  
  if (protoError.reasonCode === 0x80 && stateError.state === "disconnected") {
    passed++;
  } else {
    throw new Error("Error classes have incorrect properties");
  }
} catch (error) {
  failed++;
  console.error("FAIL: Error classes threw:", error);
}

console.log(\`Passed: \${passed}, Failed: \${failed}\`);
process.exit(failed > 0 ? 1 : 0);
`.trim()
}

/** Imports each specifier at runtime. */
function getImportTest(specifiers: string[]): string {
  return specifiers
    .map((specifier) => JSON.stringify(specifier))
    .map((from) => `await import(${from})\nconsole.log("imported", ${from})\n`)
    .join("")
}

/** Imports each specifier's types. */
function getTypeTest(specifiers: string[]): string {
  return specifiers
    .map((specifier, i) => `import * as entry${String(i)} from ${JSON.stringify(specifier)}\n`)
    .concat(specifiers.map((_, i) => `void entry${String(i)}\n`))
    .join("")
}

// ── Commands ──────────────────────────────────────────────────────────

type CommandResult = { success: boolean; output: string }

async function run(command: string, args: string[], cwd: string): Promise<CommandResult> {
  return new Promise((resolve) => {
    const proc = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] })
    let output = ""
    const collect = (data: Buffer): void => {
      output += data.toString()
    }
    proc.stdout.on("data", collect)
    proc.stderr.on("data", collect)
    proc.on("error", (error) => {
      resolve({ success: false, output: error.message })
    })
    proc.on("close", (code) => {
      resolve({ success: code === 0, output: output.trim() })
    })
  })
}

async function mustRun(command: string, args: string[], cwd: string): Promise<string> {
  const { success, output } = await run(command, args, cwd)
  if (!success) {
    throw new Error(`${command} ${args.join(" ")} failed:\n${output}`)
  }
  return output
}

// ── Runtimes ──────────────────────────────────────────────────────────

type Runtime = { name: string; command: string; args: string[] }

const RUNTIMES: Runtime[] = [
  { name: "Bun", command: "bun", args: ["run"] },
  { name: "Node.js", command: "node", args: [] },
  {
    name: "Deno",
    command: "deno",
    args: ["run", "--allow-read", "--allow-env", "--allow-net", "--node-modules-dir=manual"]
  }
]

/** The runtimes installed here. CI must have them all. */
async function findRuntimes(cwd: string): Promise<Runtime[]> {
  const found: Runtime[] = []
  console.log("Runtimes:")
  for (const runtime of RUNTIMES) {
    const { success, output } = await run(runtime.command, ["--version"], cwd)
    console.log(`  ${runtime.name}: ${success ? output.split("\n")[0] : "not found"}`)
    if (success) {
      found.push(runtime)
    }
  }
  console.log()
  if (found.length === 0 || (process.env.CI !== undefined && found.length < RUNTIMES.length)) {
    throw new Error("a runtime to test under is missing")
  }
  return found
}

// ── Main ──────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const root = join(import.meta.dirname, "..")
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as Manifest
  const specifier = (entry: string): string => manifest.name + entry.slice(1)
  const entries = Object.keys(manifest.exports)
  const standalone = entries.filter((entry) => !NEEDS_OPTIONAL_PEERS.has(entry)).map(specifier)
  const withPeers = entries.filter((entry) => NEEDS_OPTIONAL_PEERS.has(entry)).map(specifier)
  const optionalPeers = Object.entries(manifest.peerDependencies ?? {})
    .filter(([name]) => manifest.peerDependenciesMeta?.[name]?.optional === true)
    .map(([name, range]) => `${name}@${range}`)

  let failed = 0
  const check = async (name: string, command: string, args: string[]): Promise<void> => {
    const { success, output } = await run(command, args, project)
    console.log(`${success ? "PASS" : "FAIL"} ${name}`)
    if (!success) {
      console.log(output)
      failed++
    }
  }

  const project = await mkdtemp(join(tmpdir(), "mqtt-wire-test-"))
  try {
    const runtimes = await findRuntimes(project)

    const packed = await mustRun(
      "npm",
      ["pack", "--silent", "--ignore-scripts", "--pack-destination", project],
      root
    )
    const install = ["install", "--no-audit", "--no-fund"]
    await writeFile(join(project, "package.json"), JSON.stringify({ private: true }))
    await mustRun("npm", [...install, `./${packed}`], project)

    await writeFile(join(project, "behaviour.mjs"), getBehaviourTest(manifest.name))
    await writeFile(join(project, "standalone.mjs"), getImportTest(standalone))
    await writeFile(join(project, "with-peers.mjs"), getImportTest(withPeers))
    await writeFile(join(project, "standalone.mts"), getTypeTest(standalone))
    await writeFile(join(project, "with-peers.mts"), getTypeTest(withPeers))

    const checkImports = async (file: string): Promise<void> => {
      for (const { name, command, args } of runtimes) {
        await check(`${name}: ${file}.mjs`, command, [...args, `${file}.mjs`])
      }
      const tsc = join(root, "node_modules", ".bin", "tsc")
      for (const [resolution, module] of [
        ["node16", "node16"],
        ["bundler", "esnext"]
      ]) {
        await check(`TypeScript (${resolution}): ${file}.mts`, tsc, [
          ...["--noEmit", "--strict", "--target", "es2023", "--lib", "es2023,dom"],
          ...["--module", module, "--moduleResolution", resolution, `${file}.mts`]
        ])
      }
    }

    for (const { name, command, args } of runtimes) {
      await check(`${name}: behaviour.mjs`, command, [...args, "behaviour.mjs"])
    }
    await checkImports("standalone")
    if (withPeers.length > 0) {
      await mustRun("npm", [...install, ...optionalPeers], project)
      await checkImports("with-peers")
    }
  } finally {
    await rm(project, { recursive: true, force: true })
  }

  if (failed > 0) {
    throw new Error(`${String(failed)} checks failed`)
  }
}

main().catch((error: unknown) => {
  console.error("Validation failed:", error instanceof Error ? error.message : error)
  process.exit(1)
})
