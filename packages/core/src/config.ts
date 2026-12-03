import { existsSync, readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { z } from 'zod'

type Tree = Record<string, unknown>

const isTree = (value: unknown): value is Tree =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** `conductor.publicUrl` with prefix `FLEETMIND` becomes `FLEETMIND_CONDUCTOR_PUBLIC_URL`. */
export function envName(prefix: string, path: string[]): string {
  const words = path.map((segment) =>
    segment
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/[^A-Za-z0-9]+/g, '_')
      .toUpperCase(),
  )
  return [prefix, ...words].join('_')
}

type Kind = 'array' | 'boolean' | 'number' | 'other'
type Leaf = { path: string[]; kind: Kind }

/** Wrappers whose inner schema decides the shape: optional, default, prefault and the like. */
const WRAPPERS = new Set([
  'optional',
  'nullable',
  'default',
  'prefault',
  'readonly',
  'nonoptional',
  'catch',
])

/**
 * Every key the schema knows, with what its value is, read from the schema itself so that an
 * optional key with no default can be set from the environment too. A union (such as a backup
 * target by kind) offers the keys of every option.
 */
function schemaLeaves(schema: z.ZodType, path: string[] = []): Leaf[] {
  const def = (
    schema as unknown as {
      _zod: { def: Record<string, unknown> & { type: string } }
    }
  )._zod.def
  if (WRAPPERS.has(def.type)) return schemaLeaves(def.innerType as z.ZodType, path)
  if (def.type === 'pipe') return schemaLeaves(def.in as z.ZodType, path)
  if (def.type === 'object') {
    return Object.entries(def.shape as Record<string, z.ZodType>).flatMap(([key, child]) =>
      schemaLeaves(child, [...path, key]),
    )
  }
  if (def.type === 'union') {
    const seen = new Map<string, Leaf>()
    for (const option of def.options as z.ZodType[]) {
      for (const leaf of schemaLeaves(option, path))
        seen.set(leaf.path.join('.'), seen.get(leaf.path.join('.')) ?? leaf)
    }
    return [...seen.values()]
  }
  const kind =
    def.type === 'array' || def.type === 'boolean' || def.type === 'number' ? def.type : 'other'
  return [{ path, kind }]
}

function setPath(tree: Tree, path: string[], value: unknown): void {
  let node = tree
  for (const key of path.slice(0, -1)) {
    if (!isTree(node[key])) node[key] = {}
    node = node[key] as Tree
  }
  node[path.at(-1) as string] = value
}

function coerce(text: string, kind: Kind): unknown {
  if (kind === 'array') {
    return text
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
  }
  if (kind === 'boolean') {
    if (/^(true|1|yes|on)$/i.test(text)) return true
    if (/^(false|0|no|off)$/i.test(text)) return false
    return text
  }
  if (kind === 'number') return text.trim() === '' ? text : Number(text)
  return text
}

export interface LoadConfigOptions {
  /** YAML file. A missing file means "defaults and environment only". */
  file?: string
  env?: Record<string, string | undefined>
  /** Environment variables are `<prefix>_<SECTION>_<KEY>`. */
  prefix?: string
}

/**
 * Loads a YAML file, applies environment overrides and validates the result.
 * Every key the schema gives a default can be overridden from the environment.
 */
export function loadConfig<S extends z.ZodType>(
  schema: S,
  options: LoadConfigOptions = {},
): z.output<S> {
  const { file, env = process.env, prefix = 'FLEETMIND' } = options
  let raw: Tree = {}
  if (file && existsSync(file)) {
    const parsed = parse(readFileSync(file, 'utf8')) ?? {}
    if (!isTree(parsed)) throw new Error(`${file}: the top level must be a mapping`)
    raw = parsed
  }
  const fromEnv: string[] = []
  for (const { path, kind } of schemaLeaves(schema)) {
    const name = envName(prefix, path)
    const value = env[name]
    if (value === undefined) continue
    setPath(raw, path, coerce(value, kind))
    fromEnv.push(name)
  }
  const result = schema.safeParse(raw)
  if (result.success) return result.data
  // Say which file and which variables were read: a zod issue alone names neither.
  const sources = [file && existsSync(file) ? file : '', ...fromEnv].filter(Boolean)
  throw new Error(
    `invalid configuration${sources.length ? ` (from ${sources.join(', ')})` : ''}:\n${z.prettifyError(result.error)}`,
  )
}
