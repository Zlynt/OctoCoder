import { useEffect, useState } from 'react'
import {
  AlertTriangle,
  Check,
  Clock,
  Copy,
  FolderOpen,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  Webhook,
  Zap
} from 'lucide-react'
import type {
  AgentDefinition,
  AutomationDefinition,
  AutomationsState,
  AutomationStatus,
  AutomationTrigger,
  Settings
} from '@shared/types'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { formatRelative, formatTime } from '@/lib/live'
import { cleanIpcError } from '@/lib/mcp'
import { cn } from '@/lib/utils'
import { N_, t, useI18n } from '@/lib/i18n'

interface Props {
  state: AutomationsState | null
  agents: AgentDefinition[]
  settings: Settings
  onOpenChat: (chatId: string) => void
}

const WEEKDAYS = [N_('Sun'), N_('Mon'), N_('Tue'), N_('Wed'), N_('Thu'), N_('Fri'), N_('Sat')]

const RUN_STATUS: Record<AutomationStatus['history'][number]['status'], string> = {
  started: N_('started'),
  skipped: N_('skipped'),
  error: N_('error')
}

const slugify = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)

function randomSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(18))
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function describeTrigger(trigger: AutomationTrigger): string {
  if (trigger.type === 'interval')
    return trigger.minutes % 60 === 0 ? t('Every {n} h', { n: trigger.minutes / 60 }) : t('Every {n} min', { n: trigger.minutes })
  if (trigger.type === 'daily') {
    const days = trigger.days?.length && trigger.days.length < 7 ? ` (${trigger.days.map((d) => t(WEEKDAYS[d])).join(', ')})` : ''
    return t('Daily at {time}', { time: trigger.time }) + days
  }
  return 'Webhook'
}

export function AutomationsView({ state, agents, settings, onOpenChat }: Props) {
  const { t } = useI18n()
  const [selected, setSelected] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const list = state?.automations ?? []

  useEffect(() => {
    if (!creating && !list.some((a) => a.id === selected)) setSelected(list[0]?.id ?? null)
  }, [list, selected, creating])

  const current = creating ? null : list.find((a) => a.id === selected)
  const newAutomation: AutomationDefinition = {
    id: '',
    name: '',
    enabled: true,
    agentId: settings.defaultAgentId,
    prompt: '',
    trigger: { type: 'interval', minutes: 30 },
    chatMode: 'new'
  }

  return (
    <div className="flex min-h-0 flex-1 max-md:flex-col">
      <div className="flex w-72 shrink-0 flex-col border-r max-md:max-h-[35%] max-md:w-full max-md:border-r-0 max-md:border-b">
        <div className="flex items-center gap-2 border-b px-4 py-3">
          <h2 className="mr-auto font-semibold">{t('Automations')}</h2>
          <Button
            variant="ghost"
            size="icon"
            className="size-8"
            title={t('Open automations folder')}
            onClick={() => state && void window.octo.openPath(state.dir)}
          >
            <FolderOpen />
          </Button>
          <Button size="sm" onClick={() => setCreating(true)}>
            <Plus /> {t('New')}
          </Button>
        </div>
        <div className="flex-1 space-y-1 overflow-y-auto p-2">
          {state?.errors.map((e) => (
            <div key={e.file + e.message} className="flex gap-2 rounded-md bg-amber-500/10 px-2 py-1.5 text-xs text-amber-600 dark:text-amber-400">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <span>
                <span className="font-mono">{e.file}</span>: {e.message}
              </span>
            </div>
          ))}
          {list.length === 0 && (
            <p className="px-2 py-6 text-center text-sm text-muted-foreground">
              {t('Run an agent on a schedule or when an external event arrives.')}
            </p>
          )}
          {list.map((a) => {
            const status = state?.status.find((s) => s.id === a.id)
            return (
              <button
                key={a.id}
                onClick={() => {
                  setCreating(false)
                  setSelected(a.id)
                }}
                className={cn('w-full rounded-lg px-3 py-2 text-left hover:bg-accent', !creating && a.id === selected && 'bg-accent')}
              >
                <div className="flex items-center gap-2">
                  {status?.running ? (
                    <Loader2 className="size-4 animate-spin text-sky-500" />
                  ) : a.trigger.type === 'webhook' ? (
                    <Webhook className={cn('size-4', a.enabled ? 'text-amber-500' : 'text-muted-foreground')} />
                  ) : (
                    <Zap className={cn('size-4', a.enabled ? 'text-amber-500' : 'text-muted-foreground')} />
                  )}
                  <span className={cn('min-w-0 flex-1 truncate font-medium', !a.enabled && 'text-muted-foreground')}>{a.name}</span>
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {a.enabled ? describeTrigger(a.trigger) : t('Paused')}
                  {a.enabled && status?.nextRun ? ` · ${t('next {when}', { when: formatRelative(status.nextRun) })}` : ''}
                </p>
              </button>
            )
          })}
        </div>
        {state && (
          <div className="border-t px-4 py-2 text-[11px] text-muted-foreground">
            <div className="truncate font-mono">{state.dir}</div>
            {state.webhookError ? (
              <div className="text-red-500">{state.webhookError}</div>
            ) : (
              state.webhookUrl && <div className="truncate">{t('Webhooks: {url}', { url: state.webhookUrl })}</div>
            )}
          </div>
        )}
      </div>

      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        {creating ? (
          <AutomationEditor
            key="new"
            automation={newAutomation}
            isNew
            agents={agents}
            state={state}
            onSaved={(id) => {
              setCreating(false)
              setSelected(id)
            }}
            onCancel={() => setCreating(false)}
            onOpenChat={onOpenChat}
          />
        ) : current ? (
          <AutomationEditor
            key={current.id}
            automation={current}
            status={state?.status.find((s) => s.id === current.id)}
            agents={agents}
            state={state}
            onSaved={(id) => setSelected(id)}
            onOpenChat={onOpenChat}
          />
        ) : (
          <div className="p-8 text-sm text-muted-foreground">{t('No automations yet. Click New to create one.')}</div>
        )}
      </div>
    </div>
  )
}

function AutomationEditor({
  automation,
  status,
  isNew,
  agents,
  state,
  onSaved,
  onCancel,
  onOpenChat
}: {
  automation: AutomationDefinition
  status?: AutomationStatus
  isNew?: boolean
  agents: AgentDefinition[]
  state: AutomationsState | null
  onSaved: (id: string) => void
  onCancel?: () => void
  onOpenChat: (chatId: string) => void
}) {
  const { t, rich } = useI18n()
  const [draft, setDraft] = useState(automation)
  const [idTouched, setIdTouched] = useState(!isNew)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState('')
  const json = JSON.stringify(automation)
  useEffect(() => {
    if (!isNew) setDraft(JSON.parse(json))
  }, [json, isNew])
  const dirty = JSON.stringify(draft) !== json
  const set = <K extends keyof AutomationDefinition>(key: K, value: AutomationDefinition[K]) =>
    setDraft((d) => ({ ...d, [key]: value }))
  const trig = draft.trigger

  const setTriggerType = (type: AutomationTrigger['type']) => {
    if (type === trig.type) return
    set(
      'trigger',
      type === 'interval'
        ? { type, minutes: 30 }
        : type === 'daily'
          ? { type, time: '09:00', days: [1, 2, 3, 4, 5] }
          : { type, secret: randomSecret() }
    )
  }

  const save = async () => {
    setError('')
    try {
      await window.octo.saveAutomation({ ...draft, id: draft.id.trim(), name: draft.name.trim() }, isNew ? undefined : automation.id)
      onSaved(draft.id.trim())
    } catch (err) {
      setError(cleanIpcError(err))
    }
  }

  const copy = (text: string, what: string) => {
    void navigator.clipboard.writeText(text)
    setCopied(what)
    setTimeout(() => setCopied(''), 1500)
  }

  const hookUrl = trig.type === 'webhook' && state?.webhookUrl ? `${state.webhookUrl}${draft.id || '<id>'}?token=${trig.secret}` : ''

  return (
    <div className="mx-auto max-w-3xl space-y-6 p-6 max-md:p-4">
      <div className="flex items-center gap-2 max-md:flex-wrap">
        <h2 className="mr-auto text-lg font-semibold">{isNew ? t('New automation') : automation.name}</h2>
        {!isNew && (
          <>
            <Button
              variant="outline"
              size="sm"
              disabled={status?.running}
              onClick={() => void window.octo.runAutomation(automation.id).catch((e) => setError(cleanIpcError(e)))}
            >
              {status?.running ? <Loader2 className="animate-spin" /> : <Play />} {t('Run now')}
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="size-8 text-muted-foreground"
              title={t('Delete automation')}
              onClick={() => {
                if (confirm(t('Delete the automation "{name}"?', { name: automation.name })))
                  void window.octo.deleteAutomation(automation.id).catch((e) => setError(cleanIpcError(e)))
              }}
            >
              <Trash2 />
            </Button>
          </>
        )}
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t('Name')}>
          <Input
            value={draft.name}
            placeholder={t('Triage new GitHub issues')}
            onChange={(e) => {
              set('name', e.target.value)
              if (!idTouched) set('id', slugify(e.target.value))
            }}
          />
        </Field>
        <Field label={t('Id (file name)')}>
          <Input
            value={draft.id}
            className="font-mono"
            onChange={(e) => {
              setIdTouched(true)
              set('id', e.target.value)
            }}
          />
        </Field>
        <Field label={t('Agent')}>
          <Select value={draft.agentId} onValueChange={(v) => set('agentId', v)}>
            <SelectTrigger className="w-full">
              <SelectValue placeholder={t('Choose an agent')} />
            </SelectTrigger>
            <SelectContent>
              {agents.map((a) => (
                <SelectItem key={a.id} value={a.id}>
                  {a.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field label={t('Each run')}>
          <Select value={draft.chatMode} onValueChange={(v) => set('chatMode', v as 'new' | 'same')}>
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="new">{t('Starts a new chat')}</SelectItem>
              <SelectItem value="same">{t('Continues the same chat')}</SelectItem>
            </SelectContent>
          </Select>
        </Field>
      </div>

      <div className="space-y-3 rounded-lg border p-4">
        <div className="flex items-center gap-3">
          <Label className="mr-auto">{t('Trigger')}</Label>
          {(['interval', 'daily', 'webhook'] as const).map((type) => (
            <button
              key={type}
              onClick={() => setTriggerType(type)}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs',
                trig.type === type ? 'border-primary bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-accent'
              )}
            >
              {type === 'webhook' ? <Webhook className="size-3" /> : <Clock className="size-3" />}
              {type === 'interval' ? t('Every N minutes') : type === 'daily' ? t('Daily') : t('External event (webhook)')}
            </button>
          ))}
        </div>

        {trig.type === 'interval' && (
          <div className="flex items-center gap-2 text-sm">
            {t('Every')}
            <Input
              type="number"
              min={1}
              className="w-24"
              value={trig.minutes}
              onChange={(e) => set('trigger', { ...trig, minutes: Math.max(1, Number(e.target.value) || 1) })}
            />
            {t('minutes while OctoCoder is running')}
          </div>
        )}

        {trig.type === 'daily' && (
          <div className="flex flex-wrap items-center gap-3 text-sm">
            {t('At')}
            <Input type="time" className="w-32" value={trig.time} onChange={(e) => set('trigger', { ...trig, time: e.target.value })} />
            {t('on')}
            <div className="flex gap-1">
              {WEEKDAYS.map((name, day) => {
                const on = !trig.days?.length || trig.days.includes(day)
                return (
                  <button
                    key={name}
                    onClick={() => {
                      const days = trig.days?.length ? trig.days : [0, 1, 2, 3, 4, 5, 6]
                      const next = on ? days.filter((d) => d !== day) : [...days, day].sort()
                      set('trigger', { ...trig, days: next.length === 7 ? undefined : next.length ? next : [day] })
                    }}
                    className={cn(
                      'w-10 rounded-md border py-1 text-xs',
                      on ? 'border-primary bg-primary text-primary-foreground' : 'text-muted-foreground'
                    )}
                  >
                    {t(name)}
                  </button>
                )
              })}
            </div>
            <p className="w-full text-xs text-muted-foreground">{t('A run missed while the app was closed happens once on the next start.')}</p>
          </div>
        )}

        {trig.type === 'webhook' && (
          <div className="space-y-2 text-sm">
            <p className="text-xs text-muted-foreground">
              {rich(
                'Send a POST request to the URL below to start a run. The request body (JSON or text) is passed to the agent as {payload}. The server only listens on this computer. To receive events from GitHub or Linear, forward a public URL to it with a tunnel (for example {cloudflared} or {ngrok}), or poll with an interval automation and the GitHub/Linear MCP servers instead.',
                {
                  payload: <code>{'{{payload}}'}</code>,
                  cloudflared: <code>cloudflared</code>,
                  ngrok: <code>ngrok</code>
                }
              )}
            </p>
            {state?.webhookError && <p className="text-xs text-red-500">{state.webhookError}</p>}
            <div className="flex gap-2">
              <Input readOnly value={hookUrl || t('Webhook server is not running')} className="font-mono text-xs" />
              <Button variant="outline" size="icon" title={t('Copy URL')} disabled={!hookUrl} onClick={() => copy(hookUrl, 'url')}>
                {copied === 'url' ? <Check /> : <Copy />}
              </Button>
              <Button variant="outline" size="icon" title={t('New secret')} onClick={() => set('trigger', { ...trig, secret: randomSecret() })}>
                <RefreshCw />
              </Button>
            </div>
            {hookUrl && (
              <button
                className="flex w-full items-center gap-2 rounded-md bg-muted/60 px-3 py-2 text-left font-mono text-[11px] text-muted-foreground hover:text-foreground"
                onClick={() => copy(`curl -X POST '${hookUrl}' -H 'Content-Type: application/json' -d '{"hello":"world"}'`, 'curl')}
                title={t('Copy test command')}
              >
                <span className="min-w-0 flex-1 truncate">
                  curl -X POST '{hookUrl}' -H 'Content-Type: application/json' -d '{'{"hello":"world"}'}'
                </span>
                {copied === 'curl' ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              </button>
            )}
          </div>
        )}
      </div>

      <Field label={t('Prompt')}>
        <Textarea
          rows={8}
          value={draft.prompt}
          placeholder={t('Check for GitHub issues opened since {{lastRun}} in owner/repo. For each one, summarise it and suggest labels.')}
          onChange={(e) => set('prompt', e.target.value)}
        />
        <p className="text-xs text-muted-foreground">
          {rich(
            'Placeholders: {lastRun} (time of the previous run, to only look at what is new), {date}, {payload} (webhook body). Tools that ask for approval wait in the run\'s chat; you get a notification.',
            {
              lastRun: <code>{'{{lastRun}}'}</code>,
              date: <code>{'{{date}}'}</code>,
              payload: <code>{'{{payload}}'}</code>
            }
          )}
        </p>
      </Field>

      <div className="flex items-center justify-between rounded-lg border px-3 py-2">
        <div>
          <Label>{t('Enabled')}</Label>
          <p className="text-xs text-muted-foreground">{t('Paused automations can still be run with Run now.')}</p>
        </div>
        <Switch checked={draft.enabled} onCheckedChange={(v) => set('enabled', v)} />
      </div>

      {error && <p className="text-sm text-red-500">{error}</p>}
      <div className="flex justify-end gap-2">
        {onCancel && (
          <Button variant="ghost" onClick={onCancel}>
            {t('Cancel')}
          </Button>
        )}
        {!isNew && dirty && (
          <Button variant="ghost" onClick={() => setDraft(automation)}>
            {t('Discard changes')}
          </Button>
        )}
        <Button disabled={!dirty && !isNew} onClick={() => void save()}>
          {isNew ? t('Create automation') : t('Save')}
        </Button>
      </div>

      {!isNew && status && (
        <div className="space-y-2">
          <div className="flex items-center gap-3 text-sm">
            <Label className="mr-auto">{t('Runs')}</Label>
            <span className="text-xs text-muted-foreground">{t('Last: {time}', { time: formatTime(status.lastRun) })}</span>
            {automation.enabled && status.nextRun && (
              <span className="text-xs text-muted-foreground">{t('Next: {time}', { time: formatTime(status.nextRun) })}</span>
            )}
          </div>
          {status.history.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('No runs yet.')}</p>
          ) : (
            <div className="divide-y rounded-lg border">
              {status.history.map((h) => (
                <div key={h.at + h.status} className="flex items-center gap-3 px-3 py-2 text-sm">
                  <span className="w-36 text-xs text-muted-foreground">{formatTime(h.at)}</span>
                  <Badge
                    variant="outline"
                    className={cn(
                      'font-normal',
                      h.status === 'started' && 'border-emerald-500/40 text-emerald-500',
                      h.status === 'error' && 'border-red-500/40 text-red-500'
                    )}
                  >
                    {t(RUN_STATUS[h.status])}
                  </Badge>
                  <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{h.reason}</span>
                  {h.chatId && (
                    <Button variant="ghost" size="sm" className="h-7" onClick={() => onOpenChat(h.chatId!)}>
                      {t('Open chat')}
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function Field({ label, className, children }: { label: string; className?: string; children: React.ReactNode }) {
  return (
    <div className={cn('space-y-1.5', className)}>
      <Label>{label}</Label>
      {children}
    </div>
  )
}
