// window.octo for a web browser, where there is no preload: the same API over HTTP. Importing this
// does nothing inside the app. See src/main/webServer.ts.

import { createApi } from '@shared/api'
import type { OctoApi } from '@shared/types'

if (!window.octo) install()

function install(): void {
  const listeners = new Map<string, Set<(value: any) => void>>()
  const emit = (channel: string, value: unknown) => listeners.get(channel)?.forEach((l) => l(value))

  const post = (path: string, body: unknown) =>
    fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

  /** The sign-in from the address: calls wait for it. */
  let signed: Promise<unknown> = Promise.resolve()

  const invoke = async (channel: string, ...args: unknown[]): Promise<any> => {
    await signed
    const unset = args.flatMap((a, i) => (a === undefined ? [i] : []))
    const res = await post('/api/invoke', { channel, args, unset })
    if (res.status === 401) return signIn()
    const reply = await res.json()
    if (reply.error) throw new Error(reply.error)
    return reply.result
  }

  /** Asks for the token and starts over, once however many calls fail. Never resolves: the page reloads. */
  let asking: Promise<never> | undefined
  const signIn = (): Promise<never> => (asking ??= askForToken())
  const askForToken = async (): Promise<never> => {
    const token = window.prompt('OctoCoder access token (Settings → General → Web access, in the desktop app):')?.trim()
    if (token && (await post('/api/login', { token })).ok) location.reload()
    else document.body.textContent = 'Not signed in. Open the address shown in the desktop app, or reload to try again.'
    return new Promise<never>(() => {})
  }

  const connect = () => {
    const events = new EventSource('/api/events')
    let lost = false
    events.onmessage = (e) => {
      const { channel, payload } = JSON.parse(e.data)
      emit(channel, payload)
    }
    events.onerror = () => {
      lost = true // EventSource reconnects by itself, except when refused (the token was changed)
      if (events.readyState === EventSource.CLOSED) void invoke('settings:get')
    }
    events.onopen = () => {
      if (lost) emit('chats:reload', null) // events were missed meanwhile
      lost = false
    }
  }

  const api: OctoApi = createApi({
    platform: 'web',
    invoke,
    send: () => {}, // only the app's menu
    subscribe: (channel, listener) => {
      const set = listeners.get(channel) ?? new Set()
      listeners.set(channel, set.add(listener))
      return () => void set.delete(listener)
    }
  })

  window.octo = {
    ...api,
    // The browser tool's window is on the computer running the app: nothing to dock or switch here.
    getBrowserDock: async () => ({ open: false }),
    setActiveChat: async () => {},
    setBrowserDockWidth: async () => {},
    openHtml: async () => {
      throw new Error('Opening pages is only available in the desktop app')
    },
    pickDirectory: async (current) => window.prompt('Folder path, on the computer running OctoCoder:', current ?? '')?.trim() || null,
    exportAgent: async (id) => {
      const link = document.createElement('a')
      link.href = URL.createObjectURL(new Blob([await invoke('web:agent-export', id)], { type: 'application/json' }))
      link.download = `${id}.json`
      link.click()
      URL.revokeObjectURL(link.href)
      return link.download
    },
    importAgents: () =>
      new Promise((resolve, reject) => {
        const input = document.createElement('input')
        input.type = 'file'
        input.accept = '.json,application/json'
        input.multiple = true
        input.oncancel = () => resolve(null)
        input.onchange = async () => {
          try {
            const ids: string[] = []
            for (const file of input.files ?? []) ids.push(await invoke('web:agent-import', await file.text()))
            resolve(ids)
          } catch (err) {
            reject(err)
          }
        }
        input.click()
      })
  }

  // Browsers only have these on https and localhost.
  if (!navigator.clipboard) {
    const writeText = async (text: string) => {
      const box = document.body.appendChild(document.createElement('textarea'))
      box.value = text
      box.select()
      document.execCommand('copy')
      box.remove()
    }
    Object.defineProperty(navigator, 'clipboard', { value: { writeText } })
  }
  if (!crypto.randomUUID) {
    crypto.randomUUID = () =>
      '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) =>
        (Number(c) ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (Number(c) / 4)))).toString(16)
      ) as `${string}-${string}-${string}-${string}-${string}`
  }

  // The address the app shows carries the token after "#", which is never sent to the server.
  const token = /^#token=([a-f0-9]+)$/.exec(location.hash)?.[1]
  if (token) {
    history.replaceState(null, '', location.pathname)
    signed = post('/api/login', { token })
  }
  void signed.then(connect)
}
