import fs from 'node:fs/promises'
import path from 'node:path'
import type { ToolDefinition } from './octocoder'
import { clampInt } from './_util'
import { globToRegExp, listFiles } from './_files'

export default {
  name: 'glob',
  description:
    'Find files by name pattern, newest first. Patterns: "*" (any characters except /), "**" (any folders), "?", "[abc]", "{a,b}". A pattern without "/" matches the file name in any folder ("*.ts"); "src/**/*.test.ts" is anchored. Respects .gitignore inside a git repository, and skips node_modules, dist and similar folders elsewhere.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Glob pattern, e.g. "**/*.tsx" or "src/**/index.{ts,js}"' },
      path: { type: 'string', description: 'Folder to search (default: the workspace folder)' },
      limit: { type: 'integer', description: 'Maximum files to return (default 200)' }
    },
    required: ['pattern']
  },
  defaults: { enabled: true, autoApprove: true },
  readOnly: true,
  async run({ pattern, path: p, limit }, { resolvePath, signal }) {
    const root = resolvePath(p)
    const stat = await fs.stat(root)
    if (!stat.isDirectory()) throw new Error(`${root} is not a folder`)
    const re = globToRegExp(String(pattern))
    const matches = (await listFiles(root, signal)).filter((f) => re.test(f))
    if (!matches.length) return `No files match "${pattern}" in ${root}`

    const dated = await Promise.all(
      matches.slice(0, 5000).map(async (f) => {
        try {
          return { f, t: (await fs.stat(path.join(root, f))).mtimeMs }
        } catch {
          return null // listed by git but deleted
        }
      })
    )
    const files = dated.filter((x): x is { f: string; t: number } => !!x).sort((a, b) => b.t - a.t)
    const max = clampInt(limit, 200, 1, 2000)
    const lines = files.slice(0, max).map((x) => x.f)
    if (files.length > max) lines.push(`… and ${files.length - max} more (narrow the pattern or raise the limit)`)
    return `${files.length} file${files.length === 1 ? '' : 's'} in ${root}:\n${lines.join('\n')}`
  }
} satisfies ToolDefinition
