// Making sense of what a model sends when it calls a tool: repairing broken JSON, checking
// the arguments against the tool's schema, and finding the tool when the name is slightly off.

import type { Tool } from './tools'

export interface ParsedArgs {
  args?: Record<string, unknown>
  /** The JSON had to be repaired to parse. */
  repaired?: boolean
  error?: string
}

/**
 * Parses a tool call's arguments, repairing the usual mistakes small models make.
 * @param allowRepair false when the reply was cut off by the length limit: closing the brackets of
 *   a truncated call would run it with half its arguments (a file with half its content).
 */
export function parseToolArgs(raw: string, allowRepair = true): ParsedArgs {
  const text = raw.trim()
  if (!text) return { args: {} }
  const direct = tryParse(text)
  if (direct.ok) return object(direct.value, false)

  const fixed = allowRepair ? repairJson(text) : undefined
  if (fixed !== undefined) {
    const parsed = tryParse(fixed)
    if (parsed.ok) return object(parsed.value, true)
  }
  return { error: `invalid JSON (${direct.message})` }
}

function object(value: unknown, repaired: boolean): ParsedArgs {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { error: 'the arguments must be a JSON object' }
  return { args: value as Record<string, unknown>, repaired }
}

function tryParse(text: string): { ok: true; value: unknown } | { ok: false; message: string } {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch (err) {
    return { ok: false, message: (err as Error).message }
  }
}

/** Best-effort fixes: code fences, text around the object, trailing commas, raw newlines in strings, missing closers. */
export function repairJson(input: string): string | undefined {
  let s = input.trim()
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  const start = s.indexOf('{')
  if (start === -1) return undefined
  s = s.slice(start)

  // Walk the text, fixing strings and tracking open brackets.
  let out = ''
  const stack: string[] = []
  let inString = false
  let escaped = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (inString) {
      if (escaped) {
        escaped = false
        out += c
      } else if (c === '\\') {
        escaped = true
        out += c
      } else if (c === '"') {
        inString = false
        out += c
      } else if (c === '\n') out += '\\n'
      else if (c === '\r') out += '\\r'
      else if (c === '\t') out += '\\t'
      else out += c
      continue
    }
    if (c === '"') {
      inString = true
      out += c
    } else if (c === '{' || c === '[') {
      stack.push(c === '{' ? '}' : ']')
      out += c
    } else if (c === '}' || c === ']') {
      // Drop a trailing comma before the closer.
      out = out.replace(/,\s*$/, '')
      if (stack.length && stack[stack.length - 1] === c) stack.pop()
      out += c
      if (!stack.length) break // ignore anything after the object
    } else out += c
  }
  if (inString) out += escaped ? '\\"' : '"'
  out = out.replace(/,\s*$/, '')
  while (stack.length) out += stack.pop()
  return out
}

/** Checks required arguments and basic types against a JSON Schema. Returns a message for the model, or undefined if fine. */
export function validateArgs(schema: Record<string, unknown>, args: Record<string, unknown>): string | undefined {
  const props = (schema.properties ?? {}) as Record<string, { type?: string | string[]; enum?: unknown[] }>
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : []
  const problems: string[] = []

  const missing = required.filter((k) => args[k] === undefined || args[k] === null)
  if (missing.length) problems.push(`missing required argument${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`)

  for (const [key, value] of Object.entries(args)) {
    const spec = props[key]
    if (!spec || value === undefined || value === null) continue
    const types = Array.isArray(spec.type) ? spec.type : spec.type ? [spec.type] : []
    if (types.length && !types.some((t) => matchesType(t, value))) {
      problems.push(`"${key}" must be ${types.join(' or ')}, got ${Array.isArray(value) ? 'array' : typeof value}`)
    } else if (spec.enum && !spec.enum.includes(value)) {
      problems.push(`"${key}" must be one of: ${spec.enum.map((v) => JSON.stringify(v)).join(', ')}`)
    }
  }
  if (!problems.length) return undefined

  const expected = Object.entries(props)
    .map(([k, v]) => `${k}${required.includes(k) ? '' : '?'}: ${Array.isArray(v.type) ? v.type.join('|') : (v.type ?? 'any')}`)
    .join(', ')
  return `${problems.join('; ')}. Expected arguments: { ${expected} }`
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string'
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'number':
      return typeof value === 'number'
    case 'boolean':
      return typeof value === 'boolean'
    case 'array':
      return Array.isArray(value)
    case 'object':
      return typeof value === 'object' && !Array.isArray(value)
    default:
      return true
  }
}

const normalize = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '')

/** Finds the tool a model meant: exact name, then ignoring case/punctuation and namespace prefixes like "functions.". */
export function resolveTool(name: string, tools: Tool[]): Tool | undefined {
  const exact = tools.find((t) => t.name === name)
  if (exact) return exact
  const bare = name.replace(/^(functions|default_api|tools|tool)[.:/]/i, '')
  const target = normalize(bare)
  if (!target) return undefined
  const matches = tools.filter((t) => normalize(t.name) === target)
  return matches.length === 1 ? matches[0] : undefined
}
