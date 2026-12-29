// Model server helpers shared by Settings → Servers, the welcome screen and the model pickers.

import { useEffect, useState } from 'react'
import { CLAUDE_CODE_ID, CODEX_ID, serverIdFor, type ModelServer } from '@shared/types'

/** Common OpenAI-compatible servers and their default addresses. */
export const SERVER_PRESETS = [
  { name: 'llama.cpp', url: 'http://127.0.0.1:8080/v1' },
  { name: 'Ollama', url: 'http://127.0.0.1:11434/v1' },
  { name: 'LM Studio', url: 'http://127.0.0.1:1234/v1' },
  { name: 'vLLM', url: 'http://127.0.0.1:8000/v1' }
]

/** Id of a server added in a form but not saved yet; it gets a real id, from its name, when saved. */
export const NEW_SERVER_PREFIX = 'new:'

export function newServer(taken: ModelServer[]): ModelServer {
  let n = 1
  while (taken.some((s) => s.id === `${NEW_SERVER_PREFIX}${n}`)) n++
  return { id: `${NEW_SERVER_PREFIX}${n}`, name: '', baseUrl: SERVER_PRESETS[0].url, apiKey: '', model: '' }
}

/**
 * Before saving: gives new servers a readable id from their name (agent files refer to it), fills
 * in empty names, and moves the default to the new id. Existing ids never change.
 */
export function finalizeServers(servers: ModelServer[], defaultServerId: string): { servers: ModelServer[]; defaultServerId: string } {
  const taken = servers.filter((s) => !s.id.startsWith(NEW_SERVER_PREFIX)).map((s) => s.id)
  let nextDefault = defaultServerId
  const out = servers.map((s, i) => {
    const name = s.name.trim() || hostOf(s.baseUrl) || `Server ${i + 1}`
    const clean = { ...s, name, baseUrl: s.baseUrl.trim(), model: s.model.trim() }
    if (!s.id.startsWith(NEW_SERVER_PREFIX)) return clean
    const id = serverIdFor(name, taken)
    taken.push(id)
    if (defaultServerId === s.id) nextDefault = id
    return { ...clean, id }
  })
  if (nextDefault !== CLAUDE_CODE_ID && nextDefault !== CODEX_ID && !out.some((s) => s.id === nextDefault)) nextDefault = out[0]?.id ?? ''
  return { servers: out, defaultServerId: nextDefault }
}

/** "192.168.0.5:8000" from a base URL, to name a server that has no name. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

/** The models a server lists (empty while loading or when it cannot be reached). */
export function useServerModels(server: Pick<ModelServer, 'baseUrl' | 'apiKey'> | undefined): string[] {
  const [models, setModels] = useState<string[]>([])
  const baseUrl = server?.baseUrl
  const apiKey = server?.apiKey
  useEffect(() => {
    if (!baseUrl) return setModels([])
    let live = true
    window.octo
      .listModels({ baseUrl, apiKey: apiKey ?? '' })
      .then((m) => live && setModels(m))
      .catch(() => live && setModels([]))
    return () => {
      live = false
    }
  }, [baseUrl, apiKey])
  return models
}
