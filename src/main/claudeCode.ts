// Claude Code harness: runs a turn through the `claude` CLI in headless mode instead of the
// OpenAI-compatible server. Claude Code runs its own agent loop in the agent's
// workspace; we stream its JSON events (see ChatEngine.loopClaudeCode) and resume its session
// on the next message.

import { execFile, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { PERMISSION_TOOL } from './permissionServer'
import type { CliStatus } from '@shared/types'

export interface ClaudeCodeOptions {
  /** Path or name of the CLI; defaults to "claude". */
  command?: string
  cwd: string
  prompt: string
  /** Images sent with the prompt (base64). They go in as image blocks, so the model sees them directly. */
  images?: Array<{ mimeType: string; data: string }>
  /** Built-in tools Claude Code may not use (e.g. its own sub-agents). */
  /** Appended to Claude Code's own system prompt. */
  systemPrompt?: string
  model?: string
  /** MCP config JSON for the permission-prompt server; when set, permission requests go to it. */
  permissionMcpConfig?: string
  /** low | medium | high | xhigh | max; omitted = Claude Code's default. */
  effort?: string
  /** How long an MCP tool call may take, in ms (default 1 minute). Delegated agents can work for a long time. */
  toolTimeoutMs?: number
  /** Continue this Claude Code session. */
  sessionId?: string
  signal: AbortSignal
}

/** One JSON line of `--output-format stream-json`. Only the fields we use are typed. */
export interface ClaudeEvent {
  type: string
  subtype?: string
  session_id?: string
  is_error?: boolean
  result?: string
  /** On "rate_limit_event": where the plan's limit stands. */
  rate_limit_info?: { status?: 'allowed' | 'allowed_warning' | 'rejected'; resetsAt?: number }
  event?: {
    type: string
    message?: { id?: string }
    delta?: { type?: string; text?: string; thinking?: string }
  }
  message?: {
    id?: string
    content?: string | ClaudeBlock[]
  }
}

export interface ClaudeBlock {
  type: string
  text?: string
  thinking?: string
  id?: string
  name?: string
  input?: unknown
  tool_use_id?: string
  content?: string | ClaudeResultPart[]
  is_error?: boolean
}

/** A part of a tool_result: text, or an image (what Claude Code's Read returns for a picture file). */
export interface ClaudeResultPart {
  type: string
  text?: string
  source?: { type?: string; media_type?: string; data?: string }
}

export async function* streamClaudeCode(opts: ClaudeCodeOptions): AsyncGenerator<ClaudeEvent> {
  const args = [
    '-p',
    '--output-format', 'stream-json',
    // Images can only travel as content blocks, which needs the JSON input format.
    '--input-format', opts.images?.length ? 'stream-json' : 'text',
    '--verbose',
    '--include-partial-messages',
    // Claude Code works only through OctoCoder's tools: none of its own, no skills, and no MCP servers but the
    // one passed here. What may run is decided by OctoCoder (see the agent's permissionMode in ChatEngine).
    '--tools', '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--permission-mode', 'default'
  ]
  if (opts.permissionMcpConfig) {
    args.push('--mcp-config', opts.permissionMcpConfig, '--permission-prompt-tool', PERMISSION_TOOL)
  }
  if (opts.effort) args.push('--effort', opts.effort)
  if (opts.model) args.push('--model', opts.model)
  if (opts.systemPrompt?.trim()) args.push('--append-system-prompt', opts.systemPrompt)
  if (opts.sessionId) args.push('--resume', opts.sessionId)

  const command = opts.command?.trim() || 'claude'
  const child = spawn(command, args, {
    cwd: opts.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    signal: opts.signal,
    env: {
      ...process.env,
      // Permission prompts and questions wait on a human, so give our
      // MCP permission tool a 1 minute default (override with MCP_TOOL_TIMEOUT).
      MCP_TOOL_TIMEOUT: process.env.MCP_TOOL_TIMEOUT ?? String(opts.toolTimeoutMs ?? 60000),
      // OctoCoder keeps the agent's memory itself (the remember/forget tools), so turn off Claude Code's
      // own auto-memory: otherwise it keeps a separate, per-folder memory the app never shows back.
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY ?? '1'
    }
  })

  let stderr = ''
  child.stderr.on('data', (d) => {
    stderr = (stderr + d).slice(-4000)
  })
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  exited.catch(() => {}) // surfaced below; avoids an unhandled rejection if we stop reading early

  child.stdin.on('error', () => {}) // the process may exit before reading the prompt
  child.stdin.end(opts.images?.length ? userEventLine(opts.prompt, opts.images) : opts.prompt)

  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (!line.trim()) continue
      try {
        yield JSON.parse(line) as ClaudeEvent
      } catch {
        // not JSON (e.g. a stray warning); ignore
      }
    }
    const code = await exited
    if (code) throw new Error(`Claude Code exited with code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ''}`)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        `Could not run "${command}". Install Claude Code (https://claude.com/claude-code) or set its path in Settings.`
      )
    }
    throw err
  } finally {
    if (child.exitCode === null) child.kill()
  }
}

/** The one JSON line (a user message with text and image blocks) that `--input-format stream-json` reads. */
function userEventLine(prompt: string, images: NonNullable<ClaudeCodeOptions['images']>): string {
  const content: unknown[] = images.map((img) => ({
    type: 'image',
    source: { type: 'base64', media_type: img.mimeType, data: img.data }
  }))
  if (prompt.trim()) content.push({ type: 'text', text: prompt })
  return JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n'
}

/** Images inside a tool_result block's content (e.g. Claude Code reading a PNG). */
export function blockImages(content: ClaudeBlock['content']): Array<{ mimeType: string; data: string }> {
  if (!Array.isArray(content)) return []
  const out: Array<{ mimeType: string; data: string }> = []
  for (const part of content) {
    if (part.type === 'image' && part.source?.type === 'base64' && part.source.data)
      out.push({ mimeType: part.source.media_type ?? 'image/png', data: part.source.data })
  }
  return out
}

/** Plain text of a tool_result block's content. */
export function blockText(content: ClaudeBlock['content']): string {
  if (typeof content === 'string') return content
  return (content ?? []).map((c) => c.text ?? '').join('\n')
}

/** Whether a CLI runs: `<command> --version`, e.g. "2.4.1 (Claude Code)" or "codex-cli 0.180.0". */
export function cliStatus(command: string, fallback: 'claude' | 'codex'): Promise<CliStatus> {
  const bin = command.trim() || fallback
  return new Promise((resolve) => {
    execFile(bin, ['--version'], { timeout: 15000, env: process.env }, (err, stdout, stderr) => {
      if (err) {
        const code = (err as NodeJS.ErrnoException).code
        resolve({
          ok: false,
          error:
            code === 'ENOENT'
              ? `"${bin}" was not found. Install ${fallback === 'claude' ? 'Claude Code' : 'Codex'}, or set the full path to it.`
              : (String(stderr).trim() || err.message).split('\n')[0]
        })
        return
      }
      const version = /\d+\.\d+[\w.-]*/.exec(String(stdout))?.[0]
      resolve({ ok: true, version })
    })
  })
}
