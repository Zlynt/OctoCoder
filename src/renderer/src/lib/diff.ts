// Diff text for display: colouring, counts, and a diff for Claude Code's edit tools,
// which arrive as old/new strings rather than as a diff.

export type DiffLineKind = 'add' | 'del' | 'hunk' | 'meta' | 'context'

export function diffLineKind(line: string): DiffLineKind {
  if (line.startsWith('+++') || line.startsWith('---')) return 'meta'
  if (line.startsWith('@@')) return 'hunk'
  if (line.startsWith('+')) return 'add'
  if (line.startsWith('-')) return 'del'
  return 'context'
}

export function diffCounts(diff: string): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of diff.split('\n')) {
    const k = diffLineKind(line)
    if (k === 'add') added++
    else if (k === 'del') removed++
  }
  return { added, removed }
}

const MAX_LINES = 300

function block(prefix: '+' | '-', text: unknown): string[] {
  if (typeof text !== 'string' || !text) return []
  const lines = text.replace(/\n$/, '').split('\n').map((l) => prefix + l)
  return lines.length > MAX_LINES ? [...lines.slice(0, MAX_LINES), `${prefix}… ${lines.length - MAX_LINES} more lines`] : lines
}

/** A diff for Claude Code's Edit, MultiEdit and Write calls (it applies them itself; this only shows them). */
export function claudeEditDiff(name: string, args: Record<string, unknown> | null): string | undefined {
  if (!args) return undefined
  const file = typeof args.file_path === 'string' ? args.file_path : undefined
  if (!file) return undefined
  const head = [`--- ${file}`, `+++ ${file}`]
  if (name === 'Edit') {
    return [...head, '@@ @@', ...block('-', args.old_string), ...block('+', args.new_string)].join('\n')
  }
  if (name === 'MultiEdit' && Array.isArray(args.edits)) {
    const body = (args.edits as Array<Record<string, unknown>>).flatMap((e) => ['@@ @@', ...block('-', e?.old_string), ...block('+', e?.new_string)])
    return [...head, ...body].join('\n')
  }
  if (name === 'Write') return [...head, '@@ new content @@', ...block('+', args.content)].join('\n')
  return undefined
}
