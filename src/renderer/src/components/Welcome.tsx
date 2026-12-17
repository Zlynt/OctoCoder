// First-run welcome screen: picks the language, connects a model server, chooses the workspace
// and default agent. Shown until Settings.setupComplete is set (by finishing or skipping), and
// again from Help → Setup Assistant…. Everything here is also in Settings.

import { useState } from 'react'
import { ArrowLeft, ArrowRight, Check, CheckCircle2, FolderOpen, Loader2, PlugZap, XCircle } from 'lucide-react'
import type { AgentDefinition, Settings } from '@shared/types'
import { OCTOPUS_INNER, OCTOPUS_VIEWBOX } from '@shared/octopus'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { parseLimit } from '@/components/ModelLimits'
import { cleanIpcError } from '@/lib/mcp'
import { cn } from '@/lib/utils'
import { LANGUAGES, useI18n, type LangChoice } from '@/lib/i18n'

/** Common local OpenAI-compatible servers and their default addresses. */
const PRESETS = [
  { name: 'llama.cpp', url: 'http://127.0.0.1:8080/v1' },
  { name: 'Ollama', url: 'http://127.0.0.1:11434/v1' },
  { name: 'LM Studio', url: 'http://127.0.0.1:1234/v1' },
  { name: 'vLLM', url: 'http://127.0.0.1:8000/v1' }
]

const STEPS = ['welcome', 'server', 'workspace', 'done'] as const
type Step = (typeof STEPS)[number]

type Probe = { state: 'idle' } | { state: 'testing' } | { state: 'ok'; models: string[] } | { state: 'error'; message: string }

interface Props {
  settings: Settings
  agents: AgentDefinition[]
  /** Saves the choices and marks the setup complete. */
  onFinish: (patch: Partial<Settings>) => void | Promise<void>
}

export function Welcome({ settings, agents, onFinish }: Props) {
  const { t, tn, choice, setChoice } = useI18n()
  const isMac = window.octo.platform === 'darwin'
  const [step, setStep] = useState<Step>('welcome')
  const [draft, setDraft] = useState(settings)
  const [probe, setProbe] = useState<Probe>({ state: 'idle' })
  const [saving, setSaving] = useState(false)
  // Agents at once on the chosen model; saved for whichever model is chosen when setup finishes.
  const [limit, setLimit] = useState(() => settings.modelAgentLimits?.[settings.model] ?? settings.maxAgentsPerModel ?? 0)
  const set = <K extends keyof Settings>(key: K, value: Settings[K]) => setDraft((d) => ({ ...d, [key]: value }))

  const index = STEPS.indexOf(step)
  const go = (delta: number) => setStep(STEPS[Math.min(STEPS.length - 1, Math.max(0, index + delta))])

  const test = async (connection = draft) => {
    setProbe({ state: 'testing' })
    try {
      const models = await window.octo.listModels({ baseUrl: connection.baseUrl, apiKey: connection.apiKey })
      setProbe({ state: 'ok', models })
      // Keep a model the server has; otherwise take its first one.
      if (models.length && !models.includes(connection.model)) set('model', models[0])
    } catch (err) {
      setProbe({ state: 'error', message: cleanIpcError(err) })
    }
  }

  // A changed address or key makes the last test result stale.
  const setConnection = (key: 'baseUrl' | 'apiKey', value: string) => {
    set(key, value)
    setProbe({ state: 'idle' })
  }

  const finish = async (patch: Partial<Settings>) => {
    setSaving(true)
    try {
      await onFinish({ ...patch, setupComplete: true })
    } finally {
      setSaving(false)
    }
  }

  const models = probe.state === 'ok' ? probe.models : []
  const agent = agents.find((a) => a.id === draft.defaultAgentId)

  return (
    <div className="flex h-full flex-col bg-background">
      {/* Title bar strip: lets the window be dragged and keeps clear of the macOS traffic lights. */}
      <div className={cn('drag flex shrink-0 items-center justify-end px-4', isMac ? 'h-12' : 'h-10')}>
        {step !== 'done' && (
          <button
            className="no-drag text-xs text-muted-foreground hover:text-foreground hover:underline disabled:opacity-50"
            disabled={saving}
            onClick={() => void finish({})}
          >
            {t('Skip setup')}
          </button>
        )}
      </div>

      <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-6 pb-8">
        <div className="my-auto w-full max-w-xl py-6">
          {step === 'welcome' && (
            <div className="flex flex-col items-center text-center">
              <svg
                viewBox={OCTOPUS_VIEWBOX}
                className="mb-4 h-32 w-28 overflow-visible"
                aria-hidden
                dangerouslySetInnerHTML={{ __html: OCTOPUS_INNER }}
              />
              <h1 className="text-3xl font-semibold tracking-tight">{t('Welcome to OctoCoder')}</h1>
              <p className="mt-2 max-w-md text-muted-foreground">{t('AI agents that work together, on your own model.')}</p>
              <p className="mt-1 max-w-md text-sm text-muted-foreground">
                {t('A few quick steps connect your model and pick where agents work. You can change all of it later in Settings.')}
              </p>
              <div className="mt-8 w-64 space-y-1.5 text-left">
                <Label>{t('Language')}</Label>
                <Select value={choice} onValueChange={(v) => setChoice(v as LangChoice)}>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="auto">{t('Automatic (system language)')}</SelectItem>
                    {LANGUAGES.map((l) => (
                      <SelectItem key={l.id} value={l.id}>
                        {l.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <Button size="lg" className="mt-8" onClick={() => go(1)}>
                {t('Get started')} <ArrowRight />
              </Button>
            </div>
          )}

          {step === 'server' && (
            <StepCard
              title={t('Connect your model')}
              description={t('OctoCoder works with any OpenAI-compatible server, on this computer or on your network.')}
            >
              <div className="space-y-1.5">
                <Label>{t('Server')}</Label>
                <div className="flex flex-wrap gap-2">
                  {PRESETS.map((p) => (
                    <button
                      key={p.name}
                      onClick={() => {
                        const next = { ...draft, baseUrl: p.url }
                        setDraft(next)
                        void test(next)
                      }}
                      className={cn(
                        'rounded-full border px-3 py-1 text-xs transition hover:bg-accent',
                        draft.baseUrl === p.url && 'border-primary bg-primary/10 text-foreground'
                      )}
                    >
                      {p.name}
                    </button>
                  ))}
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="welcome-url">Base URL</Label>
                <div className="flex gap-2">
                  <Input
                    id="welcome-url"
                    className="font-mono text-xs"
                    value={draft.baseUrl}
                    onChange={(e) => setConnection('baseUrl', e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && void test()}
                  />
                  <Button variant="outline" onClick={() => void test()} disabled={probe.state === 'testing' || !draft.baseUrl.trim()}>
                    {probe.state === 'testing' ? <Loader2 className="animate-spin" /> : <PlugZap />}
                    {t('Test connection')}
                  </Button>
                </div>
                {probe.state === 'ok' && (
                  <p className="flex items-center gap-1.5 text-xs text-emerald-600 dark:text-emerald-400">
                    <CheckCircle2 className="size-3.5" />
                    {models.length
                      ? tn(models.length, 'Connected. {n} model available.', 'Connected. {n} models available.')
                      : t('Connected, but the server lists no models.')}
                  </p>
                )}
                {probe.state === 'error' && (
                  <p className="flex items-start gap-1.5 text-xs text-red-500">
                    <XCircle className="mt-px size-3.5 shrink-0" />
                    <span>{t('Could not connect: {error}', { error: probe.message })}</span>
                  </p>
                )}
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label>{t('Model')}</Label>
                  {models.length ? (
                    <Select value={draft.model} onValueChange={(v) => set('model', v)}>
                      <SelectTrigger className="w-full font-mono text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {models.map((m) => (
                          <SelectItem key={m} value={m} className="font-mono text-xs">
                            {m}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <Input className="font-mono text-xs" value={draft.model} onChange={(e) => set('model', e.target.value)} />
                  )}
                </div>
                <div className="space-y-1.5">
                  <Label>{t('API key (optional)')}</Label>
                  <Input type="password" value={draft.apiKey} onChange={(e) => setConnection('apiKey', e.target.value)} />
                </div>
                <div className="space-y-1.5">
                  <Label>{t('Context window (tokens, for the usage meter; 0 = unknown)')}</Label>
                  <Input
                    type="number"
                    min={0}
                    step={1024}
                    value={draft.contextWindow}
                    onChange={(e) => set('contextWindow', Math.max(0, Number(e.target.value)))}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label>{t('Agents at once on this model (0 = unlimited)')}</Label>
                  <Input type="number" min={0} step={1} value={limit} onChange={(e) => setLimit(parseLimit(e.target.value))} />
                </div>
                <p className="-mt-2 text-xs text-muted-foreground sm:col-span-2">
                  {t('More agents than the server can run in parallel slow each other down. With llama.cpp, match its --parallel setting; the others wait their turn.')}
                </p>
              </div>
              <details className="rounded-lg border px-3 py-2 text-sm">
                <summary className="cursor-pointer text-muted-foreground select-none">{t('Using Claude Code?')}</summary>
                <div className="mt-3 space-y-1.5">
                  <p className="text-xs text-muted-foreground">
                    {t('Agents can also run through the Claude Code CLI instead of the model server. Choose it per agent, or per chat next to the model.')}
                  </p>
                  <Label>{t('Claude Code path (for agents using the Claude Code harness; empty = “claude” from PATH)')}</Label>
                  <Input
                    className="font-mono text-xs"
                    placeholder="claude"
                    value={draft.claudePath}
                    onChange={(e) => set('claudePath', e.target.value)}
                  />
                </div>
              </details>
            </StepCard>
          )}

          {step === 'workspace' && (
            <StepCard title={t('Choose where agents work')} description={t('Agents read and change files in the workspace folder. Relative paths in tools resolve there.')}>
              <div className="space-y-1.5">
                <Label>{t('Workspace folder')}</Label>
                <div className="flex gap-2">
                  <Input className="font-mono text-xs" value={draft.workspaceDir} onChange={(e) => set('workspaceDir', e.target.value)} />
                  <Button
                    variant="outline"
                    onClick={async () => {
                      const dir = await window.octo.pickDirectory(draft.workspaceDir)
                      if (dir) set('workspaceDir', dir)
                    }}
                  >
                    <FolderOpen /> {t('Choose folder')}
                  </Button>
                </div>
              </div>
              {agents.length > 0 && (
                <div className="space-y-1.5">
                  <Label>{t('Default agent (for new chats)')}</Label>
                  <div className="grid max-h-72 gap-2 overflow-y-auto sm:grid-cols-2">
                    {agents.map((a) => (
                      <button
                        key={a.id}
                        onClick={() => set('defaultAgentId', a.id)}
                        className={cn(
                          'relative rounded-lg border px-3 py-2 text-left transition hover:bg-accent',
                          draft.defaultAgentId === a.id && 'border-primary bg-primary/5'
                        )}
                      >
                        {draft.defaultAgentId === a.id && <Check className="absolute top-2 right-2 size-3.5 text-primary" />}
                        <div className="pr-5 text-sm font-medium">{a.name}</div>
                        <div className="line-clamp-2 text-xs text-muted-foreground">{a.description}</div>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </StepCard>
          )}

          {step === 'done' && (
            <div className="flex flex-col items-center text-center">
              <div className="mb-4 flex size-14 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                <Check className="size-7" />
              </div>
              <h1 className="text-2xl font-semibold">{t('You’re all set')}</h1>
              <p className="mt-1 text-sm text-muted-foreground">{t('You can change any of this later in Settings.')}</p>
              <dl className="mt-6 w-full divide-y rounded-lg border text-left text-sm">
                <Summary label={t('Server')} value={draft.baseUrl} mono />
                <Summary label={t('Model')} value={draft.model || '—'} mono />
                <Summary label={t('Agents at once')} value={limit ? String(limit) : t('Unlimited')} />
                <Summary label={t('Workspace folder')} value={draft.workspaceDir} mono />
                <Summary label={t('Default agent (for new chats)')} value={agent?.name ?? '—'} />
              </dl>
              <Button
                size="lg"
                className="mt-8"
                disabled={saving}
                onClick={() =>
                  void finish({
                    baseUrl: draft.baseUrl.trim(),
                    apiKey: draft.apiKey,
                    model: draft.model.trim(),
                    contextWindow: draft.contextWindow,
                    claudePath: draft.claudePath.trim(),
                    modelAgentLimits: limitsFor(draft, draft.model.trim(), limit),
                    workspaceDir: draft.workspaceDir.trim(),
                    defaultAgentId: draft.defaultAgentId
                  })
                }
              >
                {saving && <Loader2 className="animate-spin" />}
                {t('Start chatting')}
              </Button>
            </div>
          )}
        </div>
      </div>

      <footer className="flex shrink-0 items-center justify-between border-t px-6 py-3">
        <Button variant="ghost" onClick={() => go(-1)} className={cn(index === 0 && 'invisible')}>
          <ArrowLeft /> {t('Back')}
        </Button>
        <div className="flex gap-1.5" aria-label={t('Step {n} of {total}', { n: index + 1, total: STEPS.length })}>
          {STEPS.map((s, i) => (
            <span key={s} className={cn('h-1.5 rounded-full transition-all', i === index ? 'w-6 bg-primary' : 'w-1.5 bg-muted-foreground/30')} />
          ))}
        </div>
        <Button onClick={() => go(1)} className={cn((index === 0 || step === 'done') && 'invisible')}>
          {t('Continue')} <ArrowRight />
        </Button>
      </footer>
    </div>
  )
}

/** The per-model limits with `limit` for `model`; no entry when it would only repeat the default. */
function limitsFor(settings: Settings, model: string, limit: number): Record<string, number> {
  const limits = { ...(settings.modelAgentLimits ?? {}) }
  if (!model) return limits
  if (limit === (settings.maxAgentsPerModel ?? 0)) delete limits[model]
  else limits[model] = limit
  return limits
}

function StepCard({ title, description, children }: { title: string; description: string; children: React.ReactNode }) {
  return (
    <div>
      <h1 className="text-2xl font-semibold">{title}</h1>
      <p className="mt-1 text-sm text-muted-foreground">{description}</p>
      <div className="mt-6 space-y-5">{children}</div>
    </div>
  )
}

function Summary({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-baseline gap-4 px-3 py-2">
      <dt className="w-40 shrink-0 text-muted-foreground">{label}</dt>
      <dd className={cn('min-w-0 truncate', mono && 'font-mono text-xs')} title={value}>
        {value}
      </dd>
    </div>
  )
}
