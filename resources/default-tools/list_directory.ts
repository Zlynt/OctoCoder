import fs from 'node:fs/promises'
import path from 'node:path'
import type { ToolDefinition } from './octocoder'

export default {
  name: 'list_directory',
  description: 'List the files and folders in a directory. Relative paths are resolved against the workspace folder.',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string', description: 'Directory path (default: the workspace folder)' } }
  },
  defaults: { enabled: true, autoApprove: true },
  async run({ path: p }, { resolvePath }) {
    const dir = resolvePath(p)
    const entries = await fs.readdir(dir, { withFileTypes: true })
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    const lines: string[] = []
    for (const e of entries.slice(0, 500)) {
      if (e.isDirectory()) {
        lines.push(`${e.name}/`)
        continue
      }
      let size = ''
      try {
        size = ` (${(await fs.stat(path.join(dir, e.name))).size} bytes)`
      } catch {
        // broken symlink etc.
      }
      lines.push(`${e.name}${size}`)
    }
    if (entries.length > 500) lines.push(`... and ${entries.length - 500} more`)
    return `${dir}\n${lines.join('\n') || '(empty)'}`
  }
} satisfies ToolDefinition
