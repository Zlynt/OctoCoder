import fs from 'node:fs/promises'
import path from 'node:path'
import type { ToolDefinition } from './octocoder'
import { clampInt } from './_util'

const MAX_BYTES = 50 * 1024 * 1024
const MAX_LINE = 2000
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])
const MAX_IMAGE_BYTES = 25 * 1024 * 1024

export default {
  name: 'read_file',
  description:
    'Read a UTF-8 text file, or look at an image file (PNG, JPEG, GIF, WebP: you receive the picture itself, if the model can see images). Every line is shown with its line number (as "   12<tab>text"; the number is not part of the file). Returns up to 2000 lines starting at "offset"; for longer files call again with a later offset. Relative paths are resolved against the workspace folder. You must read a file before editing or overwriting it.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path' },
      offset: { type: 'integer', description: 'Line to start at, counting from 1 (default 1)' },
      limit: { type: 'integer', description: 'Maximum number of lines to return (default 2000)' }
    },
    required: ['path']
  },
  defaults: { enabled: true, autoApprove: true },
  readOnly: true,
  async run({ path: p, offset, limit }, { resolvePath, files }) {
    const file = resolvePath(p)
    const stat = await fs.stat(file)
    if (stat.isDirectory()) throw new Error(`${file} is a folder. Use list_directory to see what is in it.`)
    if (IMAGE_EXTENSIONS.has(path.extname(file).toLowerCase())) {
      if (stat.size > MAX_IMAGE_BYTES) throw new Error(`The image is too large (${stat.size} bytes, the limit is ${MAX_IMAGE_BYTES})`)
      // Returning images makes OctoCoder show them in the chat and send them to the model with the result.
      const data = (await fs.readFile(file)).toString('base64')
      return { text: `Image file ${file} (${stat.size} bytes).`, images: [{ data }] }
    }
    if (stat.size > MAX_BYTES) throw new Error(`The file is too large to read (${stat.size} bytes)`)
    const buf = await fs.readFile(file)
    if (buf.subarray(0, 8000).includes(0)) throw new Error('The file appears to be binary')
    await files.markRead(file)

    const text = buf.toString('utf8')
    if (!text) return '(the file is empty)'
    const lines = text.split(/\r?\n/)
    if (lines[lines.length - 1] === '') lines.pop()

    const start = clampInt(offset, 1, 1, Number.MAX_SAFE_INTEGER)
    const count = clampInt(limit, 2000, 1, 10000)
    if (start > lines.length) throw new Error(`The offset ${start} is past the end of the file, which has ${lines.length} lines`)
    const end = Math.min(lines.length, start - 1 + count)

    const width = String(end).length
    const out: string[] = []
    for (let i = start - 1; i < end; i++) {
      const line = lines[i].length > MAX_LINE ? `${lines[i].slice(0, MAX_LINE)}… [line cut off, ${lines[i].length} characters]` : lines[i]
      out.push(`${String(i + 1).padStart(Math.max(width, 5))}\t${line}`)
    }
    if (end < lines.length) out.push(`[showing lines ${start}-${end} of ${lines.length}; call read_file again with offset ${end + 1} to continue]`)
    return out.join('\n')
  }
} satisfies ToolDefinition
