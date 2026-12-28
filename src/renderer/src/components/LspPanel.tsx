import { useEffect, useState } from 'react'
import { Check, Copy, FolderOpen, RefreshCw } from 'lucide-react'
import type { LspState } from '@shared/types'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { cleanIpcError } from '@/lib/mcp'
import { useI18n } from '@/lib/i18n'

const EXAMPLE = `{
  "lua": {
    "command": "lua-language-server",
    "extensions": { ".lua": "lua" },
    "roots": [".luarc.json"]
  }
}`

/** Settings → LSP: the supported language servers, and the ones added by hand to lsp.json. Changes apply at once. */
export function LspPanel() {
  const { t } = useI18n()
  const [state, setState] = useState<LspState | null>(null)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState('')

  const load = (request: Promise<LspState>) =>
    request.then(
      (next) => (setState(next), setError('')),
      (e) => setError(cleanIpcError(e))
    )

  useEffect(() => {
    void load(window.octo.getLspState())
  }, [])

  const copy = (text: string) =>
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(text)
      setTimeout(() => setCopied(''), 1500)
    })

  const supported = state?.servers.filter((s) => s.supported) ?? []
  const own = state?.servers.filter((s) => !s.supported) ?? []

  const row = (server: LspState['servers'][number]) => (
    <div key={server.id} className="space-y-2 px-3 py-2">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm">{server.label}</span>
            <Badge variant="outline" className={server.installed ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}>
              {server.installed ? t('Installed') : t('Not installed')}
            </Badge>
          </div>
          <div className="truncate font-mono text-[11px] text-muted-foreground">
            {server.command} · {server.extensions.join(' ')}
          </div>
        </div>
        {server.supported ? (
          <Switch
            checked={server.enabled}
            aria-label={server.label}
            onCheckedChange={(v) => void load(window.octo.setLspEnabled(server.id, v))}
          />
        ) : (
          !server.enabled && <span className="text-xs text-muted-foreground">{t('Disabled')}</span>
        )}
      </div>
      {!server.installed && server.install && (
        <div className="flex items-center gap-2 rounded-md bg-muted/40 px-2 py-1">
          <code className="min-w-0 flex-1 font-mono text-[11px] break-all">{server.install}</code>
          <Button variant="ghost" size="icon" className="size-7" title={t('Copy')} onClick={() => copy(server.install!)}>
            {copied === server.install ? <Check /> : <Copy />}
          </Button>
        </div>
      )}
    </div>
  )

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1 text-xs text-muted-foreground">
          {t('Language servers give agents code intelligence (the lsp tool). A language server may run code from the project it analyzes, so turn it off for folders you do not trust.')}
        </p>
        <Button variant="outline" size="icon" className="size-8" title={t('Check again')} onClick={() => void load(window.octo.getLspState())}>
          <RefreshCw />
        </Button>
      </div>
      {(error || state?.error) && <p className="text-xs text-red-500">{error || state?.error}</p>}

      <div className="divide-y rounded-lg border">
        <div className="px-3 py-2 text-xs font-medium">{t('Supported')}</div>
        {supported.map(row)}
      </div>

      <div className="divide-y rounded-lg border">
        <div className="px-3 py-2 text-xs font-medium">{t('Added by hand')}</div>
        {own.map(row)}
        <div className="space-y-2 px-3 py-2">
          <p className="text-xs text-muted-foreground">{t('Add other language servers to this file, then check again. For example:')}</p>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate font-mono text-xs">{state?.file}</code>
            {window.octo.platform !== 'web' && (
              <Button variant="outline" size="sm" onClick={() => void window.octo.openLspConfig().catch((e) => setError(cleanIpcError(e)))}>
                <FolderOpen /> {t('Open')}
              </Button>
            )}
          </div>
          <pre className="overflow-x-auto rounded-md bg-muted/40 p-2 font-mono text-[11px]">{EXAMPLE}</pre>
        </div>
      </div>
    </div>
  )
}
