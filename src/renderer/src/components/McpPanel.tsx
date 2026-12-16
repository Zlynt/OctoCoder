import { useState } from 'react'
import { AlertTriangle, ChevronRight, FolderOpen, KeyRound, Loader2, LogOut, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react'
import type { McpServerConfig, McpServerEntry, McpServerStatus, McpState } from '@shared/types'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { cleanIpcError } from '@/lib/mcp'
import { cn } from '@/lib/utils'
import { N_, t, useI18n } from '@/lib/i18n'

const IMPORT_TEMPLATE = JSON.stringify(
  {
    mcpServers: {
      filesystem: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/path/to/folder'] }
    }
  },
  null,
  2
)

const STATE_STYLE: Record<McpServerStatus['state'], { label: string; dot: string; badge: string }> = {
  connected: { label: N_('Connected'), dot: 'bg-emerald-500', badge: 'border-emerald-500/40 text-emerald-500' },
  connecting: { label: N_('Connecting'), dot: 'bg-sky-500 animate-pulse', badge: 'border-sky-500/40 text-sky-500' },
  error: { label: N_('Error'), dot: 'bg-red-500', badge: 'border-red-500/40 text-red-500' },
  disabled: { label: N_('Disabled'), dot: 'bg-muted-foreground/40', badge: 'text-muted-foreground' },
  'needs-auth': { label: N_('Sign-in needed'), dot: 'bg-amber-500', badge: 'border-amber-500/40 text-amber-500' },
  authorizing: { label: N_('Signing in'), dot: 'bg-sky-500 animate-pulse', badge: 'border-sky-500/40 text-sky-500' }
}

function describe(config: McpServerConfig, status?: McpServerStatus): string {
  if (config.url) {
    const auth = status?.oauth ? (status.signedIn ? ` · ${t('OAuth (signed in)')}` : ' · OAuth') : ''
    return `${config.type === 'sse' ? 'SSE' : 'HTTP'} · ${config.url}${auth}`
  }
  return ['stdio ·', config.command, ...(config.args ?? [])].join(' ')
}

type Editor = { mode: 'add' } | { mode: 'edit'; entry: McpServerEntry }

export function McpPanel({ state }: { state: McpState | null }) {
  const { t, rich } = useI18n()
  const [editor, setEditor] = useState<Editor | null>(null)
  const [error, setError] = useState('')

  if (!state) return <p className="text-sm text-muted-foreground">{t('Loading…')}</p>

  const run = async (action: () => Promise<unknown>) => {
    setError('')
    try {
      await action()
    } catch (err) {
      setError(cleanIpcError(err))
    }
  }

  if (editor) return <ServerEditor editor={editor} onDone={() => setEditor(null)} />

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="text-xs text-muted-foreground">{t('Config folder (one .json file per server)')}</div>
          <div className="truncate font-mono text-xs">{state.dir}</div>
        </div>
        <Button variant="outline" size="sm" onClick={() => void run(() => window.octo.openPath(state.dir))}>
          <FolderOpen /> {t('Open')}
        </Button>
        <Button size="sm" onClick={() => setEditor({ mode: 'add' })}>
          <Plus /> {t('Add server')}
        </Button>
      </div>

      {error && <p className="text-xs text-red-500">{error}</p>}

      {state.errors.map((e) => (
        <div
          key={e.file + e.message}
          className="flex items-start gap-2 rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-600 dark:text-amber-400"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>
            <span className="font-mono">{e.file}</span>: {e.message}
          </span>
        </div>
      ))}

      {state.servers.length === 0 ? (
        <div className="rounded-lg border border-dashed px-4 py-8 text-center text-sm text-muted-foreground">
          {rich('No MCP servers yet. Click {add}, or drop .json config files into the folder.', {
            add: <span className="font-medium text-foreground">{t('Add server')}</span>
          })}
        </div>
      ) : (
        <div className="divide-y rounded-lg border">
          {state.servers.map((entry) => (
            <ServerRow
              key={entry.name}
              entry={entry}
              status={state.status.find((s) => s.name === entry.name)}
              onEdit={() => setEditor({ mode: 'edit', entry })}
              onToggle={(enabled) =>
                void run(() =>
                  window.octo.saveMcpServer(entry.name, { ...entry.config, disabled: enabled ? undefined : true }, entry.name)
                )
              }
              onRemove={() => {
                if (confirm(t('Remove the MCP server "{name}"? Its config is deleted from {file}.', { name: entry.name, file: entry.file })))
                  void run(() => window.octo.removeMcpServer(entry.name))
              }}
            />
          ))}
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        {t('Changes are written to the folder right away. Files edited by hand are picked up automatically.')}
      </p>
    </div>
  )
}

function ServerRow({
  entry,
  status,
  onEdit,
  onToggle,
  onRemove
}: {
  entry: McpServerEntry
  status?: McpServerStatus
  onEdit: () => void
  onToggle: (enabled: boolean) => void
  onRemove: () => void
}) {
  const { t, tn } = useI18n()
  const [open, setOpen] = useState(false)
  const [authError, setAuthError] = useState('')
  const state = status?.state ?? (entry.config.disabled ? 'disabled' : 'connecting')
  const signIn = () => {
    setAuthError('')
    // Errors also arrive in the server's status; this catches ones raised before the flow starts.
    window.octo.signInMcp(entry.name).catch((err) => setAuthError(cleanIpcError(err)))
  }
  const style = STATE_STYLE[state]
  const tools = status?.tools ?? []

  return (
    <div className="px-3 py-2.5">
      <div className="flex items-center gap-3">
        <span className={cn('size-2 shrink-0 rounded-full', style.dot)} />
        <button className="min-w-0 flex-1 text-left" onClick={() => setOpen(!open)}>
          <div className="flex items-center gap-2">
            <span className="font-medium">{entry.name}</span>
            <span className="font-mono text-[11px] text-muted-foreground">{entry.file}</span>
            {status?.serverVersion && (
              <span className="text-xs text-muted-foreground">
                · {status.serverName} {status.serverVersion}
              </span>
            )}
            <ChevronRight className={cn('size-3.5 text-muted-foreground transition-transform', open && 'rotate-90')} />
          </div>
          <div className="truncate font-mono text-xs text-muted-foreground">{describe(entry.config, status)}</div>
        </button>
        {state === 'connected' && <span className="text-xs text-muted-foreground">{tn(tools.length, '{n} tool', '{n} tools')}</span>}
        {state === 'needs-auth' && (
          <Button size="sm" className="h-7" onClick={signIn}>
            <KeyRound /> {t('Sign in')}
          </Button>
        )}
        {state === 'authorizing' && (
          <Button
            variant="outline"
            size="sm"
            className="h-7"
            title={t('Finish signing in in your browser')}
            onClick={() => void window.octo.cancelMcpSignIn(entry.name)}
          >
            {t('Cancel')}
          </Button>
        )}
        <Badge variant="outline" className={cn('gap-1 font-normal', style.badge)}>
          {state === 'connecting' && <Loader2 className="size-3 animate-spin" />}
          {t(style.label)}
        </Badge>
        <Button
          variant="ghost"
          size="icon"
          className="size-7"
          title={t('Reconnect')}
          disabled={state === 'disabled' || state === 'connecting' || state === 'authorizing'}
          onClick={() => void window.octo.reconnectMcp(entry.name)}
        >
          <RefreshCw />
        </Button>
        {status?.signedIn && state !== 'authorizing' && (
          <Button
            variant="ghost"
            size="icon"
            className="size-7"
            title={t('Sign out (forget the stored token)')}
            onClick={() => {
              if (confirm(t('Sign out of "{name}"? Its tools stop working until you sign in again.', { name: entry.name })))
                void window.octo.signOutMcp(entry.name)
            }}
          >
            <LogOut />
          </Button>
        )}
        <Button variant="ghost" size="icon" className="size-7" title={t('Edit')} onClick={onEdit}>
          <Pencil />
        </Button>
        <Switch checked={!entry.config.disabled} onCheckedChange={onToggle} title={t('Enabled')} />
        <Button variant="ghost" size="icon" className="size-7 text-muted-foreground" title={t('Remove')} onClick={onRemove}>
          <Trash2 />
        </Button>
      </div>

      {state === 'authorizing' && (
        <p className="mt-2 pl-5 text-xs text-muted-foreground">
          {t('Finish signing in in the browser window that just opened. This page updates when you are done.')}
        </p>
      )}
      {state === 'needs-auth' && !status?.error && !authError && (
        <p className="mt-2 pl-5 text-xs text-muted-foreground">
          {t('This server uses OAuth. Sign in to let OctoCoder use its tools; the token is stored encrypted on this computer.')}
        </p>
      )}
      {authError && <p className="mt-2 pl-5 text-xs whitespace-pre-wrap text-red-500">{authError}</p>}
      {(state === 'error' || state === 'needs-auth') && status?.error && (
        <pre className="mt-2 max-h-40 overflow-auto rounded-md bg-red-500/10 p-2 font-mono text-xs whitespace-pre-wrap text-red-500">
          {status.error}
        </pre>
      )}

      {open && (
        <div className="mt-2 space-y-1 pl-5">
          {tools.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {state === 'connected' ? t('This server has no tools.') : t('Tools appear once the server is connected.')}
            </p>
          ) : (
            tools.map((t) => (
              <div key={t.name} className="text-xs">
                <span className="font-mono">{t.name}</span>
                {t.description && <span className="text-muted-foreground"> — {t.description}</span>}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  )
}

function ServerEditor({ editor, onDone }: { editor: Editor; onDone: () => void }) {
  const editing = editor.mode === 'edit' ? editor.entry : null
  const [name, setName] = useState(editing?.name ?? '')
  const { t, rich } = useI18n()
  const [json, setJson] = useState(editing ? JSON.stringify(editing.config, null, 2) : IMPORT_TEMPLATE)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  const save = async () => {
    setError('')
    setSaving(true)
    try {
      if (editing) {
        let config: McpServerConfig
        try {
          config = JSON.parse(json)
        } catch (err) {
          throw new Error(t('Invalid JSON: {message}', { message: (err as Error).message }))
        }
        await window.octo.saveMcpServer(name.trim(), config, editing.name)
      } else {
        await window.octo.importMcpServers(json)
      }
      onDone()
    } catch (err) {
      setError(cleanIpcError(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-3">
      {editing ? (
        <>
          <div className="space-y-1.5">
            <Label>{t('Server name')}</Label>
            <Input value={name} onChange={(e) => setName(e.target.value)} className="font-mono" />
            <p className="text-xs text-muted-foreground">
              {rich('Stored in {file}.', { file: <span className="font-mono">{editing.file}</span> })}
            </p>
          </div>
          <Label>{t('Config')}</Label>
        </>
      ) : (
        <p className="text-xs text-muted-foreground">
          {rich('Paste one or more servers in the common {format} format; configs from other MCP clients work as-is. Each server is saved as {file} in the MCP folder.', {
            format: <code>mcpServers</code>,
            file: <span className="font-mono">&lt;name&gt;.json</span>
          })}
        </p>
      )}
      <Textarea
        value={json}
        onChange={(e) => setJson(e.target.value)}
        rows={editing ? 12 : 14}
        spellCheck={false}
        className="font-mono text-xs"
      />
      <p className="text-xs text-muted-foreground">
        {rich(
          'Stdio servers take {stdio}; remote servers take {remote} and optionally {sse}. Servers that use OAuth, such as {oauth}, need only the URL: you sign in from this list after saving. For an API key instead, set an {auth} header. Add {approve} (or a list of tool names) to skip approval prompts, or {disabled} to keep a server without connecting.',
          {
            stdio: <code>command, args, env, cwd</code>,
            remote: <code>url, headers</code>,
            sse: <code>&quot;type&quot;: &quot;sse&quot;</code>,
            oauth: <code>{'{ "linear": { "url": "https://mcp.linear.app/mcp" } }'}</code>,
            auth: <code>Authorization</code>,
            approve: <code>&quot;autoApprove&quot;: true</code>,
            disabled: <code>&quot;disabled&quot;: true</code>
          }
        )}
      </p>
      {error && <p className="text-xs whitespace-pre-wrap text-red-500">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onDone}>
          {t('Back')}
        </Button>
        <Button size="sm" disabled={saving} onClick={() => void save()}>
          {editing ? t('Save server') : t('Add servers')}
        </Button>
      </div>
    </div>
  )
}
