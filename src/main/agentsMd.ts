// AGENTS.md support: project instructions for agents (https://agents.md).
// Collects AGENTS.md from the workspace folder and its parents up to the repository root
// (the nearest folder containing .git), outermost first, so nested files refine the root one.

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const MAX_BYTES = 32 * 1024

export interface AgentsMdFile {
  path: string
  content: string
}

export function readAgentsMd(workspaceDir: string): AgentsMdFile[] {
  const start = path.resolve(workspaceDir)
  const dirs: string[] = []
  let dir = start
  // Walk up until the repo root; outside a repo only the workspace folder itself is used.
  for (;;) {
    dirs.push(dir)
    if (fs.existsSync(path.join(dir, '.git'))) break
    const parent = path.dirname(dir)
    if (parent === dir || dir === os.homedir()) {
      dirs.splice(1) // no repository found: workspace folder only
      break
    }
    dir = parent
  }

  const files: AgentsMdFile[] = []
  for (const d of dirs.reverse()) {
    const file = path.join(d, 'AGENTS.md')
    try {
      const stat = fs.statSync(file)
      if (!stat.isFile()) continue
      let content = fs.readFileSync(file, 'utf8')
      if (Buffer.byteLength(content) > MAX_BYTES) content = content.slice(0, MAX_BYTES) + '\n\n[... truncated]'
      if (content.trim()) files.push({ path: file, content: content.trim() })
    } catch {
      // not present
    }
  }
  return files
}

export function formatAgentsMd(files: AgentsMdFile[]): string {
  if (!files.length) return ''
  const parts = files.map((f) => `<agents_md path="${f.path}">\n${f.content}\n</agents_md>`)
  return `\n\n# Project instructions (AGENTS.md)\nFollow these instructions from the project's AGENTS.md files. More deeply nested files take precedence.\n\n${parts.join('\n\n')}`
}
