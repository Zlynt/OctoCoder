// The application menu: the menu bar on macOS, the window's menu on Windows and Linux.
//
// Items that act on the open chat or the UI send a MenuCommand to the window (see App.tsx); the
// rest (folders, tools, updates) run here. Labels come translated from the window (MenuState).

import { app, BrowserWindow, dialog, Menu, shell, type MenuItemConstructorOptions, type MessageBoxOptions } from 'electron'
import type { AgentDefinition, Settings, UpdateState } from '@shared/types'
import { EMPTY_MENU_CONTEXT, type MenuCommand, type MenuState } from '@shared/menu'
import { refreshAbout, showAbout } from './about'

const APP = 'OctoCoder'
const isMac = process.platform === 'darwin'
const separator: MenuItemConstructorOptions = { type: 'separator' }

export interface MenuDeps {
  command(cmd: MenuCommand): void
  settings(): Settings
  agents(): AgentDefinition[]
  update(): UpdateState
  checkForUpdates(): Promise<void>
  downloadUpdate(): Promise<void>
  /** Restarts into a downloaded update, or opens the release page. */
  installUpdate(): Promise<void>
  openFolder(dir: string): void
  importAgents(): void
  reloadTools(): void
  restoreDefaultTools(): void
  version: string
  homepage?: string
  author?: string
}

export class AppMenu {
  private state: MenuState = { labels: {}, context: EMPTY_MENU_CONTEXT }
  private updateKey = ''

  constructor(private readonly deps: MenuDeps) {}

  /** New labels (language) or a new chat state from the window. */
  setState(state: MenuState): void {
    this.state = state
    this.build()
  }

  /** Rebuilds only when the update item would change (not on every percent of a download). */
  onUpdateState(update: UpdateState): void {
    refreshAbout()
    const key = `${update.status}|${update.latest?.version}|${update.canInstall}`
    if (key === this.updateKey) return
    this.updateKey = key
    this.build()
  }

  build(): void {
    Menu.setApplicationMenu(Menu.buildFromTemplate(this.template()))
  }

  /** Translates a label and fills its placeholders ({app} is always the app name). */
  private l(text: string, vars: Record<string, string> = {}): string {
    const all: Record<string, string> = { app: APP, ...vars }
    return (this.state.labels[text] || text).replace(/\{(\w+)\}/g, (m, k: string) => all[k] ?? m)
  }

  private send(cmd: MenuCommand): () => void {
    return () => this.deps.command(cmd)
  }

  private template(): MenuItemConstructorOptions[] {
    const l = this.l.bind(this)
    const c = this.state.context
    const settings = this.deps.settings()
    const agents = this.deps.agents()
    const page = this.deps.homepage
    const folders: [string, string][] = [
      ['Workspace', settings.workspaceDir],
      ['Chat History', settings.chatsDir],
      ['Agents', settings.agentsDir],
      ['Agent Memory', settings.memoryDir],
      ['Automations', settings.automationsDir],
      ['Tools', settings.toolsDir],
      ['Skills', settings.skillsDir],
      ['MCP Servers', settings.mcpConfigDir]
    ]

    const appMenu: MenuItemConstructorOptions = {
      label: APP,
      submenu: [
        { label: l('About {app}'), click: () => this.about() },
        this.versionItem(),
        separator,
        ...this.updateItems(),
        separator,
        { label: l('Settings…'), accelerator: 'Cmd+,', click: this.send({ type: 'settings', tab: 'general' }) },
        separator,
        { label: l('Services'), role: 'services' },
        separator,
        { label: l('Hide {app}'), role: 'hide' },
        { label: l('Hide Others'), role: 'hideOthers' },
        { label: l('Show All'), role: 'unhide' },
        separator,
        { label: l('Quit {app}'), role: 'quit' }
      ]
    }

    const file: MenuItemConstructorOptions = {
      label: l('File'),
      submenu: [
        { label: l('New Chat'), accelerator: 'CmdOrCtrl+N', click: this.send({ type: 'new-chat' }) },
        {
          label: l('New Chat with Agent'),
          enabled: agents.length > 0,
          submenu: agents.map((a) => ({ label: a.name, click: this.send({ type: 'new-chat', agentId: a.id }) }))
        },
        separator,
        { label: l('Import Agents…'), click: () => this.deps.importAgents() },
        {
          label: l('Open Folder'),
          submenu: folders.map(([label, dir]) => ({ label: l(label), click: () => this.deps.openFolder(dir) }))
        },
        separator,
        ...(isMac
          ? [{ label: l('Close Window'), role: 'close' } as const]
          : [
              { label: l('Settings…'), accelerator: 'Ctrl+,', click: this.send({ type: 'settings', tab: 'general' }) },
              separator,
              { label: l('Quit {app}'), role: 'quit' } as const
            ])
      ]
    }

    const edit: MenuItemConstructorOptions = {
      label: l('Edit'),
      submenu: [
        { label: l('Undo'), role: 'undo' },
        { label: l('Redo'), role: 'redo' },
        separator,
        { label: l('Cut'), role: 'cut' },
        { label: l('Copy'), role: 'copy' },
        { label: l('Paste'), role: 'paste' },
        ...(isMac ? [{ label: l('Paste and Match Style'), role: 'pasteAndMatchStyle' } as const] : []),
        { label: l('Delete'), role: 'delete' },
        separator,
        { label: l('Select All'), role: 'selectAll' }
      ]
    }

    const chat: MenuItemConstructorOptions = {
      label: l('Chat'),
      submenu: [
        { label: l('Stop Reply'), accelerator: 'CmdOrCtrl+.', enabled: c.running, click: this.send({ type: 'stop' }) },
        { label: l('Regenerate Last Reply'), enabled: c.chat && !c.running, click: this.send({ type: 'regenerate' }) },
        { label: l('Compact Conversation'), enabled: c.compactable && !c.running, click: this.send({ type: 'compact' }) },
        separator,
        {
          label: l(c.archived ? 'Unarchive Chat' : 'Archive Chat'),
          enabled: c.archivable,
          click: this.send({ type: 'archive' })
        }
      ]
    }

    const view: MenuItemConstructorOptions = {
      label: l('View'),
      submenu: [
        { label: l('Chats'), accelerator: 'CmdOrCtrl+1', click: this.send({ type: 'view', view: 'chat' }) },
        { label: l('Agents'), accelerator: 'CmdOrCtrl+2', click: this.send({ type: 'view', view: 'agents' }) },
        { label: l('Automations'), accelerator: 'CmdOrCtrl+3', click: this.send({ type: 'view', view: 'automations' }) },
        separator,
        {
          label: l('Show Reasoning'),
          type: 'checkbox',
          checked: settings.showReasoning,
          click: this.send({ type: 'toggle-reasoning' })
        },
        { label: l('Toggle Sidebar'), accelerator: 'CmdOrCtrl+B', click: this.send({ type: 'toggle-sidebar' }) },
        separator,
        { label: l('Actual Size'), role: 'resetZoom' },
        { label: l('Zoom In'), role: 'zoomIn' },
        { label: l('Zoom Out'), role: 'zoomOut' },
        separator,
        { label: l('Toggle Full Screen'), role: 'togglefullscreen' },
        // Developer items only in dev builds (npm run dev), never in the released app.
        ...(app.isPackaged
          ? []
          : [
              separator,
              { label: l('Toggle Developer Tools'), role: 'toggleDevTools' } as const,
              { label: l('Reload'), role: 'reload' } as const
            ])
      ]
    }

    const tools: MenuItemConstructorOptions = {
      label: l('Tools'),
      submenu: [
        { label: l('Tool Settings…'), click: this.send({ type: 'settings', tab: 'tools' }) },
        { label: l('MCP Servers…'), click: this.send({ type: 'settings', tab: 'mcp' }) },
        separator,
        { label: l('Reload Tools'), click: () => this.deps.reloadTools() },
        { label: l('Restore Default Tools'), click: () => this.deps.restoreDefaultTools() }
      ]
    }

    const window: MenuItemConstructorOptions = {
      label: l('Window'),
      role: 'window', // macOS lists the open windows here
      submenu: [
        { label: l('Minimize'), role: 'minimize' },
        ...(isMac
          ? [{ label: l('Zoom'), role: 'zoom' } as const, separator, { label: l('Bring All to Front'), role: 'front' } as const]
          : [{ label: l('Close Window'), role: 'close' } as const])
      ]
    }

    const help: MenuItemConstructorOptions = {
      label: l('Help'),
      role: 'help',
      submenu: [
        { label: l('Setup Assistant…'), click: this.send({ type: 'setup' }) },
        ...(page
          ? [
              separator,
              { label: l('{app} on GitHub'), click: () => void shell.openExternal(page) },
              { label: l('Release Notes'), click: () => void shell.openExternal(`${page}/releases`) },
              { label: l('Report an Issue'), click: () => void shell.openExternal(`${page}/issues`) }
            ]
          : []),
        // Without an app menu, the version, updates and About live here.
        ...(isMac
          ? []
          : [separator, this.versionItem(), ...this.updateItems(), separator, { label: l('About {app}'), click: () => this.about() }])
      ]
    }

    return [...(isMac ? [appMenu] : []), file, edit, chat, view, tools, window, help]
  }

  /** The running version, for reading only. */
  private versionItem(): MenuItemConstructorOptions {
    return { label: this.l('Version {version}', { version: this.deps.version }), enabled: false }
  }

  /** "Check for Updates…" (always there), the next step of an update in progress, and the update settings. */
  private updateItems(): MenuItemConstructorOptions[] {
    const l = this.l.bind(this)
    const update = this.deps.update()
    const version = update.latest?.version ?? ''
    const busy = update.status === 'checking' || update.status === 'downloading' || update.status === 'installing'
    const items: MenuItemConstructorOptions[] = [
      {
        label: l(update.status === 'checking' ? 'Checking for Updates…' : 'Check for Updates…'),
        enabled: !busy,
        click: () => void this.checkForUpdates()
      }
    ]
    if (update.status === 'downloading') items.push({ label: l('Downloading Update…'), enabled: false })
    else if (update.status === 'installing') items.push({ label: l('Installing Update…'), enabled: false })
    else if (update.status === 'ready')
      items.push({ label: l('Restart to Update to {version}', { version }), click: () => void this.deps.installUpdate() })
    else if ((update.status === 'available' || update.status === 'error') && update.latest)
      items.push(
        update.canInstall
          ? { label: l('Download Update {version}', { version }), click: () => void this.deps.downloadUpdate() }
          : { label: l('Get Version {version}…', { version }), click: () => void this.deps.installUpdate() }
      )
    items.push({ label: l('Update Settings…'), click: this.send({ type: 'settings', tab: 'updates' }) })
    return items
  }

  /** A check asked for from the menu always answers, even when there is nothing new. */
  private async checkForUpdates(): Promise<void> {
    const l = this.l.bind(this)
    await this.deps.checkForUpdates()
    const update = this.deps.update()
    const version = update.latest?.version ?? ''
    if (update.status === 'up-to-date') {
      await this.message({
        type: 'info',
        message: l('You’re up to date'),
        detail: l('{app} {version} is the newest version.', { version: update.currentVersion }),
        buttons: [l('OK')]
      })
    } else if (update.status === 'error') {
      await this.message({ type: 'warning', message: l('Could not check for updates'), detail: update.error, buttons: [l('OK')] })
    } else if (update.latest) {
      const ready = update.status === 'ready'
      const { response } = await this.message({
        type: 'info',
        message: l('Version {version} is available', { version }),
        detail: l('You have version {current}.', { current: update.currentVersion }),
        buttons: [ready ? l('Restart to Update to {version}', { version }) : l('Download'), l('Later')],
        defaultId: 0,
        cancelId: 1
      })
      if (response !== 0) return
      const now = this.deps.update().status // automatic mode may have started the download meanwhile
      if (now === 'ready' || !update.canInstall) await this.deps.installUpdate()
      else if (now === 'available' || now === 'error') await this.deps.downloadUpdate()
    }
  }

  /** The About window (see about.ts), on every platform. */
  private about(): void {
    showAbout({
      version: this.deps.version,
      homepage: this.deps.homepage,
      author: this.deps.author,
      t: (text, vars) => this.l(text, vars),
      update: () => this.deps.update(),
      onAction: (action) => {
        if (action === 'check') void this.checkForUpdates()
        else if (action === 'download') void this.deps.downloadUpdate()
        else void this.deps.installUpdate()
      }
    })
  }

  private message(options: MessageBoxOptions) {
    const win = BrowserWindow.getFocusedWindow()
    return win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options)
  }
}
