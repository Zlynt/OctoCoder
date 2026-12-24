// Shared tool plumbing. The tools themselves live as .ts files in the tools folder
// (see toolLoader.ts) or come from MCP servers (see mcp.ts).

import path from 'node:path'
import os from 'node:os'
import type { QuestionAnswer, Settings, ToolInfo, ToolPermission, UserQuestion } from '@shared/types'

export interface ToolContext {
  /** The chat that started this work (for a delegated agent, the chat it was delegated from). */
  chatId: string
  chatTitle: string
  workspaceDir: string
  signal: AbortSignal
  resolvePath(p: unknown): string
  /** Asks the user a question in the chat and waits. Resolves to null if the user skips it. */
  ask(question: UserQuestion): Promise<QuestionAnswer | null>
  /** Tracks which files the model has seen, and backs files up so a turn can be undone. */
  files: {
    /** Records that the model has seen the file as it is now (call after reading or writing it). */
    markRead(file: string): Promise<void>
    /** null when the file may be changed; otherwise why not (never read, or changed since it was read). New files are always fine. */
    checkEditable(file: string): Promise<string | null>
    /** Saves the file's current content for undo. Call before changing it. */
    backup(file: string): Promise<void>
  }
  /** The tools folder and the loaded tools, for tools that create tools. */
  toolbox: {
    /** The tools folder from Settings. */
    dir: string
    /** Loaded tools: name and the file (inside the folder) that defines it. */
    list(): Array<{ name: string; file?: string }>
    /** Reloads the folder now; resolves with the load errors (file, message). */
    reload(): Promise<Array<{ file: string; message: string }>>
  }
}

export interface Tool {
  name: string
  description: string
  parameters: Record<string, unknown>
  defaults: ToolPermission
  /** MCP server that provides this tool. */
  server?: string
  /** Source file, for tools loaded from the tools folder. */
  file?: string
  /** For agent__* tools: the agent that a call delegates to. */
  agentId?: string
  /** Does not change anything, so several calls can run at the same time. */
  readOnly?: boolean
  /** Calls ctx.files.backup() before changing a file, so its changes can be undone. */
  backsUp?: boolean
  /** Describes the change as a unified diff before it runs (shown for approval). Throw to reject the call early. */
  preview?(args: Record<string, any>, ctx: ToolContext): Promise<string | undefined> | string | undefined
  run(args: Record<string, any>, ctx: ToolContext): Promise<unknown> | unknown
}

/** An image a tool returns: base64 data (no "data:" prefix). The type is detected from the bytes. */
export interface ToolImage {
  mimeType?: string
  data: string
}

/** What a tool can return to show the model pictures along with text. */
export interface ToolOutputWithImages {
  text?: string
  images: ToolImage[]
}

export function hasImages(output: unknown): output is ToolOutputWithImages {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return false
  const o = output as { text?: unknown; images?: unknown }
  return (
    Array.isArray(o.images) &&
    o.images.length > 0 &&
    o.images.every((i) => !!i && typeof i === 'object' && typeof (i as ToolImage).data === 'string') &&
    (o.text === undefined || typeof o.text === 'string')
  )
}

/** Separates a tool's return value into the text for the model and any images. */
export function splitToolOutput(output: unknown): { text: string; images: ToolImage[] } {
  if (hasImages(output)) return { text: output.text ?? '', images: output.images }
  return { text: typeof output === 'string' ? output : (JSON.stringify(output, null, 2) ?? ''), images: [] }
}

const MAX_OUTPUT = 30000

export function truncate(text: string, max = MAX_OUTPUT): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n\n[... truncated ${text.length - max} characters]`
}

export function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p
}

export function resolvePath(p: unknown, workspaceDir: string): string {
  const s = typeof p === 'string' && p ? p : '.'
  return path.resolve(expandHome(workspaceDir), expandHome(s))
}

export function toolPermission(settings: Settings, tool: Tool): ToolPermission {
  return { ...tool.defaults, ...settings.tools?.[tool.name] }
}

export function toOpenAI(tool: Tool) {
  return {
    type: 'function' as const,
    function: { name: tool.name, description: tool.description, parameters: tool.parameters }
  }
}

export function describeTools(tools: Tool[]): ToolInfo[] {
  return tools.map(({ name, description, defaults, server, file }) => ({ name, description, defaults, server, file }))
}
