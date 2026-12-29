import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, BookOpen, Bot, Brain, Check, Download, FolderOpen, Sparkles, MessageSquarePlus, Plus, Star, Trash2, Upload } from 'lucide-react'
import { agentHarness, defaultHarness, resolveServer, type AgentDefinition, type AgentsState, type Settings, type SkillInfo, type ToolApprovalMode, type ToolInfo } from '@shared/types'
import { BudgetFields } from '@/components/BudgetFields'
import { ModelInput } from '@/components/ModelInput'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { cleanIpcError, parseMcpToolName, useToolsState } from '@/lib/mcp'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  CLAUDE_MODELS,
  CLAUDE_PERMISSION_MODES,
  CLI_NAMES,
  DEFAULT_QUESTION_TIMEOUT,
  THINKING_EFFORTS,
  type ThinkingEffort
} from '@shared/types'
import { cn } from '@/lib/utils'
import { useServerModels } from '@/lib/servers'
import { EFFORT_NAMES, N_, t, useI18n } from '@/lib/i18n'
import { useCodexModels } from '@/lib/codex'

interface Props {
  state: AgentsState | null
  settings: Settings
  onSettingsChange: (patch: Partial<Settings>) => void
  onStartChat: (agentId: string) => void
}

const slugify = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)

const newAgent = (): AgentDefinition => ({
  id: '',
  name: '',
  description: '',
  systemPrompt: t(
    'You are {{agent}}, ...\n\nDescribe the role, how to work, and what to reply with.\n\nCurrent date: {{date}}. Workspace folder: {{workspace}}.'
  ),
  tools: undefined,
  agents: []
})

export function AgentsView({ state, settings, onSettingsChange, onStartChat }: Props) {
  const { t, tn } = useI18n()
  const [selected, setSelected] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [notice, setNotice] = useState('')
  const agents = state?.agents ?? []

  const run = async (action: () => Promise<string | null>) => {
    try {
      setNotice((await action()) ?? '')
    } catch (err) {
      setNotice(t('Failed: {message}', { message: cleanIpcError(err) }))
    }
  }

  useEffect(() => {
    if (!creating && !agents.some((a) => a.id === selected)) setSelected(agents[0]?.id ?? null)
  }, [agents, selected, creating])

  const current = creating ? null : agents.find((a) => a.id === selected)

  return (
    <div className="flex min-h-0 flex-1 max-md:flex-col">
      <div className="flex w-72 shrink-0 flex-col border-r max-md:max-h-[35%] max-md:w-full max-md:border-r-0 max-md:border-b">
        <div className="flex items-center gap-2 border-b px-4 py-3">
          <h2 className="mr-auto font-semibold">{t('Agents')}</h2>
          <Button
            variant="ghost"
            size="icon"
            className="size-8"
            title={t('Open agents folder')}
            onClick={() => state && void window.octo.openPath(state.dir)}
          >
            <FolderOpen />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-8"
            title={t('Import agent from JSON')}
            onClick={() =>
              void run(async () => {
                const ids = await window.octo.importAgents()
                if (!ids) return null
                if (ids[0]) setSelected(ids[0])
                return tn(ids.length, 'Imported {n} agent', 'Imported {n} agents')
              })
            }
          >
            <Upload />
          </Button>
          <Button size="sm" onClick={() => setCreating(true)}>
            <Plus /> {t('New')}
          </Button>
        </div>
        <div className="flex-1 space-y-1 overflow-y-auto p-2">
          {notice && <div className="rounded-md bg-muted px-2 py-1.5 text-xs text-muted-foreground">{notice}</div>}
          {state?.errors.map((e) => (
            <div key={e.file + e.message} className="flex gap-2 rounded-md bg-amber-500/10 px-2 py-1.5 text-xs text-amber-600 dark:text-amber-400">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <span>
                <span className="font-mono">{e.file}</span>: {e.message}
              </span>
            </div>
          ))}
          {agents.map((a) => (
            <button
              key={a.id}
              onClick={() => {
                setCreating(false)
                setSelected(a.id)
              }}
              className={cn(
                'w-full rounded-lg px-3 py-2 text-left hover:bg-accent',
                !creating && a.id === selected && 'bg-accent'
              )}
            >
              <div className="flex items-center gap-2">
                <Bot className="size-4 text-muted-foreground" />
                <span className="font-medium">{a.name}</span>
                {a.id === settings.defaultAgentId && (
                  <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">
                    {t('default')}
                  </Badge>
                )}
              </div>
              <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{a.description || t('No description')}</p>
            </button>
          ))}
        </div>
        {state && <div className="truncate border-t px-4 py-2 font-mono text-[11px] text-muted-foreground">{state.dir}</div>}
      </div>

      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        {creating ? (
          <AgentEditor
            key="new"
            agent={newAgent()}
            isNew
            agents={agents}
            settings={settings}
            onSaved={(id) => {
              setCreating(false)
              setSelected(id)
            }}
            onCancel={() => setCreating(false)}
          />
        ) : current ? (
          <AgentEditor
            key={current.id}
            agent={current}
            agents={agents}
            settings={settings}
            isDefault={current.id === settings.defaultAgentId}
            onMakeDefault={() => onSettingsChange({ defaultAgentId: current.id })}
            onStartChat={() => onStartChat(current.id)}
            onSaved={(id) => setSelected(id)}
          />
        ) : (
          <div className="p-8 text-sm text-muted-foreground">{t('No agents yet. Click New to create one.')}</div>
        )}
      </div>
    </div>
  )
}

function AgentEditor({
  agent,
  isNew,
  agents,
  settings,
  isDefault,
  onMakeDefault,
  onStartChat,
  onSaved,
  onCancel
}: {
  agent: AgentDefinition
  isNew?: boolean
  agents: AgentDefinition[]
  settings: Settings
  isDefault?: boolean
  onMakeDefault?: () => void
  onStartChat?: () => void
  onSaved: (id: string) => void
  onCancel?: () => void
}) {
  const { t } = useI18n()
  const [draft, setDraft] = useState(agent)
  const [idTouched, setIdTouched] = useState(!isNew)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const toolsState = useToolsState()
  // The file is the source of truth: follow it after saves and edits made outside the app.
  const agentJson = JSON.stringify(agent)
  useEffect(() => {
    if (!isNew) setDraft(JSON.parse(agentJson))
  }, [agentJson, isNew])
  const set = <K extends keyof AgentDefinition>(key: K, value: AgentDefinition[K]) => {
    setSaved(false)
    setDraft((d) => ({ ...d, [key]: value }))
  }
  const dirty = JSON.stringify(draft) !== JSON.stringify(agent)
  // Where the agent runs: "claude-code", "codex", "server:<id>", or "default" (whatever the default server is).
  const runsOn = draft.harness === 'claude-code' || draft.harness === 'codex' ? draft.harness : draft.server ? `server:${draft.server}` : 'default'
  // What actually runs it: "default" follows Settings → Servers, which may be a CLI.
  const harness = agentHarness(draft, settings)
  const cli = harness === 'openai' ? undefined : CLI_NAMES[harness]
  const codexModels = useCodexModels(harness === 'codex' ? settings.codexPath : undefined)
  const cliModels: ReadonlyArray<{ id: string; label: string }> = harness === 'codex' ? codexModels : CLAUDE_MODELS
  const setRunsOn = (value: string) => {
    setSaved(false)
    setDraft((d) => {
      const next = {
        ...d,
        harness: value === 'claude-code' ? ('claude-code' as const) : value === 'codex' ? ('codex' as const) : undefined,
        server: value.startsWith('server:') ? value.slice('server:'.length) : undefined
      }
      // A model belongs to where it runs.
      const same = agentHarness(next, settings) === agentHarness(d, settings)
      return { ...next, model: same ? d.model : undefined }
    })
  }
  const server = cli ? undefined : resolveServer(settings, draft.server)
  const serverModels = useServerModels(server)

  const save = async () => {
    setError('')
    try {
      const clean: AgentDefinition = {
        ...draft,
        id: draft.id.trim(),
        name: draft.name.trim(),
        model: draft.model?.trim() || undefined,
        workspaceDir: draft.workspaceDir?.trim() || undefined
      }
      await window.octo.saveAgent(clean, isNew ? undefined : agent.id)
      setSaved(true)
      onSaved(clean.id)
    } catch (err) {
      setError(cleanIpcError(err))
    }
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6 p-6 max-md:p-4">
      <div className="flex items-center gap-2 max-md:flex-wrap">
        <h2 className="mr-auto text-lg font-semibold">{isNew ? t('New agent') : agent.name}</h2>
        {!isNew && (
          <>
            <Button variant="outline" size="sm" onClick={onStartChat}>
              <MessageSquarePlus /> {t('New chat')}
            </Button>
            <Button variant="outline" size="sm" disabled={isDefault} onClick={onMakeDefault}>
              <Star /> {isDefault ? t('Default agent') : t('Make default')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void window.octo.exportAgent(agent.id).catch((e) => setError(cleanIpcError(e)))}
            >
              <Download /> {t('Export')}
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="size-8 text-muted-foreground"
              title={t('Delete agent')}
              onClick={() => {
                if (confirm(t('Delete the agent "{name}"? Its file {file} is removed.', { name: agent.name, file: `${agent.id}.md` })))
                  void window.octo.deleteAgent(agent.id).catch((e) => setError(cleanIpcError(e)))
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
            placeholder="QA"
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
            placeholder="qa"
            onChange={(e) => {
              setIdTouched(true)
              set('id', e.target.value)
            }}
          />
        </Field>
        <Field label={t('Description (shown to agents that can delegate to this one)')} className="sm:col-span-2">
          <Textarea
            rows={2}
            value={draft.description}
            placeholder={t('What this agent is for and what to give it')}
            onChange={(e) => set('description', e.target.value)}
          />
        </Field>
        <Field label={t('Runs on')}>
          <Select value={runsOn} onValueChange={setRunsOn}>
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="default">
                {t('Default server ({name})', {
                  name: CLI_NAMES[defaultHarness(settings) as keyof typeof CLI_NAMES] ?? resolveServer(settings)?.name ?? '—'
                })}
              </SelectItem>
              {settings.servers.map((s) => (
                <SelectItem key={s.id} value={`server:${s.id}`}>
                  {s.name}
                </SelectItem>
              ))}
              {/* A server the agent file names that is gone: it runs on the default one meanwhile. */}
              {draft.server && !settings.servers.some((s) => s.id === draft.server) && (
                <SelectItem value={`server:${draft.server}`}>{t('{id} (not found: uses the default server)', { id: draft.server })}</SelectItem>
              )}
              {Object.entries(CLI_NAMES).map(([value, name]) => (
                <SelectItem key={value} value={value}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        {cli && (
          <Field label={t('{name} permissions', { name: cli })}>
            <Select
              value={draft.permissionMode ?? 'default'}
              onValueChange={(v) => set('permissionMode', v === 'default' ? undefined : (v as AgentDefinition['permissionMode']))}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CLAUDE_PERMISSION_MODES.map((m) => (
                  <SelectItem key={m} value={m}>
                    {m}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        )}
        {cli && (
          <p className="text-xs text-muted-foreground sm:col-span-2">
            {harness === 'codex'
              ? t("Codex runs the turns in the workspace folder, in its sandbox, with its own tools plus OctoCoder's tools and MCP servers. default: reads freely, asks before edits and anything else. acceptEdits: edits and sandboxed commands in the workspace run without asking. plan: read-only, never asks. bypassPermissions: no sandbox, never asks.")
              : t("Claude Code runs the turns in the workspace folder, with its own tools plus OctoCoder's tools and MCP servers. Tools that need permission ask you in the chat; the mode below changes what needs asking for Claude Code's own tools.")}
          </p>
        )}
        <Field label={t('Model')}>
          {cli ? (
            <Select
              value={draft.model || '__default'}
              onValueChange={(v) => set('model', v === '__default' ? undefined : v)}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__default">{t('{name} default', { name: cli })}</SelectItem>
                {cliModels.map((m) => (
                  <SelectItem key={m.id} value={m.id}>
                    {m.label}
                  </SelectItem>
                ))}
                {draft.model && !cliModels.some((m) => m.id === draft.model) && (
                  <SelectItem value={draft.model}>{draft.model}</SelectItem>
                )}
              </SelectContent>
            </Select>
          ) : (
            <ModelInput
              value={draft.model ?? ''}
              models={serverModels}
              placeholder={t('Default ({value})', { value: server?.model || '—' })}
              onChange={(v) => set('model', v)}
            />
          )}
        </Field>
        <div className="grid grid-cols-2 gap-4 max-sm:grid-cols-1">
          <Field label={t('Temperature')}>
            <Input
              type="number"
              step={0.1}
              min={0}
              max={2}
              value={draft.temperature ?? ''}
              placeholder={String(settings.temperature)}
              onChange={(e) => set('temperature', e.target.value === '' ? undefined : Number(e.target.value))}
            />
          </Field>
        </div>
        <Field label={t('Default thinking effort')}>
          <Select
            value={draft.effort ?? 'default'}
            onValueChange={(v) => set('effort', v === 'default' ? undefined : (v as ThinkingEffort))}
          >
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="default">{t('Model default')}</SelectItem>
              {THINKING_EFFORTS.map((e) => (
                <SelectItem key={e} value={e}>
                  {t(EFFORT_NAMES[e])}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field label={t('Workspace folder')} className="sm:col-span-2">
          <div className="flex gap-2">
            <Input
              value={draft.workspaceDir ?? ''}
              placeholder={t('Default ({value})', { value: settings.workspaceDir })}
              className="font-mono text-xs"
              onChange={(e) => set('workspaceDir', e.target.value)}
            />
            <Button
              variant="outline"
              size="icon"
              title={t('Choose folder')}
              onClick={async () => {
                const dir = await window.octo.pickDirectory(draft.workspaceDir || settings.workspaceDir)
                if (dir) set('workspaceDir', dir)
              }}
            >
              <FolderOpen />
            </Button>
          </div>
        </Field>
        <div className="flex items-center justify-between rounded-lg border px-3 py-2 sm:col-span-2">
          <div>
            <Label>{t('Read AGENTS.md')}</Label>
            <p className="text-xs text-muted-foreground">
              {t('Add AGENTS.md from the workspace folder and its parents (up to the repository root) to the prompt.')}
            </p>
          </div>
          <Switch
            checked={draft.readAgentsMd !== false}
            onCheckedChange={(v) => set('readAgentsMd', v ? undefined : false)}
          />
        </div>
        {!cli && (
          <div className="space-y-1.5 sm:col-span-2">
            <Label>{t('Limits per reply')}</Label>
            <p className="text-xs text-muted-foreground">
              {t('Empty uses the defaults from Settings; 0 means unlimited. See below for what happens when one is reached.')}
            </p>
            <BudgetFields value={draft.budget ?? {}} inherited={settings.budget} onChange={(b) => set('budget', Object.keys(b).length ? b : undefined)} />
          </div>
        )}
        {!cli && (
          <div className="flex items-center justify-between gap-4 rounded-md border p-3 sm:col-span-2">
            <div className="space-y-0.5">
              <Label>{t('Summarize when a limit is reached')}</Label>
              <p className="text-xs text-muted-foreground">
                {t('When a limit is hit or the agent gets stuck, ask the model for a final summary of what it finished, what is left and what to do next. Off: the run just stops.')}
              </p>
            </div>
            <Switch checked={draft.summarize !== false} onCheckedChange={(v) => set('summarize', v ? undefined : false)} />
          </div>
        )}
        <div className="space-y-3 rounded-md border p-3 sm:col-span-2">
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <Label>{t('Answer for me when I do not reply to a question')}</Label>
              <p className="text-xs text-muted-foreground">
                {t('When the agent asks you something and you stay silent, send it an automatic answer and let it continue. Off: it waits for you as long as it takes.')}
              </p>
            </div>
            <Switch
              checked={draft.questionTimeout?.enabled === true}
              onCheckedChange={(v) =>
                set('questionTimeout', { ...DEFAULT_QUESTION_TIMEOUT, ...draft.questionTimeout, enabled: v })
              }
            />
          </div>
          {draft.questionTimeout?.enabled && (
            <div className="grid gap-3 sm:grid-cols-[8rem_1fr]">
              <div className="space-y-1.5">
                <Label>{t('Wait (seconds)')}</Label>
                <Input
                  type="number"
                  min={1}
                  value={draft.questionTimeout.seconds}
                  onChange={(e) =>
                    set('questionTimeout', {
                      ...draft.questionTimeout!,
                      seconds: Math.max(1, Math.floor(Number(e.target.value)) || 1)
                    })
                  }
                />
              </div>
              <div className="space-y-1.5">
                <Label>{t('Automatic answer')}</Label>
                <Textarea
                  rows={3}
                  value={draft.questionTimeout.response}
                  onChange={(e) => set('questionTimeout', { ...draft.questionTimeout!, response: e.target.value })}
                />
                <p className="text-[11px] text-muted-foreground">
                  {t('Sent to the agent as your answer, for text questions and as "Other" for choice questions.')}
                </p>
              </div>
            </div>
          )}
        </div>
        <MemoryEditor
          agentId={agent.id}
          isNew={!!isNew}
          enabled={draft.memory !== false}
          onEnabledChange={(v) => set('memory', v ? undefined : false)}
          readOnly={harness === 'claude-code'}
        />
        <div className="flex items-center justify-between rounded-lg border p-3 sm:col-span-2">
          <div>
            <Label className="flex items-center gap-1.5">
              <BookOpen className="size-3.5" /> {t('Chat knowledge')}
            </Label>
            <p className="text-xs text-muted-foreground">
              {t('Two linked graphs the agent keeps for each chat, separate from its memory: what it is exploring (goals, intents, facts, findings, notes) and the things involved (entities and relations). No size limit: the agent sees a compact overview and looks up the rest.')}
            </p>
          </div>
          <Switch checked={draft.knowledge !== false} onCheckedChange={(v) => set('knowledge', v ? undefined : false)} />
        </div>
        <SkillsPicker value={draft.skills} onChange={(v) => set('skills', v)} />
      </div>

      <Field label={t('System prompt')}>
        <Textarea
          rows={12}
          className="font-mono text-xs"
          value={draft.systemPrompt}
          onChange={(e) => set('systemPrompt', e.target.value)}
        />
        <p className="text-xs text-muted-foreground">
          {t('Placeholders:')} <code>{'{{agent}}'}</code> <code>{'{{date}}'}</code> <code>{'{{workspace}}'}</code>{' '}
          <code>{'{{os}}'}</code>
        </p>
      </Field>

      <ToolPicker
        tools={toolsState?.tools ?? []}
        value={draft.tools}
        onChange={(v) => set('tools', v)}
        settings={settings}
        approval={draft.toolApproval}
        onApprovalChange={(v) => set('toolApproval', v)}
      />

      <div className="space-y-2">
        <Label>{t('Can delegate to')}</Label>
        <p className="text-xs text-muted-foreground">
          {t('Each selected agent becomes a tool this agent can call to hand off a task. The delegated work runs in its own chat, nested under this one.')}
        </p>
        <div className="flex flex-wrap gap-2">
          {agents
            .map((a) => (
              <Chip
                key={a.id}
                label={a.name}
                on={!!draft.agents?.includes(a.id)}
                onClick={() =>
                  set(
                    'agents',
                    draft.agents?.includes(a.id)
                      ? draft.agents.filter((x) => x !== a.id)
                      : [...(draft.agents ?? []), a.id]
                  )
                }
              />
            ))}
          {agents.length === 0 && <span className="text-xs text-muted-foreground">{t('Create more agents first.')}</span>}
        </div>
      </div>

      {error && <p className="text-sm text-red-500">{error}</p>}
      <div className="sticky bottom-0 flex justify-end gap-2 border-t bg-background/95 py-3 backdrop-blur">
        {onCancel && (
          <Button variant="ghost" onClick={onCancel}>
            {t('Cancel')}
          </Button>
        )}
        {!isNew && dirty && (
          <Button variant="ghost" onClick={() => setDraft(agent)}>
            {t('Discard changes')}
          </Button>
        )}
        <Button disabled={!dirty && !isNew} onClick={() => void save()}>
          {saved && !dirty ? <Check /> : null}
          {isNew ? t('Create agent') : t('Save')}
        </Button>
      </div>
    </div>
  )
}

/** The agent's long-term notes (see memory.ts): editable here, and edited by the agent with remember/forget. */
/** Which skills (from the skills folder in Settings) an agent may use: all of them, or the ticked ones. */
function SkillsPicker({ value, onChange }: { value: string[] | undefined; onChange: (v: string[] | undefined) => void }) {
  const { t } = useI18n()
  const [skills, setSkills] = useState<SkillInfo[]>([])
  useEffect(() => {
    window.octo.listSkills().then(setSkills, () => setSkills([]))
  }, [])
  const all = value === undefined
  const chosen = new Set((value ?? []).map((n) => n.toLowerCase()))
  const toggle = (name: string, on: boolean) => {
    const next = new Set(chosen)
    if (on) next.add(name.toLowerCase())
    else next.delete(name.toLowerCase())
    // Keep the skills' own spelling, and any ticked name that is not in the folder (yet).
    onChange([
      ...skills.filter((s) => next.has(s.name.toLowerCase())).map((s) => s.name),
      ...(value ?? []).filter((n) => !skills.some((s) => s.name.toLowerCase() === n.toLowerCase()) && next.has(n.toLowerCase()))
    ])
  }
  return (
    <div className="space-y-3 rounded-lg border p-3 sm:col-span-2">
      <div className="flex items-center justify-between gap-3">
        <div>
          <Label className="flex items-center gap-1.5">
            <Sparkles className="size-3.5" /> {t('Skills')}
          </Label>
          <p className="text-xs text-muted-foreground">
            {t('Saved instructions from the skills folder (Settings). The agent sees each allowed skill\'s name and description and loads the full instructions when a request matches.')}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
          {all ? t('All skills') : t('Only the ones ticked')}
          <Switch checked={all} onCheckedChange={(v) => onChange(v ? undefined : skills.map((s) => s.name))} />
        </div>
      </div>
      {!all && (
        <div className="space-y-1">
          {skills.length === 0 && <p className="text-xs text-muted-foreground">{t('There are no skills in the skills folder yet.')}</p>}
          {skills.map((s) => (
            <label key={s.name} className="flex cursor-pointer items-start gap-2 rounded-md px-1 py-1 hover:bg-accent/40">
              <input
                type="checkbox"
                className="mt-1"
                checked={chosen.has(s.name.toLowerCase())}
                onChange={(e) => toggle(s.name, e.target.checked)}
              />
              <span className="min-w-0">
                <span className="block text-sm font-medium">{s.name}</span>
                <span className="line-clamp-2 block text-xs text-muted-foreground">{s.description}</span>
              </span>
            </label>
          ))}
        </div>
      )}
    </div>
  )
}

function MemoryEditor({
  agentId,
  isNew,
  enabled,
  onEnabledChange,
  readOnly
}: {
  agentId: string
  isNew: boolean
  enabled: boolean
  onEnabledChange: (enabled: boolean) => void
  readOnly: boolean
}) {
  const { t, tn } = useI18n()
  const [saved, setSaved] = useState('')
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const [justSaved, setJustSaved] = useState(false)

  const load = () => {
    if (isNew) return
    void window.octo.getAgentMemory(agentId).then((m) => {
      setSaved(m)
      setText(m)
    })
  }
  useEffect(load, [agentId, isNew])

  const notes = text.split('\n').filter((l) => l.trim()).length
  return (
    <div className="space-y-2 rounded-lg border p-3 sm:col-span-2">
      <div className="flex items-center justify-between">
        <div>
          <Label className="flex items-center gap-1.5">
            <Brain className="size-3.5" /> {t('Memory')}
          </Label>
          <p className="text-xs text-muted-foreground">
            {readOnly
              ? t('Notes are added to the prompt. Claude Code agents cannot add to them.')
              : t('Notes the agent keeps between conversations. It adds and removes them with the remember and forget tools, and sees them at the start of every chat.')}
          </p>
        </div>
        {!readOnly && <Switch checked={enabled} onCheckedChange={onEnabledChange} />}
      </div>
      {isNew ? (
        <p className="text-xs text-muted-foreground">{t('Create the agent first.')}</p>
      ) : (
        <>
          <Textarea
            rows={6}
            className="font-mono text-xs"
            value={text}
            placeholder={t('No notes yet. One note per line, starting with “- ”.')}
            onChange={(e) => {
              setText(e.target.value)
              setJustSaved(false)
            }}
          />
          {error && <p className="text-xs text-red-500">{error}</p>}
          <div className="flex items-center gap-2">
            <span className="mr-auto text-xs text-muted-foreground">
              {tn(notes, '{n} note', '{n} notes')}
            </span>
            {text !== saved && (
              <Button variant="ghost" size="sm" onClick={load}>
                {t('Discard')}
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={text === saved}
              onClick={() => {
                setError('')
                window.octo
                  .setAgentMemory(agentId, text)
                  .then(() => {
                    setSaved(text.trim())
                    setText(text.trim())
                    setJustSaved(true)
                  })
                  .catch((e) => setError(cleanIpcError(e)))
              }}
            >
              {justSaved && text === saved ? <Check /> : null}
              {t('Save memory')}
            </Button>
          </div>
        </>
      )}
    </div>
  )
}

const APPROVAL_LABELS: Record<ToolApprovalMode, string> = {
  ask: N_('Ask me every time'),
  auto: N_('Run without asking')
}

function ToolPicker({
  tools,
  value,
  onChange,
  settings,
  approval,
  onApprovalChange
}: {
  tools: ToolInfo[]
  value: string[] | undefined
  onChange: (value: string[] | undefined) => void
  settings: Settings
  approval: Record<string, ToolApprovalMode> | undefined
  onApprovalChange: (value: Record<string, ToolApprovalMode> | undefined) => void
}) {
  const { t } = useI18n()
  const all = value === undefined
  const servers = useMemo(() => [...new Set(tools.map((t) => t.server).filter(Boolean))] as string[], [tools])
  const has = (p: string) => !!value?.includes(p)
  const toggle = (p: string) => onChange(has(p) ? value!.filter((x) => x !== p) : [...(value ?? []), p])
  const known = new Set([...tools.map((t) => t.name), ...servers.map((s) => `mcp__${s}__*`)])
  const custom = (value ?? []).filter((p) => !known.has(p))

  // Without a choice for this agent, a tool follows Settings → Tools.
  const mode = (t: ToolInfo): ToolApprovalMode =>
    approval?.[t.name] ?? ({ ...t.defaults, ...settings.tools?.[t.name] }.autoApprove ? 'auto' : 'ask')
  const setMode = (t: ToolInfo, m: ToolApprovalMode) => onApprovalChange({ ...approval, [t.name]: m })

  const table = (rows: ToolInfo[], title: (t: ToolInfo) => string, covered: boolean) => (
    <ToolTable
      rows={rows}
      title={title}
      enabled={(t) => all || covered || has(t.name)}
      locked={all || covered}
      toggle={(t) => toggle(t.name)}
      mode={mode}
      setMode={setMode}
    />
  )

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <div>
          <Label>{t('Tools')}</Label>
          <p className="text-xs text-muted-foreground">
            {t('Pick the tools this agent can use, and whether each one needs your approval before it runs. Tools you leave alone follow Settings → Tools.')}
          </p>
        </div>
        <div className="flex items-center gap-2 text-sm">
          {t('All enabled tools')}
          <Switch checked={all} onCheckedChange={(v) => onChange(v ? undefined : tools.filter((t) => !t.server).map((t) => t.name))} />
        </div>
      </div>
      <div className="space-y-3 rounded-lg border p-3">
        <div className="space-y-1.5">
          <div className="text-xs font-medium">{t('Installed Tools')}</div>
          {table(tools.filter((t) => !t.server), (t) => t.name, false)}
        </div>
        {servers.map((server) => {
          const wildcard = `mcp__${server}__*`
          return (
            <div key={server} className="space-y-1.5">
              <div className="flex items-center justify-between">
                <div className="text-xs font-medium">MCP · {server}</div>
                {!all && (
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    {t('All tools')}
                    <Switch checked={has(wildcard)} onCheckedChange={() => toggle(wildcard)} />
                  </div>
                )}
              </div>
              {table(
                tools.filter((t) => t.server === server),
                (t) => parseMcpToolName(t.name)?.tool ?? t.name,
                has(wildcard)
              )}
            </div>
          )
        })}
        {!all && custom.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-xs text-muted-foreground">{t('Not currently available (kept in the file)')}</div>
            <div className="flex flex-wrap gap-2">
              {custom.map((p) => (
                <Chip key={p} label={p} mono on onClick={() => toggle(p)} />
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function ToolTable({
  rows,
  title,
  enabled,
  locked,
  toggle,
  mode,
  setMode
}: {
  rows: ToolInfo[]
  title: (t: ToolInfo) => string
  enabled: (t: ToolInfo) => boolean
  locked: boolean
  toggle: (t: ToolInfo) => void
  mode: (t: ToolInfo) => ToolApprovalMode
  setMode: (t: ToolInfo, m: ToolApprovalMode) => void
}) {
  const { t } = useI18n()
  return (
    <table className="w-full text-left text-xs">
      <thead className="text-muted-foreground">
        <tr className="border-b">
          <th className="w-16 py-1 pr-2 font-medium">{t('Enable')}</th>
          <th className="py-1 pr-2 font-medium">{t('Title')}</th>
          <th className="py-1 pr-2 font-medium">{t('Description')}</th>
          <th className="w-44 py-1 font-medium">{t('Approval')}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.name} className="border-b align-top last:border-0">
            <td className="py-1.5 pr-2">
              <Switch checked={enabled(row)} disabled={locked} onCheckedChange={() => toggle(row)} />
            </td>
            <td className="py-1.5 pr-2 font-mono">{title(row)}</td>
            <td className="py-1.5 pr-2 text-muted-foreground">
              {/* MCP descriptions start with [MCP server "name"] for the model; the table is already grouped by server. */}
              {row.description.replace(/^\[MCP server "[^"]*"\]\s*/, '')}
            </td>
            <td className="py-1">
              <Select value={mode(row)} onValueChange={(v) => setMode(row, v as ToolApprovalMode)}>
                <SelectTrigger className="h-7 w-full text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(APPROVAL_LABELS) as ToolApprovalMode[]).map((m) => (
                    <SelectItem key={m} value={m}>
                      {t(APPROVAL_LABELS[m])}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function Chip({
  label,
  on,
  onClick,
  mono,
  title
}: {
  label: string
  on: boolean
  onClick: () => void
  mono?: boolean
  title?: string
}) {
  return (
    <button
      onClick={onClick}
      title={title}
      className={cn(
        'inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs transition',
        mono && 'font-mono',
        on ? 'border-primary bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-accent hover:text-foreground'
      )}
    >
      {on && <Check className="size-3" />}
      {label}
    </button>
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
