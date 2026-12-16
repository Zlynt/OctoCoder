import { exec } from 'node:child_process'
import type { ToolDefinition } from './octocoder'
import { truncate } from './_util'

export default {
  name: 'run_command',
  description:
    "Run a shell command on the user's computer and return its exit code, stdout and stderr. Runs in the workspace folder unless cwd is given. Times out after 60 seconds.",
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The shell command to run' },
      cwd: { type: 'string', description: 'Working directory (default: the workspace folder)' }
    },
    required: ['command']
  },
  defaults: { enabled: true, autoApprove: false },
  run({ command, cwd }, { resolvePath, signal }) {
    return new Promise<string>((resolve) => {
      exec(
        String(command),
        {
          cwd: resolvePath(cwd),
          timeout: 60000,
          maxBuffer: 10 * 1024 * 1024,
          shell: process.platform === 'win32' ? undefined : process.env.SHELL || '/bin/sh',
          signal
        },
        (err, stdout, stderr) => {
          let code: number | string = 0
          if (err) {
            const e = err as Error & { code?: number | string; killed?: boolean }
            code = typeof e.code === 'number' ? e.code : e.killed ? 'killed (timeout or cancelled)' : e.message
          }
          resolve(
            `exit_code: ${code}\n\nstdout:\n${truncate(String(stdout), 15000) || '(empty)'}\n\nstderr:\n${truncate(String(stderr), 8000) || '(empty)'}`
          )
        }
      )
    })
  }
} satisfies ToolDefinition
