import type { ToolDefinition } from './octocoder'
import { clampInt, htmlToText, truncate } from './_util'

export default {
  name: 'fetch_url',
  description:
    'Fetch a web page or API over HTTP(S) with GET and return its text content (HTML is converted to plain text).',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Absolute http(s) URL' },
      max_chars: { type: 'integer', description: 'Maximum characters to return (default 8000)' }
    },
    required: ['url']
  },
  defaults: { enabled: true, autoApprove: true },
  async run({ url, max_chars }, { signal }) {
    const u = new URL(String(url))
    if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Only http and https URLs are supported')
    const res = await fetch(u, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
      headers: { 'User-Agent': 'OctoCoder/0.1 (desktop chatbot)' },
      redirect: 'follow'
    })
    const type = res.headers.get('content-type') ?? ''
    let body = await res.text()
    if (type.includes('html')) body = htmlToText(body)
    const limit = clampInt(max_chars, 8000, 500, 50000)
    return `HTTP ${res.status} ${res.statusText}\nContent-Type: ${type}\nURL: ${res.url}\n\n${truncate(body, limit)}`
  }
} satisfies ToolDefinition
