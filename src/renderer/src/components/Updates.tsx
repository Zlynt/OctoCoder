import { Download, ExternalLink, Loader2, RefreshCw } from 'lucide-react'
import type { UpdateState } from '@shared/types'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Markdown } from '@/components/Markdown'
import { Switch } from '@/components/ui/switch'
import { formatTime, useUpdateState } from '@/lib/live'
import { useI18n } from '@/lib/i18n'

const percent = (p?: number) => `${Math.round((p ?? 0) * 100)}%`

/** The next step for an update, or null when there is nothing to do. */
function useUpdateAction(state: UpdateState | null): { label: string; icon: typeof Download; busy?: boolean; run?: () => void } | null {
  const { t } = useI18n()
  if (!state?.latest) return null
  const version = state.latest.version
  switch (state.status) {
    case 'ready':
      return { label: t('Restart to update to {version}', { version }), icon: RefreshCw, run: () => void window.octo.installUpdate() }
    case 'installing':
      return { label: t('Installing the update…'), icon: Loader2, busy: true }
    case 'downloading':
      return { label: t('Downloading {version}… {percent}', { version, percent: percent(state.progress) }), icon: Loader2, busy: true }
    case 'available':
    case 'error':
      return state.canInstall
        ? { label: t('Download version {version}', { version }), icon: Download, run: () => void window.octo.downloadUpdate() }
        : { label: t('Version {version} is available', { version }), icon: ExternalLink, run: () => void window.octo.installUpdate() }
    default:
      return null
  }
}

/** Shown at the bottom of the sidebar when there is an update to act on. */
export function UpdateButton() {
  const state = useUpdateState()
  const action = useUpdateAction(state)
  if (!action) return null
  const Icon = action.icon
  return (
    <Button
      variant="ghost"
      className="w-full justify-start gap-2 text-sky-600 hover:text-sky-600 dark:text-sky-400 dark:hover:text-sky-400"
      disabled={!action.run}
      onClick={action.run}
      title={state?.error}
    >
      <Icon className={action.busy ? 'animate-spin' : ''} />
      <span className="truncate">{action.label}</span>
    </Button>
  )
}

/** Settings → Updates: the running version, checking by hand, the update found, and automatic updates. */
export function UpdateSettings({ automatic, onAutomaticChange }: { automatic: boolean; onAutomaticChange: (on: boolean) => void }) {
  const { t } = useI18n()
  const state = useUpdateState()
  const action = useUpdateAction(state)
  if (!state) return null
  const latest = state.latest
  const busy = state.status === 'checking' || state.status === 'downloading' || state.status === 'installing'

  const status =
    state.status === 'checking'
      ? t('Checking for updates…')
      : state.status === 'up-to-date'
        ? t('Up to date (checked {time})', { time: formatTime(state.checkedAt) })
        : state.status === 'ready' && latest
          ? t('Version {version} is downloaded and installs when OctoCoder quits.', { version: latest.version })
          : latest
            ? t('Version {version} is available', { version: latest.version })
            : ''

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-4 rounded-lg border px-4 py-3">
        <div className="text-4xl">🐙</div>
        <div className="min-w-0 flex-1">
          <div className="font-semibold">OctoCoder</div>
          <div className="font-mono text-sm">{t('Version {version}', { version: state.currentVersion })}</div>
          {status && <div className="text-xs text-muted-foreground">{status}</div>}
        </div>
        <Button variant="outline" disabled={busy} onClick={() => void window.octo.checkForUpdates()}>
          <RefreshCw className={state.status === 'checking' ? 'animate-spin' : ''} /> {t('Check for updates')}
        </Button>
      </div>

      {latest && (
        <div className="space-y-2 rounded-lg border px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="flex-1 text-sm font-medium">{t('What’s new in {version}', { version: latest.version })}</span>
            {action?.run && (
              <Button size="sm" onClick={action.run}>
                <action.icon /> {action.label}
              </Button>
            )}
            {action?.busy && (
              <span className="flex items-center gap-1 text-xs text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" /> {action.label}
              </span>
            )}
          </div>
          {latest.notes.trim() && (
            <div className="max-h-56 overflow-y-auto text-sm">
              <Markdown text={latest.notes} />
            </div>
          )}
        </div>
      )}

      {state.error && <p className="text-xs text-red-500">{state.error}</p>}

      <div className="flex items-center justify-between gap-4 rounded-lg border px-4 py-3">
        <div>
          <Label>{t('Update automatically')}</Label>
          <p className="text-xs text-muted-foreground">
            {t('Checks GitHub for new versions every few hours and downloads them in the background.')}
          </p>
        </div>
        <Switch checked={automatic} onCheckedChange={onAutomaticChange} />
      </div>
    </div>
  )
}
