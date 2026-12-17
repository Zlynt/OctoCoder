// Limits how many requests run against one model at the same time (Settings → "Agents at once
// per model"). A local server can only serve so many requests in parallel (llama.cpp: --parallel);
// past that, extra requests slow every agent down or fail. Requests over the limit wait in line,
// first come first served.
//
// A slot is held for one model request, not for a whole reply: an agent running tools or waiting
// for an agent it delegated to holds none, so delegation never deadlocks, even with a limit of 1.

interface Waiter {
  resolve: () => void
  /** Told how many requests are ahead of it whenever that changes. */
  onPosition?: (ahead: number) => void
}

export class ModelGate {
  private active = new Map<string, number>()
  private queues = new Map<string, Waiter[]>()

  /** `limitFor` is read on every check, so a changed setting applies at once (call pumpAll). 0 = unlimited. */
  constructor(private limitFor: (model: string) => number) {}

  private free(model: string): boolean {
    const limit = this.limitFor(model)
    return !(limit > 0) || (this.active.get(model) ?? 0) < limit
  }

  /**
   * Waits for a free slot for `model` and returns the function that gives it back (safe to call
   * more than once). Rejects if `signal` aborts while waiting.
   */
  async acquire(model: string, signal?: AbortSignal, onPosition?: (ahead: number) => void): Promise<() => void> {
    signal?.throwIfAborted()
    const queue = this.queues.get(model) ?? []
    if (!queue.length && this.free(model)) return this.take(model)

    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve: () => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        },
        onPosition
      }
      const onAbort = () => {
        const q = this.queues.get(model) ?? []
        const i = q.indexOf(waiter)
        if (i >= 0) {
          q.splice(i, 1)
          // Only the ones behind it moved up.
          q.slice(i).forEach((w, k) => w.onPosition?.(i + k))
        }
        reject(signal!.reason ?? new Error('Aborted'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      queue.push(waiter)
      this.queues.set(model, queue)
      onPosition?.(queue.length - 1)
    })
    return this.take(model, false)
  }

  /** Counts a slot as used (`count` false when pump already did) and returns its release. */
  private take(model: string, count = true): () => void {
    if (count) this.active.set(model, (this.active.get(model) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      this.active.set(model, Math.max(0, (this.active.get(model) ?? 0) - 1))
      this.pump(model)
    }
  }

  /** Lets waiting requests in while there is room. */
  private pump(model: string): void {
    const queue = this.queues.get(model)
    if (!queue?.length) return
    let moved = false
    while (queue.length && this.free(model)) {
      this.active.set(model, (this.active.get(model) ?? 0) + 1)
      queue.shift()!.resolve()
      moved = true
    }
    if (moved) this.announce(model)
  }

  /** After the limits change: a higher limit lets waiting requests in. */
  pumpAll(): void {
    for (const model of this.queues.keys()) this.pump(model)
  }

  private announce(model: string): void {
    this.queues.get(model)?.forEach((w, i) => w.onPosition?.(i))
  }
}

/** The limit for one model: its own entry, else the default. 0 = unlimited. */
export function modelLimit(settings: { maxAgentsPerModel: number; modelAgentLimits: Record<string, number> }, model: string): number {
  return settings.modelAgentLimits?.[model] ?? settings.maxAgentsPerModel ?? 0
}
