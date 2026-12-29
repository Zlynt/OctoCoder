// Settings → Servers: the OpenAI-compatible model servers agents can run on, local or remote.

import { useEffect, useRef, useState } from 'react'
import { CheckCircle2, ChevronRight, Loader2, MoreHorizontal, PlugZap, Plus, Star, Trash2, XCircle } from 'lucide-react'
import { CLAUDE_CODE_ID, CLAUDE_MODELS, CODEX_ID, type CliModel, type CliStatus, type ModelServer } from '@shared/types'
import { useCodexModels } from '@/lib/codex'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ModelInput } from '@/components/ModelInput'
import { cleanIpcError } from '@/lib/mcp'
import { NEW_SERVER_PREFIX, SERVER_PRESETS, hostOf, newServer } from '@/lib/servers'
import { cn } from '@/lib/utils'
import { tn as plural, useI18n } from '@/lib/i18n'

export type Probe = { state: 'idle' } | { state: 'testing' } | { state: 'ok'; models: string[] } | { state: 'error'; message: string }

/** Asks a server for its models: the connection test. */
export async function probeServer(server: Pick<ModelServer, 'baseUrl' | 'apiKey'>): Promise<Probe> {
  try {
    return { state: 'ok', models: await window.octo.listModels({ baseUrl: server.baseUrl, apiKey: server.apiKey }) }
  } catch (err) {
    return { state: 'error', message: cleanIpcError(err) }
  }
}

/** What a connection test found, in one line. */
export function ProbeResult({ probe }: { probe: Probe }) {
  const { t } = useI18n()
  if (probe.state === 'ok')
    return (
      <p className="flex items-center gap-1.5 text-xs text-emerald-600 dark:text-emerald-400">
        <CheckCircle2 className="size-3.5" />
        {probe.models.length
          ? plural(probe.models.length, 'Connected. {n} model available.', 'Connected. {n} models available.')
          : t('Connected, but the server lists no models.')}
      </p>
    )
  if (probe.state === 'error')
    return (
      <p className="flex items-start gap-1.5 text-xs text-red-500">
        <XCircle className="mt-px size-3.5 shrink-0" />
        <span className="min-w-0 break-words">{t('Could not connect: {error}', { error: probe.message })}</span>
      </p>
    )
  return null
}

interface Props {
  servers: ModelServer[]
  defaultServerId: string
  onChange: (servers: ModelServer[], defaultServerId: string) => void
  /** Path to the Claude Code CLI ("" = "claude" from PATH). */
  claudePath: string
  onClaudePathChange: (path: string) => void
  /** Path to the Codex CLI ("" = "codex" from PATH). */
  codexPath: string
  onCodexPathChange: (path: string) => void
}

export function ServersPanel({ servers, defaultServerId, onChange, claudePath, onClaudePathChange, codexPath, onCodexPathChange }: Props) {
  const { t } = useI18n()
  const [probes, setProbes] = useState<Record<string, Probe>>({})
  // Open for editing: a single server, or one just added.
  const [open, setOpen] = useState<Set<string>>(() => new Set(servers.length === 1 ? [servers[0].id] : []))

  const test = async (server: ModelServer) => {
    if (!server.baseUrl.trim()) return
    setProbes((p) => ({ ...p, [server.id]: { state: 'testing' } }))
    const probe = await probeServer(server)
    setProbes((p) => ({ ...p, [server.id]: probe }))
  }

  // Check every server once when the tab opens, so each row shows whether it answers.
  const tested = useRef(false)
  useEffect(() => {
    if (tested.current) return
    tested.current = true
    for (const s of servers) void test(s)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const update = (id: string, patch: Partial<ModelServer>) => {
    onChange(
      servers.map((s) => (s.id === id ? { ...s, ...patch } : s)),
      defaultServerId
    )
    // A changed address or key makes the last test result stale.
    if ('baseUrl' in patch || 'apiKey' in patch) setProbes((p) => ({ ...p, [id]: { state: 'idle' } }))
  }

  const toggle = (id: string) =>
    setOpen((o) => {
      const next = new Set(o)
      if (!next.delete(id)) next.add(id)
      return next
    })

  const add = () => {
    const server = newServer(servers)
    onChange([...servers, server], defaultServerId || server.id)
    setOpen((o) => new Set(o).add(server.id))
  }

  const remove = (id: string) => {
    const rest = servers.filter((s) => s.id !== id)
    onChange(rest, defaultServerId === id ? (rest[0]?.id ?? '') : defaultServerId)
  }

  const [claude, checkClaude] = useCliStatus('claudeCodeStatus', claudePath)
  const [codex, checkCodex] = useCliStatus('codexStatus', codexPath)
  const codexModels = useCodexModels(codex !== 'checking' && codex.ok ? codexPath : undefined)

  return (
    <div className="space-y-3">
      <div className="flex items-start gap-4">
        <p className="flex-1 text-xs text-muted-foreground">
          {t('Any OpenAI-compatible server, on this computer, your network or the internet. Each agent runs on the default server unless it picks another, and every chat can switch server next to the model.')}
        </p>
        <Button variant="outline" size="sm" onClick={add}>
          <Plus /> {t('Add server')}
        </Button>
      </div>

      <div className="divide-y overflow-hidden rounded-lg border">
        {servers.map((server) => (
          <ServerRow
            key={server.id}
            server={server}
            probe={probes[server.id] ?? { state: 'idle' }}
            isDefault={server.id === defaultServerId}
            open={open.has(server.id)}
            canRemove={servers.length > 1}
            onToggle={() => toggle(server.id)}
            onChange={(patch) => update(server.id, patch)}
            onTest={(s = server) => void test(s)}
            onMakeDefault={() => onChange(servers, server.id)}
            onRemove={() => remove(server.id)}
          />
        ))}
        <CliRow
          name="Claude Code"
          command="claude"
          description={t("Runs agents through the Claude Code CLI, with OctoCoder's tools and your Claude sign-in. Pick it per agent (“Runs on”), per chat next to the model, or make it the default.")}
          models={CLAUDE_MODELS}
          status={claude}
          path={claudePath}
          isDefault={defaultServerId === CLAUDE_CODE_ID}
          open={open.has(CLAUDE_CODE_ID)}
          onToggle={() => toggle(CLAUDE_CODE_ID)}
          onPathChange={onClaudePathChange}
          onTest={checkClaude}
          onMakeDefault={() => onChange(servers, CLAUDE_CODE_ID)}
        />
        <CliRow
          name="Codex"
          command="codex"
          description={t("Runs agents through the Codex CLI, with OctoCoder's tools and your ChatGPT sign-in or API key (run “codex login” once). Pick it per agent (“Runs on”), per chat next to the model, or make it the default.")}
          models={codexModels}
          status={codex}
          path={codexPath}
          isDefault={defaultServerId === CODEX_ID}
          open={open.has(CODEX_ID)}
          onToggle={() => toggle(CODEX_ID)}
          onPathChange={onCodexPathChange}
          onTest={checkCodex}
          onMakeDefault={() => onChange(servers, CODEX_ID)}
        />
      </div>
    </div>
  )
}

function StatusDot({ probe }: { probe: Probe }) {
  const { t } = useI18n()
  const [color, label] =
    probe.state === 'ok'
      ? ['bg-emerald-500', t('Connected')]
      : probe.state === 'error'
        ? ['bg-red-500', t('Could not connect: {error}', { error: probe.message })]
        : probe.state === 'testing'
          ? ['animate-pulse bg-sky-500', t('Testing…')]
          : ['bg-muted-foreground/30', t('Not tested')]
  return <span className={cn('size-2 shrink-0 rounded-full', color)} title={label} role="img" aria-label={label} />
}

interface RowProps {
  server: ModelServer
  probe: Probe
  isDefault: boolean
  open: boolean
  canRemove: boolean
  onToggle: () => void
  onChange: (patch: Partial<ModelServer>) => void
  onTest: (server?: ModelServer) => void
  onMakeDefault: () => void
  onRemove: () => void
}

function ServerRow({ server, probe, isDefault, open, canRemove, onToggle, onChange, onTest, onMakeDefault, onRemove }: RowProps) {
  const { t } = useI18n()
  const fresh = server.id.startsWith(NEW_SERVER_PREFIX)
  const models = probe.state === 'ok' ? probe.models : []
  const host = hostOf(server.baseUrl)

  return (
    <div className={cn(open && 'bg-muted/30')}>
      {/* Summary: always visible; click to edit. */}
      <div className="flex items-center gap-2 px-3 py-2.5">
        <button className="flex min-w-0 flex-1 items-center gap-2.5 text-left" onClick={onToggle} aria-expanded={open}>
          <ChevronRight className={cn('size-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
          <StatusDot probe={probe} />
          <span className="truncate text-sm font-medium">{server.name.trim() || host || t('New server')}</span>
          {isDefault && (
            <Badge variant="secondary" className="shrink-0 gap-1 px-1.5 py-0 text-[11px]">
              <Star className="size-3" /> {t('Default')}
            </Badge>
          )}
          <span className="ml-auto min-w-0 truncate font-mono text-xs text-muted-foreground">
            {[host, server.model].filter(Boolean).join(' · ')}
          </span>
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className="size-7 shrink-0" title={t('More')}>
              <MoreHorizontal />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => onTest()} disabled={!server.baseUrl.trim()}>
              <PlugZap /> {t('Test connection')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onMakeDefault} disabled={isDefault}>
              <Star /> {t('Make default')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              onSelect={onRemove}
              disabled={!canRemove}
              title={canRemove ? undefined : t('Keep at least one server')}
            >
              <Trash2 /> {t('Remove server')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {open && (
        <div className="space-y-3 px-3 pb-3 pl-9">
          <div className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
            <div className="space-y-1.5">
              <Label htmlFor={`server-name-${server.id}`}>{t('Server name')}</Label>
              <Input
                id={`server-name-${server.id}`}
                placeholder={host || t('Server name')}
                value={server.name}
                onChange={(e) => onChange({ name: e.target.value })}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`server-url-${server.id}`}>Base URL</Label>
              <div className="flex gap-2">
                <Input
                  id={`server-url-${server.id}`}
                  className="font-mono text-xs"
                  value={server.baseUrl}
                  onChange={(e) => onChange({ baseUrl: e.target.value })}
                  onBlur={() => probe.state === 'idle' && onTest()}
                  onKeyDown={(e) => e.key === 'Enter' && onTest()}
                />
                <Button
                  variant="outline"
                  size="icon"
                  title={t('Test connection')}
                  onClick={() => onTest()}
                  disabled={probe.state === 'testing' || !server.baseUrl.trim()}
                >
                  {probe.state === 'testing' ? <Loader2 className="animate-spin" /> : <PlugZap />}
                </Button>
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`server-model-${server.id}`}>{t('Default model')}</Label>
              <ModelInput
                id={`server-model-${server.id}`}
                placeholder={models[0]}
                value={server.model}
                models={models}
                onChange={(model) => onChange({ model })}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`server-key-${server.id}`}>{t('API key (optional)')}</Label>
              <Input
                id={`server-key-${server.id}`}
                type="password"
                value={server.apiKey}
                onChange={(e) => onChange({ apiKey: e.target.value })}
              />
            </div>
          </div>

          <ProbeResult probe={probe} />

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span>{t('Fill in:')}</span>
            {SERVER_PRESETS.map((p) => (
              <button
                key={p.name}
                className={cn('hover:text-foreground hover:underline', server.baseUrl === p.url && 'font-medium text-foreground')}
                onClick={() => {
                  const next = { ...server, baseUrl: p.url, name: server.name || p.name }
                  onChange({ baseUrl: next.baseUrl, name: next.name })
                  onTest(next)
                }}
              >
                {p.name}
              </button>
            ))}
            <span className="ml-auto font-mono" title={t('Agents name the server by this id (server: in the agent file)')}>
              {fresh ? t('id from the name, when saved') : `id: ${server.id}`}
            </span>
          </div>
        </div>
      )}
    </div>
  )
}

interface CliRowProps {
  name: string
  command: string
  description: string
  models: ReadonlyArray<CliModel>
  status: CliStatus | 'checking'
  path: string
  isDefault: boolean
  open: boolean
  onToggle: () => void
  onPathChange: (path: string) => void
  onTest: () => void
  onMakeDefault: () => void
}

/** A CLI, listed with the servers: agents can run on it too, and it can be the default. */
function CliRow({ name, command, description, models, status, path, isDefault, open, onToggle, onPathChange, onTest, onMakeDefault }: CliRowProps) {
  const { t } = useI18n()
  const working = status !== 'checking' && status.ok
  const probe: Probe =
    status === 'checking' ? { state: 'testing' } : status.ok ? { state: 'ok', models: [] } : { state: 'error', message: status.error ?? '' }

  return (
    <div className={cn(open && 'bg-muted/30')}>
      <div className="flex items-center gap-2 px-3 py-2.5">
        <button className="flex min-w-0 flex-1 items-center gap-2.5 text-left" onClick={onToggle} aria-expanded={open}>
          <ChevronRight className={cn('size-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
          <StatusDot probe={probe} />
          <span className={cn('shrink-0 text-sm font-medium', !working && 'text-muted-foreground')}>{name}</span>
          {isDefault && (
            <Badge variant="secondary" className="shrink-0 gap-1 px-1.5 py-0 text-[11px]">
              <Star className="size-3" /> {t('Default')}
            </Badge>
          )}
          <span className="ml-auto min-w-0 truncate text-xs text-muted-foreground">
            {status === 'checking'
              ? t('Checking…')
              : working
                ? [status.version && `v${status.version}`, models.map((m) => m.label).join(', ')].filter(Boolean).join(' · ')
                : t('Not found')}
          </span>
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className="size-7 shrink-0" title={t('More')}>
              <MoreHorizontal />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={onTest}>
              <PlugZap /> {t('Test connection')}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={onMakeDefault}
              disabled={isDefault || !working}
              title={working ? undefined : t('{name} has to work first', { name })}
            >
              <Star /> {t('Make default')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {open && (
        <div className="space-y-3 px-3 pb-3 pl-9">
          <p className="text-xs text-muted-foreground">
            {description}
          </p>
          <div className="space-y-1.5">
            <Label htmlFor={`${command}-path`}>{t('Path to {command} (empty = “{command}” from PATH)', { command })}</Label>
            <div className="flex gap-2">
              <Input
                id={`${command}-path`}
                className="font-mono text-xs"
                placeholder={command}
                value={path}
                spellCheck={false}
                onChange={(e) => onPathChange(e.target.value)}
              />
              <Button variant="outline" size="icon" title={t('Test connection')} onClick={onTest} disabled={status === 'checking'}>
                {status === 'checking' ? <Loader2 className="animate-spin" /> : <PlugZap />}
              </Button>
            </div>
          </div>
          {status !== 'checking' &&
            (status.ok ? (
              <p className="flex items-center gap-1.5 text-xs text-emerald-600 dark:text-emerald-400">
                <CheckCircle2 className="size-3.5" />
                {status.version ? t('{name} {version} is ready.', { name, version: status.version }) : t('{name} is ready.', { name })}
              </p>
            ) : (
              <ProbeResult probe={probe} />
            ))}
          {working && (
            <div className="flex flex-wrap gap-1.5">
              {models.map((m) => (
                <Badge key={m.id} variant="outline" className="font-mono text-[11px] font-normal" title={m.id}>
                  {m.label}
                </Badge>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** Whether a CLI runs: checked once now, and again when its path changes (after a pause in typing). */
function useCliStatus(method: 'claudeCodeStatus' | 'codexStatus', path: string): [CliStatus | 'checking', () => void] {
  const { t } = useI18n()
  const [status, setStatus] = useState<CliStatus | 'checking'>('checking')
  const check = () => {
    setStatus('checking')
    void window.octo[method](path).then(setStatus, () => setStatus({ ok: false, error: t('Could not run it') }))
  }
  useEffect(() => {
    const timer = setTimeout(check, 600)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path])
  return [status, check]
}
