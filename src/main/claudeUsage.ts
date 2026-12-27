// What is left of the Claude Code plan. The CLI's own /usage command tells it: it runs locally, so it
// costs no tokens, and OctoCoder never touches the sign-in credentials.

import { execFile } from 'node:child_process'
import os from 'node:os'
import type { ClaudeUsage, ClaudeUsageWindow } from '@shared/types'

/** Readings younger than this are reused. */
const FRESH_MS = 60_000

/** "Current session: 74% used · … · resets Dec 27 at 8:20pm (Atlantic/Madeira)", one line per limit. */
export function parseUsage(text: string): ClaudeUsageWindow[] {
  return text.split('\n').flatMap((line) => {
    const m = /^Current (session|week)(?: \(([^)]*)\))?:\s*(\d+(?:\.\d+)?)% used(?:.*?\bresets\s+(.+))?/i.exec(line.trim())
    if (!m) return []
    const window: ClaudeUsageWindow = {
      kind: m[1].toLowerCase() as ClaudeUsageWindow['kind'],
      used: Math.min(100, Math.round(Number(m[3])))
    }
    if (m[2] && !/^all models$/i.test(m[2])) window.model = m[2].replace(/\s+only$/i, '')
    if (m[4]) window.resets = m[4].trim()
    return [window]
  })
}

function read(command: string): Promise<ClaudeUsage> {
  return new Promise((resolve) => {
    const child = execFile(
      command,
      // No saved session and none of the user's MCP servers: it only asks for the numbers.
      ['-p', '/usage', '--output-format', 'json', '--no-session-persistence', '--strict-mcp-config'],
      { cwd: os.tmpdir(), timeout: 30000, env: process.env },
      (err, stdout, stderr) => {
        let result = ''
        try {
          result = String(JSON.parse(stdout).result ?? '')
        } catch {
          // not JSON: reported below
        }
        const windows = parseUsage(result)
        if (windows.length) return resolve({ windows })
        const missing = (err as NodeJS.ErrnoException | null)?.code === 'ENOENT'
        resolve({
          windows,
          error: missing ? `"${command}" was not found.` : (result || stderr || err?.message || 'No usage was reported.').trim().slice(0, 300)
        })
      }
    )
    child.stdin?.end()
  })
}

let last: { command: string; at: number; usage: Promise<ClaudeUsage> } | undefined
let reading = false

/** The limits of the signed-in account. Calls made while one is being read share its answer. */
export function claudeCodeUsage(path: string, force = false): Promise<ClaudeUsage> {
  const command = path.trim() || 'claude'
  if (last?.command === command && (reading || (!force && Date.now() - last.at < FRESH_MS))) return last.usage
  reading = true
  const usage = read(command).finally(() => (reading = false))
  last = { command, at: Date.now(), usage }
  return usage
}
