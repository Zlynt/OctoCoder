import { useEffect, useState } from 'react'
import type { CliModel } from '@shared/types'

/** The models Codex offers the signed-in account. `path` undefined: not asked (the CLI is not in use). */
export function useCodexModels(path: string | undefined): CliModel[] {
  const [models, setModels] = useState<CliModel[]>([])
  useEffect(() => {
    if (path === undefined) return
    let current = true
    // After a pause, so typing a path does not start a process per letter.
    const timer = setTimeout(() => void window.octo.codexModels(path).then((m) => current && setModels(m)), 300)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [path])
  return models
}
