import { app, BrowserWindow, dialog, ipcMain, nativeImage, Notification, shell } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { ChatEngine } from './engine'
import { CheckpointManager } from './checkpoints'
import { ImageStore } from './images'
import { DocumentStore } from './documents'
import { MemoryStore } from './memory'
import { SkillStore } from './skills'
import { DEFAULT_BUDGET } from './loopGuard'
import { ChatStore, SettingsStore } from './store'
import { listModels } from './llm'
import { cliStatus } from './claudeCode'
import { codexModels, codexUsage } from './codex'
import { claudeCodeUsage } from './claudeUsage'
import { expandHome, type Tool } from './tools'
import { McpManager } from './mcp'
import { McpConfigStore } from './mcpConfig'
import { McpAuthStore } from './mcpAuth'
import { ToolLoader } from './toolLoader'
import { LspManager } from './lsp'
import { AgentStore } from './agentStore'
import { AutomationManager } from './automations'
import { loadShellPath } from './shellPath'
import { showSplash } from './splash'
import { appAuthor, appHomepage, appVersion, Updater } from './updater'
import { AppMenu } from './menu'
import { WebServer } from './webServer'
import type { MenuCommand, MenuState } from '@shared/menu'
import type {
  AgentDefinition,
  ApprovalDecision,
  QuestionAnswer,
  AssistantMessage,
  AutomationDefinition,
  Chat,
  ChatEvent,
  ImageUpload,
  McpServerConfig,
  McpState,
  Settings,
  ThinkingEffort,
  AgentHarness,
  RewindResult,
  WebAccess
} from '@shared/types'

const APP_NAME = 'OctoCoder'
const octoDir = path.join(os.homedir(), '.octocoder')
const iconPath = path.join(app.getAppPath(), 'resources', 'icon.png')

// Name the app (menus, About panel, notifications) but keep the data folder it always had,
// so renaming does not orphan settings and automation history. --user-data-dir still wins.
const userData = app.getPath('userData')
app.setName(APP_NAME)
if (!app.commandLine.hasSwitch('user-data-dir')) {
  app.setPath('userData', path.join(path.dirname(userData), 'octocoder'))
}
if (process.platform === 'win32') app.setAppUserModelId('com.octocoder.app')

const DEFAULT_SETTINGS: Settings = {
  servers: [{ id: 'local', name: 'Local server', baseUrl: 'http://192.168.0.190:8000/v1', apiKey: '', model: 'Qwen4' }],
  defaultServerId: 'local',
  temperature: 0.7,
  maxAgentsPerModel: 0,
  modelAgentLimits: {},
  budget: DEFAULT_BUDGET,
  contextWindow: 0,
  autoCompact: 80,
  workspaceDir: os.homedir(),
  browserPlacement: 'window',
  browserDockWidth: 520,
  showReasoning: true,
  tools: {},
  toolsDir: path.join(octoDir, 'tools'),
  skillsDir: path.join(octoDir, 'skills'),
  mcpConfigDir: path.join(octoDir, 'mcp'),
  chatsDir: path.join(octoDir, 'chats'),
  agentsDir: path.join(octoDir, 'agents'),
  automationsDir: path.join(octoDir, 'automations'),
  memoryDir: path.join(octoDir, 'memory'),
  defaultAgentId: 'octocoder',
  webhookPort: 4777,
  claudePath: '',
  codexPath: '',
  claudeAutoContinue: false,
  autoUpdate: true,
  setupComplete: false
}

/** Settings saved before there could be several model servers. */
interface LegacyServerSettings {
  baseUrl?: string
  apiKey?: string
  model?: string
}

let mainWindow: BrowserWindow | null = null
/** The browser tool is docked in the main window (see Settings → Open the browser). */
let browserDocked = false
// What the browser tool (a tool file, so it cannot import this module) shares with the app; see Host in _browser.ts.
const shared = ((globalThis as Record<symbol, Record<string, unknown>>)[Symbol.for('octocoder.host')] ??= {})
let store: ChatStore
let settings: SettingsStore
let engine: ChatEngine
let mcp: McpManager
let mcpConfig: McpConfigStore
let mcpAuth: McpAuthStore
let toolLoader: ToolLoader
let agentStore: AgentStore
let automations: AutomationManager
let memory: MemoryStore
let skills: SkillStore
let checkpoints: CheckpointManager
let images: ImageStore
let documents: DocumentStore
let updater: Updater
let appMenu: AppMenu | undefined
let web: WebServer | undefined

/** Every call of window.octo, so the web access can run the same ones. */
const handlers = new Map<string, (...args: any[]) => unknown>()
function handle(channel: string, listener: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown): void {
  handlers.set(channel, listener as (...args: any[]) => unknown)
  ipcMain.handle(channel, listener)
}

/** Not for a web browser: they act on this computer's screen, or change who may connect. */
const DESKTOP_ONLY = /^(web:|dialog:|shell:|browser:|update:(download|install)$|agents:(export|import)$|mcp:sign-in$)/

async function invokeFromWeb(channel: string, args: unknown[]): Promise<unknown> {
  // A browser saves and picks files itself: only the contents travel.
  if (channel === 'web:agent-export') return agentStore.exportJson(String(args[0]))
  if (channel === 'web:agent-import') return agentStore.importJson(String(args[0]))
  const listener = handlers.get(channel)
  if (!listener || DESKTOP_ONLY.test(channel)) throw new Error('This is only available in the desktop app')
  return listener(undefined, ...args)
}

const lsp = new LspManager(path.join(octoDir, 'lsp.json'), loadShellPath)
const lspTool = lsp.tool()
const allTools = (): Tool[] => [...toolLoader.tools(), lspTool, ...mcp.tools()]
const resolveDir = (dir: string) => path.resolve(dir.replace(/^~(?=$|\/)/, os.homedir()))

const SPLASH_MS = 5000

/** `withSplash`: show only the animated splash for a few seconds, then reveal the app window. */
function createWindow(withSplash = false): BrowserWindow {
  const splash = withSplash ? showSplash(SPLASH_MS) : null
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 860,
    minHeight: 520,
    show: false,
    backgroundColor: '#09090b',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: { x: 16, y: 16 },
    title: APP_NAME,
    icon: iconPath, // Windows/Linux window and taskbar icon; macOS uses the Dock icon
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  mainWindow = win

  win.once('ready-to-show', () => {
    if (!splash) return win.show()
    void splash.minElapsed.then(() => {
      if (!win.isDestroyed()) win.show()
      splash.close()
    })
  })

  // Links in model output open in the user's browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== win.webContents.getURL()) {
      event.preventDefault()
      if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    }
  })

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(path.join(__dirname, '../renderer/index.html'))
  }
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })
  return win
}

function send(channel: string, payload: unknown): void {
  mainWindow?.webContents.send(channel, payload)
  if (channel !== 'browser:dock') web?.broadcast(channel, payload) // the docked browser is only in the app
}

const emit = (event: ChatEvent) => send('chat:event', event)
const mcpState = (): McpState => ({ ...mcpConfig.state(), status: mcp.status() })
const emitMcpState = () => mcpConfig && send('mcp:state', mcpState())

/** Brings the window to the front (opening one if there is none), then sends it a message. */
function showWindowAndSend(channel: string, payload: unknown): void {
  const win = mainWindow ?? createWindow()
  const go = () => {
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    win.webContents.send(channel, payload)
  }
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', go)
  else go()
}

/** Opens a chat (used by notifications). */
const openChat = (chatId: string) => showWindowAndSend('chat:open', chatId)

/** Asks for agent files (.json) and adds them; returns their ids, or null when cancelled. */
async function importAgents(): Promise<string[] | null> {
  const options = { properties: ['openFile', 'multiSelections'] as const, filters: [{ name: 'JSON', extensions: ['json'] }] }
  const result = mainWindow
    ? await dialog.showOpenDialog(mainWindow, { ...options, properties: [...options.properties] })
    : await dialog.showOpenDialog({ ...options, properties: [...options.properties] })
  if (result.canceled || !result.filePaths.length) return null
  return result.filePaths.map((f) => agentStore.importJson(fs.readFileSync(f, 'utf8')))
}

/** Restarts into a downloaded update, or opens the release page when this copy cannot install it. */
async function installUpdate(): Promise<void> {
  const state = updater.snapshot()
  if (state.status === 'ready') return updater.install()
  if (state.latest) await shell.openExternal(state.latest.url)
}

function createMenu(): AppMenu {
  return new AppMenu({
    command: (cmd: MenuCommand) => showWindowAndSend('menu:command', cmd),
    settings: () => settings.get(),
    agents: () => agentStore.all(),
    update: () => updater.snapshot(),
    checkForUpdates: () => updater.check(),
    downloadUpdate: () => updater.download(),
    installUpdate,
    openFolder: (dir) => {
      const target = resolveDir(dir)
      fs.mkdirSync(target, { recursive: true })
      void shell.openPath(target)
    },
    importAgents: () =>
      void importAgents()
        .then((ids) => ids?.length && showWindowAndSend('menu:command', { type: 'view', view: 'agents' } satisfies MenuCommand))
        .catch((err) => dialog.showErrorBox('Import Agents', (err as Error).message)),
    reloadTools: () => void toolLoader.reload(),
    restoreDefaultTools: () => void toolLoader.restoreDefaults(),
    version: appVersion(),
    homepage: appHomepage(),
    author: appAuthor()
  })
}

function notify(title: string, body: string, chatId: string): void {
  if (!Notification.isSupported()) return
  const n = new Notification({ title, body: body.slice(0, 180), icon: iconPath })
  n.on('click', () => openChat(chatId))
  n.show()
}

function rootChat(chat: Chat): Chat {
  let current = chat
  while (current.parentId) {
    const parent = store.get(current.parentId)
    if (!parent) break
    current = parent
  }
  return current
}

function registerIpc(): void {
  handle('chats:list', () => store.all().map((c) => engine.meta(c)))
  handle('chats:get', (_e, id: string) => store.get(id) ?? null)
  handle('chats:create', (_e, agentId?: string) => {
    const agent = agentId ?? settings.get().defaultAgentId
    // Reuse an existing empty chat for the same agent instead of piling up blank ones.
    const empty = store
      .all()
      .find((c) => c.messages.length === 0 && !c.parentId && !c.automationId && !c.archived && (c.agentId ?? agent) === agent)
    const meta = engine.meta(empty ?? store.create({ agentId: agent }))
    emit({ chatId: meta.id, type: 'chat-updated', meta }) // the app and web pages list the same chats
    return meta
  })
  handle('chats:set-agent', (_e, chatId: string, agentId: string) => engine.setAgent(chatId, agentId))
  handle('chats:set-model', (_e, chatId: string, harness?: AgentHarness, model?: string, server?: string) =>
    engine.setModel(chatId, harness, model, server)
  )
  handle('chats:set-effort', (_e, chatId: string, effort?: ThinkingEffort) => engine.setEffort(chatId, effort))
  handle('chats:delete', (_e, id: string) => {
    const stopTree = (chatId: string) => {
      engine.stop(chatId)
      for (const c of store.all()) if (c.parentId === chatId) stopTree(c.id)
    }
    stopTree(id)
    // Undo data for this chat and for the chats of the agents it delegated to.
    const forget = (chatId: string) => {
      const chat = store.get(chatId)
      if (chat) {
        engine.forgetChat(chat)
        images.removeFromChat(chat)
        documents.removeFromChat(chat)
      }
      for (const c of store.all()) if (c.parentId === chatId) forget(c.id)
    }
    forget(id)
    // The browsers of this chat and of the chats it delegated to close with it.
    const closeBrowsers = (chatId: string) => {
      ;(shared.closeChat as ((id: string) => void) | undefined)?.(chatId)
      for (const c of store.all()) if (c.parentId === chatId) closeBrowsers(c.id)
    }
    closeBrowsers(id)
    store.delete(id)
    send('chats:reload', null)
  })
  handle('chats:archive', (_e, id: string, archived: boolean) => engine.archive(id, !!archived))
  handle('chats:rename', (_e, id: string, title: string) => {
    const chat = store.get(id)
    if (!chat) return null
    chat.title = title.trim() || chat.title
    store.saveNow(chat)
    const meta = engine.meta(chat)
    emit({ chatId: id, type: 'chat-updated', meta })
    return meta
  })

  handle('chat:send', (_e, id: string, text: string, uploads?: ImageUpload[], skillNames?: string[]) =>
    engine.send(
      id,
      String(text ?? ''),
      Array.isArray(uploads) ? uploads : undefined,
      Array.isArray(skillNames) ? skillNames.filter((n) => typeof n === 'string') : undefined
    )
  )
  handle('chat:unqueue', (_e, id: string, queuedId: string) => engine.unqueue(id, queuedId))
  handle('chat:resume-queue', (_e, id: string) => engine.resumeQueue(id))
  handle('skills:list', (_e, agentId?: string) =>
    (agentId ? engine.skillsFor(agentStore.get(agentId) ?? engine.agentFor({ agentId })) : skills.list()).map((s) => ({
      name: s.name,
      description: s.description
    }))
  )
  handle('images:get', (_e, id: string) => images.dataUrl(String(id)))
  handle('chat:stop', (_e, id: string) => engine.stop(id))
  handle('chat:regenerate', (_e, id: string) => engine.regenerate(id))
  handle('chat:compact', (_e, id: string, instructions?: string) =>
    engine.compact(id, typeof instructions === 'string' ? instructions : undefined)
  )
  handle('chat:rewind', (_e, id: string, messageId: string, mode: 'files' | 'both'): Promise<RewindResult> =>
    engine.rewind(id, messageId, mode === 'both' ? 'both' : 'files')
  )
  handle('tool:answer', (_e, chatId: string, messageId: string, answer: QuestionAnswer | null) =>
    engine.respondToQuestion(chatId, messageId, answer)
  )
  handle('tool:approval', (_e, chatId: string, messageId: string, decision: ApprovalDecision) =>
    engine.respondToApproval(chatId, messageId, decision)
  )

  handle('settings:get', () => settings.get())
  handle('settings:set', async (_e, patch: Partial<Settings>) => {
    const before = settings.get()
    const next = settings.set(patch)
    if (patch.toolsDir && resolveDir(patch.toolsDir) !== resolveDir(before.toolsDir)) await toolLoader.setDir(next.toolsDir)
    if (patch.mcpConfigDir && resolveDir(patch.mcpConfigDir) !== resolveDir(before.mcpConfigDir))
      mcpConfig.setDir(next.mcpConfigDir)
    if (patch.skillsDir && resolveDir(patch.skillsDir) !== resolveDir(before.skillsDir)) skills.ensure()
    if (patch.agentsDir && resolveDir(patch.agentsDir) !== resolveDir(before.agentsDir)) agentStore.setDir(next.agentsDir)
    if (patch.automationsDir && resolveDir(patch.automationsDir) !== resolveDir(before.automationsDir))
      automations.setDir(next.automationsDir)
    if (patch.webhookPort && patch.webhookPort !== before.webhookPort) automations.setWebhookPort(next.webhookPort)
    if (patch.maxAgentsPerModel !== undefined || patch.modelAgentLimits) engine.limitsChanged()
    if (patch.autoUpdate !== undefined && patch.autoUpdate !== before.autoUpdate) updater.setAutomatic(next.autoUpdate)
    appMenu?.build() // folders and "Show Reasoning" come from the settings
    if (patch.chatsDir && resolveDir(patch.chatsDir) !== resolveDir(before.chatsDir)) {
      engine.stopAll()
      store.setDir(resolveDir(next.chatsDir))
      send('chats:reload', null)
    }
    return next
  })
  handle('claude:status', (_e, command: string) => cliStatus(String(command ?? ''), 'claude'))
  handle('codex:status', (_e, command: string) => cliStatus(String(command ?? ''), 'codex'))
  handle('codex:models', (_e, command: string) => codexModels(String(command ?? '')))
  handle('codex:usage', (_e, command: string) => codexUsage(String(command ?? '')))
  handle('claude:usage', (_e, command: string, force?: boolean) => claudeCodeUsage(String(command ?? ''), !!force))
  handle('models:list', (_e, connection: { baseUrl: string; apiKey: string }) => listModels(connection))

  handle('tools:state', () => {
    // Folder tools plus whatever the connected MCP servers provide.
    const state = toolLoader.state()
    return { ...state, tools: [...state.tools, ...[lspTool, ...mcp.tools()].map(({ run: _run, ...info }) => info)] }
  })
  handle('tools:reload', () => toolLoader.reload())
  handle('tools:restore-defaults', () => toolLoader.restoreDefaults())

  handle('lsp:state', () => lsp.state())
  handle('lsp:set-enabled', (_e, id: string, enabled: boolean) => lsp.setEnabled(String(id), !!enabled))
  handle('lsp:open-config', async () => {
    const error = await shell.openPath(await lsp.ensureConfigFile())
    if (error) throw new Error(error)
  })

  handle('mcp:state', () => mcpState())
  handle('mcp:reconnect', (_e, name: string) => mcp.reconnect(name))
  handle('mcp:sign-in', (_e, name: string) => mcp.signIn(name))
  handle('mcp:cancel-sign-in', (_e, name: string) => mcp.cancelSignIn(name))
  handle('mcp:sign-out', (_e, name: string) => mcp.signOut(name))
  handle('mcp:save', (_e, name: string, config: McpServerConfig, previousName?: string) => {
    // Move stored sign-ins with a renamed server, before the new config connects.
    const moved = !!previousName && mcpAuth.rename(previousName, name)
    try {
      mcpConfig.save(name, config, previousName)
    } catch (err) {
      if (moved) mcpAuth.rename(name, previousName!)
      throw err
    }
  })
  handle('mcp:remove', (_e, name: string) => {
    mcpConfig.remove(name)
    mcpAuth.delete(name)
  })
  handle('mcp:import', (_e, json: string) => mcpConfig.import(json))

  handle('agents:state', () => agentStore.state())
  handle('agents:memory-get', (_e, agentId: string) => memory.read(agentId))
  handle('agents:memory-set', (_e, agentId: string, text: string) => memory.write(agentId, text))
  handle('agents:save', (_e, agent: AgentDefinition, previousId?: string) => {
    agentStore.save(agent, previousId)
    if (previousId && previousId !== agent.id) {
      memory.rename(previousId, agent.id)
      // Keep chats, the default agent and automations pointing at the renamed agent.
      for (const chat of store.all()) {
        if (chat.agentId !== previousId) continue
        chat.agentId = agent.id
        store.saveNow(chat)
      }
      if (settings.get().defaultAgentId === previousId) settings.set({ defaultAgentId: agent.id })
      for (const a of automations.snapshot().automations) {
        if (a.agentId === previousId) automations.save({ ...a, agentId: agent.id }, a.id)
      }
      send('chats:reload', null)
    }
  })
  handle('agents:export', async (_e, id: string) => {
    const json = agentStore.exportJson(id)
    const result = await dialog.showSaveDialog(mainWindow!, {
      defaultPath: `${id}.json`,
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (result.canceled || !result.filePath) return null
    fs.writeFileSync(result.filePath, json)
    return result.filePath
  })
  handle('agents:import', () => importAgents())
  handle('agents:delete', (_e, id: string) => {
    agentStore.delete(id)
    if (settings.get().defaultAgentId === id) {
      const next = agentStore.all()[0]
      if (next) settings.set({ defaultAgentId: next.id })
    }
  })

  handle('automations:state', () => automations.snapshot())
  handle('automations:save', (_e, automation: AutomationDefinition, previousId?: string) =>
    automations.save(automation, previousId)
  )
  handle('automations:delete', (_e, id: string) => automations.delete(id))
  handle('automations:run', async (_e, id: string) => {
    await automations.run(id, undefined, 'manual')
  })

  handle('update:state', () => updater.snapshot())
  handle('update:check', () => updater.check())
  handle('update:download', () => updater.download())
  handle('update:install', () => installUpdate())

  handle('web:state', () => web!.state())
  handle('web:set', (_e, patch: Partial<WebAccess>) => web!.set(patch ?? {}))
  handle('web:reset-token', () => web!.resetToken())

  ipcMain.on('menu:state', (_e, state: MenuState) => {
    if (state && typeof state.labels === 'object' && typeof state.context === 'object') appMenu?.setState(state)
  })

  handle('shell:open-path', async (_e, target: string) => {
    const error = await shell.openPath(target)
    if (error) throw new Error(error)
  })
  handle('dialog:pick-directory', async (_e, defaultPath?: string) => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: defaultPath || settings.get().workspaceDir
    })
    return result.canceled ? null : result.filePaths[0]
  })
}

/** Earlier versions kept MCP servers in settings.json; move them into the MCP folder. */
function migrateLegacyMcpServers(): void {
  const legacy = (settings.get() as Settings & { mcpServers?: Record<string, McpServerConfig> }).mcpServers
  if (!legacy) return
  for (const [name, config] of Object.entries(legacy)) {
    try {
      if (!mcpConfig.servers()[name]) mcpConfig.save(name, config)
    } catch (err) {
      console.error(`Could not migrate MCP server "${name}":`, (err as Error).message)
    }
  }
  settings.set({ mcpServers: undefined } as Partial<Settings>) // dropped when serialized
}

/** Earlier versions kept chats in the app's data folder; copy them into the chat history folder once. */
function migrateLegacyChats(userData: string): void {
  const legacy = path.join(userData, 'chats')
  if (!fs.existsSync(legacy) || resolveDir(settings.get().chatsDir) === legacy) return
  try {
    const copied = store.importFrom(legacy)
    fs.renameSync(legacy, `${legacy}.migrated`)
    if (copied) console.log(`Copied ${copied} chats into ${store.directory}`)
  } catch (err) {
    console.error('Could not migrate chats:', (err as Error).message)
  }
}

/** In a packaged app esbuild's binary is unpacked next to app.asar; tell esbuild where it is. */
function useUnpackedEsbuild(): void {
  if (!app.isPackaged || process.env.ESBUILD_BINARY_PATH) return
  const pkg = path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', '@esbuild', `${process.platform}-${process.arch}`)
  const bin = process.platform === 'win32' ? path.join(pkg, 'esbuild.exe') : path.join(pkg, 'bin', 'esbuild')
  if (fs.existsSync(bin)) process.env.ESBUILD_BINARY_PATH = bin
}

app.whenReady().then(() => {
  useUnpackedEsbuild()
  if (process.platform === 'darwin') app.dock?.setIcon(nativeImage.createFromPath(iconPath))
  app.setAboutPanelOptions({
    applicationName: APP_NAME,
    applicationVersion: appVersion(), // app.getVersion() is the rewritten one on macOS (2026.12.1-5.3)
    version: '',
    iconPath,
    copyright: 'A local, tool-using chatbot'
  })
  const userData = app.getPath('userData')
  const settingsFile = path.join(userData, 'settings.json')
  const saved = (() => {
    try {
      return JSON.parse(fs.readFileSync(settingsFile, 'utf8')) as Partial<Settings> & LegacyServerSettings
    } catch {
      return undefined // no settings yet: a first run
    }
  })()
  settings = new SettingsStore(settingsFile, DEFAULT_SETTINGS)
  // Installs from before the welcome screen are already set up; only a first run shows it.
  if (saved && saved.setupComplete === undefined) settings.set({ setupComplete: true })
  // Before there could be several servers, settings held one connection: it becomes the first server.
  if (saved && !saved.servers && (saved.baseUrl !== undefined || saved.model !== undefined)) {
    const [fallback] = DEFAULT_SETTINGS.servers
    settings.set({
      servers: [
        {
          ...fallback,
          baseUrl: saved.baseUrl ?? fallback.baseUrl,
          apiKey: saved.apiKey ?? '',
          model: saved.model ?? fallback.model
        }
      ],
      defaultServerId: fallback.id
    })
  }
  if (saved && 'baseUrl' in saved) settings.set({ baseUrl: undefined, apiKey: undefined, model: undefined } as Partial<Settings>) // dropped when serialized
  // The global system prompt moved into the agents; maxToolRounds became the budget.
  settings.set({ systemPrompt: undefined, maxToolRounds: undefined } as Partial<Settings>)
  // Settings saved before the budget had four fields (or none) get the defaults for the rest.
  settings.set({ budget: { ...DEFAULT_BUDGET, ...settings.get().budget } })

  store = new ChatStore()
  store.setDir(resolveDir(settings.get().chatsDir))
  migrateLegacyChats(userData)

  mcpAuth = new McpAuthStore(path.join(userData, 'mcp-auth.json'))
  mcp = new McpManager(emitMcpState, {
    auth: mcpAuth,
    openUrl: (url) => {
      if (/^https?:\/\//.test(url)) return shell.openExternal(url)
      throw new Error(`Refusing to open a non-web sign-in URL: ${url}`)
    }
  })
  mcpConfig = new McpConfigStore((servers) => {
    emitMcpState()
    void mcp.configure(servers)
  })
  toolLoader = new ToolLoader(path.join(app.getAppPath(), 'resources', 'default-tools'), (state) =>
    send('tools:state', state)
  )
  agentStore = new AgentStore(path.join(app.getAppPath(), 'resources', 'default-agents'), (state) => {
    send('agents:state', state)
    appMenu?.build() // File → New Chat with Agent
  })

  memory = new MemoryStore(() => settings.get().memoryDir)
  skills = new SkillStore(() => settings.get().skillsDir, path.join(app.getAppPath(), 'resources', 'default-skills'))
  skills.ensure()
  // What the browser tool (a tool file, so it cannot import this module) needs from the app; see Host in _browser.ts.
  shared.mainWindow = () => mainWindow
  shared.placement = () => ({ mode: settings.get().browserPlacement, width: settings.get().browserDockWidth })
  shared.dockChanged = (info: { open: boolean }) => {
    browserDocked = info.open
    send('browser:dock', info)
  }
  // The chat on screen: a docked browser belongs to one chat and is only shown while that chat is.
  handle('browser:active-chat', (_e, id: string | null) => {
    const chat = id ? store.get(id) : undefined
    shared.activeChat = chat ? rootChat(chat).id : undefined
    ;(shared.onActiveChat as (() => void) | undefined)?.()
  })
  // An HTML file from a chat (a file the agent wrote, or a path in a message) opened in that chat's browser.
  handle('browser:open-file', async (_e, chatId: string, target: string) => {
    const chat = store.get(chatId)
    if (!chat || typeof target !== 'string') throw new Error('Open the file from a chat')
    const root = rootChat(chat)
    const agent = agentStore.get(root.agentId ?? '')
    const workspace = expandHome(agent?.workspaceDir || settings.get().workspaceDir)
    const clean = target.trim().replace(/^file:\/\//i, '').replace(/[?#].*$/, '')
    const file = path.resolve(workspace, expandHome(decodeURI(clean)))
    if (!/\.(html?|xhtml)$/i.test(file)) throw new Error('Only .html and .htm files can be opened')
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error(`There is no file at ${file}`)
    const open = shared.openFile as ((id: string, title: string, f: string) => Promise<void>) | undefined
    if (!open) throw new Error('The browser is not available')
    await open(root.id, root.title, file)
  })
  handle('browser:dock-get', () => ({ open: browserDocked }))
  handle('browser:dock-width', (_e, width: number) => {
    if (!Number.isFinite(width)) return
    settings.set({ browserDockWidth: Math.round(Math.max(320, Math.min(width, 4000))) })
    ;(shared.relayout as (() => void) | undefined)?.()
  })
  checkpoints = new CheckpointManager(path.join(octoDir, 'checkpoints'))
  // Pictures from chats live in an "images" folder inside the chat history folder.
  images = new ImageStore(() => path.join(store.directory, 'images'))
  documents = new DocumentStore(() => path.join(store.directory, 'documents'))

  engine = new ChatEngine({
    store,
    memory,
    skills,
    toolbox: {
      get dir() {
        return toolLoader.state().dir
      },
      list: () => toolLoader.tools().map((t) => ({ name: t.name, file: t.file })),
      reload: async () => {
        await toolLoader.reload()
        return toolLoader.state().errors
      }
    },
    checkpoints,
    images,
    documents,
    getAgents: () => agentStore.all(),
    getSettings: () => settings.get(),
    setSettings: (patch) => settings.set(patch),
    getTools: allTools,
    errorsAfterEdit: (file, workspaceDir, signal) => lsp.errorsAfterEdit(file, workspaceDir, signal),
    emit,
    onRunEnd: (chat, error) => {
      if (!chat.automationId || chat.parentId) return
      const answer = chat.messages.findLast((m): m is AssistantMessage => m.role === 'assistant' && !!m.content.trim())
      notify(`Automation: ${chat.title}`, error ? `Failed: ${error}` : (answer?.content ?? 'Finished.'), chat.id)
    },
    onApprovalNeeded: (chat, tool) => {
      if (mainWindow?.isFocused()) return
      if (tool.status === 'awaiting-input')
        return notify('Question for you', `${tool.question?.question ?? tool.name} — “${rootChat(chat).title}”`, chat.id)
      notify('Approval needed', `${tool.name} in “${rootChat(chat).title}”`, chat.id)
    }
  })

  automations = new AutomationManager(
    path.join(userData, 'automation-state.json'),
    {
      start: async (automation, prompt) => engine.startAutomation(automation, prompt),
      isRunning: (chatId) => engine.isRunning(chatId)
    },
    (state) => send('automations:state', state)
  )

  updater = new Updater((state) => {
    send('update:state', state)
    appMenu?.onUpdateState(state)
  })
  updater.setAutomatic(settings.get().autoUpdate)

  appMenu = createMenu()
  appMenu.build()
  registerIpc()
  web = new WebServer({ file: path.join(userData, 'web-access.json'), root: path.join(__dirname, '../renderer'), invoke: invokeFromWeb })
  void web.restart()
  createWindow(true)

  void toolLoader.setDir(settings.get().toolsDir)
  agentStore.setDir(settings.get().agentsDir)
  // Login-shell PATH first, so stdio MCP servers (npx, uvx, docker...) and run_command can be found.
  void loadShellPath().then(() => {
    mcpConfig.setDir(settings.get().mcpConfigDir)
    migrateLegacyMcpServers()
    // Automations start after tools and MCP servers are set up.
    automations.setDir(settings.get().automationsDir)
    automations.setWebhookPort(settings.get().webhookPort)
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

let quitting = false
app.on('before-quit', (event) => {
  engine?.stopAll()
  store?.flush()
  toolLoader?.close()
  lsp.close()
  mcpConfig?.close()
  agentStore?.close()
  automations?.close()
  void web?.close()
  if (quitting || !mcp) return
  // Give MCP servers a moment to shut down so no child processes are left behind.
  quitting = true
  event.preventDefault()
  void Promise.race([mcp.closeAll(), new Promise((r) => setTimeout(r, 3000))]).finally(() => app.quit())
})

// A downloaded update is put in place as the app exits (and the app restarts if "Restart" was chosen).
app.on('will-quit', () => updater?.applyOnQuit())

app.on('window-all-closed', () => {
  // On macOS the app (and its automations) keeps running without windows.
  if (process.platform !== 'darwin') app.quit()
})
