import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { ChatEvent, OctoApi } from '@shared/types'

function subscribe<T>(channel: string, listener: (value: T) => void): () => void {
  const handler = (_e: IpcRendererEvent, value: T) => listener(value)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

const api: OctoApi = {
  platform: process.platform,
  listChats: () => ipcRenderer.invoke('chats:list'),
  getChat: (id) => ipcRenderer.invoke('chats:get', id),
  createChat: (agentId) => ipcRenderer.invoke('chats:create', agentId),
  setChatEffort: (chatId, effort) => ipcRenderer.invoke('chats:set-effort', chatId, effort),
  setChatModel: (chatId, harness, model, server) => ipcRenderer.invoke('chats:set-model', chatId, harness, model, server),
  setChatAgent: (chatId, agentId) => ipcRenderer.invoke('chats:set-agent', chatId, agentId),
  deleteChat: (id) => ipcRenderer.invoke('chats:delete', id),
  archiveChat: (id, archived) => ipcRenderer.invoke('chats:archive', id, archived),
  renameChat: (id, title) => ipcRenderer.invoke('chats:rename', id, title),
  send: (chatId, text, images, skills) => ipcRenderer.invoke('chat:send', chatId, text, images, skills),
  unqueue: (chatId, queuedId) => ipcRenderer.invoke('chat:unqueue', chatId, queuedId),
  resumeQueue: (chatId) => ipcRenderer.invoke('chat:resume-queue', chatId),
  listSkills: (agentId) => ipcRenderer.invoke('skills:list', agentId),
  getImage: (id) => ipcRenderer.invoke('images:get', id),
  stop: (chatId) => ipcRenderer.invoke('chat:stop', chatId),
  regenerate: (chatId) => ipcRenderer.invoke('chat:regenerate', chatId),
  compact: (chatId, instructions) => ipcRenderer.invoke('chat:compact', chatId, instructions),
  rewind: (chatId, messageId, mode) => ipcRenderer.invoke('chat:rewind', chatId, messageId, mode),
  respondToApproval: (chatId, messageId, decision) =>
    ipcRenderer.invoke('tool:approval', chatId, messageId, decision),
  answerQuestion: (chatId, messageId, answer) => ipcRenderer.invoke('tool:answer', chatId, messageId, answer),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  claudeCodeStatus: (path) => ipcRenderer.invoke('claude:status', path),
  claudeCodeUsage: (path, force) => ipcRenderer.invoke('claude:usage', path, force),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  listModels: (connection) => ipcRenderer.invoke('models:list', connection),
  pickDirectory: (defaultPath) => ipcRenderer.invoke('dialog:pick-directory', defaultPath),
  openPath: (target) => ipcRenderer.invoke('shell:open-path', target),
  getToolsState: () => ipcRenderer.invoke('tools:state'),
  reloadTools: () => ipcRenderer.invoke('tools:reload'),
  restoreDefaultTools: () => ipcRenderer.invoke('tools:restore-defaults'),
  onToolsState: (listener) => subscribe('tools:state', listener),
  getMcpState: () => ipcRenderer.invoke('mcp:state'),
  reconnectMcp: (name) => ipcRenderer.invoke('mcp:reconnect', name),
  signInMcp: (name) => ipcRenderer.invoke('mcp:sign-in', name),
  cancelMcpSignIn: (name) => ipcRenderer.invoke('mcp:cancel-sign-in', name),
  signOutMcp: (name) => ipcRenderer.invoke('mcp:sign-out', name),
  saveMcpServer: (name, config, previousName) => ipcRenderer.invoke('mcp:save', name, config, previousName),
  removeMcpServer: (name) => ipcRenderer.invoke('mcp:remove', name),
  importMcpServers: (json) => ipcRenderer.invoke('mcp:import', json),
  onMcpState: (listener) => subscribe('mcp:state', listener),
  getAgentsState: () => ipcRenderer.invoke('agents:state'),
  saveAgent: (agent, previousId) => ipcRenderer.invoke('agents:save', agent, previousId),
  exportAgent: (id) => ipcRenderer.invoke('agents:export', id),
  importAgents: () => ipcRenderer.invoke('agents:import'),
  deleteAgent: (id) => ipcRenderer.invoke('agents:delete', id),
  onAgentsState: (listener) => subscribe('agents:state', listener),
  getAgentMemory: (agentId) => ipcRenderer.invoke('agents:memory-get', agentId),
  setAgentMemory: (agentId, text) => ipcRenderer.invoke('agents:memory-set', agentId, text),
  getAutomationsState: () => ipcRenderer.invoke('automations:state'),
  saveAutomation: (automation, previousId) => ipcRenderer.invoke('automations:save', automation, previousId),
  deleteAutomation: (id) => ipcRenderer.invoke('automations:delete', id),
  runAutomation: (id) => ipcRenderer.invoke('automations:run', id),
  onAutomationsState: (listener) => subscribe('automations:state', listener),
  onOpenChat: (listener) => subscribe('chat:open', listener),
  onChatsReload: (listener) => subscribe('chats:reload', () => listener()),
  getUpdateState: () => ipcRenderer.invoke('update:state'),
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  onUpdateState: (listener) => subscribe('update:state', listener),
  setMenuState: (state) => ipcRenderer.send('menu:state', state),
  onMenuCommand: (listener) => subscribe('menu:command', listener),
  getBrowserDock: () => ipcRenderer.invoke('browser:dock-get'),
  onBrowserDock: (listener) => subscribe('browser:dock', listener),
  openHtml: (chatId, target) => ipcRenderer.invoke('browser:open-file', chatId, target),
  setActiveChat: (id) => ipcRenderer.invoke('browser:active-chat', id),
  setBrowserDockWidth: (width) => ipcRenderer.invoke('browser:dock-width', width),
  onEvent: (listener) => {
    const handler = (_e: IpcRendererEvent, event: ChatEvent) => listener(event)
    ipcRenderer.on('chat:event', handler)
    return () => ipcRenderer.removeListener('chat:event', handler)
  }
}

contextBridge.exposeInMainWorld('octo', api)
