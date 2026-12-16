// Listing and matching files, for grep and glob. Files whose name starts with "_" are helpers, not tools.

import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'

const SKIPPED_DIRS = new Set([
  '.git', 'node_modules', '.hg', '.svn', 'dist', 'out', 'build', '.next', '.nuxt', '.cache', '.turbo',
  'coverage', '__pycache__', '.venv', 'venv', 'target', '.idea', '.gradle'
])
const MAX_FILES = 200_000

/**
 * Every file under a folder, as paths relative to it with "/" separators. Inside a git repository
 * this is what git knows (tracked and untracked, minus ignored files); elsewhere the folder is
 * walked, skipping the usual dependency and build folders.
 */
export async function listFiles(root: string, signal?: AbortSignal): Promise<string[]> {
  const viaGit = await new Promise<string[] | null>((resolve) => {
    execFile(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      { cwd: root, maxBuffer: 256 * 1024 * 1024, timeout: 30000, signal },
      (err, stdout) => resolve(err ? null : String(stdout).split('\0').filter(Boolean))
    )
  })
  if (viaGit) return [...new Set(viaGit)].slice(0, MAX_FILES)

  const out: string[] = []
  const walk = async (dir: string, rel: string): Promise<void> => {
    if (out.length >= MAX_FILES || signal?.aborted) return
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((x, y) => x.name.localeCompare(y.name))
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (!SKIPPED_DIRS.has(e.name)) await walk(path.join(dir, e.name), r)
      } else if (e.isFile() && e.name !== '.DS_Store') out.push(r)
    }
  }
  await walk(root, '')
  return out
}

/** Converts a glob (`**`, `*`, `?`, `[a-z]`, `{a,b}`) to a regular expression for a "/"-separated relative path. */
export function globToRegExp(glob: string): RegExp {
  let g = glob.trim().replace(/\\/g, '/')
  if (g.startsWith('./')) g = g.slice(2)
  if (g.startsWith('/')) g = g.slice(1)
  if (!g.includes('/')) g = `**/${g}` // "*.ts" means in any folder, like .gitignore
  return new RegExp(`^${convert(g)}$`)
}

function convert(g: string): string {
  let re = ''
  for (let i = 0; i < g.length; ) {
    const c = g[i]
    if (c === '*') {
      if (g[i + 1] === '*') {
        i += 2
        if (g[i] === '/') {
          re += '(?:.*/)?'
          i++
        } else re += '.*'
      } else {
        re += '[^/]*'
        i++
      }
    } else if (c === '?') {
      re += '[^/]'
      i++
    } else if (c === '[') {
      const close = g.indexOf(']', i + 2)
      if (close === -1) {
        re += '\\['
        i++
      } else {
        re += `[${g.slice(i + 1, close).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`
        i = close + 1
      }
    } else if (c === '{') {
      let depth = 0
      let close = -1
      for (let j = i; j < g.length; j++) {
        if (g[j] === '{') depth++
        else if (g[j] === '}' && --depth === 0) {
          close = j
          break
        }
      }
      if (close === -1) {
        re += '\\{'
        i++
      } else {
        const alts: string[] = []
        let level = 0
        let from = i + 1
        for (let j = i + 1; j < close; j++) {
          if (g[j] === '{') level++
          else if (g[j] === '}') level--
          else if (g[j] === ',' && level === 0) {
            alts.push(g.slice(from, j))
            from = j + 1
          }
        }
        alts.push(g.slice(from, close))
        re += `(?:${alts.map(convert).join('|')})`
        i = close + 1
      }
    } else {
      re += c.replace(/[.+^$()|\\/]/g, '\\$&')
      i++
    }
  }
  return re
}
