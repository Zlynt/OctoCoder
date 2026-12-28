// Code intelligence from language servers (LSP): the `lsp` tool, and the errors reported after an edit.
// Each server is a local program speaking JSON-RPC over stdin/stdout. One is started per server and
// project root when first needed, and stopped after a while without use.
//
// A server is used when its command is on PATH. ~/.octocoder/lsp.json adds more, or changes the supported ones:
//     { "lua": { "command": "lua-language-server", "extensions": { ".lua": "lua" } },
//       "typescript": { "disabled": true } }
// Only that file is read, never one from a project folder: it names programs to run.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import fs from 'node:fs/promises'
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { LspState } from '@shared/types'
import type { Tool } from './tools'

export interface LspServerConfig {
  /** Name shown in Settings. */
  label?: string
  command: string
  args?: string[]
  /** File extension → LSP language id. */
  extensions: Record<string, string>
  /** Files that mark a project's root folder. */
  roots?: string[]
  /** How to install it, shown when the command is missing. */
  install?: string
  disabled?: boolean
}

/** Servers OctoCoder supports and lists in Settings → LSP. Others are added by hand to lsp.json. */
const SUPPORTED_SERVERS: Record<string, LspServerConfig> = {
  typescript: {
    label: 'TypeScript / JavaScript',
    // TypeScript 7 has the language server built in (and no tsserver.js for typescript-language-server to use).
    command: 'tsc',
    args: ['--lsp', '--stdio'],
    extensions: {
      '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'typescriptreact',
      '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascriptreact'
    },
    roots: ['tsconfig.json', 'jsconfig.json', 'package.json'],
    install: 'npm install -g typescript'
  },
  python: {
    label: 'Python',
    command: 'pyright-langserver',
    args: ['--stdio'],
    extensions: { '.py': 'python', '.pyi': 'python' },
    roots: ['pyproject.toml', 'setup.py', 'requirements.txt', 'pyrightconfig.json'],
    install: 'npm install -g pyright'
  },
  csharp: {
    label: 'C#',
    command: 'csharp-ls',
    // No root markers: it looks for the solution or project files under the workspace itself.
    extensions: { '.cs': 'csharp' },
    install: 'dotnet tool install --global csharp-ls --version 0.28.0'
  }
}

const REQUEST_TIMEOUT_MS = 30_000
const IDLE_MS = 10 * 60_000
/** Servers publish diagnostics in several passes; take the result once they have been quiet this long. */
const SETTLE_MS = 1500
const DIAGNOSTICS_TIMEOUT_MS = 10_000
const MAX_RESULTS = 100
const MAX_DIAGNOSTICS = 20

interface Position { line: number; character: number }
interface Range { start: Position; end: Position }
export interface Diagnostic { range: Range; severity?: number; message: string; source?: string; code?: string | number }

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** One running language server. */
class Server {
  private child: ChildProcessWithoutNullStreams
  private buffer = Buffer.alloc(0)
  private nextId = 1
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  private docs = new Map<string, { version: number; text: string }>()
  private published = new Map<string, { items: Diagnostic[]; at: number }>()
  /** Work the server reports as running (indexing and the like). */
  private busy = new Set<string | number>()
  private stderr = ''
  private warm = false
  capabilities: Record<string, any> = {}
  dead: Error | null = null
  idle?: NodeJS.Timeout
  readonly ready: Promise<void>

  constructor(
    private config: LspServerConfig,
    private root: string
  ) {
    // Windows needs a shell to run the .cmd shims that npm installs.
    this.child = spawn(config.command, config.args ?? [], { cwd: root, shell: process.platform === 'win32', env: process.env })
    this.child.stdout.on('data', (d: Buffer) => this.receive(d))
    this.child.stderr.on('data', (d) => (this.stderr = (this.stderr + d).slice(-2000)))
    this.child.stdin.on('error', () => {})
    this.child.on('error', (err: NodeJS.ErrnoException) =>
      this.fail(
        err.code === 'ENOENT'
          ? new Error(`The language server "${config.command}" is not installed or not on PATH.${config.install ? ` Install it with: ${config.install}` : ''}`)
          : err
      )
    )
    this.child.on('close', (code) => this.fail(new Error(`${config.command} exited with code ${code}${this.stderr.trim() ? `: ${this.stderr.trim()}` : ''}`)))
    this.ready = this.initialize()
    this.ready.catch(() => {})
  }

  private async initialize(): Promise<void> {
    const rootUri = pathToFileURL(this.root).href
    const result = await this.request('initialize', {
      processId: process.pid,
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: path.basename(this.root) }],
      capabilities: {
        textDocument: {
          synchronization: { didSave: true },
          publishDiagnostics: {},
          hover: { contentFormat: ['plaintext', 'markdown'] },
          definition: { linkSupport: true },
          references: {},
          documentSymbol: { hierarchicalDocumentSymbolSupport: true }
        },
        workspace: { symbol: {}, configuration: true, workspaceFolders: true },
        window: { workDoneProgress: true }
      }
    })
    this.capabilities = result?.capabilities ?? {}
    this.notify('initialized', {})
  }

  private fail(err: Error): void {
    this.dead ??= err
    for (const p of this.pending.values()) p.reject(this.dead)
    this.pending.clear()
  }

  private write(msg: object): void {
    const body = JSON.stringify({ jsonrpc: '2.0', ...msg })
    this.child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  }

  private receive(data: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, data])
    for (;;) {
      const end = this.buffer.indexOf('\r\n\r\n')
      if (end < 0) return
      const length = Number(/content-length:\s*(\d+)/i.exec(this.buffer.subarray(0, end).toString())?.[1])
      if (!Number.isFinite(length)) {
        this.buffer = this.buffer.subarray(end + 4)
        continue
      }
      if (this.buffer.length < end + 4 + length) return
      const body = this.buffer.subarray(end + 4, end + 4 + length).toString('utf8')
      this.buffer = this.buffer.subarray(end + 4 + length)
      try {
        this.handle(JSON.parse(body))
      } catch {
        // not JSON; ignore
      }
    }
  }

  private handle(msg: any): void {
    if (msg.method === undefined) {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      if (msg.error) p.reject(new Error(msg.error.message ?? 'The language server reported an error'))
      else p.resolve(msg.result)
      return
    }
    if (msg.method === 'textDocument/publishDiagnostics') {
      this.published.set(fileKey(msg.params.uri), { items: msg.params.diagnostics ?? [], at: Date.now() })
    } else if (msg.method === '$/progress') {
      if (msg.params.value?.kind === 'begin') this.busy.add(msg.params.token)
      else if (msg.params.value?.kind === 'end') this.busy.delete(msg.params.token)
    }
    if (msg.id === undefined) return
    // Requests from the server: give the settings it asks for as "none" and accept the rest of what we support.
    if (msg.method === 'workspace/configuration') this.write({ id: msg.id, result: (msg.params?.items ?? []).map(() => null) })
    else if (msg.method === 'workspace/workspaceFolders')
      this.write({ id: msg.id, result: [{ uri: pathToFileURL(this.root).href, name: path.basename(this.root) }] })
    else if (['client/registerCapability', 'client/unregisterCapability', 'window/workDoneProgress/create'].includes(msg.method))
      this.write({ id: msg.id, result: null })
    else this.write({ id: msg.id, error: { code: -32601, message: 'Not supported' } })
  }

  notify(method: string, params: unknown): void {
    if (!this.dead) this.write({ method, params })
  }

  request(method: string, params: unknown, signal?: AbortSignal): Promise<any> {
    if (this.dead) return Promise.reject(this.dead)
    if (signal?.aborted) return Promise.reject(new Error('Cancelled'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        this.pending.delete(id)
      }
      const stop = (message: string) => {
        done()
        this.notify('$/cancelRequest', { id })
        reject(new Error(message))
      }
      const abort = () => stop('Cancelled')
      const timer = setTimeout(() => stop(`${this.config.command} did not answer in ${REQUEST_TIMEOUT_MS / 1000}s`), REQUEST_TIMEOUT_MS)
      signal?.addEventListener('abort', abort)
      this.pending.set(id, {
        resolve: (v) => (done(), resolve(v)),
        reject: (e) => (done(), reject(e))
      })
      this.write({ id, method, params })
    })
  }

  /** Tells the server what the file (and every other open one) holds on disk now. */
  async sync(file: string): Promise<{ uri: string; text: string; changed: boolean }> {
    for (const other of this.docs.keys()) if (other !== file) await this.syncOne(other).catch(() => this.close(other))
    return this.syncOne(file)
  }

  private async syncOne(file: string): Promise<{ uri: string; text: string; changed: boolean }> {
    const text = await fs.readFile(file, 'utf8')
    const uri = pathToFileURL(file).href
    const doc = this.docs.get(file)
    if (doc?.text === text) return { uri, text, changed: false }
    this.published.delete(fileKey(uri))
    if (!doc) {
      this.docs.set(file, { version: 1, text })
      this.notify('textDocument/didOpen', {
        textDocument: { uri, languageId: this.config.extensions[path.extname(file).toLowerCase()], version: 1, text }
      })
    } else {
      doc.text = text
      doc.version++
      this.notify('textDocument/didChange', { textDocument: { uri, version: doc.version }, contentChanges: [{ text }] })
      this.notify('textDocument/didSave', { textDocument: { uri } })
    }
    return { uri, text, changed: true }
  }

  private close(file: string): void {
    this.docs.delete(file)
    this.notify('textDocument/didClose', { textDocument: { uri: pathToFileURL(file).href } })
  }

  /** Waits (a limited time) for indexing to finish, so results are not partial. */
  async settled(signal?: AbortSignal): Promise<void> {
    const until = Date.now() + REQUEST_TIMEOUT_MS
    // A server that just started may take a moment to report that it is loading the project.
    await delay(this.warm ? 200 : 1500)
    this.warm = true
    while (this.busy.size && Date.now() < until && !this.dead && !signal?.aborted) await delay(100)
  }

  /** The file's errors and warnings; null when the server has not reported any result for it. */
  async diagnostics(uri: string, signal?: AbortSignal): Promise<Diagnostic[] | null> {
    if (this.capabilities.diagnosticProvider) {
      await this.settled(signal)
      const report = await this.request('textDocument/diagnostic', { textDocument: { uri } }, signal)
      return report?.items ?? []
    }
    const until = Date.now() + DIAGNOSTICS_TIMEOUT_MS
    while (Date.now() < until && !this.dead && !signal?.aborted) {
      const last = this.published.get(fileKey(uri))
      if (last && !this.busy.size && Date.now() - last.at >= SETTLE_MS) break
      await delay(100)
    }
    if (this.dead) throw this.dead
    return this.published.get(fileKey(uri))?.items ?? null
  }

  stop(): void {
    clearTimeout(this.idle)
    this.fail(new Error('The language server was stopped'))
    this.child.kill()
  }
}

/** Servers may write the same file's URI differently (encoding, drive letter case). */
function fileKey(uri: string): string {
  try {
    const file = fileURLToPath(uri)
    return process.platform === 'win32' ? file.toLowerCase() : file
  } catch {
    return uri
  }
}

export class LspManager {
  private servers = new Map<string, Server>()

  constructor(
    private configFile: string,
    /** Resolves once PATH includes what the user's shell has. */
    private ready: () => Promise<void> = () => Promise.resolve()
  ) {}

  private async configs(): Promise<Record<string, LspServerConfig>> {
    const own = await this.ownConfig()
    const out = { ...SUPPORTED_SERVERS }
    for (const [name, c] of Object.entries(own)) out[name] = { ...out[name], ...c } as LspServerConfig
    return out
  }

  /** What Settings → LSP shows. */
  async state(): Promise<LspState> {
    await this.ready()
    let error: string | undefined
    const configs = await this.configs().catch((err: Error) => {
      error = err.message
      return SUPPORTED_SERVERS
    })
    const servers = Object.entries(configs).map(([id, c]) => ({
      id,
      label: c.label ?? id,
      command: c.command ?? '',
      extensions: Object.keys(c.extensions ?? {}),
      install: c.install,
      supported: id in SUPPORTED_SERVERS,
      enabled: !c.disabled,
      installed: !!c.command && onPath(c.command)
    }))
    return { file: this.configFile, servers, error }
  }

  /** Turns a supported server on or off, keeping the rest of lsp.json as it is. */
  async setEnabled(id: string, enabled: boolean): Promise<LspState> {
    if (!Object.hasOwn(SUPPORTED_SERVERS, id)) throw new Error(`Unknown language server: ${id}`)
    const own = await this.ownConfig()
    const entry = { ...own[id] }
    if (enabled) delete entry.disabled
    else entry.disabled = true
    if (Object.keys(entry).length) own[id] = entry
    else delete own[id]
    await this.writeOwnConfig(own)
    this.close()
    return this.state()
  }

  /** Makes sure lsp.json exists, so it can be opened and edited. */
  async ensureConfigFile(): Promise<string> {
    if (!existsSync(this.configFile)) await this.writeOwnConfig({})
    return this.configFile
  }

  private async writeOwnConfig(config: object): Promise<void> {
    await fs.mkdir(path.dirname(this.configFile), { recursive: true })
    const tmp = `${this.configFile}.${process.pid}.tmp`
    await fs.writeFile(tmp, JSON.stringify(config, null, 2) + '\n')
    await fs.rename(tmp, this.configFile)
  }

  /** The user's lsp.json ({} when there is none). Throws when it cannot be read, so it is never overwritten. */
  private async ownConfig(): Promise<Record<string, Partial<LspServerConfig>>> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.configFile, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('it must hold an object')
      return parsed
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw new Error(`Could not read ${this.configFile}: ${(err as Error).message}`)
    }
  }

  /** The server for a file, started if needed; null when no server handles this kind of file. */
  private async serverFor(file: string, workspaceDir: string): Promise<Server | null> {
    const ext = path.extname(file).toLowerCase()
    const found = Object.entries(await this.configs()).find(([, c]) => !c.disabled && c.command && c.extensions?.[ext])
    if (!found) return null
    const [name, config] = found
    const root = projectRoot(file, workspaceDir, config.roots ?? [])
    const key = `${name}\0${root}\0${JSON.stringify(config)}`
    await this.ready()
    let server = this.servers.get(key)
    if (!server || server.dead) this.servers.set(key, (server = new Server(config, root)))
    clearTimeout(server.idle)
    const current = server
    server.idle = setTimeout(() => {
      current.stop()
      if (this.servers.get(key) === current) this.servers.delete(key)
    }, IDLE_MS)
    server.idle.unref?.()
    await server.ready
    return server
  }

  /**
   * The errors in a file that was just changed, as text to add to the edit's result. Empty when there are
   * none, or nothing can tell (no server for the file, not installed, too slow): an edit never fails on this.
   */
  async errorsAfterEdit(file: string, workspaceDir: string, signal: AbortSignal): Promise<string> {
    try {
      const server = await this.serverFor(file, workspaceDir)
      if (!server) return ''
      const { uri } = await server.sync(file)
      const errors = ((await server.diagnostics(uri, signal)) ?? []).filter((d) => (d.severity ?? 1) === 1)
      return errors.length ? `The language server reports ${errors.length} error${errors.length === 1 ? '' : 's'} in this file:\n${formatDiagnostics(errors)}` : ''
    } catch {
      return ''
    }
  }

  close(): void {
    for (const s of this.servers.values()) s.stop()
    this.servers.clear()
  }

  tool(): Tool {
    return {
      name: 'lsp',
      description:
        'Code intelligence from a language server; more precise than grep for code. Actions: "definition", "references" and "hover" (type and docs) need path, line and symbol; ' +
        '"symbols" lists what a file defines (path); "workspace_symbols" searches the project by name (query, plus path of any file in that language); "diagnostics" lists a file\'s errors and warnings (path).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['definition', 'references', 'hover', 'symbols', 'workspace_symbols', 'diagnostics'] },
          path: { type: 'string', description: 'Source file' },
          line: { type: 'integer', description: 'Line the symbol is on, counting from 1' },
          symbol: { type: 'string', description: 'The name as written on that line' },
          query: { type: 'string', description: 'Name to search for (workspace_symbols)' }
        },
        required: ['action', 'path']
      },
      defaults: { enabled: true, autoApprove: true },
      readOnly: true,
      run: async (args, ctx) => {
        const file = ctx.resolvePath(args.path)
        const server = await this.serverFor(file, ctx.workspaceDir)
        if (!server) throw new Error(`No language server is set up for ${path.extname(file) || 'this kind of'} files. Use grep and read_file instead.`)
        const { uri, text } = await server.sync(file)
        const shown = (u: string) => {
          if (!u.startsWith('file:')) return u
          const p = fileURLToPath(u)
          const rel = path.relative(ctx.workspaceDir, p)
          return rel.startsWith('..') ? p : rel
        }

        if (args.action === 'diagnostics') {
          const items = await server.diagnostics(uri, ctx.signal)
          if (!items) return 'The language server reported nothing for this file in time. It may still be loading the project; try again.'
          return items.length ? formatDiagnostics(items) : 'No errors or warnings.'
        }
        await server.settled(ctx.signal)
        if (args.action === 'symbols') {
          const symbols = await server.request('textDocument/documentSymbol', { textDocument: { uri } }, ctx.signal)
          return formatSymbols(symbols ?? [], shown) || 'No symbols.'
        }
        if (args.action === 'workspace_symbols') {
          if (!args.query) throw new Error('"query" is required for workspace_symbols')
          const symbols = await server.request('workspace/symbol', { query: String(args.query) }, ctx.signal)
          return formatSymbols(symbols ?? [], shown) || 'No matching symbols.'
        }

        const position = positionOf(text, args.line, args.symbol)
        const params = { textDocument: { uri }, position }
        if (args.action === 'hover') {
          const hover = await server.request('textDocument/hover', params, ctx.signal)
          return hoverText(hover?.contents) || 'Nothing to show for this symbol.'
        }
        const result =
          args.action === 'references'
            ? await server.request('textDocument/references', { ...params, context: { includeDeclaration: true } }, ctx.signal)
            : await server.request('textDocument/definition', params, ctx.signal)
        const locations: any[] = result ? (Array.isArray(result) ? result : [result]) : []
        if (!locations.length) return `No ${args.action === 'references' ? 'references' : 'definition'} found.`
        const lines = await Promise.all(
          locations.slice(0, MAX_RESULTS).map(async (l) => {
            const target: string = l.uri ?? l.targetUri
            const start: Position = (l.range ?? l.targetSelectionRange).start
            let source = ''
            try {
              source = (await fs.readFile(fileURLToPath(target), 'utf8')).split(/\r?\n/)[start.line]?.trim().slice(0, 200) ?? ''
            } catch {
              // not a readable file
            }
            return `${shown(target)}:${start.line + 1}:${start.character + 1}  ${source}`
          })
        )
        if (locations.length > MAX_RESULTS) lines.push(`[${locations.length - MAX_RESULTS} more not shown]`)
        return lines.join('\n')
      }
    }
  }
}

/** Whether a command (a name on PATH, or a full path) can be run. */
function onPath(command: string): boolean {
  const win = process.platform === 'win32'
  const dirs = path.isAbsolute(command) ? [''] : (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
  const extensions = win ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';')] : ['']
  return dirs.some((dir) =>
    extensions.some((ext) => {
      const file = path.join(dir, command + ext)
      try {
        accessSync(file, constants.X_OK)
        return statSync(file).isFile()
      } catch {
        return false
      }
    })
  )
}

/** The nearest folder at or above the file that has a root marker, without leaving the workspace. */
function projectRoot(file: string, workspaceDir: string, markers: string[]): string {
  const inside = !path.relative(workspaceDir, file).startsWith('..')
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    if (markers.some((m) => existsSync(path.join(dir, m)))) return dir
    if (dir === workspaceDir || dir === path.dirname(dir)) break
  }
  return inside ? workspaceDir : path.dirname(file)
}

/** Models know the line and the name much better than the column, so the column is found here. */
function positionOf(text: string, line: unknown, symbol: unknown): Position {
  const lines = text.split(/\r?\n/)
  const n = Number(line)
  const name = typeof symbol === 'string' ? symbol : ''
  if (!Number.isInteger(n) || n < 1 || !name) throw new Error('"line" and "symbol" are required for this action')
  const content = lines[n - 1]
  if (content === undefined) throw new Error(`The file has only ${lines.length} lines`)
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // Prefer the whole word, so "run" does not match inside "rerun".
  const word = new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`).exec(content)
  const column = word?.index ?? content.indexOf(name)
  if (column < 0) throw new Error(`"${name}" is not on line ${n}, which is: ${content.trim().slice(0, 200)}`)
  return { line: n - 1, character: column }
}

function formatDiagnostics(items: Diagnostic[]): string {
  const sorted = [...items].sort((a, b) => (a.severity ?? 1) - (b.severity ?? 1) || a.range.start.line - b.range.start.line)
  const out = sorted.slice(0, MAX_DIAGNOSTICS).map((d) => {
    const kind = ['error', 'warning', 'info', 'hint'][(d.severity ?? 1) - 1] ?? 'error'
    return `${d.range.start.line + 1}:${d.range.start.character + 1} ${kind}: ${d.message}${d.code !== undefined ? ` (${d.code})` : ''}`
  })
  if (items.length > MAX_DIAGNOSTICS) out.push(`[${items.length - MAX_DIAGNOSTICS} more not shown]`)
  return out.join('\n')
}

const SYMBOL_KINDS = [
  'file', 'module', 'namespace', 'package', 'class', 'method', 'property', 'field', 'constructor', 'enum', 'interface', 'function',
  'variable', 'constant', 'string', 'number', 'boolean', 'array', 'object', 'key', 'null', 'enum member', 'struct', 'event', 'operator', 'type parameter'
]

/** Handles both shapes: a tree of DocumentSymbol, or a flat list of SymbolInformation. */
function formatSymbols(symbols: any[], shown: (uri: string) => string): string {
  const out: string[] = []
  let total = 0
  const walk = (list: any[], depth: number) => {
    for (const s of list) {
      if (++total > MAX_RESULTS * 2) continue
      const range: Range | undefined = s.selectionRange ?? s.range ?? s.location?.range
      const where = s.location?.uri ? `${shown(s.location.uri)}${range ? `:${range.start.line + 1}` : ''}` : `line ${(range?.start.line ?? 0) + 1}`
      out.push(`${'  '.repeat(depth)}${SYMBOL_KINDS[s.kind - 1] ?? 'symbol'} ${s.name}  (${where})`)
      // Deeper levels are mostly local variables and object keys.
      if (s.children && depth < 2) walk(s.children, depth + 1)
    }
  }
  walk(symbols, 0)
  if (total > MAX_RESULTS * 2) out.push(`[${total - MAX_RESULTS * 2} more not shown]`)
  return out.join('\n')
}

function hoverText(contents: any): string {
  if (!contents) return ''
  if (typeof contents === 'string') return contents
  if (Array.isArray(contents)) return contents.map(hoverText).filter(Boolean).join('\n\n')
  return contents.value ?? ''
}
