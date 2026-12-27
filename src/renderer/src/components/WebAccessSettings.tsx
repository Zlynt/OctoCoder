import { useEffect, useState } from 'react'
import { Copy, RotateCcw } from 'lucide-react'
import type { WebAccess, WebAccessState } from '@shared/types'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { useI18n } from '@/lib/i18n'

/** Turns on using OctoCoder from a web browser. Applies at once, not with the dialog's Save. */
export function WebAccessSettings() {
  const { t } = useI18n()
  const [state, setState] = useState<WebAccessState>()
  const [port, setPort] = useState('')

  const apply = (next: Promise<WebAccessState>) =>
    void next.then((s) => {
      setState(s)
      setPort(String(s.port))
    })
  const change = (patch: Partial<WebAccess>) => apply(window.octo.setWebAccess(patch))
  useEffect(() => apply(window.octo.getWebAccess()), [])

  if (!state) return null
  return (
    <section className="space-y-3 rounded-lg border px-3 py-3">
      <div className="flex items-center justify-between gap-4">
        <div>
          <Label>{t('Web access')}</Label>
          <p className="text-xs text-muted-foreground">
            {t('Use OctoCoder from a web browser while the app is running. Anyone with the address below can do everything you can, including run commands.')}
          </p>
        </div>
        <Switch checked={state.enabled} onCheckedChange={(enabled) => change({ enabled })} />
      </div>
      {state.enabled && (
        <>
          <div className="flex items-center justify-between gap-4">
            <div>
              <Label>{t('Allow other devices on the network')}</Label>
              <p className="text-xs text-muted-foreground">
                {t('The connection is not encrypted: only turn this on in a network you trust.')}
              </p>
            </div>
            <Switch checked={state.lan} onCheckedChange={(lan) => change({ lan })} />
          </div>
          <div className="flex items-center gap-3">
            <Label>{t('Port')}</Label>
            <Input type="number" className="w-28" value={port} onChange={(e) => setPort(e.target.value)} onBlur={() => change({ port: Number(port) })} />
          </div>
          {state.error && <p className="text-xs text-red-500">{state.error}</p>}
          {state.urls.map((url) => (
            <div key={url} className="flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded bg-muted px-2 py-1 text-xs">{url}</code>
              <Button variant="outline" size="sm" title={t('Copy')} onClick={() => void navigator.clipboard.writeText(url)}>
                <Copy />
              </Button>
            </div>
          ))}
          <Button variant="outline" size="sm" onClick={() => apply(window.octo.resetWebToken())}>
            <RotateCcw />
            {t('New token (signs out every browser)')}
          </Button>
        </>
      )}
    </section>
  )
}
