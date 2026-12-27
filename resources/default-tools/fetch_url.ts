import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolDefinition } from './octocoder'
import { pdfToMarkdown } from './_pdf'
import { clampInt, htmlToText, truncate } from './_util'

const MAX_PDF_BYTES = 100 * 1024 * 1024

/** Saves the PDF (so read_pdf or another agent can use it) and, unless turned off, converts it. */
async function readPdf(bytes: Buffer, convert: boolean): Promise<string> {
  if (bytes.length > MAX_PDF_BYTES) throw new Error('The PDF is over 100 MB')
  const file = join(await mkdtemp(join(tmpdir(), 'octocoder-pdf-')), 'document.pdf')
  await writeFile(file, bytes)
  const saved = `PDF saved to: ${file}`
  if (!convert) return `${saved}\n(Not converted: fetch with pdf_to_markdown true to read it here.)`
  try {
    const markdown = pdfToMarkdown(bytes)
    return `${saved}\n\n${markdown || 'No text could be extracted: it may be scanned images.'}`
  } catch (err) {
    return `${saved}\n\nIt could not be converted: ${(err as Error).message}`
  }
}

export default {
  name: 'fetch_url',
  description:
    'Fetch a web page or API over HTTP(S) with GET and return its text content (HTML is converted to plain text, PDFs to Markdown).',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Absolute http(s) URL' },
      max_chars: { type: 'integer', description: 'Maximum characters to return (default 8000)' },
      offset: { type: 'integer', description: 'Start this many characters into the content, to read what was cut off' },
      pdf_to_markdown: {
        type: 'boolean',
        description: 'When the URL is a PDF, convert it to Markdown so you can read it (default true). false only saves the file.'
      }
    },
    required: ['url']
  },
  defaults: { enabled: true, autoApprove: true },
  async run({ url, max_chars, offset, pdf_to_markdown }, { signal }) {
    const u = new URL(String(url))
    if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Only http and https URLs are supported')
    const res = await fetch(u, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
      headers: { 'User-Agent': 'OctoCoder/0.1 (desktop chatbot)' },
      redirect: 'follow'
    })
    const type = res.headers.get('content-type') ?? ''
    const bytes = Buffer.from(await res.arrayBuffer())
    let body: string
    if (bytes.subarray(0, 1024).includes('%PDF-') && (type.includes('pdf') || bytes.subarray(0, 5).toString('latin1') === '%PDF-')) {
      body = await readPdf(bytes, pdf_to_markdown !== false)
    } else {
      body = new TextDecoder().decode(bytes)
      if (type.includes('html')) body = htmlToText(body)
    }
    const start = clampInt(offset, 0, 0, body.length)
    const limit = clampInt(max_chars, 8000, 500, 50000)
    return `HTTP ${res.status} ${res.statusText}\nContent-Type: ${type}\nURL: ${res.url}\n\n${truncate(body.slice(start), limit)}`
  }
} satisfies ToolDefinition
