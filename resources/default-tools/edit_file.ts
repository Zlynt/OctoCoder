import fs from 'node:fs/promises'
import path from 'node:path'
import type { ToolContext, ToolDefinition } from './octocoder'
import { diffStats, limitDiff, unifiedDiff } from './_diff'
import { applyPatch, contentOfNewFilePatch } from './_patch'

interface Prepared {
  file: string
  name: string
  /** Content before and after, with LF line endings. */
  before: string
  after: string
  eol: string
  notes: string[]
  isNew: boolean
}

async function prepare(args: Record<string, any>, ctx: ToolContext): Promise<Prepared> {
  const file = ctx.resolvePath(args.path)
  const patch = String(args.patch ?? '')
  if (!patch.trim()) throw new Error('"patch" is empty')

  const rel = path.relative(ctx.workspaceDir, file)
  const name = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file

  let raw: string | null = null
  try {
    const buf = await fs.readFile(file)
    if (buf.subarray(0, 8000).includes(0)) throw new Error('The file appears to be binary')
    raw = buf.toString('utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }

  if (raw === null) {
    const created = contentOfNewFilePatch(patch)
    if (created === undefined) throw new Error(`${file} does not exist. To create a file use write_file (or a patch with only "+" lines).`)
    return { file, name, before: '', after: created, eol: '\n', notes: [], isNew: true }
  }

  const why = await ctx.files.checkEditable(file)
  if (why) throw new Error(why)

  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  const before = raw.replace(/\r\n/g, '\n')
  const { content, notes } = await applyPatch(before, patch)
  return { file, name, before, after: content, eol, notes, isNew: false }
}

export default {
  name: 'edit_file',
  description: [
    'Change an existing file by applying a unified diff, like the output of `diff -u`, with the system `patch` command. Use it for any change to part of a file (write_file replaces the whole file). Read the file with read_file first.',
    'Patch format: one or more hunks. Each starts with a line "@@ -start,count +start,count @@" and is followed by lines that begin with " " (a space: unchanged context), "-" (remove this line) or "+" (add this line). Do not write ---/+++ file header lines.',
    'Give about 3 lines of unchanged context before and after each change. Context and "-" lines must match the file exactly, including indentation. Line numbers may be a little off, the context decides where the change goes. All hunks apply or none do.',
    'Example:\n@@ -10,6 +10,7 @@\n function add(a, b) {\n-  return a + b\n+  const sum = a + b\n+  return sum\n }'
  ].join('\n\n'),
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File to change' },
      patch: { type: 'string', description: 'The unified diff hunks to apply' }
    },
    required: ['path', 'patch']
  },
  defaults: { enabled: true, autoApprove: false },
  backsUp: true,
  async preview(args, ctx) {
    const p = await prepare(args, ctx)
    return limitDiff(unifiedDiff(p.before, p.after, p.isNew ? '/dev/null' : `a/${p.name}`, `b/${p.name}`))
  },
  async run(args, ctx) {
    const p = await prepare(args, ctx)
    if (p.after === p.before && !p.isNew) throw new Error('The patch made no change to the file. It may already be applied, or its "-" and "+" lines are identical.')
    await ctx.files.backup(p.file)
    await fs.mkdir(path.dirname(p.file), { recursive: true })
    await fs.writeFile(p.file, p.eol === '\r\n' ? p.after.replace(/\n/g, '\r\n') : p.after, 'utf8')
    await ctx.files.markRead(p.file)
    const { added, removed } = diffStats(unifiedDiff(p.before, p.after, 'a', 'b'))
    return [`${p.isNew ? 'Created' : 'Edited'} ${p.name}: +${added} -${removed} lines.`, ...p.notes].join('\n')
  }
} satisfies ToolDefinition
