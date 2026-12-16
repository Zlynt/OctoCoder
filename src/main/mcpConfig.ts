// MCP server configs stored as .json files in the MCP folder chosen in Settings.
//
// A file is either a single server config named after the file:
//     github.json   →  { "command": "npx", "args": [...] }
// or the common multi-server format, so configs from other MCP clients can be dropped in as-is:
//     servers.json  →  { "mcpServers": { "github": {...}, "slack": {...} } }
// The folder is watched; edits made by hand or from the app are picked up automatically.

import fs from 'node:fs'
import path from 'node:path'
import type { FileError, McpServerConfig, McpServerEntry } from '@shared/types'
import { expandHome } from './tools'

const SERVER_NAME = /^[a-zA-Z0-9_.-]{1,48}$/

function validateConfig(name: string, config: unknown): McpServerConfig {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`"${name}" must be an object`)
  const c = config as McpServerConfig
  if (!c.command && !c.url) throw new Error(`"${name}" needs a "command" (stdio) or a "url" (HTTP/SSE)`)
  return c
}

function writeJson(file: string, data: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n')
  fs.renameSync(tmp, file)
}

export class McpConfigStore {
  private dir = ''
  private entries: McpServerEntry[] = []
  private errs: FileError[] = []
  private watcher?: fs.FSWatcher
  private debounce?: NodeJS.Timeout

  /** @param onChange called with the servers whenever the folder's contents change */
  constructor(private onChange: (servers: Record<string, McpServerConfig>) => void) {}

  get directory(): string {
    return this.dir
  }

  state(): { dir: string; servers: McpServerEntry[]; errors: FileError[] } {
    return { dir: this.dir, servers: this.entries, errors: this.errs }
  }

  servers(): Record<string, McpServerConfig> {
    return Object.fromEntries(this.entries.map((e) => [e.name, e.config]))
  }

  setDir(dir: string): void {
    const resolved = path.resolve(expandHome(dir))
    if (resolved === this.dir) return
    this.watcher?.close()
    this.dir = resolved
    fs.mkdirSync(resolved, { recursive: true })
    try {
      this.watcher = fs.watch(resolved, () => {
        clearTimeout(this.debounce)
        this.debounce = setTimeout(() => this.load(), 200)
      })
      this.watcher.on('error', () => this.watcher?.close())
    } catch (err) {
      console.error('Cannot watch MCP folder:', (err as Error).message)
    }
    this.load()
  }

  close(): void {
    this.watcher?.close()
    clearTimeout(this.debounce)
  }

  load(): void {
    const entries: McpServerEntry[] = []
    const errors: FileError[] = []
    let files: string[] = []
    try {
      files = fs.readdirSync(this.dir).filter((f) => f.endsWith('.json') && !f.startsWith('.')).sort()
    } catch (err) {
      errors.push({ file: this.dir, message: (err as Error).message })
    }

    const parsed: Array<{ file: string; servers: Record<string, unknown>; multi: boolean }> = []
    for (const file of files) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(this.dir, file), 'utf8'))
        const multi = !!data && typeof data === 'object' && 'mcpServers' in data
        parsed.push({ file, multi, servers: multi ? (data.mcpServers ?? {}) : { [file.slice(0, -5)]: data } })
      } catch (err) {
        errors.push({ file, message: `Invalid JSON: ${(err as Error).message}` })
      }
    }
    // A file named after its server (github.json) wins over the same name inside a multi-server file.
    parsed.sort((a, b) => Number(a.multi) - Number(b.multi) || a.file.localeCompare(b.file))

    for (const { file, servers } of parsed) {
      for (const [name, config] of Object.entries(servers)) {
        const existing = entries.find((e) => e.name === name)
        if (existing) {
          errors.push({ file, message: `Server "${name}" is already defined in ${existing.file}; this one is ignored` })
          continue
        }
        try {
          entries.push({ name, file, config: validateConfig(name, config) })
        } catch (err) {
          errors.push({ file, message: (err as Error).message })
        }
      }
    }

    this.entries = entries
    this.errs = errors
    this.onChange(this.servers())
  }

  /** Creates or updates a server. With previousName, edits (and possibly renames) that server in place. */
  save(name: string, config: McpServerConfig, previousName?: string): void {
    if (!SERVER_NAME.test(name)) throw new Error('Server names may use letters, digits, ".", "_" and "-" (max 48)')
    validateConfig(name, config)
    const current = previousName ? this.entries.find((e) => e.name === previousName) : undefined
    if (name !== previousName && this.entries.some((e) => e.name === name))
      throw new Error(`A server named "${name}" already exists`)

    if (current && this.isMultiServerFile(current.file)) {
      const file = path.join(this.dir, current.file)
      const data = JSON.parse(fs.readFileSync(file, 'utf8'))
      // Rebuild to keep the server's position when renaming.
      data.mcpServers = Object.fromEntries(
        Object.entries(data.mcpServers as Record<string, unknown>).map(([k, v]) =>
          k === current.name ? [name, config] : [k, v]
        )
      )
      writeJson(file, data)
    } else {
      const target = path.join(this.dir, `${name}.json`)
      if (current && current.file !== `${name}.json`) {
        if (fs.existsSync(target)) throw new Error(`${name}.json already exists in the MCP folder`)
        fs.rmSync(path.join(this.dir, current.file), { force: true })
      } else if (!current && fs.existsSync(target)) {
        throw new Error(`${name}.json already exists in the MCP folder`)
      }
      writeJson(target, config)
    }
    this.load()
  }

  remove(name: string): void {
    const entry = this.entries.find((e) => e.name === name)
    if (!entry) return
    const file = path.join(this.dir, entry.file)
    if (this.isMultiServerFile(entry.file)) {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'))
      delete data.mcpServers[name]
      if (Object.keys(data.mcpServers).length === 0 && Object.keys(data).length === 1) fs.rmSync(file, { force: true })
      else writeJson(file, data)
    } else {
      fs.rmSync(file, { force: true })
    }
    this.load()
  }

  /** Adds every server from pasted JSON ({ "mcpServers": {...} } or a map of name → config). */
  import(json: string): string[] {
    let data: unknown
    try {
      data = JSON.parse(json)
    } catch (err) {
      throw new Error(`Invalid JSON: ${(err as Error).message}`)
    }
    const servers = (data as { mcpServers?: unknown })?.mcpServers ?? data
    if (!servers || typeof servers !== 'object' || Array.isArray(servers))
      throw new Error('Expected { "mcpServers": { "name": { ... } } }')
    const entries = Object.entries(servers as Record<string, unknown>)
    if (!entries.length) throw new Error('No servers found')
    // Validate everything first so a bad entry doesn't leave a half-finished import.
    for (const [name, config] of entries) {
      if (!SERVER_NAME.test(name)) throw new Error(`Invalid server name "${name}"`)
      validateConfig(name, config)
      if (this.entries.some((e) => e.name === name)) throw new Error(`A server named "${name}" already exists`)
    }
    for (const [name, config] of entries) this.save(name, config as McpServerConfig)
    return entries.map(([name]) => name)
  }

  private isMultiServerFile(file: string): boolean {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(this.dir, file), 'utf8'))
      return !!data && typeof data === 'object' && 'mcpServers' in data
    } catch {
      return false
    }
  }
}
