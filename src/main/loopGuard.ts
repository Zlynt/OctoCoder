// Limits and runaway detection for one reply's tool loop.
//
//  - Budget: steps, tool calls, generated tokens and minutes. When one runs out the engine
//    asks the model to wrap up instead of cutting it off.
//  - Loops: the same call returning the same result again and again.
//  - Stalls: several steps in a row where every tool call failed.

import type { Budget } from '@shared/types'

export const DEFAULT_BUDGET: Budget = { steps: 50, toolCalls: 150, outputTokens: 0, minutes: 30 }

/** Settings' budget with an agent's overrides on top. Unusable values fall back to the defaults. */
export function resolveBudget(base: Partial<Budget> | undefined, override: Partial<Budget> | undefined): Budget {
  const out = { ...DEFAULT_BUDGET }
  for (const layer of [base, override]) {
    if (!layer) continue
    for (const key of Object.keys(out) as (keyof Budget)[]) {
      const v = layer[key]
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[key] = Math.floor(v)
    }
  }
  return out
}

/** Identical call + identical result this many times in a row: warn, then stop. */
const LOOP_WARN = 3
const LOOP_STOP = 5
/** Steps in a row in which every tool call failed. */
const STALL_STEPS = 4

export type LoopVerdict = 'ok' | 'warn' | 'stop'

export class RunGuard {
  steps = 0
  toolCalls = 0
  outputTokens = 0
  private startedAt: number
  private pausedMs = 0
  private repeats = new Map<string, { result: string; count: number }>()
  private failedSteps = 0

  constructor(
    public readonly budget: Budget,
    private now: () => number = Date.now
  ) {
    this.startedAt = now()
  }

  /** Time spent waiting for the user does not count against the time budget. */
  pause(ms: number): void {
    this.pausedMs += Math.max(0, ms)
  }

  elapsedMinutes(): number {
    return (this.now() - this.startedAt - this.pausedMs) / 60000
  }

  /** Why the run may not continue, if a limit has been reached. */
  exceeded(): string | undefined {
    const b = this.budget
    if (b.steps && this.steps >= b.steps) return `the step limit (${b.steps} model requests) was reached`
    if (b.toolCalls && this.toolCalls >= b.toolCalls) return `the tool call limit (${b.toolCalls}) was reached`
    if (b.outputTokens && this.outputTokens >= b.outputTokens)
      return `the output token limit (${b.outputTokens}) was reached`
    if (b.minutes && this.elapsedMinutes() >= b.minutes) return `the time limit (${b.minutes} min) was reached`
    return undefined
  }

  /**
   * Records a finished tool call. The same call returning the same result is a loop; any call
   * that changes things (an edit, a command) resets the history, since results may legitimately differ.
   */
  recordCall(signature: string, result: string, mutates: boolean): LoopVerdict {
    if (mutates) this.repeats.clear()
    const prev = this.repeats.get(signature)
    const count = prev && prev.result === result ? prev.count + 1 : 1
    this.repeats.set(signature, { result, count })
    if (count >= LOOP_STOP) return 'stop'
    if (count >= LOOP_WARN) return 'warn'
    return 'ok'
  }

  /** Records a step's outcome. True once several steps in a row have had nothing but failures. */
  recordStep(allFailed: boolean): boolean {
    this.failedSteps = allFailed ? this.failedSteps + 1 : 0
    return this.failedSteps >= STALL_STEPS
  }
}

/** Stable text for a call's name and arguments (key order does not matter). */
export function callSignature(name: string, args: unknown): string {
  return `${name}:${stableStringify(args)}`
}

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(v) ?? 'null'
}

/** A model reply that stops before the work is done: empty, cut off, or announcing a next step it never takes. */
export function looksUnfinished(content: string, finishReason: string | null | undefined, afterTools: boolean): string | undefined {
  if (finishReason === 'length')
    return 'Your last reply was cut off by the output length limit. Continue from where you stopped, in smaller pieces.'
  const text = content.trim()
  if (!text) return 'You stopped without saying anything. If the task is not finished, continue by calling the next tool. If it is finished, reply with a short summary.'
  if (!afterTools) return undefined
  const lastLine = text.split('\n').filter((l) => l.trim()).at(-1) ?? ''
  const announces = /\b(let me|i'?ll|i will|i'm going to|i am going to|now i'?ll|next,? i'?ll|going to)\b/i.test(lastLine)
  const open = /[:,…]$|\.\.\.$/.test(lastLine.trim())
  if (open || (announces && !/[.!?)`"']$/.test(lastLine.trim()))) {
    return 'You said what you would do next but did not do it. Do it now by calling the tool, or give your final answer if the task is complete.'
  }
  return undefined
}
