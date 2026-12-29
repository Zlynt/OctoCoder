// window.octo, over any transport: Electron IPC in the app (see preload), HTTP in a web browser (see
// lib/webApi.ts). Each method is one channel, handled in the main process.

import type { ChatEvent, OctoApi } from './types'

export interface Transport {
  platform: string
  invoke(channel: string, ...args: unknown[]): Promise<any>
  /** A message that expects no answer. */
  send(channel: string, ...args: unknown[]): void
  subscribe<T>(channel: string, listener: (value: T) => void): () => void
}

export function createApi({ platform, invoke, send, subscribe }: Transport): OctoApi {
  return {
    platform,
  listChats: () => invoke('chats:list'),
  getChat: (id) => invoke('chats:get', id),
  createChat: (agentId) => invoke('chats:create', agentId),
  setChatEffort: (chatId, effort) => invoke('chats:set-effort', chatId, effort),
  setChatModel: (chatId, harness, model, server) => invoke('chats:set-model', chatId, harness, model, server),
  setChatAgent: (chatId, agentId) => invoke('chats:set-agent', chatId, agentId),
  deleteChat: (id) => invoke('chats:delete', id),
  archiveChat: (id, archived) => invoke('chats:archive', id, archived),
  renameChat: (id, title) => invoke('chats:rename', id, title),
  send: (chatId, text, images, skills) => invoke('chat:send', chatId, text, images, skills),
  unqueue: (chatId, queuedId) => invoke('chat:unqueue', chatId, queuedId),
  resumeQueue: (chatId) => invoke('chat:resume-queue', chatId),
  listSkills: (agentId) => invoke('skills:list', agentId),
  getImage: (id) => invoke('images:get', id),
  stop: (chatId) => invoke('chat:stop', chatId),
  regenerate: (chatId) => invoke('chat:regenerate', chatId),
  compact: (chatId, instructions) => invoke('chat:compact', chatId, instructions),
  rewind: (chatId, messageId, mode) => invoke('chat:rewind', chatId, messageId, mode),
  respondToApproval: (chatId, messageId, decision) =>
    invoke('tool:approval', chatId, messageId, decision),
  answerQuestion: (chatId, messageId, answer) => invoke('tool:answer', chatId, messageId, answer),
  getSettings: () => invoke('settings:get'),
  claudeCodeStatus: (path) => invoke('claude:status', path),
  claudeCodeUsage: (path, force) => invoke('claude:usage', path, force),
  codexStatus: (path) => invoke('codex:status', path),
  codexModels: (path) => invoke('codex:models', path),
  codexUsage: (path, force) => invoke('codex:usage', path, force),
  setSettings: (patch) => invoke('settings:set', patch),
  listModels: (connection) => invoke('models:list', connection),
  pickDirectory: (defaultPath) => invoke('dialog:pick-directory', defaultPath),
  openPath: (target) => invoke('shell:open-path', target),
  getToolsState: () => invoke('tools:state'),
  reloadTools: () => invoke('tools:reload'),
  restoreDefaultTools: () => invoke('tools:restore-defaults'),
  onToolsState: (listener) => subscribe('tools:state', listener),
  getLspState: () => invoke('lsp:state'),
  setLspEnabled: (id, enabled) => invoke('lsp:set-enabled', id, enabled),
  openLspConfig: () => invoke('lsp:open-config'),
  getMcpState: () => invoke('mcp:state'),
  reconnectMcp: (name) => invoke('mcp:reconnect', name),
  signInMcp: (name) => invoke('mcp:sign-in', name),
  cancelMcpSignIn: (name) => invoke('mcp:cancel-sign-in', name),
  signOutMcp: (name) => invoke('mcp:sign-out', name),
  saveMcpServer: (name, config, previousName) => invoke('mcp:save', name, config, previousName),
  removeMcpServer: (name) => invoke('mcp:remove', name),
  importMcpServers: (json) => invoke('mcp:import', json),
  onMcpState: (listener) => subscribe('mcp:state', listener),
  getAgentsState: () => invoke('agents:state'),
  saveAgent: (agent, previousId) => invoke('agents:save', agent, previousId),
  exportAgent: (id) => invoke('agents:export', id),
  importAgents: () => invoke('agents:import'),
  deleteAgent: (id) => invoke('agents:delete', id),
  onAgentsState: (listener) => subscribe('agents:state', listener),
  getAgentMemory: (agentId) => invoke('agents:memory-get', agentId),
  setAgentMemory: (agentId, text) => invoke('agents:memory-set', agentId, text),
  getAutomationsState: () => invoke('automations:state'),
  saveAutomation: (automation, previousId) => invoke('automations:save', automation, previousId),
  deleteAutomation: (id) => invoke('automations:delete', id),
  runAutomation: (id) => invoke('automations:run', id),
  onAutomationsState: (listener) => subscribe('automations:state', listener),
  onOpenChat: (listener) => subscribe('chat:open', listener),
  onChatsReload: (listener) => subscribe('chats:reload', () => listener()),
  getUpdateState: () => invoke('update:state'),
  checkForUpdates: () => invoke('update:check'),
  downloadUpdate: () => invoke('update:download'),
  installUpdate: () => invoke('update:install'),
  onUpdateState: (listener) => subscribe('update:state', listener),
  setMenuState: (state) => send('menu:state', state),
  onMenuCommand: (listener) => subscribe('menu:command', listener),
  getBrowserDock: () => invoke('browser:dock-get'),
  onBrowserDock: (listener) => subscribe('browser:dock', listener),
  openHtml: (chatId, target) => invoke('browser:open-file', chatId, target),
  setActiveChat: (id) => invoke('browser:active-chat', id),
  setBrowserDockWidth: (width) => invoke('browser:dock-width', width),
  getWebAccess: () => invoke('web:state'),
  setWebAccess: (patch) => invoke('web:set', patch),
  resetWebToken: () => invoke('web:reset-token'),
  onEvent: (listener) => subscribe<ChatEvent>('chat:event', listener)
  }
}
