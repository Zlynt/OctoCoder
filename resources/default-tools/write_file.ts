import fs from 'node:fs/promises'
import path from 'node:path'
import type { ToolDefinition } from './octocoder'
import { limitDiff, unifiedDiff } from './_diff'

async function readIfExists(file: string): Promise<string | null> {
  try {
    const buf = await fs.readFile(file)
    return buf.subarray(0, 8000).includes(0) ? '\0' : buf.toString('utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

const label = (workspaceDir: string, file: string) => {
  const rel = path.relative(workspaceDir, file)
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file
}

export default {
  name: 'write_file',
  description:
    'Create a text file, or replace one completely (parent folders are created). To change part of an existing file use edit_file instead. An existing file must be read with read_file first. Relative paths are resolved against the workspace folder.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path' },
      content: { type: 'string', description: 'Full text content to write' },
      append: { type: 'boolean', description: 'Append instead of overwriting (default false)' }
    },
    required: ['path', 'content']
  },
  defaults: { enabled: true, autoApprove: false },
  backsUp: true,
  async preview({ path: p, content, append }, { resolvePath, workspaceDir, files }) {
    const file = resolvePath(p)
    const text = String(content ?? '')
    const old = await readIfExists(file)
    if (old === '\0') return undefined // binary: no diff
    if (old !== null && !append) {
      const why = await files.checkEditable(file)
      if (why) throw new Error(why)
    }
    const name = label(workspaceDir, file)
    const next = append ? (old ?? '') + text : text
    return limitDiff(unifiedDiff(old ?? '', next, old === null ? '/dev/null' : `a/${name}`, `b/${name}`))
  },
  async run({ path: p, content, append }, { resolvePath, files }) {
    const file = resolvePath(p)
    const text = String(content ?? '')
    const existed = (await readIfExists(file)) !== null
    if (existed && !append) {
      const why = await files.checkEditable(file)
      if (why) throw new Error(why)
    }
    await files.backup(file)
    await fs.mkdir(path.dirname(file), { recursive: true })
    if (append) await fs.appendFile(file, text, 'utf8')
    else await fs.writeFile(file, text, 'utf8')
    await files.markRead(file)
    return `${append ? 'Appended' : existed ? 'Overwrote' : 'Created'} ${file} (${Buffer.byteLength(text)} bytes written)`
  }
} satisfies ToolDefinition
