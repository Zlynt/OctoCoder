import { useEffect, useState } from 'react'
import { AlertTriangle, FolderOpen, RefreshCw, RotateCcw } from 'lucide-react'
import type { AgentDefinition, McpState, Settings, ToolInfo } from '@shared/types'
import { McpPanel } from '@/components/McpPanel'
import { LspPanel } from '@/components/LspPanel'
import { BudgetFields } from '@/components/BudgetFields'
import { ModelLimits } from '@/components/ModelLimits'
import { ServersPanel } from '@/components/ServersPanel'
import { finalizeServers } from '@/lib/servers'
import { UpdateSettings } from '@/components/Updates'
import { WebAccessSettings } from '@/components/WebAccessSettings'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cleanIpcError, parseMcpToolName, useToolsState } from '@/lib/mcp'
import { LANGUAGES, useI18n, type LangChoice } from '@/lib/i18n'

export type SettingsTab = 'general' | 'servers' | 'tools' | 'mcp' | 'lsp' | 'updates'

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  tab: SettingsTab
  onTabChange: (tab: SettingsTab) => void
  settings: Settings
  agents: AgentDefinition[]
  mcpState: McpState | null
  onSave: (settings: Settings) => void | Promise<void>
}

export function SettingsDialog({ open, onOpenChange, tab, onTabChange, settings, agents, mcpState, onSave }: Props) {
  const { t, choice, setChoice } = useI18n()
  const [draft, setDraft] = useState(settings)
  // MCP tools come and go as servers connect, so refresh with the MCP state.
  const toolsState = useToolsState(mcpState)
  const tools = toolsState?.tools ?? []
  const [toolsError, setToolsError] = useState('')
  /** Every model the servers list, suggested for the per-model limits. */
  const [models, setModels] = useState<string[]>([])

  const set = <K extends keyof Settings>(key: K, value: Settings[K]) => setDraft((d) => ({ ...d, [key]: value }))

  const refreshModels = async (servers = draft.servers) => {
    const lists = await Promise.all(
      servers.map((s) => window.octo.listModels({ baseUrl: s.baseUrl, apiKey: s.apiKey }).catch(() => [] as string[]))
    )
    setModels([...new Set(lists.flat())])
  }

  useEffect(() => {
    if (!open) return
    setDraft(settings)
    // Re-read: "Always allow" in a chat can change tool permissions in the background.
    void window.octo.getSettings().then((fresh) => {
      setDraft(fresh)
      void refreshModels(fresh.servers)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const perm = (tool: ToolInfo) => ({ ...tool.defaults, ...draft.tools[tool.name] })
  const setPerm = (name: string, key: 'enabled' | 'autoApprove', value: boolean) =>
    setDraft((d) => ({ ...d, tools: { ...d.tools, [name]: { ...d.tools[name], [key]: value } } }))

  const groups = new Map<string, ToolInfo[]>()
  for (const tool of tools) {
    const key = tool.server ? `MCP · ${tool.server}` : t('Tools folder')
    groups.set(key, [...(groups.get(key) ?? []), tool])
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[88dvh] flex-col max-sm:p-4 sm:max-w-2xl [&>*]:min-w-0">
        <DialogHeader>
          <DialogTitle>{t('Settings')}</DialogTitle>
          <DialogDescription>{t('Model servers, tools and MCP servers.')}</DialogDescription>
        </DialogHeader>

        <Tabs value={tab} onValueChange={(v) => onTabChange(v as SettingsTab)} className="min-h-0 min-w-0 flex-1">
          <TabsList className="max-w-full shrink-0 justify-start overflow-x-auto overflow-y-hidden">
            <TabsTrigger value="general">{t('General')}</TabsTrigger>
            <TabsTrigger value="servers">{t('Servers')}</TabsTrigger>
            <TabsTrigger value="tools">{t('Tools')}</TabsTrigger>
            <TabsTrigger value="mcp">{t('MCP servers')}</TabsTrigger>
            <TabsTrigger value="lsp">LSP</TabsTrigger>
            <TabsTrigger value="updates">{t('Updates')}</TabsTrigger>
          </TabsList>

          <div className="-mx-1 mt-2 min-h-0 flex-1 overflow-y-auto px-1 pb-1">
            <TabsContent value="general" className="space-y-6">
              <section className="grid gap-4 max-sm:grid-cols-[minmax(0,1fr)] sm:grid-cols-2">
                <Field label={t('Language')} className="sm:col-span-2">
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
                </Field>
                <Field label={t('Temperature')}>
                  <Input
                    type="number"
                    step={0.1}
                    min={0}
                    max={2}
                    value={draft.temperature}
                    onChange={(e) => set('temperature', Number(e.target.value))}
                  />
                </Field>
                <Field label={t('Context window (tokens, for the usage meter; 0 = unknown)')}>
                  <Input
                    type="number"
                    min={0}
                    step={1024}
                    value={draft.contextWindow}
                    onChange={(e) => set('contextWindow', Math.max(0, Number(e.target.value)))}
                  />
                </Field>
                <Field label={t('Compact automatically at (% of the context window; 0 = never)')}>
                  <Input
                    type="number"
                    min={0}
                    max={100}
                    step={5}
                    value={draft.autoCompact ?? 80}
                    disabled={!draft.contextWindow}
                    title={draft.contextWindow ? undefined : t('Set the context window first')}
                    onChange={(e) => set('autoCompact', Math.min(100, Math.max(0, Number(e.target.value))))}
                  />
                </Field>
                <div className="sm:col-span-2">
                  <ModelLimits
                    value={draft.maxAgentsPerModel ?? 0}
                    onChange={(v) => set('maxAgentsPerModel', v)}
                    overrides={draft.modelAgentLimits ?? {}}
                    onOverridesChange={(v) => set('modelAgentLimits', v)}
                    models={models}
                  />
                </div>
                <div className="space-y-1.5 sm:col-span-2">
                  <Label>{t('Limits per reply (0 = unlimited; agents can override)')}</Label>
                  <p className="text-xs text-muted-foreground">
                    {t('When one is reached, the model is told to stop using tools and summarize where things stand. Repeating the same call, or several steps in a row where every tool call fails, ends tool use too.')}
                  </p>
                  <BudgetFields value={draft.budget} onChange={(b) => set('budget', { steps: 0, toolCalls: 0, outputTokens: 0, minutes: 0, ...b })} />
                </div>
                <FolderField
                  label={t('Workspace folder (relative tool paths resolve here)')}
                  value={draft.workspaceDir}
                  onChange={(v) => set('workspaceDir', v)}
                />
                <Field label={t('Default agent (for new chats)')}>
                  <Select value={draft.defaultAgentId} onValueChange={(v) => set('defaultAgentId', v)}>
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
                <Field label={t('Open the browser (applies the next time it opens)')}>
                  <Select value={draft.browserPlacement ?? 'window'} onValueChange={(v) => set('browserPlacement', v as 'window' | 'side')}>
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="window">{t('In its own window')}</SelectItem>
                      <SelectItem value="side">{t('On the right side of the chat')}</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
                <Field label={t('Webhook port (automations, 127.0.0.1 only)')}>
                  <Input
                    type="number"
                    min={1024}
                    max={65535}
                    value={draft.webhookPort}
                    onChange={(e) => set('webhookPort', Number(e.target.value))}
                  />
                </Field>
                <FolderField
                  label={t('Chat history folder (one .json file per chat)')}
                  value={draft.chatsDir}
                  onChange={(v) => set('chatsDir', v)}
                />
                <FolderField
                  label={t('Agents folder (one .md file per agent; new folders get the default agents)')}
                  value={draft.agentsDir}
                  onChange={(v) => set('agentsDir', v)}
                />
                <FolderField
                  label={t('Automations folder (one .json file per automation)')}
                  value={draft.automationsDir}
                  onChange={(v) => set('automationsDir', v)}
                />
                <FolderField
                  label={t('Agent memory folder (one .md file of notes per agent)')}
                  value={draft.memoryDir}
                  onChange={(v) => set('memoryDir', v)}
                />
                <FolderField
                  label={t('Tools folder (TypeScript tools; new folders get the default tools)')}
                  value={draft.toolsDir}
                  onChange={(v) => set('toolsDir', v)}
                />
                <FolderField
                  label={t('Skills folder (one folder with a SKILL.md per skill)')}
                  value={draft.skillsDir}
                  onChange={(v) => set('skillsDir', v)}
                />
                <FolderField
                  label={t('MCP config folder (one .json file per server)')}
                  value={draft.mcpConfigDir}
                  onChange={(v) => set('mcpConfigDir', v)}
                />
                <div className="flex items-center justify-between rounded-lg border px-3 py-2 sm:col-span-2">
                  <div>
                    <Label>{t('Show reasoning')}</Label>
                    <p className="text-xs text-muted-foreground">{t('Display the model\'s thinking above each reply.')}</p>
                  </div>
                  <Switch checked={draft.showReasoning} onCheckedChange={(v) => set('showReasoning', v)} />
                </div>
              </section>

              {window.octo.platform !== 'web' && <WebAccessSettings />}
            </TabsContent>

            <TabsContent value="servers">
              <ServersPanel
                servers={draft.servers}
                defaultServerId={draft.defaultServerId}
                onChange={(servers, defaultServerId) => setDraft((d) => ({ ...d, servers, defaultServerId }))}
                claudePath={draft.claudePath}
                onClaudePathChange={(v) => set('claudePath', v)}
                codexPath={draft.codexPath}
                onCodexPathChange={(v) => set('codexPath', v)}
              />
              <div className="mt-3 flex items-center justify-between gap-4 rounded-lg border px-3 py-2">
                <div>
                  <Label>{t('Continue after the Claude Code or Codex usage limit resets')}</Label>
                  <p className="text-xs text-muted-foreground">
                    {t('When the limit is reached, wait for it to reset and carry on where the agent left off, without asking. The app must stay open.')}
                  </p>
                </div>
                <Switch checked={draft.claudeAutoContinue} onCheckedChange={(v) => set('claudeAutoContinue', v)} />
              </div>
            </TabsContent>

            <TabsContent value="tools" className="space-y-4">
              <div className="flex items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="text-xs text-muted-foreground">
                    {t('Tools folder: each .ts file is a tool, reloaded automatically when it changes')}
                  </div>
                  <div className="truncate font-mono text-xs">{toolsState?.dir}</div>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => toolsState && window.octo.openPath(toolsState.dir).catch((e) => setToolsError(cleanIpcError(e)))}
                >
                  <FolderOpen /> {t('Open')}
                </Button>
                <Button variant="outline" size="icon" className="size-8" title={t('Reload tools')} onClick={() => void window.octo.reloadTools()}>
                  <RefreshCw />
                </Button>
                <Button
                  variant="outline"
                  size="icon"
                  className="size-8"
                  title={t('Restore missing default tools')}
                  onClick={() => void window.octo.restoreDefaultTools()}
                >
                  <RotateCcw />
                </Button>
              </div>
              {toolsError && <p className="text-xs text-red-500">{toolsError}</p>}
              {toolsState?.errors.map((e) => (
                <div
                  key={e.file}
                  className="flex items-start gap-2 rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-600 dark:text-amber-400"
                >
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                  <div className="min-w-0">
                    {t('{file} failed to load', { file: e.file })}
                    <pre className="mt-1 font-mono whitespace-pre-wrap">{e.message}</pre>
                  </div>
                </div>
              ))}
              <p className="text-xs text-muted-foreground">
                {t('Tools with “No prompt” off ask for your approval before every call. MCP tools are listed while their server is connected.')}
              </p>
              {[...groups].map(([group, items]) => (
                <div key={group} className="divide-y rounded-lg border">
                  <div className="grid grid-cols-[1fr_auto_auto] gap-4 px-3 py-2 text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">{group}</span>
                    <span className="w-16 text-center">{t('Enabled')}</span>
                    <span className="w-16 text-center">{t('No prompt')}</span>
                  </div>
                  {items.map((tool) => {
                    const p = perm(tool)
                    return (
                      <div key={tool.name} className="grid grid-cols-[1fr_auto_auto] items-center gap-4 px-3 py-2">
                        <div className="min-w-0">
                          <div className="flex items-baseline gap-2">
                            <span className="truncate font-mono text-sm">
                              {parseMcpToolName(tool.name)?.tool ?? tool.name}
                            </span>
                            {tool.file && <span className="font-mono text-[11px] text-muted-foreground">{tool.file}</span>}
                          </div>
                          <div className="line-clamp-2 text-xs text-muted-foreground">
                            {tool.description.replace(/^\[MCP server "[^"]*"\] /, '')}
                          </div>
                        </div>
                        <div className="flex w-16 justify-center">
                          <Switch checked={p.enabled} onCheckedChange={(v) => setPerm(tool.name, 'enabled', v)} />
                        </div>
                        <div className="flex w-16 justify-center">
                          <Switch
                            checked={p.autoApprove}
                            disabled={!p.enabled}
                            onCheckedChange={(v) => setPerm(tool.name, 'autoApprove', v)}
                          />
                        </div>
                      </div>
                    )
                  })}
                </div>
              ))}
            </TabsContent>

            <TabsContent value="lsp">
              <LspPanel />
            </TabsContent>

            <TabsContent value="updates">
              <UpdateSettings automatic={draft.autoUpdate} onAutomaticChange={(v) => set('autoUpdate', v)} />
            </TabsContent>

            <TabsContent value="mcp">
              <McpPanel state={mcpState} />
            </TabsContent>
          </div>
        </Tabs>

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t('Cancel')}
          </Button>
          <Button
            onClick={async () => {
              await onSave({ ...draft, ...finalizeServers(draft.servers, draft.defaultServerId) })
              onOpenChange(false)
            }}
          >
            {t('Save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function Field({ label, className, children }: { label: string; className?: string; children: React.ReactNode }) {
  return (
    <div className={`space-y-1.5 ${className ?? ''}`}>
      <Label>{label}</Label>
      {children}
    </div>
  )
}

function FolderField({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  const { t } = useI18n()
  return (
    <Field label={label} className="sm:col-span-2">
      <div className="flex gap-2">
        <Input value={value} onChange={(e) => onChange(e.target.value)} className="font-mono text-xs" />
        <Button
          variant="outline"
          size="icon"
          title={t('Choose folder')}
          onClick={async () => {
            const dir = await window.octo.pickDirectory(value)
            if (dir) onChange(dir)
          }}
        >
          <FolderOpen />
        </Button>
      </div>
    </Field>
  )
}
