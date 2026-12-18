// Deferred MCP tools. Connecting a few large MCP servers can add hundreds of tool definitions, which
// alone can be bigger than a local model's context. When the MCP definitions pass a budget, a request
// carries only their names (in the tool_search tool's description); the model calls tool_search to
// load the ones it needs, and their full definitions are sent from the next step on.

import type { Message, Settings } from '@shared/types'
import { activeHistory, estimateTokens } from '@shared/tokens'
import { toOpenAI, type Tool } from './tools'

export const TOOL_SEARCH = 'tool_search'
/** First line of a tool_search result; the history is the record of which tools are loaded. */
const LOADED_PREFIX = 'Loaded tools: '
/** MCP definitions may take this share of a known context window before they are deferred. */
const SHARE_OF_CONTEXT = 0.1
/** Budget when the context window is unknown. */
const DEFAULT_BUDGET_TOKENS = 8000
const MAX_RESULTS = 5

function definitionTokens(tools: Tool[]): number {
  return estimateTokens(JSON.stringify(tools.map(toOpenAI)))
}

/** Names of the tools that tool_search loaded in the part of the history the model still sees. */
function loadedNames(messages: Message[]): Set<string> {
  const out = new Set<string>()
  for (const m of activeHistory(messages)) {
    if (m.role !== 'tool' || m.name !== TOOL_SEARCH || m.status !== 'done') continue
    const first = m.content.split('\n', 1)[0]
    if (!first.startsWith(LOADED_PREFIX)) continue
    for (const name of first.slice(LOADED_PREFIX.length).split(',')) if (name.trim()) out.add(name.trim())
  }
  return out
}

function search(query: string, deferred: Tool[]): Tool[] {
  const q = query.trim()
  if (/^select:/i.test(q)) {
    const wanted = q.slice(7).split(',').map((s) => s.trim()).filter(Boolean)
    return deferred.filter((t) => wanted.includes(t.name))
  }
  const terms = q.toLowerCase().split(/[\s,]+/).filter(Boolean)
  if (!terms.length) return []
  const scored = deferred
    .map((t) => {
      const name = t.name.toLowerCase()
      const text = `${name} ${t.description.toLowerCase()}`
      let score = 0
      for (const term of terms) {
        if (name.includes(term)) score += 3
        else if (text.includes(term)) score += 1
      }
      return { t, score }
    })
    .filter((s) => s.score > 0)
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, MAX_RESULTS).map((s) => s.t)
}

function toolSearchTool(deferred: Tool[]): Tool {
  const byServer = new Map<string, string[]>()
  for (const t of deferred) {
    const key = t.server ?? 'other'
    byServer.set(key, [...(byServer.get(key) ?? []), t.name])
  }
  const list = [...byServer].map(([server, names]) => `${server}: ${names.join(', ')}`).join('\n')
  return {
    name: TOOL_SEARCH,
    description:
      'Loads tools that are available but not yet defined in this request, so you can call them. ' +
      'Their definitions (parameters) are sent with your next step. Query by keywords (returns the best ' +
      `${MAX_RESULTS} matches), or "select:name1,name2" for exact names. Load a tool before calling it.\n\n` +
      `Tools you can load, by server:\n${list}`,
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords, or "select:" followed by comma-separated tool names' }
      },
      required: ['query']
    },
    defaults: { enabled: true, autoApprove: true },
    readOnly: true,
    run: ({ query }) => {
      const found = search(String(query ?? ''), deferred)
      if (!found.length) return `No tool matched "${String(query ?? '')}". Try other keywords, or select: with names from the list.`
      return (
        `${LOADED_PREFIX}${found.map((t) => t.name).join(', ')}\n\n` +
        found.map((t) => `- ${t.name}: ${t.description.split('\n', 1)[0]}`).join('\n') +
        '\n\nTheir definitions are now available: call them directly.'
      )
    }
  }
}

/**
 * The tools to define in a request (`tools`) and the tools a call may run (`callable`, which also
 * includes deferred tools, so a call to one the model has not loaded still works).
 */
export function deferTools(all: Tool[], settings: Settings, messages: Message[]): { tools: Tool[]; callable: Tool[] } {
  const mcp = all.filter((t) => t.server)
  const budget = settings.contextWindow > 0 ? settings.contextWindow * SHARE_OF_CONTEXT : DEFAULT_BUDGET_TOKENS
  if (!mcp.length || definitionTokens(mcp) <= budget) return { tools: all, callable: all }

  const loaded = loadedNames(messages)
  const deferred = mcp.filter((t) => !loaded.has(t.name))
  const tools = all.filter((t) => !t.server || loaded.has(t.name))
  const search = toolSearchTool(deferred)
  if (deferred.length) tools.push(search)
  return { tools, callable: [...all, search] }
}
