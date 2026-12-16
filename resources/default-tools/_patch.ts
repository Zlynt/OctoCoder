// Applies a unified diff with the system `patch` command. Files whose name starts with "_" are helpers, not tools.
//
// Models write diffs that are nearly right: line counts that do not add up, context lines that
// lost their leading space, headers they were told to leave out. normalizePatch fixes those so
// `patch` can do what it is good at: finding the hunk's place by its context, even when the line
// numbers are off. The patch runs on a temporary copy, so a failed (or half-applied) patch never
// touches the real file.

import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

interface Hunk {
  oldStart: number
  body: string[]
}

const HEADER = /^@@\s*-(\d+)(?:,\d+)?\s+\+\d+(?:,\d+)?\s*@@/

export function parseHunks(patch: string): Hunk[] {
  const lines = patch.replace(/\r\n/g, '\n').split('\n')
  const hunks: Hunk[] = []
  let current: { oldStart: number; body: { text: string; synthetic: boolean }[] } | undefined
  const finish = () => {
    if (!current) return
    // A patch ending in a newline leaves blank lines at the end; they are not context.
    while (current.body.length && current.body[current.body.length - 1].synthetic) current.body.pop()
    hunks.push({ oldStart: current.oldStart, body: current.body.map((b) => b.text) })
    current = undefined
  }
  let i = 0
  while (i < lines.length && !lines[i].startsWith('@@')) i++ // skip ```diff, "diff --git", ---/+++ headers
  for (; i < lines.length; i++) {
    const line = lines[i]
    if (line.startsWith('@@')) {
      finish()
      const m = HEADER.exec(line)
      current = { oldStart: m ? Number(m[1]) : 1, body: [] }
      // Code after the second @@ (function name) is ignored, like diff does.
    } else if (line.startsWith('```')) break
    else if (!current) continue
    else if (line.startsWith('\\') || line[0] === ' ' || line[0] === '+' || line[0] === '-') current.body.push({ text: line, synthetic: false })
    else if (line === '') current.body.push({ text: ' ', synthetic: true }) // blank context line that lost its space
    else current.body.push({ text: ` ${line}`, synthetic: false }) // context line that lost its space
  }
  finish()
  return hunks.filter((h) => h.body.some((l) => l[0] === '+' || l[0] === '-'))
}

const squash = (s: string) => s.replace(/\s+/g, ' ').trim()
const CONTEXT = 3

/**
 * Anchors each hunk in the file. `patch` takes a hunk with less context after than before to
 * belong at the end of the file (and the reverse for the start), and models often write one or two
 * context lines, so a perfectly good hunk would be rejected. So: find where the hunk's old lines
 * are in the file (ignoring whitespace differences), rewrite them with the file's own text, and
 * fill in up to three lines of context on each side from the file, without running into the
 * neighbouring hunks. Hunks that match nowhere are left alone, for `patch` to report.
 * @returns whether the file's whitespace differed from what the patch said
 */
export function realignHunks(original: string, hunks: Hunk[]): { whitespace: boolean } {
  const file = original.split('\n')
  if (file[file.length - 1] === '') file.pop()
  const normalized = file.map(squash)
  let whitespace = false

  // Where each hunk's old lines are (0-based line), or -1.
  const where = hunks.map((h) => {
    const wanted = h.body.filter((l) => l[0] === ' ' || l[0] === '-').map((l) => squash(l.slice(1)))
    if (!wanted.length) return -1
    let best = -1
    for (let start = 0; start + wanted.length <= file.length; start++) {
      if (!wanted.every((w, k) => normalized[start + k] === w)) continue
      if (best === -1 || Math.abs(start + 1 - h.oldStart) < Math.abs(best + 1 - h.oldStart)) best = start
    }
    return best
  })
  // Old-side line counts, taken before any padding.
  const lengths = hunks.map((h) => h.body.filter((l) => l[0] === ' ' || l[0] === '-').length)
  // Only pad context when the hunks are found in order; otherwise leave the arrangement to patch.
  const inOrder = where.every((w, i) => w !== -1 && (i === 0 || w >= where[i - 1] + lengths[i - 1]))

  hunks.forEach((h, idx) => {
    const pos = where[idx]
    if (pos === -1) return
    let k = 0
    h.body = h.body.map((l) => {
      if (l[0] !== ' ' && l[0] !== '-') return l
      const text = `${l[0]}${file[pos + k++]}`
      if (text !== l) whitespace = true
      return text
    })
    h.oldStart = pos + 1
    if (!inOrder) return

    const lead = h.body.findIndex((l) => l[0] !== ' ')
    const trail = h.body.length - 1 - h.body.findLastIndex((l) => l[0] !== ' ' && l[0] !== '\\')
    const lower = idx === 0 ? 0 : where[idx - 1] + lengths[idx - 1]
    const upper = idx === hunks.length - 1 ? file.length : where[idx + 1]
    const before = Math.min(Math.max(0, CONTEXT - lead), pos - lower)
    const end = pos + lengths[idx]
    const after = Math.min(Math.max(0, CONTEXT - trail), upper - end)
    if (before > 0) {
      h.body = [...file.slice(pos - before, pos).map((l) => ` ${l}`), ...h.body]
      h.oldStart = pos - before + 1
    }
    if (after > 0) h.body = [...h.body, ...file.slice(end, end + after).map((l) => ` ${l}`)]
  })
  return { whitespace }
}

/** The patch rewritten with correct hunk headers. Throws if it holds no change. */
export function normalizePatch(patch: string, name = 'file', original?: string): { text: string; whitespace: boolean } {
  const hunks = parseHunks(patch)
  const { whitespace } = original === undefined ? { whitespace: false } : realignHunks(original, hunks)
  if (!hunks.length)
    throw new Error(
      'The patch has no hunks. Write a unified diff: each hunk starts with "@@ -start,count +start,count @@", followed by lines that begin with " " (unchanged context), "-" (remove) or "+" (add).'
    )
  const out = [`--- a/${name}`, `+++ b/${name}`]
  let shift = 0
  for (const h of hunks) {
    const oldCount = h.body.filter((l) => l[0] === ' ' || l[0] === '-').length
    const newCount = h.body.filter((l) => l[0] === ' ' || l[0] === '+').length
    out.push(`@@ -${h.oldStart},${oldCount} +${Math.max(0, h.oldStart + shift)},${newCount} @@`, ...h.body)
    shift += newCount - oldCount
  }
  return { text: out.join('\n') + '\n', whitespace }
}

/** For a file that does not exist yet: the content, if the patch only adds lines. */
export function contentOfNewFilePatch(patch: string): string | undefined {
  const hunks = parseHunks(patch)
  if (!hunks.length) return undefined
  const lines: string[] = []
  for (const h of hunks) {
    for (const l of h.body) {
      if (l[0] === '+') lines.push(l.slice(1))
      else if (l[0] !== '\\') return undefined
    }
  }
  return lines.join('\n') + '\n'
}

function run(args: string[], cwd: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('patch', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' } })
    let output = ''
    child.stdout.on('data', (d) => (output += d))
    child.stderr.on('data', (d) => (output += d))
    const timer = setTimeout(() => child.kill(), 20000)
    child.on('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      reject(
        err.code === 'ENOENT'
          ? new Error('The "patch" command is not installed on this computer, so edit_file cannot work. Use write_file instead.')
          : err
      )
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, output: output.trim() })
    })
  })
}

export interface PatchResult {
  content: string
  /** Things worth telling the model: hunks found at another line, whitespace-insensitive matches. */
  notes: string[]
}

/** Applies a patch to text (LF line endings). Throws, with the reason, if any hunk does not apply. */
export async function applyPatch(original: string, patch: string): Promise<PatchResult> {
  normalizePatch(patch) // fail early, before any files are made, if the patch has no hunks
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'octocoder-patch-'))
  try {
    const target = path.join(dir, 'file')
    const patchFile = path.join(dir, 'change.diff')
    const rejects = path.join(dir, 'file.rej')

    // First with each hunk anchored in the file; then exactly as the model wrote it.
    const attempts: { label?: string; text: string }[] = []
    const anchored = normalizePatch(patch, 'file', original)
    attempts.push({
      label: anchored.whitespace ? 'The context matched the file ignoring differences in whitespace.' : undefined,
      text: anchored.text
    })
    const asWritten = normalizePatch(patch, 'file').text
    if (asWritten !== anchored.text) attempts.push({ text: asWritten })
    let failure = ''
    for (const attempt of attempts) {
      await fs.writeFile(target, original)
      await fs.writeFile(patchFile, attempt.text)
      await fs.rm(rejects, { force: true })
      const { code, output } = await run(['-u', '-t', '-F', '2', '-r', rejects, '-i', patchFile, 'file'], dir)
      if (code === 0) {
        const notes = output
          .split('\n')
          .filter((l) => /^Hunk #\d+ succeeded at \d+ \((offset|fuzz)/.test(l))
          .map((l) => l.replace(/^Hunk #(\d+) succeeded at (\d+) /, 'Hunk $1 applied at line $2 '))
        if (attempt.label) notes.push(attempt.label)
        return { content: await fs.readFile(target, 'utf8'), notes }
      }
      if (!failure) {
        const rej = await fs.readFile(rejects, 'utf8').catch(() => '')
        failure = [output, rej && `Rejected:\n${rej.trim().slice(0, 1500)}`].filter(Boolean).join('\n\n')
        if (/reversed|previously applied/i.test(output)) failure += '\n\nThis change may already be applied.'
      }
    }
    throw new Error(
      `The patch did not apply, so the file was not changed.\n\n${failure.slice(0, 2500)}\n\nRead the file again with read_file and send a new patch. Lines starting with " " (context) and "-" must match the file exactly, including indentation.`
    )
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}
