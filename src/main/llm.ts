// Minimal client for OpenAI-compatible chat completion endpoints (llama.cpp, vLLM, Ollama, ...).

export interface ConnectionOptions {
  baseUrl: string
  apiKey?: string
}

export interface StreamChunk {
  choices?: Array<{
    index: number
    finish_reason: string | null
    delta?: {
      content?: string | null
      reasoning_content?: string | null
      tool_calls?: Array<{
        index?: number
        id?: string
        type?: string
        function?: { name?: string; arguments?: string }
      }>
    }
  }>
  /** Sent in the last chunk when the request asks for stream_options.include_usage. */
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null
  /** llama.cpp, with return_progress: how far it has read the prompt. `processed` includes the cached tokens. */
  prompt_progress?: { total?: number; cache?: number; processed?: number; time_ms?: number }
  error?: { message?: string }
}

function endpoint(baseUrl: string, path: string): string {
  return baseUrl.replace(/\/+$/, '') + path
}

function headers(apiKey?: string): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' }
  if (apiKey) h.Authorization = `Bearer ${apiKey}`
  return h
}

/** Context sizes servers revealed in their errors, by base URL (most reliable: what the server enforces). */
const learnedContext = new Map<string, number>()

/** How servers state their context size when a request is too big (llama.cpp, vLLM / OpenAI). */
const CONTEXT_SIZE_IN_ERROR = /available context size \((\d+) tokens\)|maximum context length is (\d+)/i
/** The size of the rejected request, when the server says it (llama.cpp). */
const REQUEST_SIZE_IN_ERROR = /request \((\d+) tokens\)/i

/** The prompt size a server reported for a rejected request, from its error message. */
export function requestTokensFromError(message: string): number | undefined {
  const m = REQUEST_SIZE_IN_ERROR.exec(message)
  return m ? Number(m[1]) : undefined
}

async function errorFromResponse(res: Response, baseUrl: string): Promise<Error> {
  let detail = ''
  try {
    detail = await res.text()
    const parsed = JSON.parse(detail)
    detail = parsed.error?.message || parsed.message || detail
  } catch {
    // keep the raw text
  }
  const size = CONTEXT_SIZE_IN_ERROR.exec(detail)
  if (size) learnedContext.set(baseUrl, Number(size[1] ?? size[2]))
  return new Error(`Model server returned HTTP ${res.status}${detail ? `: ${detail}` : ''}`)
}

/** Streams a chat completion and yields the parsed SSE chunks. */
export async function* streamChat(
  opts: ConnectionOptions & { body: Record<string, unknown>; signal: AbortSignal }
): AsyncGenerator<StreamChunk> {
  const res = await fetch(endpoint(opts.baseUrl, '/chat/completions'), {
    method: 'POST',
    headers: headers(opts.apiKey),
    body: JSON.stringify({ ...opts.body, stream: true }),
    signal: opts.signal
  })
  if (!res.ok || !res.body) throw await errorFromResponse(res, opts.baseUrl)

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })

    let newline: number
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (data === '[DONE]') return
      let chunk: StreamChunk
      try {
        chunk = JSON.parse(data)
      } catch {
        continue
      }
      if (chunk.error) throw new Error(chunk.error.message || JSON.stringify(chunk.error))
      yield chunk
    }
  }
}

export async function complete(
  opts: ConnectionOptions & { body: Record<string, unknown>; signal?: AbortSignal }
): Promise<{ choices?: Array<{ message?: { content?: string | null } }> }> {
  const res = await fetch(endpoint(opts.baseUrl, '/chat/completions'), {
    method: 'POST',
    headers: headers(opts.apiKey),
    body: JSON.stringify({ ...opts.body, stream: false }),
    signal: opts.signal
  })
  if (!res.ok) throw await errorFromResponse(res, opts.baseUrl)
  return (await res.json()) as { choices?: Array<{ message?: { content?: string | null } }> }
}

interface ServerInfo {
  /** The server is llama.cpp's llama-server (it answers /props). */
  llamaCpp: boolean
  vision: boolean | undefined
  /** Context size per request slot (llama.cpp's n_ctx), if the server says. */
  contextSize: number | undefined
}

const infoCache = new Map<string, { at: number; info: ServerInfo }>()

/** What llama.cpp's /props says about the server; other servers do not have it. Cached for 30 seconds. */
async function serverInfo(opts: ConnectionOptions): Promise<ServerInfo> {
  const hit = infoCache.get(opts.baseUrl)
  if (hit && Date.now() - hit.at < 30_000) return hit.info
  const info: ServerInfo = { llamaCpp: false, vision: undefined, contextSize: undefined }
  try {
    const res = await fetch(opts.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '') + '/props', {
      headers: headers(opts.apiKey),
      signal: AbortSignal.timeout(3000)
    })
    if (res.ok) {
      const props = (await res.json()) as {
        modalities?: { vision?: unknown }
        default_generation_settings?: { n_ctx?: unknown }
        n_ctx?: unknown
        build_info?: unknown
      }
      info.llamaCpp = !!props && typeof props === 'object' && ('default_generation_settings' in props || 'build_info' in props)
      const v = props.modalities?.vision
      if (typeof v === 'boolean') info.vision = v
      const nCtx = props.default_generation_settings?.n_ctx ?? props.n_ctx
      if (typeof nCtx === 'number' && nCtx > 0) info.contextSize = nCtx
    }
  } catch {
    // not llama.cpp, or unreachable: unknown
  }
  infoCache.set(opts.baseUrl, { at: Date.now(), info })
  return info
}

/**
 * Whether the server can read images. llama.cpp's llama-server reports it in /props
 * (`modalities.vision`, true only when started with a multimodal projector, `--mmproj`).
 * undefined when the server does not say (other servers, older llama.cpp): then images are just sent.
 */
export async function serverSupportsVision(opts: ConnectionOptions): Promise<boolean | undefined> {
  return (await serverInfo(opts)).vision
}

/**
 * Whether the server is llama.cpp, which can report how far it has read a long prompt (return_progress).
 * Other servers may reject options they do not know, so it is only sent to llama.cpp.
 */
export async function isLlamaCpp(opts: ConnectionOptions): Promise<boolean> {
  return (await serverInfo(opts)).llamaCpp
}

/**
 * The context size the server enforces, if known: learned from an overflow error, else llama.cpp's
 * /props. undefined for servers that do not say.
 */
export async function serverContextSize(opts: ConnectionOptions): Promise<number | undefined> {
  return learnedContext.get(opts.baseUrl) ?? (await serverInfo(opts)).contextSize
}

export async function listModels(opts: ConnectionOptions): Promise<string[]> {
  const res = await fetch(endpoint(opts.baseUrl, '/models'), {
    headers: headers(opts.apiKey),
    signal: AbortSignal.timeout(8000)
  })
  if (!res.ok) throw await errorFromResponse(res, opts.baseUrl)
  const json = (await res.json()) as { data?: Array<{ id: string }> }
  return (json.data ?? []).map((m) => m.id)
}
