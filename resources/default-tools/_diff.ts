// Unified diffs for previews. Files whose name starts with "_" are helpers, not tools.

export function splitLines(text: string): string[] {
  if (!text) return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

interface Op {
  t: ' ' | '-' | '+'
  line: string
}

const MAX_CELLS = 4_000_000

/** Edit script for the part of two files between their common start and end. */
function middleOps(a: string[], b: string[]): Op[] {
  const n = a.length
  const m = b.length
  if (n === 0) return b.map((line) => ({ t: '+', line }))
  if (m === 0) return a.map((line) => ({ t: '-', line }))
  // Too big for the table: show everything as replaced.
  if (n * m > MAX_CELLS) return [...a.map((line): Op => ({ t: '-', line })), ...b.map((line): Op => ({ t: '+', line }))]

  const w = m + 1
  const lcs = new Uint32Array((n + 1) * w)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * w + j] = a[i] === b[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1])
    }
  }
  const ops: Op[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ t: ' ', line: a[i] })
      i++
      j++
    } else if (lcs[(i + 1) * w + j] >= lcs[i * w + j + 1]) ops.push({ t: '-', line: a[i++] })
    else ops.push({ t: '+', line: b[j++] })
  }
  while (i < n) ops.push({ t: '-', line: a[i++] })
  while (j < m) ops.push({ t: '+', line: b[j++] })
  return ops
}

/** A unified diff (like `diff -u`), or "" when the texts are equal. */
export function unifiedDiff(oldText: string, newText: string, oldName: string, newName: string, context = 3): string {
  const a = splitLines(oldText)
  const b = splitLines(newText)

  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  if (start === a.length && start === b.length) return ''

  // Only the lines around the change are needed: some context before, the changed middle, some after.
  const before = Math.min(context, start)
  const ops: Op[] = []
  for (let i = start - before; i < start; i++) ops.push({ t: ' ', line: a[i] })
  ops.push(...middleOps(a.slice(start, endA), b.slice(start, endB)))
  const after = Math.min(context, a.length - endA)
  for (let i = 0; i < after; i++) ops.push({ t: ' ', line: a[endA + i] })

  // Line numbers (1-based) at the start of each op.
  const oldAt: number[] = []
  const newAt: number[] = []
  let o = start - before + 1
  let n = start - before + 1
  for (const op of ops) {
    oldAt.push(o)
    newAt.push(n)
    if (op.t !== '+') o++
    if (op.t !== '-') n++
  }

  const ranges: [number, number][] = []
  ops.forEach((op, i) => {
    if (op.t === ' ') return
    const from = Math.max(0, i - context)
    const to = Math.min(ops.length, i + context + 1)
    const last = ranges[ranges.length - 1]
    if (last && from <= last[1]) last[1] = Math.max(last[1], to)
    else ranges.push([from, to])
  })

  const out = [`--- ${oldName}`, `+++ ${newName}`]
  for (const [from, to] of ranges) {
    const slice = ops.slice(from, to)
    const oldCount = slice.filter((op) => op.t !== '+').length
    const newCount = slice.filter((op) => op.t !== '-').length
    const oldStart = oldCount ? oldAt[from] : oldAt[from] - 1
    const newStart = newCount ? newAt[from] : newAt[from] - 1
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    for (const op of slice) out.push(op.t + op.line)
  }
  return out.join('\n') + '\n'
}

export function diffStats(diff: string): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++
    else if (line.startsWith('-') && !line.startsWith('---')) removed++
  }
  return { added, removed }
}

/** Keeps a preview to a size the chat can show. */
export function limitDiff(diff: string, maxLines = 400): string {
  const lines = diff.split('\n')
  if (lines.length <= maxLines) return diff
  return lines.slice(0, maxLines).join('\n') + `\n… ${lines.length - maxLines} more lines`
}
