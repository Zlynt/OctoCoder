import type { ToolDefinition } from './octocoder'

/** Longest single wait. For longer waits the model can call the tool again. */
const MAX_SECONDS = 600

export default {
  name: 'sleep',
  description:
    'Wait for a number of seconds before continuing, e.g. for a build, deploy, download or page to finish, or before ' +
    `checking something again. At most ${MAX_SECONDS} seconds per call (call again to wait longer). ` +
    'The user can stop the wait at any time. Do not use it to pass the time when there is nothing to wait for.',
  parameters: {
    type: 'object',
    properties: {
      seconds: { type: 'number', description: `How long to wait, in seconds (0.1 to ${MAX_SECONDS})` },
      reason: { type: 'string', description: 'What you are waiting for (shown to the user)' }
    },
    required: ['seconds']
  },
  defaults: { enabled: true, autoApprove: true },
  async run({ seconds, reason }, { signal }) {
    const wanted = Number(seconds)
    if (!Number.isFinite(wanted) || wanted <= 0) throw new Error('"seconds" must be a number above 0')
    const ms = Math.round(Math.min(Math.max(wanted, 0.1), MAX_SECONDS) * 1000)
    const started = Date.now()
    await new Promise<void>((resolve) => {
      if (signal.aborted) return resolve()
      const timer = setTimeout(done, ms)
      signal.addEventListener('abort', done, { once: true })
      function done() {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
    })
    const waited = ((Date.now() - started) / 1000).toFixed(1)
    if (signal.aborted) return `Stopped by the user after ${waited} s.`
    const capped = wanted > MAX_SECONDS ? ` (capped at ${MAX_SECONDS} s; call again to wait longer)` : ''
    return `Waited ${waited} s${capped}${reason ? ` for: ${String(reason)}` : ''}.`
  }
} satisfies ToolDefinition
