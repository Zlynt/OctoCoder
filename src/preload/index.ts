import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { createApi } from '@shared/api'

function subscribe<T>(channel: string, listener: (value: T) => void): () => void {
  const handler = (_e: IpcRendererEvent, value: T) => listener(value)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

contextBridge.exposeInMainWorld(
  'octo',
  createApi({
    platform: process.platform,
    invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
    send: (channel, ...args) => ipcRenderer.send(channel, ...args),
    subscribe
  })
)
