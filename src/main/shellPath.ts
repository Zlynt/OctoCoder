// Apps launched from the macOS Dock/Finder (or a Linux desktop launcher) get a minimal
// PATH, so commands like `npx`, `uvx` or `docker` used by MCP servers and run_command
// are not found. Ask the user's login shell for its PATH once and adopt it.

import { execFile } from 'node:child_process'
import { expandHome } from './tools'

let pending: Promise<void> | null = null

export function loadShellPath(): Promise<void> {
  if (process.platform === 'win32') return Promise.resolve()
  pending ??= new Promise<void>((resolve) => {
    const shell = process.env.SHELL || '/bin/zsh'
    const marker = '__OCTO_PATH__'
    execFile(
      shell,
      ['-ilc', `printf '${marker}%s${marker}' "$PATH"`],
      { timeout: 5000, env: { ...process.env, DISABLE_AUTO_UPDATE: 'true' } },
      (err, stdout) => {
        const match = !err && new RegExp(`${marker}(.*)${marker}`).exec(stdout)
        if (match && match[1]) {
          const merged = new Set([...match[1].split(':'), ...(process.env.PATH ?? '').split(':')])
          // macOS adds a literal "~/.dotnet/tools": shells expand it, but starting a program does not.
          process.env.PATH = [...merged].filter(Boolean).map(expandHome).join(':')
        }
        resolve()
      }
    )
  })
  return pending
}
