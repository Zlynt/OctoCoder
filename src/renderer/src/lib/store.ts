// Renderer state: the chat list plus the full contents of the open chat.
// The main process is the source of truth; we mirror it from IPC events.

import { useCallback, useEffect, useReducer, useRef } from 'react'
import type { AgentHarness, Chat, ChatEvent, ChatMeta, Message, PromptProgress, RewindResult, ThinkingEffort } from '@shared/types'

/** A request waiting its turn on a model: `ahead` requests are before it in line. */
export interface ModelWait {
  model: string
  /** The server's name, when there is more than one. */
  server?: string
  ahead: number
}

interface State {
  chats: ChatMeta[]
  activeId: string | null
  active: Chat | null
  /** Last run error per chat, cleared when a new run starts. */
  errors: Record<string, string | undefined>
  /** How far the server has read the prompt, per message of the open chat (llama.cpp). */
  progress: Record<string, PromptProgress>
  /** Requests of the open chat waiting for a free slot on their model, per message id. */
  waits: Record<string, ModelWait>
  loaded: boolean
}

type Action =
  | { type: 'chats'; chats: ChatMeta[] }
  | { type: 'select'; id: string | null }
  | { type: 'active'; chat: Chat | null }
  | { type: 'removed'; id: string }
  | { type: 'event'; event: ChatEvent }

const sortChats = (chats: ChatMeta[]) => [...chats].sort((a, b) => b.updatedAt - a.updatedAt)

function upsertMeta(chats: ChatMeta[], meta: ChatMeta): ChatMeta[] {
  const exists = chats.some((c) => c.id === meta.id)
  return sortChats(exists ? chats.map((c) => (c.id === meta.id ? meta : c)) : [...chats, meta])
}

function updateMessage(chat: Chat, id: string, fn: (m: Message) => Message): Chat {
  return { ...chat, messages: chat.messages.map((m) => (m.id === id ? fn(m) : m)) }
}

function applyEvent(state: State, event: ChatEvent): State {
  const { chatId } = event
  switch (event.type) {
    case 'chat-updated': {
      const active =
        state.active?.id === chatId
          ? { ...state.active, title: event.meta.title, agentId: event.meta.agentId, effort: event.meta.effort, model: event.meta.model, harness: event.meta.harness, server: event.meta.server, archived: event.meta.archived }
          : state.active
      return { ...state, chats: upsertMeta(state.chats, event.meta), active }
    }
    case 'run-start':
      return {
        ...state,
        errors: { ...state.errors, [chatId]: undefined },
        chats: state.chats.map((c) => (c.id === chatId ? { ...c, running: true } : c))
      }
    case 'run-end':
      return {
        ...state,
        errors: { ...state.errors, [chatId]: event.error },
        chats: state.chats.map((c) => (c.id === chatId ? { ...c, running: false } : c))
      }
  }

  if (!state.active || state.active.id !== chatId) return state
  if (event.type === 'prompt-progress') return { ...state, progress: { ...state.progress, [event.messageId]: event.progress } }
  if (event.type === 'model-wait') {
    const waits = { ...state.waits }
    if (event.ahead === null) delete waits[event.messageId]
    else waits[event.messageId] = { model: event.model, server: event.server, ahead: event.ahead }
    return { ...state, waits }
  }
  const chat = state.active
  switch (event.type) {
    case 'message-added':
      if (chat.messages.some((m) => m.id === event.message.id)) return state
      return { ...state, active: { ...chat, messages: [...chat.messages, event.message] } }
    case 'message-updated':
      return { ...state, active: updateMessage(chat, event.message.id, () => event.message) }
    case 'delta':
      return {
        ...state,
        active: updateMessage(chat, event.messageId, (m) =>
          m.role === 'assistant'
            ? { ...m, content: m.content + event.content, reasoning: m.reasoning + event.reasoning }
            : m.role === 'compaction'
              ? { ...m, content: m.content + event.content, reasoning: (m.reasoning ?? '') + event.reasoning }
              : m
        )
      }
    case 'checkpoint': {
      const all = chat.checkpoints ?? []
      const checkpoints = all.some((c) => c.id === event.checkpoint.id)
        ? all.map((c) => (c.id === event.checkpoint.id ? event.checkpoint : c))
        : [...all, event.checkpoint]
      return { ...state, active: { ...chat, checkpoints } }
    }
    case 'knowledge':
      return { ...state, active: { ...chat, knowledge: event.knowledge } }
    default:
      return state
  }
}

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case 'chats':
      return { ...state, chats: sortChats(action.chats), loaded: true }
    case 'select':
      return { ...state, activeId: action.id, progress: {}, waits: {} }
    case 'active':
      // Ignore a late response for a chat the user already navigated away from.
      if (action.chat && action.chat.id !== state.activeId) return state
      return { ...state, active: action.chat }
    case 'removed': {
      // A chat is deleted together with the chats of the agents it delegated to.
      const gone = new Set([action.id])
      for (let grew = true; grew; ) {
        grew = false
        for (const c of state.chats) {
          if (c.parentId && gone.has(c.parentId) && !gone.has(c.id)) {
            gone.add(c.id)
            grew = true
          }
        }
      }
      const chats = state.chats.filter((c) => !gone.has(c.id))
      const wasActive = state.activeId !== null && gone.has(state.activeId)
      return {
        ...state,
        chats,
        activeId: wasActive ? null : state.activeId,
        active: wasActive ? null : state.active
      }
    }
    case 'event':
      return applyEvent(state, action.event)
  }
}

export function useChatStore() {
  const [state, dispatch] = useReducer(reducer, {
    chats: [],
    activeId: null,
    active: null,
    errors: {},
    progress: {},
    waits: {},
    loaded: false
  })

  const stateRef = useRef(state)
  stateRef.current = state

  const select = useCallback(async (id: string | null) => {
    dispatch({ type: 'select', id })
    dispatch({ type: 'active', chat: id ? await window.octo.getChat(id) : null })
  }, [])

  const newChat = useCallback(async (agentId?: string) => {
    const meta = await window.octo.createChat(agentId)
    dispatch({ type: 'event', event: { chatId: meta.id, type: 'chat-updated', meta } })
    await select(meta.id)
    return meta.id
  }, [select])

  const deleteChat = useCallback(async (id: string) => {
    await window.octo.deleteChat(id)
    dispatch({ type: 'removed', id })
  }, [])

  /** Archives or restores a chat. Archiving the open chat moves on to the next one in the list. */
  const archiveChat = useCallback(
    async (id: string, archived: boolean) => {
      const meta = await window.octo.archiveChat(id, archived)
      if (!meta) return
      dispatch({ type: 'event', event: { chatId: id, type: 'chat-updated', meta } })
      if (archived && stateRef.current.activeId === id) {
        const next = stateRef.current.chats.find((c) => c.id !== id && !c.parentId && !c.archived)
        await select(next?.id ?? null)
      }
    },
    [select]
  )

  const renameChat = useCallback(async (id: string, title: string) => {
    const meta = await window.octo.renameChat(id, title)
    if (meta) dispatch({ type: 'event', event: { chatId: id, type: 'chat-updated', meta } })
  }, [])

  /** Goes back to before a message's turn; the main process returns the chat as it is afterwards. */
  const rewind = useCallback(async (chatId: string, messageId: string, mode: 'files' | 'both'): Promise<RewindResult> => {
    const result = await window.octo.rewind(chatId, messageId, mode)
    dispatch({ type: 'active', chat: result.chat })
    dispatch({ type: 'chats', chats: await window.octo.listChats() }) // chats of rewound delegations are gone
    return result
  }, [])

  const setAgent = useCallback(async (chatId: string, agentId: string) => {
    const meta = await window.octo.setChatAgent(chatId, agentId)
    if (meta) dispatch({ type: 'event', event: { chatId, type: 'chat-updated', meta } })
  }, [])

  const setModel = useCallback(async (chatId: string, harness: AgentHarness | undefined, model: string | undefined, server?: string) => {
    const meta = await window.octo.setChatModel(chatId, harness, model, server)
    if (meta) dispatch({ type: 'event', event: { chatId, type: 'chat-updated', meta } })
  }, [])

  const setEffort = useCallback(async (chatId: string, effort: ThinkingEffort | undefined) => {
    const meta = await window.octo.setChatEffort(chatId, effort)
    if (meta) dispatch({ type: 'event', event: { chatId, type: 'chat-updated', meta } })
  }, [])

  useEffect(() => {
    const load = (keepSelection: boolean) =>
      window.octo.listChats().then(async (chats) => {
        dispatch({ type: 'chats', chats })
        const current = keepSelection ? stateRef.current.activeId : null
        if (current && chats.some((c) => c.id === current)) return void (await select(current))
        const first = sortChats(chats).find((c) => !c.parentId && !c.archived)
        await select(first?.id ?? null)
      })
    const offs = [
      window.octo.onEvent((event) => dispatch({ type: 'event', event })),
      window.octo.onChatsReload(() => void load(true)),
      window.octo.onOpenChat((id) => void select(id))
    ]
    void load(false)
    return () => offs.forEach((off) => off())
  }, [select])


  const activeMeta = state.chats.find((c) => c.id === state.activeId)

  return {
    ...state,
    running: !!activeMeta?.running,
    queued: activeMeta?.queued,
    activeError: state.activeId ? state.errors[state.activeId] : undefined,
    select,
    newChat,
    deleteChat,
    archiveChat,
    renameChat,
    rewind,
    setAgent,
    setEffort,
    setModel
  }
}
