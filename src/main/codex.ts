// Codex harness: runs a turn through `codex app-server`, the JSON-RPC protocol (one JSON object per line on
// stdio) that Codex's IDE extensions use. Unlike `codex exec`, it can ask for approval before a command or an
// edit. Codex runs its own agent loop; we mirror its events (see ChatEngine.loopCodex) and resume its thread on
// the next message. Its built-in tools are switched off (see startCodexWithoutTools): it works only through
// OctoCoder's, which are served to it over MCP.

import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtemp, rename, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import type { CliModel, PlanUsage, PlanUsageWindow } from '@shared/types'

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
  server?: string
  tool?: string
  arguments?: unknown
  result?: { content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string }> } | null
  error?: { message?: string } | null
  query?: string
  path?: string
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

/**
 * For every thread. Codex has no file or command tool left, so its own sandbox only has to refuse: what an agent
 * may do is decided by OctoCoder's tool settings, approvals and permissionMode.
 */
export const CODEX_POLICY = { sandbox: 'read-only', approvalPolicy: 'never' }

/** Thread config that switches off Codex's built-in tools. The ones a model brings are removed by modelCatalog. */
const NO_BUILTIN_TOOLS = {
  'features.shell_tool': false,
  'features.unified_exec': false,
  'features.view_image': false,
  'features.image_generation': false,
  'features.sleep_tool': false,
  'features.current_time_reminder': false,
  'features.code_mode': false,
  'features.code_mode_only': false,
  'features.multi_agent': false,
  'features.multi_agent_v2': false,
  'features.goals': false,
  'features.apps': false,
  'features.plugins': false,
  'features.tool_suggest': false,
  'features.browser_use': false,
  'features.computer_use': false,
  'features.in_app_browser': false,
  'features.hooks': false,
  'features.default_mode_request_user_input': false,
  'tools.experimental_request_user_input.enabled': false,
  'agents.enabled': false,
  web_search: 'disabled',
  // Skills are OctoCoder's too, and the sandbox these describe says nothing about its tools.
  'skills.include_instructions': false,
  include_permissions_instructions: false
}

let catalogDir: Promise<string> | undefined

/**
 * Codex's model list, rewritten so no model brings tools of its own (apply_patch, code mode, sub-agents, tool
 * search): no config setting removes those. Returns the file's path, for `model_catalog_json`.
 */
async function modelCatalog(command: string): Promise<string> {
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(command, ['debug', 'models'], { maxBuffer: 32 * 1024 * 1024, timeout: 30000, cwd: os.tmpdir() }, (err, out) =>
      err ? reject(err) : resolve(out)
    )
  })
  const catalog = JSON.parse(stdout)
  for (const model of catalog.models) {
    delete model.apply_patch_tool_type
    delete model.tool_mode
    delete model.multi_agent_version
    model.experimental_supported_tools = []
    model.supports_search_tool = false
    model.shell_type = 'disabled'
  }
  const dir = await (catalogDir ??= mkdtemp(path.join(os.tmpdir(), 'octocoder-codex-')))
  const file = path.join(dir, 'models.json')
  const draft = `${file}.${randomUUID()}`
  await writeFile(draft, JSON.stringify(catalog))
  await rename(draft, file) // another chat may be reading it
  return file
}

/**
 * Starts `codex app-server` for a chat and returns the thread config that leaves Codex without its built-in
 * tools and without the MCP servers of the user's own Codex config. Fails rather than run with them.
 */
export async function startCodexWithoutTools(
  command: string,
  cwd: string,
  handlers: CodexHandlers
): Promise<{ client: CodexClient; config: Record<string, unknown>; mcpOff: Record<string, { enabled: false }> }> {
  const bin = command.trim() || 'codex'
  let catalog: string
  try {
    catalog = await modelCatalog(bin)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw notInstalled(bin)
    throw new Error(`Could not switch off Codex's own tools (\`${bin} debug models\` failed): ${(err as Error).message.slice(0, 300)}`)
  }
  const client = await CodexClient.start(bin, cwd, handlers, ['-c', `model_catalog_json=${JSON.stringify(catalog)}`])
  try {
    const current = await client.request('config/read', { cwd })
    const mcpOff = Object.fromEntries(Object.keys(current?.config?.mcp_servers ?? {}).map((name) => [name, { enabled: false as const }]))
    return { client, config: NO_BUILTIN_TOOLS, mcpOff }
  } catch (err) {
    client.close()
    throw err
  }
}

function notInstalled(command: string): Error {
  return new Error(`Could not run "${command}". Install Codex (https://developers.openai.com/codex/cli) or set its path in Settings.`)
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

  private constructor(command: string, cwd: string, handlers: CodexHandlers, args: string[]) {
    this.child = spawn(command, ['app-server', ...args], { cwd, stdio: 'pipe', env: process.env })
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
            ? notInstalled(command)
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
  static async start(command: string, cwd: string, handlers: CodexHandlers = {}, args: string[] = []): Promise<CodexClient> {
    const client = new CodexClient(command.trim() || 'codex', cwd, handlers, args)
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
