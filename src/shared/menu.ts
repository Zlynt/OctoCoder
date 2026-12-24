// The application menu (src/main/menu.ts) and the window share these.
//
// The menu is built in the main process, but the language lives in the window (localStorage), so
// the window sends the menu's labels already translated (MenuState.labels), along with what the
// menu needs to know about the open chat to enable or disable its items.

/** What a menu item asks the window to do. */
export type MenuCommand =
  | { type: 'new-chat'; agentId?: string }
  | { type: 'view'; view: 'chat' | 'agents' | 'automations' }
  | { type: 'settings'; tab: 'general' | 'servers' | 'tools' | 'mcp' | 'updates' }
  | { type: 'stop' }
  | { type: 'regenerate' }
  | { type: 'compact' }
  | { type: 'archive' }
  | { type: 'toggle-reasoning' }
  | { type: 'toggle-sidebar' }
  /** Shows the welcome screen's setup again. */
  | { type: 'setup' }

/** The open chat, as far as the menu cares. */
export interface MenuContext {
  /** A chat is open. */
  chat: boolean
  /** It is replying. */
  running: boolean
  /** There is a reply to compact. */
  compactable: boolean
  /** It is a top-level chat (delegated chats cannot be archived on their own). */
  archivable: boolean
  archived: boolean
}

export interface MenuState {
  /** English label → translation; `{app}`, `{version}`... are filled in by the menu. */
  labels: Record<string, string>
  context: MenuContext
}

export const EMPTY_MENU_CONTEXT: MenuContext = { chat: false, running: false, compactable: false, archivable: false, archived: false }

/** Every text in the menu and its update dialogs. Keys of the translation dictionaries. */
export const MENU_LABELS = [
  // App menu (macOS); About and the update item go in Help elsewhere.
  'About {app}',
  'Check for Updates…',
  'Checking for Updates…',
  'Downloading Update…',
  'Installing Update…',
  'Restart to Update to {version}',
  'Download Update {version}',
  'Get Version {version}…',
  'Update Settings…',
  'Settings…',
  'Services',
  'Hide {app}',
  'Hide Others',
  'Show All',
  'Quit {app}',
  // File
  'File',
  'New Chat',
  'New Chat with Agent',
  'Import Agents…',
  'Open Folder',
  'Workspace',
  'Chat History',
  'Agents',
  'Agent Memory',
  'Automations',
  'Tools',
  'Skills',
  'MCP Servers',
  'Close Window',
  // Edit
  'Edit',
  'Undo',
  'Redo',
  'Cut',
  'Copy',
  'Paste',
  'Paste and Match Style',
  'Delete',
  'Select All',
  // Chat
  'Chat',
  'Stop Reply',
  'Regenerate Last Reply',
  'Compact Conversation',
  'Archive Chat',
  'Unarchive Chat',
  // View
  'View',
  'Chats',
  'Show Reasoning',
  'Toggle Sidebar',
  'Actual Size',
  'Zoom In',
  'Zoom Out',
  'Toggle Full Screen',
  'Toggle Developer Tools',
  'Reload',
  // Tools
  'Tool Settings…',
  'MCP Servers…',
  'Reload Tools',
  'Restore Default Tools',
  // Window
  'Window',
  'Minimize',
  'Zoom',
  'Bring All to Front',
  // Help
  'Help',
  '{app} on GitHub',
  'Release Notes',
  'Report an Issue',
  'Setup Assistant…',
  // Update dialogs
  'You’re up to date',
  '{app} {version} is the newest version.',
  'Version {version} is available',
  'You have version {current}.',
  'Download',
  'Later',
  'OK',
  'Could not check for updates',
  'Version {version}',
  // About window
  'AI agents that work together, on your own model.',
  'Close'
] as const
