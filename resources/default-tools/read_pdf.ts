import fs from 'node:fs/promises'
import path from 'node:path'
import type { ToolDefinition } from './octocoder'
import { extractPdfPages } from './_pdf'

const MAX_BYTES = 100 * 1024 * 1024
const MAX_CHARS = 100_000

/** Parses "3", "2-5" or "1,3,7-9" into sorted page numbers within 1..total. */
function parsePages(spec: string, total: number): number[] {
  const set = new Set<number>()
  for (const part of spec.split(',')) {
    const m = /^\s*(\d+)\s*(?:-\s*(\d+))?\s*$/.exec(part)
    if (!m) throw new Error(`Invalid pages "${spec}". Use e.g. "3", "2-5" or "1,3,7-9".`)
    const a = Number(m[1])
    const b = m[2] ? Number(m[2]) : a
    for (let i = Math.max(1, a); i <= Math.min(total, b); i++) set.add(i)
  }
  if (!set.size) throw new Error(`The PDF has ${total} pages; none of "${spec}" exist.`)
  return [...set].sort((x, y) => x - y)
}

export default {
  name: 'read_pdf',
  description:
    'Extract the text of a PDF file, page by page (each page starts with "--- Page N of M ---"). Use "pages" (e.g. "1-5") to read part of a long document. Only the text layer is read: scanned PDFs that are pictures of pages give no text, and tables or multi-column layouts may come out in a jumbled order. Relative paths are resolved against the workspace folder.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path of the PDF file' },
      pages: { type: 'string', description: 'Pages to read, like "3", "2-5" or "1,3,7-9" (default: all, up to a size limit)' }
    },
    required: ['path']
  },
  defaults: { enabled: true, autoApprove: true },
  readOnly: true,
  async run({ path: p, pages }, { resolvePath }) {
    const file = resolvePath(p)
    const stat = await fs.stat(file)
    if (stat.isDirectory()) throw new Error(`${file} is a folder. Use list_directory to see what is in it.`)
    if (stat.size > MAX_BYTES) throw new Error(`The PDF is too large (${stat.size} bytes, the limit is ${MAX_BYTES})`)
    const buf = await fs.readFile(file)
    if (path.extname(file).toLowerCase() !== '.pdf' && buf.subarray(0, 5).toString('latin1') !== '%PDF-') {
      throw new Error('The file is not a PDF. Use read_file for text files.')
    }
    const all = extractPdfPages(buf)
    if (!all.length) throw new Error('The PDF has no pages')
    if (!all.some((t) => t.trim())) {
      throw new Error(`No text could be extracted from the PDF (${all.length} pages). It may be scanned images, or use an unsupported encoding.`)
    }
    const wanted = pages ? parsePages(String(pages), all.length) : all.map((_, i) => i + 1)
    const out: string[] = []
    let chars = 0
    let last = 0
    for (const n of wanted) {
      const block = `--- Page ${n} of ${all.length} ---\n${all[n - 1] || '(no text on this page)'}`
      if (chars > 0 && chars + block.length > MAX_CHARS) break
      out.push(block)
      chars += block.length
      last = n
    }
    if (last < wanted[wanted.length - 1]) out.push(`[output cut off after page ${last}; call read_pdf again with pages "${last + 1}-${wanted[wanted.length - 1]}" to continue]`)
    return out.join('\n\n')
  }
} satisfies ToolDefinition
