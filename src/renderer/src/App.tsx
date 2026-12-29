import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle, Archive, Bot, CornerUpLeft, BookOpen, Info, PanelLeftClose, PanelLeftOpen, Plug, X, Zap } from 'lucide-react'
import { CLAUDE_MODELS, CLI_NAMES, agentHarness, defaultHarness, resolveServer, type AgentDefinition, type AgentHarness, ApprovalDecision, type Chat, type ImageUpload, McpState, QuestionAnswer, Settings } from '@shared/types'
import { AgentsView } from '@/components/AgentsView'
import { AutomationsView } from '@/components/AutomationsView'
import { UsageIndicator } from '@/components/UsageIndicator'
import { useCodexModels } from '@/lib/codex'
import { Composer } from '@/components/Composer'
import { KnowledgeDialog } from '@/components/KnowledgeDialog'
import { MessageList } from '@/components/Messages'
import { SettingsDialog, type SettingsTab } from '@/components/SettingsDialog'
import { Sidebar, type View } from '@/components/Sidebar'
import { Welcome } from '@/components/Welcome'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useAgentsState, useAutomationsState } from '@/lib/live'
import { cleanIpcError, useMcpState } from '@/lib/mcp'
import { useChatStore } from '@/lib/store'
import { OpenHtmlContext } from '@/lib/openHtml'
import { activeHistory, tokenStats } from '@shared/tokens'
import { MENU_LABELS, type MenuCommand } from '@shared/menu'
import { cn } from '@/lib/utils'
import { useServerModels } from '@/lib/servers'
import { useNarrowScreen } from '@/lib/screen'
import { N_, useI18n } from '@/lib/i18n'

const SUGGESTIONS = [
  N_('What time is it right now?'),
  N_('What is (17^5 - 3!) / sqrt(2)?'),
  N_('List the files in my workspace folder'),
  N_('Fetch https://example.com and summarize it')
]

export default function App() {
  const { t, lang } = useI18n()
  const store = useChatStore()
  const [settings, setSettings] = useState<Settings | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [knowledgeOpen, setKnowledgeOpen] = useState(false)
  // The sidebar with the chat history can be hidden (⌘B, View menu or the button in the header); remembered.
  const [sidebarOpen, setSidebarOpen] = useState(() => localStorage.getItem('octo.sidebar') !== 'hidden')
  // On a narrow screen it is a drawer over the chat instead: closed at first, and after each choice.
  const narrow = useNarrowScreen()
  const [drawerOpen, setDrawerOpen] = useState(false)
  const sidebarShown = narrow ? drawerOpen : sidebarOpen
  const toggleSidebar = useCallback(() => {
    if (narrow) return setDrawerOpen((open) => !open)
    setSidebarOpen((open) => {
      localStorage.setItem('octo.sidebar', open ? 'hidden' : 'shown')
      return !open
    })
  }, [narrow])
  // The agent's browser docked on the right: the native view covers this strip, so the chat leaves it empty.
  const [dockOpen, setDockOpen] = useState(false)
  const [dockWidth, setDockWidth] = useState(520)
  useEffect(() => {
    void window.octo.setActiveChat(store.activeId ?? null)
  }, [store.activeId])
  useEffect(() => {
    void window.octo.getBrowserDock().then((d) => setDockOpen(d.open))
    return window.octo.onBrowserDock((d) => setDockOpen(d.open))
  }, [])
  useEffect(() => {
    if (settings?.browserDockWidth) setDockWidth(settings.browserDockWidth)
  }, [settings?.browserDockWidth])
  const [viewportWidth, setViewportWidth] = useState(window.innerWidth)
  useEffect(() => {
    const on = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', on)
    return () => window.removeEventListener('resize', on)
  }, [])
  /** Same limits as the main process applies. */
  const dockPx = dockOpen ? Math.round(Math.max(320, Math.min(dockWidth, viewportWidth - 380))) : 0
  useEffect(() => {
    document.documentElement.style.setProperty('--dock-w', `${dockPx}px`)
  }, [dockPx])
  const dragDock = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId)
    const move = (ev: PointerEvent) => {
      const w = Math.round(Math.max(320, Math.min(window.innerWidth - ev.clientX, window.innerWidth - 380)))
      setDockWidth(w)
      void window.octo.setBrowserDockWidth(w)
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('general')
  const [view, setView] = useState<View>('chat')
  const [sendError, setSendError] = useState('')
  const [info, setInfo] = useState('')
  const [seed, setSeed] = useState<{ chatId: string; text: string; images?: ImageUpload[]; nonce: number }>()
  const mcpState = useMcpState()
  const agentsState = useAgentsState()
  const automationsState = useAutomationsState()
  const agents = agentsState?.agents ?? []

  const openSettings = (tab: SettingsTab = 'general') => {
    setSettingsTab(tab)
    setSettingsOpen(true)
  }

  // A note about one chat's rewind does not belong on another.
  useEffect(() => setInfo(''), [store.activeId])

  // Agent renames/deletes can change the default agent in the background.
  useEffect(() => {
    void window.octo.getSettings().then(setSettings)
  }, [agentsState])

  const updateSettings = useCallback(async (patch: Partial<Settings>) => {
    setSettings(await window.octo.setSettings(patch))
  }, [])

  const openChat = useCallback(
    (chatId: string) => {
      setView('chat')
      void store.select(chatId)
    },
    [store.select]
  )
  useEffect(() => window.octo.onOpenChat(() => setView('chat')), [])

  const newChat = useCallback(
    async (agentId?: string) => {
      setView('chat')
      return store.newChat(agentId)
    },
    [store.newChat]
  )

  const send = useCallback(
    async (text: string, images?: ImageUpload[], skills?: string[]) => {
      setSendError('')
      try {
        const id = store.activeId ?? (await newChat())
        await window.octo.send(id, text, images, skills)
      } catch (err) {
        setSendError(cleanIpcError(err))
      }
    },
    [store.activeId, newChat]
  )

  const decide = useCallback(
    (messageId: string, decision: ApprovalDecision) => {
      if (store.activeId) void window.octo.respondToApproval(store.activeId, messageId, decision)
    },
    [store.activeId]
  )

  const answer = useCallback(
    (messageId: string, a: QuestionAnswer | null) => {
      if (store.activeId) void window.octo.answerQuestion(store.activeId, messageId, a)
    },
    [store.activeId]
  )

  const rewind = useCallback(
    async (messageId: string, mode: 'files' | 'both') => {
      const chatId = store.activeId
      if (!chatId) return
      setSendError('')
      try {
        const result = await store.rewind(chatId, messageId, mode)
        setInfo(result.summary)
        if (result.draft !== undefined || result.draftImages?.length)
          setSeed({ chatId, text: result.draft ?? '', images: result.draftImages, nonce: Date.now() })
      } catch (err) {
        setSendError(cleanIpcError(err))
      }
    },
    [store.activeId, store.rewind]
  )

  const editAndResend = useCallback(
    async (messageId: string, text: string) => {
      const chatId = store.activeId
      if (!chatId) return
      setSendError('')
      try {
        const result = await store.rewind(chatId, messageId, 'both')
        setInfo(result.summary)
        await window.octo.send(chatId, text, result.draftImages)
      } catch (err) {
        setSendError(cleanIpcError(err))
      }
    },
    [store.activeId, store.rewind]
  )

  const compact = useCallback(
    async (instructions: string) => {
      if (!store.activeId) return
      setSendError('')
      try {
        await window.octo.compact(store.activeId, instructions || undefined)
      } catch (err) {
        setSendError(cleanIpcError(err))
      }
    },
    [store.activeId]
  )

  const regenerate = useCallback(() => {
    if (store.activeId) void window.octo.regenerate(store.activeId)
  }, [store.activeId])

  const active = store.active
  const messages = active?.messages ?? []
  const contextWindow = settings?.contextWindow ?? 0
  const stats = useMemo(() => (messages.length ? tokenStats(messages, contextWindow) : undefined), [messages, contextWindow])
  // Something to compact: a reply since the last compaction.
  const compactable = useMemo(
    () => activeHistory(messages).some((m) => m.role === 'assistant' && m.status !== 'streaming' && (!!m.content.trim() || !!m.tool_calls?.length)),
    [messages]
  )
  const error = sendError || store.activeError
  const agentId = active?.agentId ?? settings?.defaultAgentId
  const agent = agents.find((a) => a.id === agentId) ?? agents.find((a) => a.id === settings?.defaultAgentId)
  const parent = active?.parentId ? store.chats.find((c) => c.id === active.parentId) : undefined
  const automation = active?.automationId
    ? automationsState?.automations.find((a) => a.id === active.automationId)
    : undefined

  const chooseAgent = async (id: string) => {
    if (active) await store.setAgent(active.id, id)
    else await newChat(id)
  }

  // The application menu (src/main/menu.ts) acts through these commands; ⌘N and the other
  // shortcuts are its accelerators. A ref, so the listener always sees the current chat.
  const onMenuCommand = useRef<(cmd: MenuCommand) => void>(() => {})
  onMenuCommand.current = (cmd) => {
    switch (cmd.type) {
      case 'new-chat':
        return void newChat(cmd.agentId)
      case 'view':
        return setView(cmd.view)
      case 'settings':
        return openSettings(cmd.tab)
      case 'stop':
        return void (store.activeId && window.octo.stop(store.activeId))
      case 'regenerate':
        setView('chat')
        return regenerate()
      case 'compact':
        if (!compactable) return
        setView('chat')
        return void compact('')
      case 'archive':
        if (!active || active.parentId) return
        return void store.archiveChat(active.id, !active.archived).catch((err) => setSendError(cleanIpcError(err)))
      case 'toggle-sidebar':
        return toggleSidebar()
      case 'toggle-reasoning':
        return void (settings && updateSettings({ showReasoning: !settings.showReasoning }))
      case 'setup':
        setSettingsOpen(false)
        return void updateSettings({ setupComplete: false })
    }
  }
  useEffect(() => window.octo.onMenuCommand((cmd) => onMenuCommand.current(cmd)), [])

  // The menu gets its labels in the UI's language, and enables items for the open chat.
  const menuChat = messages.length > 0
  const menuArchivable = !!active && !active.parentId
  const menuArchived = !!active?.archived
  useEffect(() => {
    window.octo.setMenuState({
      labels: Object.fromEntries(MENU_LABELS.map((label) => [label, t(label)])),
      context: { chat: menuChat, running: store.running, compactable, archivable: menuArchivable, archived: menuArchived }
    })
  }, [lang, menuChat, store.running, compactable, menuArchivable, menuArchived])

  if (settings && !settings.setupComplete) {
    return (
      <TooltipProvider delayDuration={400}>
        <Welcome settings={settings} agents={agents} onFinish={updateSettings} />
      </TooltipProvider>
    )
  }

  /** HTML pages named in the chat (written by the agent, or a link or path in a message) open in its browser. */
  const openHtml = useCallback(
    (target: string) => {
      if (!store.activeId) return
      window.octo.openHtml(store.activeId, target).catch((err) => setSendError(cleanIpcError(err)))
    },
    [store.activeId]
  )

  return (
    <OpenHtmlContext.Provider value={openHtml}>
    <TooltipProvider delayDuration={400}>
      <div className="relative flex h-full overflow-hidden" style={{ paddingRight: dockPx }}>
        {dockOpen && (
          <div
            onPointerDown={dragDock}
            title={t('Drag to resize the browser')}
            className="absolute inset-y-0 z-20 w-1.5 cursor-col-resize hover:bg-primary/30"
            style={{ right: dockPx }}
          />
        )}
        {sidebarShown && (
          <div className="flex max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:shadow-xl">
          <Sidebar
            view={view}
            onViewChange={(v) => {
              setDrawerOpen(false)
              setView(v)
            }}
            chats={store.chats}
            agents={agents}
            activeId={store.activeId}
            onSelect={(id) => {
              setDrawerOpen(false)
              openChat(id)
            }}
            onNew={() => {
              setDrawerOpen(false)
              void newChat()
            }}
            onDelete={(id) => void store.deleteChat(id)}
            onArchive={(id, archived) =>
              void store.archiveChat(id, archived).catch((err) => setSendError(cleanIpcError(err)))
            }
            onRename={(id, title) => void store.renameChat(id, title)}
            onOpenSettings={() => {
              setDrawerOpen(false)
              openSettings()
            }}
          />
          </div>
        )}
        {narrow && drawerOpen && <div className="fixed inset-0 z-30 bg-black/50" onClick={() => setDrawerOpen(false)} />}

        <main className="flex min-w-0 flex-1 flex-col">
          <header className={cn('drag @container flex h-12 min-w-0 shrink-0 items-center gap-3 overflow-hidden border-b px-6 @max-3xl:gap-2 @max-3xl:px-3 max-md:h-auto max-md:min-h-12 max-md:flex-wrap max-md:py-2', !sidebarShown && window.octo.platform === 'darwin' && 'pl-24')}>
            <button
              onClick={toggleSidebar}
              title={sidebarShown ? t('Hide sidebar (⌘B)') : t('Show sidebar (⌘B)')}
              aria-label={sidebarShown ? t('Hide sidebar') : t('Show sidebar')}
              className="no-drag -ml-2 flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              {sidebarShown ? <PanelLeftClose className="size-4" /> : <PanelLeftOpen className="size-4" />}
            </button>
            {view === 'chat' ? (
              <>
                <h1 className="min-w-0 truncate text-sm font-medium max-md:max-w-[calc(100%-3rem)]">{active?.title ?? 'OctoCoder'}</h1>
                <AgentPicker agents={agents} value={agent?.id} onChange={(id) => void chooseAgent(id)} disabled={store.running} />
              </>
            ) : (
              <h1 className="text-sm font-medium">{view === 'agents' ? t('Agents') : t('Automations')}</h1>
            )}
            <McpIndicator status={mcpState?.status ?? []} onClick={() => openSettings('mcp')} />
            {view === 'chat' && settings && (() => {
              const harness = active?.harness ?? agentHarness(agent, settings)
              if (harness === 'openai') return null
              return <UsageIndicator key={harness} harness={harness} path={harness === 'codex' ? settings.codexPath : settings.claudePath} running={store.running} />
            })()}
            {view === 'chat' && active && agent?.knowledge !== false && (
              <button
                onClick={() => setKnowledgeOpen(true)}
                title={t('Chat knowledge')}
                className="no-drag flex shrink-0 items-center gap-1.5 rounded-md px-2 py-0.5 text-xs whitespace-nowrap text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <BookOpen className="size-3.5" />
                {(() => {
                  const k = active.knowledge
                  const n = k ? k.nodes.length + k.entities.length : 0
                  return n > 0 ? n : null
                })()}
              </button>
            )}
            {settings && (
              view === 'chat' && active ? (
                <ModelPicker
                  settings={settings}
                  chat={active}
                  agent={agent}
                  onChange={(h, m, server) => void store.setModel(active.id, h, m, server)}
                  disabled={store.running}
                />
              ) : (
                <span className="no-drag max-w-56 shrink-0 truncate rounded-md bg-muted px-2 py-0.5 font-mono text-xs text-muted-foreground">
                  {defaultHarness(settings) === 'openai' ? resolveServer(settings)?.model : CLI_NAMES[defaultHarness(settings) as keyof typeof CLI_NAMES]}
                </span>
              )
            )}
          </header>

          {view === 'agents' && settings && (
            <AgentsView
              state={agentsState}
              settings={settings}
              onSettingsChange={(patch) => void updateSettings(patch)}
              onStartChat={(id) => void newChat(id)}
            />
          )}

          {view === 'automations' && settings && (
            <AutomationsView state={automationsState} agents={agents} settings={settings} onOpenChat={openChat} />
          )}

          {view === 'chat' && (
            <>
              {active?.archived && !parent && (
                <div className="flex items-center gap-2 border-b bg-muted/40 px-6 py-1.5 text-xs text-muted-foreground">
                  <Archive className="size-3.5" />
                  {t('This chat is archived. Sending a message brings it back.')}
                  <button
                    className="text-foreground hover:underline"
                    onClick={() => void store.archiveChat(active.id, false).catch((err) => setSendError(cleanIpcError(err)))}
                  >
                    {t('Unarchive')}
                  </button>
                </div>
              )}

              {(parent || automation) && (
                <div className="flex items-center gap-2 border-b bg-muted/40 px-6 py-1.5 text-xs text-muted-foreground">
                  {parent ? (
                    <>
                      <Bot className="size-3.5" />
                      {t('Task delegated to {agent} by “{title}”.', { agent: agent?.name ?? t('an agent'), title: parent.title })}
                      <button className="flex items-center gap-1 text-foreground hover:underline" onClick={() => openChat(parent.id)}>
                        <CornerUpLeft className="size-3" /> {t('Back')}
                      </button>
                    </>
                  ) : (
                    <>
                      <Zap className="size-3.5 text-amber-500" />
                      {t('Run by the automation “{name}”.', { name: automation!.name })}
                      <button className="text-foreground hover:underline" onClick={() => setView('automations')}>
                        {t('View automation')}
                      </button>
                    </>
                  )}
                </div>
              )}

              {messages.length === 0 ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-6 px-6">
                  <div className="text-center">
                    <div className="mb-2 text-5xl">🐙</div>
                    <h2 className="text-xl font-semibold">{t('How can I help?')}</h2>
                    <p className="mt-1 max-w-md text-sm text-muted-foreground">
                      {agent ? `${agent.name}: ${agent.description}` : t('Running locally with your tools.')}
                    </p>
                  </div>
                  <div className="grid w-full max-w-xl grid-cols-2 gap-2 max-sm:grid-cols-1">
                    {SUGGESTIONS.map((s) => (
                      <button
                        key={s}
                        onClick={() => void send(t(s))}
                        className="rounded-xl border bg-card px-4 py-3 text-left text-sm text-muted-foreground transition hover:bg-accent hover:text-foreground"
                      >
                        {t(s)}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <MessageList
                  messages={messages}
                  running={store.running}
                  showReasoning={settings?.showReasoning ?? true}
                  agents={agents}
                  checkpoints={active?.checkpoints ?? []}
                  progress={store.progress}
                  waits={store.waits}
                  onRewind={(id, mode) => void rewind(id, mode)}
                  onEdit={(id, text) => void editAndResend(id, text)}
                  onRegenerate={regenerate}
                  onDecision={decide}
                  onAnswer={answer}
                  onOpenChat={openChat}
                />
              )}

              {error && (
                <div className="mx-auto mb-2 flex w-full max-w-3xl items-start gap-2 px-6 text-sm text-red-500">
                  <AlertCircle className="mt-0.5 size-4 shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              {info && (
                <div className="mx-auto mb-2 flex w-full max-w-3xl items-start gap-2 px-6 text-sm text-muted-foreground">
                  <Info className="mt-0.5 size-4 shrink-0" />
                  <span className="min-w-0 flex-1 break-words">{info}</span>
                  <button className="shrink-0 rounded p-0.5 hover:bg-accent hover:text-foreground" title={t('Dismiss')} onClick={() => setInfo('')}>
                    <X className="size-3.5" />
                  </button>
                </div>
              )}

              <Composer
                chatId={store.activeId}
                agentId={agent?.id}
                stats={stats}
                seed={seed}
                running={store.running}
                effort={active?.effort}
                defaultEffort={agent?.effort}
                onEffortChange={(e) => active && void store.setEffort(active.id, e)}
                placeholder={t('Message {name}…  (Enter to send, Shift+Enter for a new line)', { name: agent?.name ?? 'OctoCoder' })}
                onSend={(t, images, skills) => void send(t, images, skills)}
                queued={store.queued}
                onUnqueue={(id) => store.activeId && void window.octo.unqueue(store.activeId, id)}
                onResumeQueue={() => store.activeId && void window.octo.resumeQueue(store.activeId)}
                onCompact={compactable ? (instructions) => void compact(instructions) : undefined}
                onStop={() => store.activeId && void window.octo.stop(store.activeId)}
              />
            </>
          )}
        </main>
      </div>

      <KnowledgeDialog knowledge={active?.knowledge} open={knowledgeOpen} onOpenChange={setKnowledgeOpen} />

      {settings && (
        <SettingsDialog
          open={settingsOpen}
          onOpenChange={setSettingsOpen}
          tab={settingsTab}
          onTabChange={setSettingsTab}
          settings={settings}
          agents={agents}
          mcpState={mcpState}
          onSave={updateSettings}
        />
      )}
    </TooltipProvider>
    </OpenHtmlContext.Provider>
  )
}

function AgentPicker({
  agents,
  value,
  onChange,
  disabled
}: {
  agents: AgentDefinition[]
  value?: string
  onChange: (id: string) => void
  disabled?: boolean
}) {
  const { t } = useI18n()
  if (!agents.length) return null
  return (
    <Select value={value} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger size="sm" className="no-drag h-7 w-auto min-w-0 max-w-64 shrink gap-1.5 border-dashed text-xs" title={t('Agent for this chat')}>
        <Bot className="size-3.5" />
        <SelectValue placeholder={t('Agent')} />
      </SelectTrigger>
      <SelectContent>
        {agents.map((a) => (
          <SelectItem key={a.id} value={a.id}>
            <div className="flex flex-col">
              <span>{a.name}</span>
            </div>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function McpIndicator({ status, onClick }: { status: McpState['status']; onClick: () => void }) {
  const { t } = useI18n()
  const active = status.filter((s) => s.state !== 'disabled')
  const connected = active.filter((s) => s.state === 'connected')
  const failed = active.some((s) => s.state === 'error')
  const needsAuth = active.some((s) => s.state === 'needs-auth')
  const connecting = active.some((s) => s.state === 'connecting' || s.state === 'authorizing')
  const toolCount = connected.reduce((n, s) => n + s.tools.length, 0)
  return (
    <button
      onClick={onClick}
      title={
        active.map((s) => `${s.name}: ${t(MCP_STATES[s.state])}`).join('\n') ||
        t('Add MCP servers')
      }
      className="no-drag ml-auto flex shrink-0 items-center gap-1.5 rounded-md px-2 py-0.5 text-xs whitespace-nowrap text-muted-foreground hover:bg-accent hover:text-foreground"
    >
      <Plug className="size-3.5" />
      {active.length === 0 ? (
        'MCP'
      ) : (
        <>
          <span
            className={cn(
              'size-1.5 rounded-full',
              failed
                ? 'bg-red-500'
                : needsAuth
                  ? 'bg-amber-500'
                  : connecting
                    ? 'animate-pulse bg-sky-500'
                    : 'bg-emerald-500'
            )}
          />
          <span className="@max-4xl:hidden">{t('{connected}/{total} MCP · {tools} tools', { connected: connected.length, total: active.length, tools: toolCount })}</span>
        </>
      )}
    </button>
  )
}

const MCP_STATES: Record<McpState['status'][number]['state'], string> = {
  connected: N_('connected'),
  connecting: N_('connecting'),
  error: N_('error'),
  disabled: N_('disabled'),
  'needs-auth': N_('sign-in needed'),
  authorizing: N_('signing in')
}

const serverValue = (id: string) => `server:${id}`

/** Where an agent runs, as a provider picker value: "claude-code", "codex" or "server:<id>". */
function providerOf(settings: Settings, harness: AgentHarness, serverId?: string): string {
  return harness === 'openai' ? serverValue(resolveServer(settings, serverId)?.id ?? '') : harness
}

/** Per-chat provider (a model server, Claude Code or Codex) and model override. Applies to this chat only. */
function ModelPicker({
  settings,
  chat,
  agent,
  onChange,
  disabled
}: {
  settings: Settings
  chat: Pick<Chat, 'harness' | 'server' | 'model'>
  agent?: AgentDefinition
  onChange: (harness: AgentHarness | undefined, model: string | undefined, server?: string) => void
  disabled?: boolean
}) {
  const { t } = useI18n()
  const harness = chat.harness ?? agentHarness(agent, settings)
  const server = harness === 'openai' ? resolveServer(settings, chat.server ?? agent?.server) : undefined
  const codexModels = useCodexModels(harness === 'codex' ? settings.codexPath : undefined)
  const provider = providerOf(settings, harness, chat.server ?? agent?.server)
  const agentProvider = providerOf(settings, agentHarness(agent, settings), agent?.server)
  const remote = useServerModels(server)

  // The agent's model applies only where the agent runs; elsewhere the server's own default.
  const shown = chat.model || (provider === agentProvider ? agent?.model : '') || server?.model || ''
  const options: Array<{ id: string; label: string }> =
    harness === 'claude-code' ? [...CLAUDE_MODELS] : harness === 'codex' ? [...codexModels] : remote.map((m) => ({ id: m, label: m }))
  if (shown && !options.some((o) => o.id === shown)) options.unshift({ id: shown, label: shown })
  const trigger =
    'no-drag h-6 min-w-0 shrink gap-1 border-0 bg-muted px-2 text-xs text-muted-foreground shadow-none'

  /** The chat's override for a provider: none when it is where the agent runs anyway. */
  const override = (value: string): [AgentHarness | undefined, string | undefined] =>
    value === agentProvider
      ? [undefined, undefined]
      : value === 'claude-code' || value === 'codex'
        ? [value, undefined]
        : ['openai', value.slice('server:'.length)]

  return (
    <>
      <Select
        value={provider}
        // Switching provider drops the model, which belongs to the old one.
        onValueChange={(v) => {
          const [h, s] = override(v)
          onChange(h, undefined, s)
        }}
        disabled={disabled}
      >
        <SelectTrigger size="sm" className={`${trigger} max-w-40`} title={t('Provider for this chat')}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {settings.servers.map((s) => (
            <SelectItem key={s.id} value={serverValue(s.id)}>
              {s.name}
            </SelectItem>
          ))}
          {Object.entries(CLI_NAMES).map(([value, name]) => (
            <SelectItem key={value} value={value}>
              {name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select
        value={shown || undefined}
        onValueChange={(m) => {
          const [h, s] = override(provider)
          onChange(h, m, s)
        }}
        disabled={disabled}
      >
        <SelectTrigger size="sm" className={`${trigger} max-w-56 font-mono`} title={t('Model for this chat')}>
          <SelectValue placeholder={t('Default model')} />
        </SelectTrigger>
        <SelectContent>
          {options.map((o) => (
            <SelectItem key={o.id} value={o.id}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </>
  )
}
