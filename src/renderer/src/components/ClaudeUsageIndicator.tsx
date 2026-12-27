import { useCallback, useEffect, useState } from 'react'
import { Gauge, RefreshCw } from 'lucide-react'
import type { ClaudeUsage, ClaudeUsageWindow } from '@shared/types'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'

/** How often the numbers are read again while nothing runs (other Claude Code sessions use them too). */
const REFRESH_MS = 5 * 60_000

const tone = (used: number) => (used >= 95 ? 'bg-red-500' : used >= 80 ? 'bg-amber-500' : 'bg-emerald-500')

/** How much of the Claude Code plan is used (as Claude's own usage page shows it): the current session and the week. */
export function ClaudeUsageIndicator({ path, running }: { path: string; running: boolean }) {
  const { t } = useI18n()
  const [usage, setUsage] = useState<ClaudeUsage>()
  const [loading, setLoading] = useState(false)

  const load = useCallback(
    (force = false) => {
      setLoading(true)
      void window.octo
        .claudeCodeUsage(path, force)
        .then(setUsage)
        .finally(() => setLoading(false))
    },
    [path]
  )

  // On opening, after each reply, and from time to time.
  useEffect(() => {
    if (running) return
    load(true)
    const timer = setInterval(() => load(), REFRESH_MS)
    return () => clearInterval(timer)
  }, [load, running])

  const windows = usage?.windows ?? []
  const session = windows.find((w) => w.kind === 'session')
  const week = windows.find((w) => w.kind === 'week' && !w.model)
  const highest = windows.length ? Math.max(...windows.map((w) => w.used)) : null
  const name = (w: ClaudeUsageWindow) =>
    w.kind === 'session' ? t('Current session') : w.model ? t('This week, {model}', { model: w.model }) : t('This week, all models')
  const short = [
    session && t('Session {percent}%', { percent: session.used }),
    week && t('Week {percent}%', { percent: week.used })
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <DropdownMenu onOpenChange={(open) => open && load()}>
      <DropdownMenuTrigger
        title={short ? t('Claude Code usage used: {summary}', { summary: short }) : t('Claude Code usage')}
        className="no-drag flex shrink-0 items-center gap-1.5 rounded-md px-2 py-0.5 text-xs whitespace-nowrap text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <Gauge className="size-3.5" />
        {highest !== null && <span className={cn('size-1.5 rounded-full', tone(highest))} />}
        {short && <span className="@max-4xl:hidden">{short}</span>}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuLabel>{t('Claude Code usage')}</DropdownMenuLabel>
        {windows.map((w) => (
          <div key={`${w.kind}-${w.model ?? ''}`} className="space-y-1 px-2 py-1.5 text-xs">
            <div className="flex justify-between gap-3">
              <span>{name(w)}</span>
              <span className="font-medium">{t('{percent}% used', { percent: w.used })}</span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-muted">
              <div className={cn('h-full rounded-full', tone(w.used))} style={{ width: `${w.used}%` }} />
            </div>
            {w.resets && <div className="text-muted-foreground">{t('Resets {when}', { when: w.resets })}</div>}
          </div>
        ))}
        {!windows.length && (
          <p className="px-2 py-1.5 text-xs break-words text-muted-foreground">
            {loading ? t('Reading the usage…') : (usage?.error ?? t('Usage is not available.'))}
          </p>
        )}
        <DropdownMenuItem
          disabled={loading}
          onSelect={(e) => {
            e.preventDefault() // keep the menu open to show the new numbers
            load(true)
          }}
        >
          <RefreshCw className={cn(loading && 'animate-spin')} />
          {t('Refresh')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
