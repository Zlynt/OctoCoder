import { useEffect, useState } from 'react'
import type { McpState, ToolsState } from '@shared/types'

/** Live MCP state: servers from the MCP folder, config errors and connection status. */
export function useMcpState(): McpState | null {
  const [state, setState] = useState<McpState | null>(null)
  useEffect(() => {
    const off = window.octo.onMcpState(setState)
    void window.octo.getMcpState().then(setState)
    return off
  }, [])
  return state
}

/** Live state of the tools folder plus tools from connected MCP servers. */
export function useToolsState(refreshKey?: unknown): ToolsState | null {
  const [state, setState] = useState<ToolsState | null>(null)
  useEffect(() => {
    // The pushed event only covers folder tools; re-query to include MCP tools too.
    const off = window.octo.onToolsState(() => void window.octo.getToolsState().then(setState))
    void window.octo.getToolsState().then(setState)
    return off
  }, [refreshKey])
  return state
}

/** Splits `mcp__server__tool` into its parts (names are sanitized, so this is for display). */
export function parseMcpToolName(name: string): { server: string; tool: string } | null {
  const match = /^mcp__(.+?)__(.+)$/.exec(name)
  return match ? { server: match[1], tool: match[2] } : null
}

export const cleanIpcError = (err: unknown): string =>
  ((err as Error)?.message ?? String(err)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
