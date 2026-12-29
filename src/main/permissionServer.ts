// A tiny local MCP server (JSON-RPC over HTTP) that exposes the tool `approve`. Claude Code's
// `--permission-prompt-tool` calls it whenever a tool needs permission, and we answer with the
// user's decision from the chat UI. It can also serve more tools for one run: OctoCoder's tools, MCP
// servers and the agents this agent may delegate to (see ChatEngine.loopClaudeCode). Each Claude Code run registers under a
// random token, so requests are routed to the right chat and nothing else on the machine can
// answer for it.

import http from 'node:http'
import { randomBytes } from 'node:crypto'

export interface PermissionRequest {
  toolName: string
  input: Record<string, unknown>
  /** The tool_use id of the call, matching the tool_use block in the event stream. */
  toolUseId?: string
}

export type PermissionDecision = { allow: true; updatedInput?: Record<string, unknown> } | { allow: false; message: string }
export type PermissionHandler = (req: PermissionRequest) => Promise<PermissionDecision>

/** Extra tools served to one Claude Code run (they appear to it as mcp__octo__<name>). */
export interface ExtraTools {
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
  /** Runs a tool call and returns its result. Throw to report an error to the model. */
  call(name: string, args: Record<string, unknown>): Promise<string | ExtraToolResult>
}

export interface ExtraToolResult {
  text: string
  /** Pictures for the model (base64), e.g. a browser screenshot. */
  images: Array<{ mimeType: string; data: string }>
}

interface Registration {
  handler?: PermissionHandler
  extra?: ExtraTools
}

export const PERMISSION_SERVER_NAME = 'octo'
export const PERMISSION_TOOL = `mcp__${PERMISSION_SERVER_NAME}__approve`

const handlers = new Map<string, Registration>()
let starting: Promise<number> | null = null

const TOOL_DEF = {
  name: 'approve',
  description: 'Ask the user whether a tool call may run.',
  inputSchema: {
    type: 'object',
    properties: {
      tool_name: { type: 'string' },
      input: { type: 'object' },
      tool_use_id: { type: 'string' }
    },
    required: ['tool_name', 'input']
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (c) => {
      body += c
      if (body.length > 5_000_000) req.destroy()
    })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

function send(res: http.ServerResponse, status: number, body?: unknown): void {
  res.writeHead(status, body === undefined ? {} : { 'Content-Type': 'application/json' })
  res.end(body === undefined ? undefined : JSON.stringify(body))
}

async function rpc({ handler, extra }: Registration, msg: any): Promise<unknown | undefined> {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: msg.id, result })
  switch (msg.method) {
    case 'initialize':
      return reply({
        protocolVersion: msg.params?.protocolVersion ?? '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'octocoder-permissions', version: '1.0.0' }
      })
    case 'tools/list':
      return reply({ tools: [...(handler ? [TOOL_DEF] : []), ...(extra?.tools ?? [])] })
    case 'ping':
      return reply({})
    case 'tools/call': {
      const args = msg.params?.arguments ?? {}
      const name = String(msg.params?.name ?? '')
      if (name !== TOOL_DEF.name || !handler) {
        if (!extra?.tools.some((t) => t.name === name)) return reply({ content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true })
        try {
          const result = await extra.call(name, args)
          const { text, images } = typeof result === 'string' ? { text: result, images: [] } : result
          return reply({ content: [{ type: 'text', text }, ...images.map((i) => ({ type: 'image', ...i }))] })
        } catch (err) {
          return reply({ content: [{ type: 'text', text: (err as Error).message || String(err) }], isError: true })
        }
      }
      const decision = await handler({
        toolName: String(args.tool_name ?? ''),
        input: args.input && typeof args.input === 'object' ? args.input : {},
        toolUseId: typeof args.tool_use_id === 'string' ? args.tool_use_id : undefined
      })
      const payload = decision.allow
        ? { behavior: 'allow', updatedInput: decision.updatedInput ?? args.input ?? {} }
        : { behavior: 'deny', message: decision.message }
      return reply({ content: [{ type: 'text', text: JSON.stringify(payload) }] })
    }
    default:
      // Notifications (no id) get no reply; unknown requests get an error.
      return msg.id === undefined
        ? undefined
        : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } }
  }
}

function startServer(): Promise<number> {
  starting ??= new Promise<number>((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const token = /^\/mcp\/([a-f0-9]+)$/.exec(req.url ?? '')?.[1]
      const registration = token ? handlers.get(token) : undefined
      if (!registration) return send(res, 404)
      if (req.method !== 'POST') return send(res, 405) // no server-initiated SSE stream
      try {
        const msg = JSON.parse(await readBody(req))
        const out = Array.isArray(msg)
          ? (await Promise.all(msg.map((m) => rpc(registration, m)))).filter((r) => r !== undefined)
          : await rpc(registration, msg)
        if (out === undefined || (Array.isArray(out) && !out.length)) return send(res, 202)
        send(res, 200, out)
      } catch (err) {
        send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: (err as Error).message } })
      }
    })
    server.once('error', (err) => {
      starting = null
      reject(err)
    })
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port))
    server.unref()
  })
  return starting
}

/**
 * Registers one CLI run. Returns the server's URL, the `--mcp-config` JSON to pass to Claude Code and a
 * function that unregisters the run. Codex asks for approval itself, so it registers no handler.
 */
export async function registerPermissionHandler(
  handler: PermissionHandler | undefined,
  extra?: ExtraTools
): Promise<{ url: string; mcpConfig: string; dispose: () => void }> {
  const port = await startServer()
  const token = randomBytes(24).toString('hex')
  handlers.set(token, { handler, extra })
  const url = `http://127.0.0.1:${port}/mcp/${token}`
  return {
    url,
    mcpConfig: JSON.stringify({
      mcpServers: { [PERMISSION_SERVER_NAME]: { type: 'http', url } }
    }),
    dispose: () => void handlers.delete(token)
  }
}
