// Persists chats (one JSON file each) and settings in Electron's userData folder.

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Chat, Settings } from '@shared/types'
import { normalizeKnowledge } from '@shared/knowledge'

export const DEFAULT_TITLE = 'New chat'

export const uid = (): string => randomUUID()

function writeAtomic(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, file)
}

export class ChatStore {
  private dir = ''
  private chats = new Map<string, Chat>()
  private timers = new Map<string, NodeJS.Timeout>()

  get directory(): string {
    return this.dir
  }

  /**
   * Loads chats from a folder (the chat history folder from Settings). Pending saves for the
   * previous folder are written first. Callers stop running chats before switching.
   */
  setDir(dir: string): void {
    const resolved = path.resolve(dir)
    if (resolved === this.dir) return
    this.flush()
    this.chats.clear()
    this.dir = resolved
    fs.mkdirSync(resolved, { recursive: true })
    for (const name of fs.readdirSync(resolved)) {
      if (!name.endsWith('.json')) continue
      try {
        const chat = JSON.parse(fs.readFileSync(path.join(resolved, name), 'utf8')) as Chat
        repair(chat)
        this.chats.set(chat.id, chat)
      } catch (err) {
        console.error(`Skipping unreadable chat file ${name}:`, (err as Error).message)
      }
    }
  }

  /** One-time copy of chats from an older location into the current folder (existing files are kept). */
  importFrom(dir: string): number {
    if (!fs.existsSync(dir) || path.resolve(dir) === this.dir) return 0
    let copied = 0
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json') || fs.existsSync(path.join(this.dir, name))) continue
      fs.copyFileSync(path.join(dir, name), path.join(this.dir, name))
      copied++
    }
    if (copied) {
      const current = this.dir
      this.dir = ''
      this.setDir(current)
    }
    return copied
  }

  all(): Chat[] {
    return [...this.chats.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  get(id: string): Chat | undefined {
    return this.chats.get(id)
  }

  create(fields: Partial<Pick<Chat, 'title' | 'agentId' | 'parentId' | 'automationId'>> = {}): Chat {
    const now = Date.now()
    const chat: Chat = { id: uid(), title: DEFAULT_TITLE, createdAt: now, updatedAt: now, ...fields, messages: [] }
    this.chats.set(chat.id, chat)
    this.saveNow(chat)
    return chat
  }

  /** Deletes a chat and the chats of the agents it delegated to. */
  delete(id: string): void {
    for (const child of [...this.chats.values()].filter((c) => c.parentId === id)) this.delete(child.id)
    clearTimeout(this.timers.get(id))
    this.timers.delete(id)
    this.chats.delete(id)
    fs.rmSync(path.join(this.dir, `${id}.json`), { force: true })
  }

  /** Debounced save; streaming updates arrive many times per second. */
  save(chat: Chat): void {
    clearTimeout(this.timers.get(chat.id))
    this.timers.set(
      chat.id,
      setTimeout(() => this.saveNow(chat), 400)
    )
  }

  saveNow(chat: Chat): void {
    clearTimeout(this.timers.get(chat.id))
    this.timers.delete(chat.id)
    if (!this.chats.has(chat.id)) return
    writeAtomic(path.join(this.dir, `${chat.id}.json`), JSON.stringify(chat, null, 2))
  }

  flush(): void {
    for (const id of [...this.timers.keys()]) {
      const chat = this.chats.get(id)
      if (chat) this.saveNow(chat)
    }
  }
}

/** A crash or quit mid-run can leave unfinished messages; make the history consistent. */
function repair(chat: Chat): void {
  if (chat.knowledge) normalizeKnowledge(chat.knowledge)
  for (const m of chat.messages) {
    if (m.role === 'assistant' && m.status === 'streaming') {
      m.status = 'stopped'
      delete m.tool_calls
    }
    if (m.role === 'tool' && ['pending', 'running', 'awaiting-approval', 'awaiting-input'].includes(m.status)) {
      m.status = 'cancelled'
      m.content = 'Cancelled: the app was closed before this tool finished.'
    }
  }
}

export class SettingsStore {
  private data: Settings

  constructor(
    private file: string,
    defaults: Settings
  ) {
    let saved: Partial<Settings> = {}
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      // first run
    }
    this.data = { ...defaults, ...saved }
  }

  get(): Settings {
    return structuredClone(this.data)
  }

  set(patch: Partial<Settings>): Settings {
    this.data = { ...this.data, ...patch }
    writeAtomic(this.file, JSON.stringify(this.data, null, 2))
    return this.get()
  }
}
