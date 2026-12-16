import fs from 'node:fs/promises'
import path from 'node:path'
import type { ToolDefinition } from './octocoder'
import { clampInt } from './_util'
import { globToRegExp, listFiles } from './_files'

const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_LINE = 300

const clip = (s: string) => (s.length > MAX_LINE ? `${s.slice(0, MAX_LINE)}…` : s)

export default {
  name: 'grep',
  description:
    'Search file contents with a regular expression (JavaScript syntax). Respects .gitignore inside a git repository, and skips node_modules, dist and similar folders elsewhere; binary and very large files are skipped. Output modes: "content" (matching lines as path:line: text), "files" (only the paths), "count" (matches per file).',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regular expression to search for' },
      path: { type: 'string', description: 'File or folder to search (default: the workspace folder)' },
      glob: { type: 'string', description: 'Only search files matching this glob, e.g. "*.ts" or "src/**/*.tsx"' },
      case_insensitive: { type: 'boolean', description: 'Ignore case (default false)' },
      output_mode: { type: 'string', enum: ['content', 'files', 'count'], description: 'What to return (default "content")' },
      context: { type: 'integer', description: 'Lines of context around each match, for "content" mode (default 0)' },
      limit: { type: 'integer', description: 'Maximum lines (or files) to return (default 200)' }
    },
    required: ['pattern']
  },
  defaults: { enabled: true, autoApprove: true },
  readOnly: true,
  async run(args, { resolvePath, signal }) {
    const root = resolvePath(args.path)
    let re: RegExp
    try {
      re = new RegExp(String(args.pattern), args.case_insensitive ? 'i' : '')
    } catch (err) {
      throw new Error(`Invalid regular expression: ${(err as Error).message}`)
    }
    const mode = args.output_mode === 'files' || args.output_mode === 'count' ? args.output_mode : 'content'
    const context = clampInt(args.context, 0, 0, 10)
    const limit = clampInt(args.limit, 200, 1, 2000)

    const stat = await fs.stat(root)
    let base = root
    let files: string[]
    if (stat.isFile()) {
      base = path.dirname(root)
      files = [path.basename(root)]
    } else {
      files = await listFiles(root, signal)
      if (args.glob) {
        const g = globToRegExp(String(args.glob))
        files = files.filter((f) => g.test(f))
      }
    }

    const out: string[] = []
    let emitted = 0
    let totalMatches = 0
    let filesWithMatches = 0
    let truncated = false

    for (const rel of files) {
      if (signal.aborted) break
      if (emitted >= limit) {
        truncated = true
        break
      }
      let buf: Buffer
      try {
        const abs = path.join(base, rel)
        const st = await fs.stat(abs)
        if (!st.isFile() || st.size > MAX_FILE_BYTES) continue
        buf = await fs.readFile(abs)
      } catch {
        continue
      }
      if (buf.subarray(0, 8000).includes(0)) continue
      const lines = buf.toString('utf8').split(/\r?\n/)
      const hits: number[] = []
      for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) hits.push(i)
      if (!hits.length) continue
      filesWithMatches++
      totalMatches += hits.length

      if (mode === 'files') {
        out.push(rel)
        emitted++
      } else if (mode === 'count') {
        out.push(`${rel}: ${hits.length}`)
        emitted++
      } else {
        let lastShown = -1
        for (const h of hits) {
          if (emitted >= limit) {
            truncated = true
            break
          }
          const from = Math.max(h - context, lastShown + 1)
          const to = Math.min(lines.length - 1, h + context)
          if (context && lastShown !== -1 && from > lastShown + 1) out.push('--')
          for (let i = from; i <= to; i++) {
            out.push(`${rel}${i === h ? ':' : '-'}${i + 1}${i === h ? ':' : '-'} ${clip(lines[i])}`)
            emitted++
          }
          lastShown = Math.max(lastShown, to)
        }
      }
    }

    if (!out.length) return `No matches for /${args.pattern}/ in ${root}`
    const summary = `${totalMatches} match${totalMatches === 1 ? '' : 'es'} in ${filesWithMatches} file${filesWithMatches === 1 ? '' : 's'}`
    if (truncated) out.push(`… output limited to ${limit}; narrow the search with path or glob, or raise the limit`)
    return `${summary}:\n${out.join('\n')}`
  }
} satisfies ToolDefinition
