// Codex harness: runs a turn through `codex app-server`, the JSON-RPC protocol (one JSON object per line on
// stdio) that Codex's IDE extensions use. Unlike `codex exec`, it can ask for approval before a command or an
// edit. Codex runs its own agent loop and built-in tools in the agent's workspace; we mirror its events (see
// ChatEngine.loopCodex) and resume its thread on the next message.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import os from 'node:os'
import { createInterface } from 'node:readline'
import type { ClaudePermissionMode, CliModel, PlanUsage, PlanUsageWindow } from '@shared/types'

/** An item of a turn (a message, a command, a file change, a tool call). Only the fields we use are typed. */
export interface CodexItem {
  type: string
  id: string
  text?: string
  summary?: string[]
  command?: string
  cwd?: string
  aggregatedOutput?: string | null
  exitCode?: number | null
  status?: string
  changes?: CodexFileChange[]
  server?: string
  tool?: string
  arguments?: unknown
  result?: { content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string }> } | null
  error?: { message?: string } | null
  query?: string
  path?: string
}

export interface CodexFileChange {
  path: string
  kind: { type: 'add' | 'delete' | 'update'; move_path?: string | null }
  diff: string
}

export interface CodexRateLimits {
  primary?: CodexLimitWindow | null
  secondary?: CodexLimitWindow | null
}

interface CodexLimitWindow {
  usedPercent: number
  windowDurationMins?: number | null
  /** Seconds since the epoch. */
  resetsAt?: number | null
}

/** How a permission mode (shared with Claude Code) maps to Codex's sandbox and approval policy. */
export function codexPolicy(mode: ClaudePermissionMode | undefined): { sandbox: string; approvalPolicy: string } {
  switch (mode) {
    case 'plan':
      return { sandbox: 'read-only', approvalPolicy: 'never' }
    case 'acceptEdits':
      return { sandbox: 'workspace-write', approvalPolicy: 'on-request' }
    case 'bypassPermissions':
      return { sandbox: 'danger-full-access', approvalPolicy: 'never' }
    default:
      // Reading is free; edits and anything that needs more than the sandbox gives ask first.
      return { sandbox: 'read-only', approvalPolicy: 'on-request' }
  }
}

export interface CodexHandlers {
  onNotification?(method: string, params: any): void
  /** A request from Codex (an approval, a question). Return the result to send back; throw to refuse. */
  onRequest?(method: string, params: any): Promise<unknown>
}

/** One `codex app-server` process. */
export class CodexClient {
  private child: ChildProcessWithoutNullStreams
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  private nextId = 0
  private stderr = ''
  private failed?: Error
  /** Rejects when the process ends; never resolves. */
  readonly closed: Promise<never>

  private constructor(command: string, cwd: string, handlers: CodexHandlers) {
    this.child = spawn(command, ['app-server'], { cwd, stdio: 'pipe', env: process.env })
    this.child.stderr.on('data', (d) => {
      this.stderr = (this.stderr + d).slice(-4000)
    })
    this.child.stdin.on('error', () => {}) // the process may exit while we write
    this.closed = new Promise<never>((_, reject) => {
      const fail = (err: Error) => {
        this.failed ??= err
        for (const p of this.pending.values()) p.reject(this.failed)
        this.pending.clear()
        reject(this.failed)
      }
      this.child.once('error', (err: NodeJS.ErrnoException) =>
        fail(
          err.code === 'ENOENT'
            ? new Error(`Could not run "${command}". Install Codex (https://developers.openai.com/codex/cli) or set its path in Settings.`)
            : err
        )
      )
      this.child.once('close', (code) => {
        // The last lines are the error; the rest is logging.
        const detail = this.stderr.replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').slice(-3).join('\n')
        fail(new Error(`Codex exited${code === null ? '' : ` with code ${code}`}${detail ? `: ${detail}` : ''}`))
      })
    })
    this.closed.catch(() => {})
    createInterface({ input: this.child.stdout }).on('line', (line) => this.receive(line, handlers))
  }

  /** Starts the process and does the handshake. */
  static async start(command: string, cwd: string, handlers: CodexHandlers = {}): Promise<CodexClient> {
    const client = new CodexClient(command.trim() || 'codex', cwd, handlers)
    try {
      await client.request('initialize', {
        clientInfo: { name: 'octocoder', title: 'OctoCoder', version: '1.0.0' },
        capabilities: { experimentalApi: true }
      })
    } catch (err) {
      client.close()
      throw err
    }
    client.send({ method: 'initialized' })
    return client
  }

  request<T = any>(method: string, params?: unknown): Promise<T> {
    if (this.failed) return Promise.reject(this.failed)
    const id = ++this.nextId
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.send({ id, method, params })
    })
  }

  close(): void {
    if (this.child.exitCode === null) this.child.kill()
  }

  private send(message: unknown): void {
    if (this.child.stdin.writable) this.child.stdin.write(JSON.stringify(message) + '\n')
  }

  private receive(line: string, handlers: CodexHandlers): void {
    let msg: any
    try {
      msg = JSON.parse(line)
    } catch {
      return // not JSON (e.g. a stray warning)
    }
    if (typeof msg.method !== 'string') {
      const waiting = this.pending.get(msg.id)
      if (!waiting) return
      this.pending.delete(msg.id)
      if (msg.error) waiting.reject(new Error(msg.error.message ?? 'Codex reported an error'))
      else waiting.resolve(msg.result)
      return
    }
    if (msg.id === undefined) return handlers.onNotification?.(msg.method, msg.params ?? {})
    void (async () => {
      try {
        if (!handlers.onRequest) throw new Error(`Unsupported request: ${msg.method}`)
        this.send({ id: msg.id, result: await handlers.onRequest(msg.method, msg.params ?? {}) })
      } catch (err) {
        this.send({ id: msg.id, error: { code: -32601, message: (err as Error).message } })
      }
    })()
  }
}

/** A short-lived process for one question (usage, models). */
async function ask<T>(command: string, fn: (client: CodexClient) => Promise<T>): Promise<T> {
  const client = await CodexClient.start(command, os.tmpdir())
  let timer: NodeJS.Timeout | undefined
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Codex did not answer in time')), 30000)
    })
    return await Promise.race([fn(client), timeout])
  } finally {
    clearTimeout(timer)
    client.close()
  }
}

/** The windows of a rate limit reading: up to a day is the "session", longer is the week. */
export function usageWindows(limits: CodexRateLimits | undefined): PlanUsageWindow[] {
  return [limits?.primary, limits?.secondary].flatMap((w) => {
    if (!w) return []
    const window: PlanUsageWindow = {
      kind: (w.windowDurationMins ?? 0) > 24 * 60 ? 'week' : 'session',
      used: Math.min(100, Math.max(0, Math.round(w.usedPercent)))
    }
    if (w.resetsAt) window.resets = new Date(w.resetsAt * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
    return [window]
  })
}

/** When a limit that is used up starts over (ms since the epoch), if the reading says. */
export function limitReset(limits: CodexRateLimits | undefined): number | undefined {
  const full = [limits?.primary, limits?.secondary].flatMap((w) => (w && w.usedPercent >= 100 && w.resetsAt ? [w.resetsAt] : []))
  return full.length ? Math.max(...full) * 1000 : undefined
}

/** The limits of the signed-in account. It costs no tokens. */
export async function codexUsage(command: string): Promise<PlanUsage> {
  try {
    const res = await ask(command, (c) => c.request('account/rateLimits/read'))
    const windows = usageWindows(res?.rateLimits)
    return windows.length ? { windows } : { windows, error: 'No usage was reported.' }
  } catch (err) {
    return { windows: [], error: (err as Error).message.slice(0, 300) }
  }
}

const models = new Map<string, CliModel[]>()

/** The models Codex offers the signed-in account, default first. Empty when it cannot be asked. */
export async function codexModels(command: string): Promise<CliModel[]> {
  const key = command.trim()
  const known = models.get(key)
  if (known) return known
  try {
    const res = await ask(command, (c) => c.request('model/list', {}))
    const list: CliModel[] = (res?.data ?? [])
      .filter((m: any) => !m.hidden)
      .sort((a: any, b: any) => Number(b.isDefault) - Number(a.isDefault))
      .map((m: any) => ({ id: String(m.model), label: String(m.displayName || m.model) }))
    if (list.length) models.set(key, list)
    return list
  } catch {
    return []
  }
}
