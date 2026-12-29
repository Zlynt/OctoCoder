// Waiting out the Claude Code or Codex usage limit (Settings → Servers → "Continue after the usage limit resets").

/** A Claude Code or Codex run that ended because the plan's limit was reached. */
export class UsageLimitError extends Error {
  constructor(
    message: string,
    /** When the limit starts over (ms since epoch), if the CLI said. */
    readonly resetsAt?: number
  ) {
    super(message)
  }
}

/** How the CLI words it, for when it sends no rate_limit_event. */
const LIMIT_TEXT = /usage limit reached|hit your (?:session|weekly|usage|[\w ]+ )?limit/i
/** Without a reset time, try again this often. */
const RETRY_MS = 15 * 60_000
/** A little after the reset, so the first request is not refused. */
const MARGIN_MS = 30_000
const CHECK_MS = 30_000

/** The error of a failed run: a UsageLimitError when the limit is why. `rejected` comes from the event. */
export function claudeFailure(message: string, result: string, rejected?: { resetsAt?: number }): Error {
  const text = `${result}\n${message}`
  if (!rejected && !LIMIT_TEXT.test(text)) return new Error(message)
  // Older versions put the time after a bar: "Claude AI usage limit reached|1798420800".
  const seconds = rejected?.resetsAt ?? Number(/limit reached\|(\d{9,11})/i.exec(text)?.[1])
  return new UsageLimitError(message, seconds ? seconds * 1000 : undefined)
}

/** When to try again. */
export function retryTime(error: UsageLimitError, now = Date.now()): number {
  return error.resetsAt ? Math.max(error.resetsAt, now) + MARGIN_MS : now + RETRY_MS
}

/** Resolves at `time`, or as soon as the signal aborts. Looks at the clock, which runs on while the computer sleeps. */
export async function waitUntil(time: number, signal: AbortSignal): Promise<void> {
  while (Date.now() < time && !signal.aborted) {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, Math.min(CHECK_MS, time - Date.now()))
      signal.addEventListener('abort', done)
    })
  }
}
