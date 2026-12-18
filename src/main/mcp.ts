// Connects to MCP servers and exposes their tools to the agent alongside the built-in tools.

import {
  Client,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type CallToolResult,
  type ContentBlock,
  type Tool as McpTool
} from '@modelcontextprotocol/client'
import os from 'node:os'
import path from 'node:path'
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio'
import type { McpServerConfig, McpServerStatus } from '@shared/types'
import { loadShellPath } from './shellPath'
import { McpAuthStore, McpOAuthProvider, oauthConfig, runBrowserSignIn } from './mcpAuth'
import type { Tool, ToolImage } from './tools'

const CONNECT_TIMEOUT = 30_000
const CALL_TIMEOUT = 5 * 60_000
const STDERR_LINES = 20

interface Connection {
  name: string
  config: McpServerConfig
  /** Serialized config, to detect edits. */
  key: string
  state: McpServerStatus['state']
  error?: string
  client?: Client
  tools: McpTool[]
  stderr: string[]
  /** Bumped on every (re)connect so stale async results are ignored. */
  generation: number
  /** Set while a browser sign-in is running. */
  signIn?: AbortController
}

export interface McpManagerOptions {
  /** Where OAuth credentials are kept. */
  auth: McpAuthStore
  /** Opens a URL in the user's browser (for OAuth sign-in). */
  openUrl: (url: string) => void | Promise<void>
}

function transportKind(config: McpServerConfig): McpServerStatus['transport'] {
  if (config.type === 'sse') return 'sse'
  if (config.type === 'http' || (!config.command && config.url)) return 'http'
  return 'stdio'
}

/** OpenAI-style function names allow only [a-zA-Z0-9_-] and at most 64 characters. */
function sanitize(part: string): string {
  return part.replace(/[^a-zA-Z0-9_-]/g, '_')
}

export function mcpToolName(server: string, tool: string): string {
  return `mcp__${sanitize(server)}__${sanitize(tool)}`.slice(0, 64)
}

/** The text of a tool result, plus the pictures in it (image blocks and embedded image resources). */
function formatContent(result: CallToolResult): { text: string; images: ToolImage[] } {
  const parts: string[] = []
  const images: ToolImage[] = []
  for (const block of (result.content ?? []) as ContentBlock[]) {
    switch (block.type) {
      case 'text':
        parts.push(block.text)
        break
      case 'image':
        images.push({ mimeType: block.mimeType, data: block.data })
        parts.push(`[image ${images.length}: ${block.mimeType}, ${Math.round((block.data.length * 3) / 4)} bytes]`)
        break
      case 'audio':
        parts.push(`[${block.type}: ${block.mimeType}, ${Math.round((block.data.length * 3) / 4)} bytes]`)
        break
      case 'resource': {
        const r = block.resource as { uri: string; text?: string; blob?: string; mimeType?: string }
        if (r.blob !== undefined && r.mimeType?.startsWith('image/')) {
          images.push({ mimeType: r.mimeType, data: r.blob })
          parts.push(`[image ${images.length}: ${r.uri} (${r.mimeType})]`)
        } else parts.push(r.text !== undefined ? `[resource ${r.uri}]\n${r.text}` : `[resource ${r.uri} (${r.mimeType ?? 'binary'})]`)
        break
      }
      case 'resource_link':
        parts.push(`[link] ${block.name ?? ''} ${block.uri}`.trim())
        break
      default:
        parts.push(JSON.stringify(block))
    }
  }
  if (!parts.length && result.structuredContent !== undefined) {
    parts.push(JSON.stringify(result.structuredContent, null, 2))
  }
  return { text: parts.join('\n\n'), images }
}

/** Drop JSON-schema keys that some local model servers fail to turn into a grammar. */
function cleanSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return { type: 'object', properties: {} }
  return { type: 'object', properties: {}, ...(cleanSubschema(schema) as Record<string, unknown>) }
}

/** Keywords whose value is a map of name → subschema. */
const SCHEMA_MAPS = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']
/** Keywords whose value is a list of subschemas. */
const SCHEMA_LISTS = ['anyOf', 'oneOf', 'allOf', 'prefixItems']
/** Keywords whose value is one subschema (`items` may also be a draft-04 tuple list). */
const SCHEMA_SINGLES = [
  'items',
  'additionalItems',
  'contains',
  'not',
  'if',
  'then',
  'else',
  'propertyNames',
  'unevaluatedItems'
]

/**
 * Removes boolean subschemas (`true` / `false`), which servers such as llama.cpp reject
 * ("false schema is not supported"). `true` becomes `{}`; a `false` that only forbids something
 * (an extra item, a property, a union branch) is dropped, which loosens the schema slightly.
 * `additionalProperties` / `unevaluatedProperties` keep their booleans: those are widely supported.
 */
function cleanSubschema(schema: unknown): unknown {
  if (schema === true) return {}
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema
  const { $schema: _s, $id: _id, ...out } = schema as Record<string, unknown>

  for (const key of SCHEMA_MAPS) {
    const map = out[key]
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue
    const cleaned: Record<string, unknown> = {}
    for (const [name, sub] of Object.entries(map)) {
      if (sub !== false) cleaned[name] = cleanSubschema(sub)
    }
    out[key] = cleaned
  }

  for (const key of SCHEMA_LISTS) {
    const list = out[key]
    if (!Array.isArray(list)) continue
    // prefixItems is positional, so a `false` there becomes `{}` rather than shifting the rest.
    const cleaned =
      key === 'prefixItems'
        ? list.map((s) => cleanSubschema(s === false ? {} : s))
        : list.filter((s) => s !== false).map(cleanSubschema)
    if (cleaned.length) out[key] = cleaned
    else delete out[key]
  }

  for (const key of SCHEMA_SINGLES) {
    if (!(key in out)) continue
    const sub = out[key]
    if (sub === false) delete out[key]
    else if (Array.isArray(sub)) out[key] = sub.map((s) => cleanSubschema(s === false ? {} : s))
    else out[key] = cleanSubschema(sub)
  }

  for (const key of ['additionalProperties', 'unevaluatedProperties']) {
    const sub = out[key]
    if (sub && typeof sub === 'object') out[key] = cleanSubschema(sub)
  }

  return out
}

/** Where mcp-remote keeps OctoCoder's OAuth registrations and tokens (instead of the shared ~/.mcp-auth). */
const MCP_REMOTE_AUTH_DIR = path.join(os.homedir(), '.octocoder', 'mcp-remote-auth')

/**
 * mcp-remote (a stdio proxy to a remote server) signs in to OAuth as "MCP CLI Proxy" by default, and reuses
 * any registration saved in ~/.mcp-auth (shared with other apps) under that name. Unless the config sets
 * them itself, tell it to register as OctoCoder and to keep its sign-ins in OctoCoder's own folder.
 */
function mcpRemoteLaunch(config: McpServerConfig): { args: string[]; env: Record<string, string> } {
  const args = config.args ?? []
  const env = { ...config.env }
  if (!args.some((a) => /(^|[/@])mcp-remote(@[^/]*)?$/.test(a))) return { args, env }
  const extra = args.includes('--static-oauth-client-metadata')
    ? []
    : ['--static-oauth-client-metadata', JSON.stringify({ client_name: 'OctoCoder' })]
  if (!env.MCP_REMOTE_CONFIG_DIR) env.MCP_REMOTE_CONFIG_DIR = MCP_REMOTE_AUTH_DIR
  return { args: [...args, ...extra], env }
}

export class McpManager {
  private conns = new Map<string, Connection>()

  constructor(
    private onChange: (status: McpServerStatus[]) => void,
    private options: McpManagerOptions
  ) {}

  status(): McpServerStatus[] {
    return [...this.conns.values()].map((c) => {
      const info = c.client?.getServerVersion()
      const oauth = transportKind(c.config) !== 'stdio' && !!oauthConfig(c.config)
      return {
        name: c.name,
        transport: transportKind(c.config),
        state: c.state,
        error: c.error,
        serverName: info?.name,
        serverVersion: info?.version,
        tools: c.tools.map((t) => ({ name: t.name, description: t.description })),
        oauth,
        signedIn: oauth && !!this.options.auth.get(c.name, c.config.url!).tokens
      }
    })
  }

  /** Applies a new configuration: connects added servers, reconnects edited ones, drops removed ones. */
  async configure(servers: Record<string, McpServerConfig>): Promise<void> {
    const work: Promise<void>[] = []
    for (const [name, conn] of this.conns) {
      const next = servers[name]
      if (!next || JSON.stringify(next) !== conn.key) {
        this.conns.delete(name)
        work.push(this.disconnect(conn))
      }
    }
    for (const [name, config] of Object.entries(servers)) {
      if (this.conns.has(name)) continue
      const conn: Connection = {
        name,
        config,
        key: JSON.stringify(config),
        state: config.disabled ? 'disabled' : 'connecting',
        tools: [],
        stderr: [],
        generation: 0
      }
      this.conns.set(name, conn)
      if (!config.disabled) work.push(this.connect(conn))
    }
    this.notify()
    await Promise.all(work)
  }

  async reconnect(name: string): Promise<void> {
    const conn = this.conns.get(name)
    if (!conn || conn.config.disabled) return
    await this.disconnect(conn)
    await this.connect(conn)
  }

  /** Signs in to an OAuth server in the browser, then reconnects. */
  async signIn(name: string): Promise<void> {
    const conn = this.conns.get(name)
    if (!conn || conn.config.disabled) throw new Error(`MCP server "${name}" is not enabled`)
    if (transportKind(conn.config) === 'stdio' || !oauthConfig(conn.config))
      throw new Error(`MCP server "${name}" does not use OAuth sign-in`)

    await this.disconnect(conn)
    const controller = new AbortController()
    conn.signIn = controller
    conn.state = 'authorizing'
    conn.error = undefined
    this.notify()
    try {
      const provider = await McpOAuthProvider.create(this.options.auth, name, conn.config)
      await runBrowserSignIn(provider, conn.config, this.options.openUrl, controller.signal)
    } catch (err) {
      if (conn.signIn !== controller) return // superseded: reconnected, edited or removed meanwhile
      conn.signIn = undefined
      conn.state = 'needs-auth'
      conn.error = controller.signal.aborted ? undefined : (err as Error).message || String(err)
      this.notify()
      if (!controller.signal.aborted) throw err
      return
    }
    if (conn.signIn !== controller) return
    conn.signIn = undefined
    // The config may have been edited while the browser was open; connect whatever is current.
    const current = this.conns.get(name)
    if (current === conn) await this.connect(conn)
    else if (current) await this.reconnect(name)
  }

  cancelSignIn(name: string): void {
    this.conns.get(name)?.signIn?.abort()
  }

  /** Forgets a server's OAuth tokens. Its client registration is kept for the next sign-in. */
  async signOut(name: string): Promise<void> {
    const conn = this.conns.get(name)
    if (!conn?.config.url) return
    this.options.auth.update(name, conn.config.url, { tokens: undefined })
    await this.disconnect(conn)
    if (!conn.config.disabled) {
      conn.state = 'needs-auth'
      this.notify()
    }
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.conns.values()].map((c) => this.disconnect(c)))
  }

  /** Tools from connected servers, adapted to the agent's tool interface. */
  tools(): Tool[] {
    const out: Tool[] = []
    for (const conn of this.conns.values()) {
      if (conn.state !== 'connected') continue
      for (const t of conn.tools) {
        const approve = conn.config.autoApprove
        out.push({
          name: mcpToolName(conn.name, t.name),
          description: `[MCP server "${conn.name}"] ${t.description ?? t.title ?? t.name}`.slice(0, 1024),
          parameters: cleanSchema(t.inputSchema),
          defaults: {
            enabled: true,
            autoApprove: approve === true || (Array.isArray(approve) && approve.includes(t.name))
          },
          server: conn.name,
          readOnly: t.annotations?.readOnlyHint === true,
          run: (args, { signal }) => this.call(conn.name, t.name, args, signal)
        })
      }
    }
    return out
  }

  private async call(server: string, tool: string, args: Record<string, unknown>, signal: AbortSignal) {
    const conn = this.conns.get(server)
    if (!conn?.client || conn.state !== 'connected') throw new Error(`MCP server "${server}" is not connected`)
    let result: CallToolResult
    try {
      result = (await conn.client.callTool(
        { name: tool, arguments: args },
        { signal, timeout: CALL_TIMEOUT, resetTimeoutOnProgress: true }
      )) as CallToolResult
    } catch (err) {
      // Tokens are refreshed automatically; this means the refresh failed too, so a new sign-in is needed.
      if (!UnauthorizedError.isInstance(err)) throw err
      if (this.conns.get(server) === conn && conn.state === 'connected') {
        const client = conn.client
        conn.generation++
        conn.state = 'needs-auth'
        conn.client = undefined
        conn.tools = []
        this.notify()
        void client?.close().catch(() => {})
      }
      throw new Error(`MCP server "${server}" needs you to sign in again (Settings → MCP servers → Sign in).`)
    }
    const { text, images } = formatContent(result)
    if (result.isError) throw new Error(text || 'The tool reported an error')
    return images.length ? { text, images } : text || '(no output)'
  }

  private notify(): void {
    this.onChange(this.status())
  }

  private async connect(conn: Connection): Promise<void> {
    const generation = ++conn.generation
    conn.state = 'connecting'
    conn.error = undefined
    conn.stderr = []
    this.notify()

    let client: Client | undefined
    try {
      const transport = await this.createTransport(conn)
      client = new Client(
        { name: 'octocoder', version: '0.1.0' },
        {
          listChanged: {
            tools: {
              onChanged: (error, tools) => {
                if (conn.generation !== generation || error || !tools) return
                conn.tools = tools
                this.notify()
              }
            }
          }
        }
      )
      client.onclose = () => {
        if (conn.generation !== generation || conn.state !== 'connected') return
        conn.state = 'error'
        conn.error = this.withStderr(conn, 'The server closed the connection.')
        conn.client = undefined
        this.notify()
      }
      await client.connect(transport, { timeout: CONNECT_TIMEOUT })
      const { tools } = await client.listTools(undefined, { timeout: CONNECT_TIMEOUT })
      if (conn.generation !== generation) {
        await client.close().catch(() => {})
        return
      }
      conn.client = client
      conn.tools = tools
      conn.state = 'connected'
    } catch (err) {
      await client?.close().catch(() => {})
      if (conn.generation !== generation) return
      if (UnauthorizedError.isInstance(err)) {
        conn.state = 'needs-auth'
        this.notify()
        return
      }
      conn.state = 'error'
      const e = err as NodeJS.ErrnoException
      const message =
        e.code === 'ENOENT' && conn.config.command
          ? `Command not found: "${conn.config.command}". Check that it is installed and on your PATH.`
          : e.message || String(err)
      conn.error = this.withStderr(conn, message)
    }
    this.notify()
  }

  private async disconnect(conn: Connection): Promise<void> {
    conn.generation++
    conn.signIn?.abort()
    conn.signIn = undefined
    const client = conn.client
    conn.client = undefined
    conn.tools = []
    conn.state = conn.config.disabled ? 'disabled' : 'connecting'
    await client?.close().catch(() => {})
  }

  private async createTransport(conn: Connection) {
    const { config } = conn
    const kind = transportKind(config)
    if (kind !== 'stdio') {
      if (!config.url) throw new Error('Missing "url" for an HTTP/SSE server')
      // OAuth servers (e.g. Linear) answer 401 until signed in; the SDK then asks the provider for a redirect,
      // which surfaces as UnauthorizedError and the "needs-auth" state.
      const authProvider = oauthConfig(config)
        ? await McpOAuthProvider.create(this.options.auth, conn.name, config)
        : undefined
      const opts = { requestInit: { headers: config.headers ?? {} }, authProvider }
      return kind === 'sse'
        ? new SSEClientTransport(new URL(config.url), opts)
        : new StreamableHTTPClientTransport(new URL(config.url), opts)
    }

    if (!config.command) throw new Error('Missing "command" (stdio) or "url" (HTTP)')
    await loadShellPath()
    const launch = mcpRemoteLaunch(config)
    const transport = new StdioClientTransport({
      command: config.command,
      args: launch.args,
      env: { ...getDefaultEnvironment(), PATH: process.env.PATH ?? '', ...launch.env },
      cwd: config.cwd,
      stderr: 'pipe'
    })
    transport.stderr?.on('data', (chunk: Buffer) => {
      conn.stderr.push(...chunk.toString().split('\n').filter((l) => l.trim()))
      conn.stderr.splice(0, Math.max(0, conn.stderr.length - STDERR_LINES))
    })
    return transport
  }

  private withStderr(conn: Connection, message: string): string {
    const tail = conn.stderr.slice(-8).join('\n')
    return tail ? `${message}\n\nServer output:\n${tail}` : message
  }
}
