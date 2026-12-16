// Automations: run an agent with a prompt on a schedule (every N minutes, daily at a time)
// or when an external event arrives on the local webhook server.
//
// Definitions are .json files in the automations folder chosen in Settings. Run history and
// timing (lastRun) are kept in a separate state file so the definition files stay clean.

import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { randomBytes } from 'node:crypto'
import type {
  AutomationDefinition,
  AutomationRunRecord,
  AutomationsState,
  AutomationStatus,
  AutomationTrigger,
  FileError
} from '@shared/types'
import { ID_PATTERN, watchFolder, writeFileAtomic } from './folder'
import { expandHome } from './tools'

const TICK_MS = 20_000
const HISTORY = 20
const MAX_BODY = 1024 * 1024

interface RunState {
  lastRun?: number
  /** When an interval automation was enabled or first seen, to schedule its first run. */
  since?: number
  history: AutomationRunRecord[]
}

export interface AutomationRunner {
  /** Starts a run and resolves with the chat id once it has started. */
  start(automation: AutomationDefinition, prompt: string): Promise<string>
  isRunning(chatId: string): boolean
}

export function newWebhookSecret(): string {
  return randomBytes(18).toString('base64url')
}

function validate(id: string, data: unknown): AutomationDefinition {
  const a = data as Partial<AutomationDefinition>
  if (!a || typeof a !== 'object') throw new Error('Must be a JSON object')
  if (typeof a.name !== 'string' || !a.name.trim()) throw new Error('"name" is required')
  if (typeof a.agentId !== 'string' || !a.agentId) throw new Error('"agentId" is required')
  if (typeof a.prompt !== 'string' || !a.prompt.trim()) throw new Error('"prompt" is required')
  const t = a.trigger as AutomationTrigger | undefined
  if (!t || typeof t !== 'object') throw new Error('"trigger" is required')
  if (t.type === 'interval') {
    if (typeof t.minutes !== 'number' || t.minutes < 1) throw new Error('Interval "minutes" must be at least 1')
  } else if (t.type === 'daily') {
    if (typeof t.time !== 'string' || !/^([01]?\d|2[0-3]):[0-5]\d$/.test(t.time)) throw new Error('Daily "time" must be HH:MM')
  } else if (t.type === 'webhook') {
    if (typeof t.secret !== 'string' || t.secret.length < 8) throw new Error('Webhook "secret" must be at least 8 characters')
  } else {
    throw new Error('"trigger.type" must be "interval", "daily" or "webhook"')
  }
  return {
    id,
    name: a.name.trim(),
    enabled: a.enabled !== false,
    agentId: a.agentId,
    prompt: a.prompt,
    trigger: t,
    chatMode: a.chatMode === 'same' ? 'same' : 'new'
  }
}

/** Next time a schedule-based automation is due, or undefined for webhooks. */
function nextRun(a: AutomationDefinition, state: RunState, now: number): number | undefined {
  const t = a.trigger
  if (t.type === 'interval') return (state.lastRun ?? state.since ?? now) + t.minutes * 60_000
  if (t.type === 'daily') {
    // The first matching slot after the last run (or after the automation was enabled).
    // A slot missed while the app was closed is therefore caught up once on the next start.
    const [h, m] = t.time.split(':').map(Number)
    const after = state.lastRun ?? state.since ?? now
    for (let i = 0; i < 9; i++) {
      const d = new Date(after)
      d.setDate(d.getDate() + i)
      d.setHours(h, m, 0, 0)
      if (d.getTime() <= after) continue
      if (t.days?.length && !t.days.includes(d.getDay())) continue
      return d.getTime()
    }
  }
  return undefined
}

export class AutomationManager {
  private dir = ''
  private list: AutomationDefinition[] = []
  private errs: FileError[] = []
  private state: Record<string, RunState> = {}
  /** Chat currently running per automation. */
  private active = new Map<string, string>()
  private unwatch?: () => void
  private timer?: NodeJS.Timeout
  private server?: http.Server
  private serverPort?: number
  private webhookError?: string

  constructor(
    private stateFile: string,
    private runner: AutomationRunner,
    private onChange: (state: AutomationsState) => void
  ) {
    try {
      this.state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    } catch {
      // first run
    }
  }

  snapshot(): AutomationsState {
    const now = Date.now()
    const status: AutomationStatus[] = this.list.map((a) => {
      const s = this.state[a.id] ?? { history: [] }
      const chatId = this.active.get(a.id)
      return {
        id: a.id,
        running: !!chatId && this.runner.isRunning(chatId),
        lastRun: s.lastRun,
        nextRun: a.enabled ? nextRun(a, s, now) : undefined,
        history: s.history
      }
    })
    return {
      dir: this.dir,
      automations: this.list,
      errors: this.errs,
      status,
      webhookUrl: this.server ? `http://127.0.0.1:${this.serverPort}/hooks/` : undefined,
      webhookError: this.webhookError
    }
  }

  notify(): void {
    this.onChange(this.snapshot())
  }

  setDir(dir: string): void {
    const resolved = path.resolve(expandHome(dir))
    if (resolved === this.dir) return
    this.unwatch?.()
    this.dir = resolved
    fs.mkdirSync(resolved, { recursive: true })
    this.unwatch = watchFolder(resolved, () => this.load())
    this.load()
    if (!this.timer) this.timer = setInterval(() => this.tick(), TICK_MS)
  }

  setWebhookPort(port: number): void {
    if (this.server && this.serverPort === port) return
    this.server?.close()
    this.server = undefined
    this.webhookError = undefined
    this.serverPort = port
    const server = http.createServer((req, res) => void this.handleWebhook(req, res))
    server.on('error', (err) => {
      this.webhookError = `Webhook server could not listen on port ${port}: ${err.message}`
      this.server = undefined
      this.notify()
    })
    server.listen(port, '127.0.0.1', () => {
      this.server = server
      this.notify()
    })
  }

  close(): void {
    this.unwatch?.()
    clearInterval(this.timer)
    this.server?.close()
  }

  load(): void {
    const list: AutomationDefinition[] = []
    const errors: FileError[] = []
    let files: string[] = []
    try {
      files = fs.readdirSync(this.dir).filter((f) => f.endsWith('.json') && !f.startsWith('.'))
    } catch (err) {
      errors.push({ file: this.dir, message: (err as Error).message })
    }
    for (const file of files.sort()) {
      const id = file.slice(0, -5)
      try {
        if (!ID_PATTERN.test(id)) throw new Error('File names may only use letters, digits, "-" and "_"')
        list.push(validate(id, JSON.parse(fs.readFileSync(path.join(this.dir, file), 'utf8'))))
      } catch (err) {
        errors.push({ file, message: (err as Error).message })
      }
    }
    const now = Date.now()
    for (const a of list) {
      const s = (this.state[a.id] ??= { history: [] })
      if (a.enabled && s.since === undefined) s.since = now
      if (!a.enabled) s.since = undefined
    }
    this.list = list.sort((a, b) => a.name.localeCompare(b.name))
    this.errs = errors
    this.saveState()
    this.notify()
  }

  save(automation: AutomationDefinition, previousId?: string): void {
    const def = validate(automation.id, automation)
    if (!ID_PATTERN.test(def.id)) throw new Error('The id may only use letters, digits, "-" and "_" (max 48)')
    const target = path.join(this.dir, `${def.id}.json`)
    const renaming = previousId !== undefined && previousId !== def.id
    if ((previousId === undefined || renaming) && fs.existsSync(target))
      throw new Error(`An automation with the id "${def.id}" already exists`)
    const { id: _id, ...data } = def
    writeFileAtomic(target, JSON.stringify(data, null, 2) + '\n')
    if (renaming) {
      fs.rmSync(path.join(this.dir, `${previousId}.json`), { force: true })
      this.state[def.id] = this.state[previousId!] ?? { history: [] }
      delete this.state[previousId!]
    }
    // Re-enabling restarts the interval clock rather than firing immediately.
    const s = (this.state[def.id] ??= { history: [] })
    if (def.enabled && s.since === undefined) s.since = Date.now()
    this.load()
  }

  delete(id: string): void {
    fs.rmSync(path.join(this.dir, `${id}.json`), { force: true })
    delete this.state[id]
    this.load()
  }

  /** Runs an automation now (manual "Run now", schedule or webhook). */
  async run(id: string, payload?: string, reason = 'manual'): Promise<string | undefined> {
    const automation = this.list.find((a) => a.id === id)
    if (!automation) throw new Error('Automation not found')
    const s = (this.state[id] ??= { history: [] })
    const activeChat = this.active.get(id)
    if (activeChat && this.runner.isRunning(activeChat)) {
      this.record(id, { at: Date.now(), status: 'skipped', reason: 'The previous run is still going' })
      return undefined
    }
    const prompt = automation.prompt
      .replaceAll('{{date}}', new Date().toString())
      .replaceAll('{{lastRun}}', s.lastRun ? new Date(s.lastRun).toISOString() : 'never')
    const withPayload =
      payload === undefined
        ? prompt.replaceAll('{{payload}}', '(none)')
        : prompt.includes('{{payload}}')
          ? prompt.replaceAll('{{payload}}', payload)
          : `${prompt}\n\nEvent payload:\n\`\`\`\n${payload}\n\`\`\``
    s.lastRun = Date.now()
    try {
      const chatId = await this.runner.start(automation, withPayload)
      this.active.set(id, chatId)
      this.record(id, { at: s.lastRun, status: 'started', chatId, reason })
      return chatId
    } catch (err) {
      this.record(id, { at: s.lastRun, status: 'error', reason: (err as Error).message })
      return undefined
    }
  }

  private record(id: string, entry: AutomationRunRecord): void {
    const s = (this.state[id] ??= { history: [] })
    s.history = [entry, ...s.history].slice(0, HISTORY)
    this.saveState()
    this.notify()
  }

  private saveState(): void {
    try {
      writeFileAtomic(this.stateFile, JSON.stringify(this.state, null, 2))
    } catch (err) {
      console.error('Cannot save automation state:', (err as Error).message)
    }
  }

  private tick(): void {
    const now = Date.now()
    for (const a of this.list) {
      if (!a.enabled || a.trigger.type === 'webhook') continue
      const due = nextRun(a, this.state[a.id] ?? { history: [] }, now)
      if (due !== undefined && due <= now) void this.run(a.id, undefined, 'schedule')
    }
    // Refresh "running" and "next run" in the UI.
    this.notify()
  }

  private async handleWebhook(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const reply = (code: number, body: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const match = /^\/hooks\/([a-zA-Z0-9_-]+)\/?$/.exec(url.pathname)
    if (!match) return reply(404, { error: 'Not found' })
    if (req.method !== 'POST') return reply(405, { error: 'Use POST' })
    const automation = this.list.find((a) => a.id === match[1])
    if (!automation || automation.trigger.type !== 'webhook') return reply(404, { error: 'No webhook automation with that id' })
    const token = url.searchParams.get('token') ?? req.headers['x-octo-token']
    if (token !== automation.trigger.secret) return reply(401, { error: 'Invalid token' })
    if (!automation.enabled) return reply(409, { error: 'Automation is disabled' })

    let body = ''
    try {
      for await (const chunk of req) {
        body += chunk
        if (body.length > MAX_BODY) return reply(413, { error: 'Payload too large' })
      }
    } catch {
      return reply(400, { error: 'Could not read the request body' })
    }
    let payload = body
    try {
      payload = JSON.stringify(JSON.parse(body), null, 2)
    } catch {
      // not JSON: pass as text
    }
    const event = req.headers['x-github-event'] ?? req.headers['linear-event']
    const chatId = await this.run(automation.id, event ? `event: ${event}\n${payload}` : payload, 'webhook')
    reply(chatId ? 202 : 409, chatId ? { ok: true, chatId } : { ok: false, error: 'Previous run still going' })
  }
}
