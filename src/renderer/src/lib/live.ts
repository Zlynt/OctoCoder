import { useEffect, useState } from 'react'
import type { AgentsState, AutomationsState, UpdateState } from '@shared/types'
import { localeTag } from '@/lib/i18n'

/** Agents from the agents folder, kept in sync with the files. */
export function useAgentsState(): AgentsState | null {
  const [state, setState] = useState<AgentsState | null>(null)
  useEffect(() => {
    const off = window.octo.onAgentsState(setState)
    void window.octo.getAgentsState().then(setState)
    return off
  }, [])
  return state
}

/** Automations, their status and the webhook server address. */
export function useAutomationsState(): AutomationsState | null {
  const [state, setState] = useState<AutomationsState | null>(null)
  useEffect(() => {
    const off = window.octo.onAutomationsState(setState)
    void window.octo.getAutomationsState().then(setState)
    return off
  }, [])
  return state
}

export function formatTime(ms?: number): string {
  if (!ms) return '—'
  const d = new Date(ms)
  const sameDay = d.toDateString() === new Date().toDateString()
  return sameDay
    ? d.toLocaleTimeString(localeTag(), { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString(localeTag(), { dateStyle: 'short', timeStyle: 'short' })
}

export function formatRelative(ms?: number): string {
  if (!ms) return '—'
  const diff = ms - Date.now()
  const abs = Math.abs(diff)
  const unit = abs < 3_600_000 ? ['minute', 60_000] : abs < 86_400_000 ? ['hour', 3_600_000] : ['day', 86_400_000]
  const value = Math.round(diff / (unit[1] as number))
  return new Intl.RelativeTimeFormat(localeTag(), { numeric: 'auto' }).format(value, unit[0] as Intl.RelativeTimeFormatUnit)
}

/** Update checks and downloads (see src/main/updater.ts). */
export function useUpdateState(): UpdateState | null {
  const [state, setState] = useState<UpdateState | null>(null)
  useEffect(() => {
    const off = window.octo.onUpdateState(setState)
    void window.octo.getUpdateState().then(setState)
    return off
  }, [])
  return state
}
