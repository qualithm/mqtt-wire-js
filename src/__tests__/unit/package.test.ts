/**
 * Package manifest tests.
 */

import { readdirSync, readFileSync } from "node:fs"
import { builtinModules } from "node:module"
import { dirname, join, relative } from "node:path"

import { describe, expect, it } from "vitest"

const root = join(import.meta.dirname, "..", "..", "..")
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  exports: Record<string, { import: string }>
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
}

const packageName = (specifier: string): string => {
  const parts = specifier.split("/")
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]
}

const publishedSources = (): string[] => {
  const src = join(root, "src")
  return readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && !file.split(/[\\/]/).includes("__tests__"))
    .map((file) => join(src, file))
}

/** The modules `file` loads at runtime. */
const runtimeImports = (file: string): string[] => {
  const text = readFileSync(file, "utf8")
  return [...text.matchAll(/^\s*(?:import|export)\b[^"']*?from\s+["']([^"']+)["']/gm)]
    .filter((match) => !match[0].trimStart().startsWith("import type"))
    .filter((match) => !match[0].trimStart().startsWith("export type"))
    .map((match) => match[1])
}

const bareImports = (file: string): string[] =>
  runtimeImports(file).filter((specifier) => !specifier.startsWith("."))

/** `entry` and every source file it loads, directly or not. */
const reachableSources = (entry: string): string[] => {
  const reached = new Set([entry])
  for (const file of reached) {
    for (const specifier of runtimeImports(file)) {
      if (specifier.startsWith(".")) {
        reached.add(join(dirname(file), specifier.replace(/\.js$/, ".ts")))
      }
    }
  }
  return [...reached]
}

describe("package manifest", () => {
  it("declares every package the published sources import at runtime", () => {
    const declared = new Set([
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {})
    ])
    const builtins = new Set(builtinModules)
    const undeclared = publishedSources().flatMap((file) =>
      bareImports(file)
        .filter((specifier) => !specifier.startsWith("node:"))
        .map(packageName)
        .filter((name) => !builtins.has(name) && !declared.has(name))
        .map((name) => `${relative(root, file)} imports ${name}`)
    )
    expect(undeclared).toEqual([])
  })

  it("needs fast-check only for the generators, so it is an optional peer", () => {
    expect(manifest.peerDependencies?.["fast-check"]).toBeDefined()
    expect(manifest.peerDependenciesMeta?.["fast-check"]?.optional).toBe(true)

    const needing = Object.keys(manifest.exports).filter((entry) => {
      const source = manifest.exports[entry].import.replace(/^\.\/dist\/(.*)\.js$/, "src/$1.ts")
      return reachableSources(join(root, source))
        .flatMap(bareImports)
        .map(packageName)
        .includes("fast-check")
    })
    expect(needing).toEqual(["./testing/generators"])
  })
})
