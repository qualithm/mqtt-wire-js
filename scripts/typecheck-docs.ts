#!/usr/bin/env bun
/**
 * Type-checks the documentation's code examples.
 *
 * Extracts every ```ts or ```typescript block from the TSDoc comments under `src/` and from
 * `README.md`, writes each to its own module, and runs `tsc` over them against
 * the package's own entry points. A block with no imports of its own, such as
 * one continuing an earlier example, gets an import for each name an entry
 * point exports and the block doesn't declare. Errors are reported at the
 * line in the original file.
 *
 * The examples are type-checked, not run.
 *
 * Run with: bun run typecheck:docs
 */

import { spawnSync } from "node:child_process"
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join, relative } from "node:path"

import ts from "typescript"

const ROOT = join(import.meta.dir, "..")
/** A folder per run, so two runs at once don't overwrite each other. */
const OUT = join(ROOT, "node_modules", ".tmp", `doc-examples-${String(process.pid)}`)

/** The package's entry points, by import specifier. */
const ENTRIES: Record<string, string> = {
  "@qualithm/mqtt-wire": "src/index.ts",
  "@qualithm/mqtt-wire/testing": "src/testing/index.ts",
  "@qualithm/mqtt-wire/testing/generators": "src/testing/generators.ts"
}

/**
 * Names the examples use without declaring: the caller's own socket, data and
 * helpers, and the test globals.
 */
const CONTEXT = `import type { Socket } from "node:net"

import type * as fastCheck from "fast-check"
import type { expect as vitestExpect } from "vitest"

import type { LifecycleHooks, MqttWire, PubackPacket, PublishPacket } from "@qualithm/mqtt-wire"
import type { TestHarness } from "@qualithm/mqtt-wire/testing"

declare global {
  const socket: Socket
  const wire: MqttWire
  const hooks: LifecycleHooks
  const harness: TestHarness
  const buffer: Uint8Array
  const bytes: Uint8Array
  const data: Uint8Array
  const payload: Uint8Array
  const chunks: Uint8Array[]
  const publishPacket: PublishPacket
  const pubackPacket: PubackPacket
  function handlePacket(packetData: Uint8Array): void
  function isAllowed(topic: string): boolean
  function store(packet: PublishPacket): void
  function lookUpDevice(clientId: string, options: { signal: AbortSignal }): Promise<unknown>
  const expect: typeof vitestExpect
  const fc: typeof fastCheck
}
`

/** One extracted example. */
type Block = {
  /** File the block came from, relative to the repo root. */
  file: string
  /** 1-based line in `file` of the block's first code line. */
  line: number
  code: string
}

/** A name an entry point exports. */
type Export = { specifier: string; typeOnly: boolean }

/** Every ```ts or ```typescript block in a file; TSDoc blocks lose their leading ` * `. */
function extractBlocks(file: string, text: string): Block[] {
  const lines = text.split("\n")
  const inComment = file.endsWith(".ts")
  const blocks: Block[] = []
  let start = -1
  let body: string[] = []
  for (const [index, raw] of lines.entries()) {
    const line = inComment ? raw.replace(/^\s*\*( |$)/, "") : raw
    if (start < 0) {
      if (/^\s*```(?:ts|typescript)\s*$/.test(line)) {
        start = index + 2
        body = []
      }
    } else if (/^\s*```\s*$/.test(line)) {
      blocks.push({ file, line: start, code: body.join("\n") })
      start = -1
    } else {
      body.push(line)
    }
  }
  return blocks
}

/** The names each entry point exports, first entry winning a name two export. */
function readExports(): Map<string, Export> {
  const files = Object.values(ENTRIES).map((file) => join(ROOT, file))
  const program = ts.createProgram(files, {
    allowImportingTsExtensions: true,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true,
    target: ts.ScriptTarget.ES2023
  })
  const checker = program.getTypeChecker()
  const exports = new Map<string, Export>()
  for (const [specifier, file] of Object.entries(ENTRIES)) {
    const source = program.getSourceFile(join(ROOT, file))
    const module = source && checker.getSymbolAtLocation(source)
    if (!module) {
      throw new Error(`cannot read the exports of ${file}`)
    }
    for (const symbol of checker.getExportsOfModule(module)) {
      const name = symbol.getName()
      if (exports.has(name)) {
        continue
      }
      const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
      exports.set(name, { specifier, typeOnly: (target.flags & ts.SymbolFlags.Value) === 0 })
    }
  }
  return exports
}

/** Whether the identifier is the name an import or declaration introduces. */
function declaresName(node: ts.Identifier): boolean {
  const parent = node.parent as ts.Node | undefined
  if (parent === undefined) {
    return false
  }
  if (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) {
    return true
  }
  return (
    (ts.isVariableDeclaration(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isTypeAliasDeclaration(parent) ||
      ts.isInterfaceDeclaration(parent) ||
      ts.isBindingElement(parent)) &&
    parent.name === node
  )
}

/** Whether the identifier names a property or member rather than a binding. */
function namesMember(node: ts.Identifier): boolean {
  const parent = node.parent as ts.Node | undefined
  if (parent === undefined) {
    return false
  }
  if (ts.isQualifiedName(parent)) {
    return parent.right === node
  }
  return (
    (ts.isPropertyAccessExpression(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodDeclaration(parent)) &&
    parent.name === node
  )
}

/** Import lines for the package names a block uses but neither imports nor declares. */
function missingImports(code: string, exports: Map<string, Export>): string[] {
  const source = ts.createSourceFile("block.ts", code, ts.ScriptTarget.ES2023, true)
  const declared = new Set<string>()
  const used = new Set<string>()
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      if (declaresName(node)) {
        declared.add(node.text)
      } else if (!namesMember(node)) {
        used.add(node.text)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)

  // A block with imports of its own must list everything it uses, as a reader would copy it.
  if (source.statements.some((statement) => ts.isImportDeclaration(statement))) {
    return []
  }

  const bySpecifier = new Map<string, string[]>()
  for (const name of [...used].sort()) {
    const found = exports.get(name)
    if (!found || declared.has(name)) {
      continue
    }
    const names = bySpecifier.get(found.specifier) ?? []
    names.push(found.typeOnly ? `type ${name}` : name)
    bySpecifier.set(found.specifier, names)
  }
  return [...bySpecifier].map(
    ([specifier, names]) => `import { ${names.join(", ")} } from "${specifier}"`
  )
}

/** The TypeScript files under `dir`, tests left out. */
async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true })
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => !path.includes("__tests__"))
    .sort()
}

async function main(): Promise<number> {
  const files = [join(ROOT, "README.md"), ...(await sourceFiles(join(ROOT, "src")))]
  const blocks: Block[] = []
  for (const path of files) {
    blocks.push(...extractBlocks(relative(ROOT, path), await readFile(path, "utf8")))
  }

  const exports = readExports()
  await rm(OUT, { recursive: true, force: true })
  await mkdir(OUT, { recursive: true })

  /** Generated file name -> where its code starts in the original. */
  const origins = new Map<string, { block: Block; offset: number }>()
  for (const [index, block] of blocks.entries()) {
    const imports = missingImports(block.code, exports)
    const name = `example-${String(index).padStart(3, "0")}.ts`
    origins.set(name, { block, offset: imports.length })
    await writeFile(join(OUT, name), [...imports, block.code, "export {}", ""].join("\n"))
  }

  const toSrc = (file: string): string[] => [relative(OUT, join(ROOT, file))]
  const config = {
    extends: relative(OUT, join(ROOT, "tsconfig.node.json")),
    compilerOptions: {
      noUnusedLocals: false,
      noUnusedParameters: false,
      paths: Object.fromEntries(
        Object.entries(ENTRIES).map(([specifier, file]) => [specifier, toSrc(file)])
      ),
      tsBuildInfoFile: null
    },
    include: ["*.ts"],
    exclude: []
  }
  await writeFile(join(OUT, "context.d.ts"), CONTEXT)
  await writeFile(join(OUT, "tsconfig.json"), JSON.stringify(config, null, 2))

  const tsc = spawnSync(
    join(ROOT, "node_modules", ".bin", "tsc"),
    ["-p", OUT, "--pretty", "false"],
    {
      encoding: "utf8"
    }
  )
  const output = `${tsc.stdout}${tsc.stderr}`.trim()
  const located = output.replace(
    /^(?:\S*\/)?(example-\d{3}\.ts)\((\d+),(\d+)\)/gm,
    (match, name: string, line: string, column: string) => {
      const origin = origins.get(name)
      if (!origin) {
        return match
      }
      const at = origin.block.line + Number(line) - 1 - origin.offset
      return `${origin.block.file}(${String(at)},${column})`
    }
  )
  if (located) {
    console.error(located)
  }
  const status = tsc.status ?? 1
  console.log(
    status === 0
      ? `doc examples: ${String(blocks.length)} blocks type-check`
      : `doc examples: type errors in ${String(blocks.length)} blocks`
  )
  return status
}

if (import.meta.main) {
  const status = await main().finally(async () => {
    await rm(OUT, { recursive: true, force: true })
  })
  process.exit(status)
}
