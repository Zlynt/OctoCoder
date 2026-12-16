// Rough token counting. Servers that report usage give exact numbers; this fills the gaps
// (a model without usage reporting, and text added since the last response).

import type { Message } from './types'

const CHARS_PER_TOKEN = 3.5
/** What one image costs a vision model, in characters of text (about 1,500 tokens). */
export const IMAGE_CHARS = 5000

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN)
}

function messageChars(m: Message): number {
  switch (m.role) {
    case 'user':
      return m.content.length + (m.images?.length ?? 0) * IMAGE_CHARS
    case 'notice':
      return m.content.length
    case 'assistant':
      return m.content.length + (m.tool_calls?.reduce((n, c) => n + c.function.name.length + c.function.arguments.length, 0) ?? 0)
    case 'tool':
      return m.content.length + (m.images?.length ?? 0) * IMAGE_CHARS
    case 'compaction':
      return m.status === 'done' ? m.content.length : 0
  }
}

/** Index of the last finished compaction, or -1. The model sees its summary instead of anything before it. */
export function lastCompaction(messages: Message[]): number {
  return messages.findLastIndex((m) => m.role === 'compaction' && m.status === 'done')
}

/** The part of the history the next request sends: from the last finished compaction on. */
export function activeHistory(messages: Message[]): Message[] {
  const i = lastCompaction(messages)
  return i === -1 ? messages : messages.slice(i)
}

/**
 * Tokens the next request will need for this chat's history: the last response's real count
 * (its prompt plus what it generated) plus an estimate for anything added after it.
 */
export function contextTokens(all: Message[], systemChars = 0): { tokens: number; estimated: boolean } {
  const messages = activeHistory(all)
  const last = messages.findLastIndex((m) => m.role === 'assistant' && !!m.usage)
  if (last !== -1) {
    const usage = (messages[last] as Extract<Message, { role: 'assistant' }>).usage!
    const rest = messages.slice(last + 1).reduce((n, m) => n + messageChars(m), 0)
    return { tokens: usage.prompt + usage.completion + Math.ceil(rest / CHARS_PER_TOKEN), estimated: !!usage.estimated || rest > 0 }
  }
  const chars = messages.reduce((n, m) => n + messageChars(m), systemChars)
  return { tokens: Math.ceil(chars / CHARS_PER_TOKEN), estimated: true }
}

export function formatTokens(n: number): string {
  if (n < 1000) return String(n)
  return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k`
}

export type SliceKey = 'system' | 'user' | 'assistant' | 'tools' | 'free'

export interface ContextSlice {
  key: SliceKey
  tokens: number
}

function charsOf(m: Message): number {
  return messageChars(m)
}

/**
 * Where the context goes: the system prompt and tool definitions, your messages, the assistant's
 * replies, tool results, and (when the window is known) what is still free. The total is the real
 * context size; how it divides is estimated from text length, except the system part, which is
 * what the server counted for the first request minus the messages that were in it.
 */
export function contextBreakdown(all: Message[], window: number): ContextSlice[] {
  const messages = activeHistory(all)
  const { tokens: context } = contextTokens(messages)
  let user = 0
  let assistant = 0
  let tools = 0
  for (const m of messages) {
    const c = charsOf(m)
    if (m.role === 'tool') tools += c
    else if (m.role === 'assistant') assistant += c
    else user += c
  }

  let system = 0
  const first = messages.findIndex((m) => m.role === 'assistant' && !!m.usage)
  if (first !== -1) {
    const before = messages.slice(0, first).reduce((n, m) => n + charsOf(m), 0)
    system = Math.max(0, (messages[first] as Extract<Message, { role: 'assistant' }>).usage!.prompt - Math.ceil(before / CHARS_PER_TOKEN))
  }
  system = Math.min(system, context)

  // Share the rest of the context between the message kinds in proportion to their text. Largest
  // remainder rounding, so the parts add up to the context exactly.
  const rest = context - system
  const chars = user + assistant + tools
  const raw = [user, assistant, tools].map((c) => (chars > 0 ? (c / chars) * rest : 0))
  const shares = raw.map(Math.floor)
  let left = chars > 0 ? rest - shares.reduce((n, v) => n + v, 0) : 0
  raw
    .map((v, i) => ({ i, frac: v - Math.floor(v) }))
    .sort((a, b) => b.frac - a.frac)
    .forEach(({ i }) => {
      if (left-- > 0) shares[i]++
    })
  const slices: ContextSlice[] = [
    { key: 'system', tokens: chars > 0 ? system : context },
    { key: 'user', tokens: shares[0] },
    { key: 'assistant', tokens: shares[1] },
    { key: 'tools', tokens: shares[2] }
  ]
  if (window > 0) slices.push({ key: 'free', tokens: Math.max(0, window - context) })
  return slices.filter((s) => s.tokens > 0)
}

export interface TokenStats {
  /** Tokens the next request will send: the whole conversation so far. */
  context: number
  /** The context is partly or wholly estimated (the server reported no usage, or text was added since). */
  estimated: boolean
  /** The last request's prompt and generated tokens, as reported by the server (null before the first reply). */
  lastInput: number | null
  lastOutput: number | null
  /** Sums over every request made in this chat (each request re-sends the history, so input adds up fast). */
  totalInput: number
  totalOutput: number
  requests: number
  /** Context window size (0 = unknown) and how much of it the context fills, 0 to 1+. */
  window: number
  share: number
  remaining: number | null
  /** Some requests had no server-reported usage, so the totals include estimates. */
  totalsEstimated: boolean
  /** Where the context goes (and what is free), for the pie chart. */
  slices: ContextSlice[]
}

export function tokenStats(messages: Message[], window: number): TokenStats {
  const { tokens, estimated } = contextTokens(messages)
  let totalInput = 0
  let totalOutput = 0
  let requests = 0
  let totalsEstimated = false
  let last: { prompt: number; completion: number } | null = null
  for (const m of messages) {
    if (m.role === 'compaction' && m.usage) {
      // The summarizing request counts toward the chat's totals, not as the "last request".
      requests++
      totalInput += m.usage.prompt
      totalOutput += m.usage.completion
      if (m.usage.estimated) totalsEstimated = true
      continue
    }
    if (m.role !== 'assistant' || !m.usage) continue
    requests++
    totalInput += m.usage.prompt
    totalOutput += m.usage.completion
    if (m.usage.estimated) totalsEstimated = true
    last = m.usage
  }
  return {
    context: tokens,
    estimated,
    lastInput: last?.prompt ?? null,
    lastOutput: last?.completion ?? null,
    totalInput,
    totalOutput,
    requests,
    window,
    share: window > 0 ? tokens / window : 0,
    remaining: window > 0 ? Math.max(0, window - tokens) : null,
    totalsEstimated,
    slices: contextBreakdown(messages, window)
  }
}

/** "38%", or "0.4%" for small shares. */
export function formatPercent(share: number): string {
  const pct = share * 100
  return `${pct < 10 && pct > 0 ? pct.toFixed(1) : Math.round(pct)}%`
}
