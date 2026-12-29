// Runs the model/tool loop for each chat. Every chat has its own run and abort controller,
// so several chats (and delegated agents) can be generating at the same time.
//
// Each chat is answered by an agent (its prompt, model, workspace and allowed tools). Agents can
// delegate to other agents through `agent__<id>` tools; a delegated task runs in its own child chat.

import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { activeHistory, contextTokens, estimateTokens, IMAGE_CHARS, lastCompaction } from '@shared/tokens'
import { streamChat, complete, isLlamaCpp, requestTokensFromError, serverContextSize, serverSupportsVision, type StreamChunk } from './llm'
import { CheckpointManager } from './checkpoints'
import { ModelGate, modelLimit } from './modelGate'
import { callSignature, looksUnfinished, resolveBudget, RunGuard, type LoopVerdict } from './loopGuard'
import { formatMemory, MemoryStore } from './memory'
import { formatSkills, type Skill, type SkillStore } from './skills'
import { addNode, addToGraph, emptyKnowledge, formatKnowledge, listNodes, nodeDetail, normalizeKnowledge, removeFromGraph, removeNode, searchKnowledge, updateNode } from '@shared/knowledge'
import { parseToolArgs, resolveTool, validateArgs } from './toolArgs'
import { PERMISSION_SERVER_NAME, registerPermissionHandler, type ExtraTools, type PermissionDecision, type PermissionRequest } from './permissionServer'
import { blockImages, blockText, streamClaudeCode, type ClaudeBlock } from './claudeCode'
import { CodexClient, codexPolicy, limitReset, type CodexFileChange, type CodexItem, type CodexRateLimits } from './codex'
import { expandHome, resolvePath, splitToolOutput, toOpenAI, toolPermission, truncate, type Tool, type ToolContext } from './tools'
import { ChatStore, DEFAULT_TITLE, uid } from './store'
import { deferTools } from './toolSearch'
import { ImageStore } from './images'
import { formatAgentsMd, readAgentsMd } from './agentsMd'
import type {
  AgentDefinition,
  ApprovalDecision,
  AssistantMessage,
  AutomationDefinition,
  Chat,
  ChatEvent,
  CompactionMessage,
  ChatMeta,
  Checkpoint,
  ImageRef,
  ImageUpload,
  Message,
  NoticeMessage,
  QuestionAnswer,
  RewindResult,
  Settings,
  ThinkingEffort,
  ToolCall,
  ToolMessage,
  UserQuestion
} from '@shared/types'

import { CLI_NAMES, DEFAULT_QUESTION_TIMEOUT, MAX_IMAGES_PER_MESSAGE, PDF_MIME, THINKING_EFFORTS, agentHarness, resolveServer, type AgentHarness, type DocumentRef, type ModelServer, type UserMessage } from '@shared/types'
import { DocumentStore, documentsNote } from './documents'
import { copyFiles, fileArgs } from './delegatedFiles'
import { claudeFailure, retryTime, UsageLimitError, waitUntil } from './claudeLimit'

type Decision = ApprovalDecision | 'cancel'

/** How many agents deep a delegation chain may go (the user's agent counts as 1). */
const MAX_AGENT_DEPTH = 3

/** Times in a row to retry a request that failed in a way that may pass (server hiccup, dropped connection). */
const MAX_NETWORK_RETRIES = 2
/** Times in a row to nudge a model that stopped before finishing. */
const MAX_RECOVERIES = 3
/** Steps in a row in which every tool call was malformed before giving up on tools. */
const MAX_MALFORMED_STEPS = 3
/** Automatic compactions in one reply, so a context that stays too big does not compact over and over. */
const MAX_AUTO_COMPACTIONS = 3
/** When the history is too big even to summarize, tool results are cut to this many characters for the summary. */
const SUMMARY_TOOL_CHARS = 2000
/** Times a summarizing request is made smaller after the server says it is too big. */
const MAX_SUMMARY_LEVEL = 2

/** Tools that never change anything, whether or not they say so (older copies of the default tools do not). */
const BUILTIN_READ_ONLY = new Set(['get_current_time', 'calculate', 'fetch_url', 'list_directory', 'read_file', 'read_pdf', 'grep', 'glob'])
/** Tools that are not read-only but leave the workspace alone, so they need no checkpoint. */
const NO_WORKSPACE_CHANGES = new Set(['ask_user', 'remember', 'forget', 'browser_open', 'browser_act', 'browser_eval', 'browser_cookies'])

/** Prefix of our MCP server's tools as the CLIs name them. */
const OCTO_MCP_PREFIX = `mcp__${PERMISSION_SERVER_NAME}__`
/** Claude Code's own sub-agent tools (named Task in older versions). They are switched off when the agent has OctoCoder agents to delegate to. */
const CLAUDE_BUILTIN_SUBAGENTS = ['Task', 'Agent']
/** Claude Code's built-in tools, all switched off while it writes a summary. */
const CLAUDE_BUILTIN_TOOLS = ['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'TodoWrite', ...CLAUDE_BUILTIN_SUBAGENTS]
/** An MCP tool call may take this long (a delegated agent can work for a while). */
const DELEGATION_TIMEOUT_MS = 60 * 60_000
/** A delegated agent may also wait out a weekly usage limit. */
const LIMIT_WAIT_TIMEOUT_MS = 8 * 24 * 60 * 60_000

/** What happened to one tool call, for the loop's bookkeeping. */
interface CallOutcome {
  /** The call itself was wrong: invalid JSON, wrong arguments or an unknown tool. */
  bad: boolean
  /** The call ended in an error (not a refusal by the user). */
  failed: boolean
  loop: LoopVerdict
}

const FALLBACK_AGENT: AgentDefinition = {
  id: 'octocoder',
  name: 'OctoCoder',
  description: 'General-purpose assistant.',
  systemPrompt:
    "You are OctoCoder, a helpful assistant running on the user's computer. Use tools when they help, then answer directly and concisely.\nCurrent date: {{date}}. Workspace folder: {{workspace}}."
}

interface EngineDeps {
  store: ChatStore
  skills: SkillStore
  getAgents: () => AgentDefinition[]
  getSettings: () => Settings
  setSettings: (patch: Partial<Settings>) => Settings
  /** Folder tools plus MCP tools; MCP tools come and go as servers connect. */
  getTools: () => Tool[]
  /** The language server's errors for a file that was just changed, or '' (see lsp.ts). */
  errorsAfterEdit?: (file: string, workspaceDir: string, signal: AbortSignal) => Promise<string>
  emit: (event: ChatEvent) => void
  onRunEnd?: (chat: Chat, error?: string) => void
  onApprovalNeeded?: (chat: Chat, tool: ToolMessage) => void
  memory: MemoryStore
  toolbox: ToolContext['toolbox']
  checkpoints: CheckpointManager
  images: ImageStore
  documents: DocumentStore
}

/** Agent tools are named agent__<id>; ids already only use [a-zA-Z0-9_-]. */
const agentToolName = (id: string) => `agent__${id}`.slice(0, 64)

function matchesPattern(name: string, pattern: string): boolean {
  if (!pattern.includes('*')) return name === pattern
  const re = new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
  return re.test(name)
}

interface QueuedSend {
  id: string
  text: string
  uploads?: ImageUpload[]
  skillNames?: string[]
}

export class ChatEngine {
  private runs = new Map<string, AbortController>()
  /** Messages written while a chat was working, per chat id, next first. Kept in memory only. */
  private queues = new Map<string, QueuedSend[]>()
  private approvals = new Map<string, (decision: Decision) => void>()
  /** Questions waiting for an answer; null means skipped or cancelled. */
  private questions = new Map<string, (answer: QuestionAnswer | null) => void>()
  /** Agent ids along the delegation chain that started each running chat, outermost first. */
  private chains = new Map<string, string[]>()
  /**
   * Tools the user allowed for the rest of a chat ("Allow in this chat"; for Claude Code agents also "Always
   * allow"), per chat id. Kept in memory only, so it ends when the app restarts.
   */
  private chatAllowed = new Map<string, Set<string>>()

  private allowInChat(chatId: string, toolName: string): void {
    const set = this.chatAllowed.get(chatId) ?? new Set<string>()
    set.add(toolName)
    this.chatAllowed.set(chatId, set)
  }
  /** Budget and loop tracking for each running chat. */
  private guards = new Map<string, RunGuard>()
  /** Files each chat has read, as they were then: editing needs a fresh read. */
  private seenFiles = new Map<string, Map<string, { mtimeMs: number; size: number }>>()

  /** Caps how many requests run on one model at once (Settings → "Agents at once per model"). */
  private gate: ModelGate

  constructor(private deps: EngineDeps) {
    // Keys are "<server id>\n<model>": the same model on two servers waits in two lines, with the model's limit.
    this.gate = new ModelGate((key) => modelLimit(this.deps.getSettings(), key.slice(key.indexOf('\n') + 1)))
  }

  /** Call after the per-model limits change: a higher limit lets waiting agents in at once. */
  limitsChanged(): void {
    this.gate.pumpAll()
  }

  /**
   * Runs one request to the model server once the model has a free slot, telling the chat while it
   * waits (unless `messageId` is empty). The slot is given back when `fn` settles.
   */
  private async withModelSlot<T>(
    chat: Chat,
    messageId: string,
    server: ModelServer,
    model: string,
    signal: AbortSignal,
    fn: () => Promise<T>
  ): Promise<T> {
    let waited = false
    // The server's name only when there is a choice of servers.
    const serverName = this.deps.getSettings().servers.length > 1 ? server.name : undefined
    const release = await this.gate
      .acquire(`${server.id}\n${model}`, signal, (ahead) => {
        if (!messageId) return // a background request (the chat title) with nothing to show it on
        waited = true
        this.emit({ chatId: chat.id, type: 'model-wait', messageId, model, server: serverName, ahead })
      })
      .finally(() => {
        if (waited) this.emit({ chatId: chat.id, type: 'model-wait', messageId, model, server: serverName, ahead: null })
      })
    try {
      return await fn()
    } finally {
      release()
    }
  }

  isRunning(chatId: string): boolean {
    return this.runs.has(chatId)
  }

  awaitingApproval(chatId: string): boolean {
    for (const key of [...this.approvals.keys(), ...this.questions.keys()]) if (key.startsWith(`${chatId}:`)) return true
    return false
  }

  meta(chat: Chat): ChatMeta {
    const { id, title, createdAt, updatedAt, agentId, parentId, automationId, effort, model, harness, server, archived } = chat
    return {
      id,
      title,
      createdAt,
      updatedAt,
      agentId,
      parentId,
      automationId,
      effort,
      model,
      harness,
      server,
      archived,
      running: this.isRunning(id),
      awaitingApproval: this.awaitingApproval(id),
      queued: this.queues.get(id)?.map((q) => ({
        id: q.id,
        text: q.text,
        attachments: q.uploads?.length ?? 0,
        skills: q.skillNames?.length ? q.skillNames : undefined
      }))
    }
  }

  /** The agent answering a chat: its own, else the default agent, else the first one available. */
  agentFor(chat: Pick<Chat, 'agentId'>): AgentDefinition {
    const agents = this.deps.getAgents()
    const settings = this.deps.getSettings()
    return (
      agents.find((a) => a.id === chat.agentId) ??
      agents.find((a) => a.id === settings.defaultAgentId) ??
      agents[0] ??
      FALLBACK_AGENT
    )
  }

  /** Moves a chat in or out of the archive. A chat that is working (or has a delegate working) must be stopped first. */
  archive(chatId: string, archived: boolean): ChatMeta | null {
    const chat = this.deps.store.get(chatId)
    if (!chat) return null
    if (archived) {
      const busy = (c: Chat): boolean =>
        this.isRunning(c.id) || this.awaitingApproval(c.id) || this.deps.store.all().some((k) => k.parentId === c.id && busy(k))
      if (busy(chat)) throw new Error('This chat is still working. Stop it before archiving it.')
    }
    if (!!chat.archived === archived) return this.meta(chat)
    if (archived) chat.archived = true
    else delete chat.archived
    this.deps.store.saveNow(chat) // the archive does not count as activity: updatedAt stays
    const meta = this.meta(chat)
    this.emit({ chatId, type: 'chat-updated', meta })
    return meta
  }

  /** Writing in an archived chat brings it back, so a reply never lands somewhere you cannot see. */
  private unarchive(chat: Chat): void {
    if (chat.archived) this.archive(chat.id, false)
  }

  /** Sends a message and starts the reply. While the chat is working, the message waits in its queue. */
  send(chatId: string, text: string, uploads?: ImageUpload[], skillNames?: string[]): void {
    const chat = this.deps.store.get(chatId)
    if (!chat) throw new Error('Chat not found')
    if (!text.trim() && !uploads?.length) throw new Error('Write a message or attach an image')
    if ((uploads?.length ?? 0) > MAX_IMAGES_PER_MESSAGE) throw new Error(`At most ${MAX_IMAGES_PER_MESSAGE} attachments per message`)
    if (this.isRunning(chatId)) {
      this.setQueue(chat, [...(this.queues.get(chatId) ?? []), { id: uid(), text, uploads, skillNames }])
      return
    }
    this.deliver(chat, text, uploads, skillNames)
  }

  unqueue(chatId: string, queuedId: string): void {
    const chat = this.deps.store.get(chatId)
    if (chat) this.setQueue(chat, (this.queues.get(chatId) ?? []).filter((q) => q.id !== queuedId))
  }

  /** Sends the next queued message, if the chat is idle. */
  resumeQueue(chatId: string): void {
    const chat = this.deps.store.get(chatId)
    const [next, ...rest] = this.queues.get(chatId) ?? []
    if (!chat || !next || this.isRunning(chatId)) return
    this.setQueue(chat, rest)
    try {
      this.deliver(chat, next.text, next.uploads, next.skillNames)
    } catch (err) {
      this.setQueue(chat, [next, ...rest])
      this.emit({ chatId, type: 'run-end', error: (err as Error).message })
    }
  }

  private setQueue(chat: Chat, queue: QueuedSend[]): void {
    if (queue.length) this.queues.set(chat.id, queue)
    else this.queues.delete(chat.id)
    this.emit({ chatId: chat.id, type: 'chat-updated', meta: this.meta(chat) })
  }

  private deliver(chat: Chat, text: string, uploads?: ImageUpload[], skillNames?: string[]): void {
    const pdfs = (uploads ?? []).filter((u) => u?.mimeType === PDF_MIME)
    const images = this.deps.images.saveUploads((uploads ?? []).filter((u) => u?.mimeType !== PDF_MIME))
    let documents: DocumentRef[] = []
    try {
      documents = this.deps.documents.saveUploads(pdfs)
    } catch (err) {
      this.deps.images.remove(images)
      throw err
    }
    this.unarchive(chat)
    // Skills the user picked for this message: their instructions go to the model with it.
    const allowed = this.skillsFor(this.agentFor(chat))
    const picked = [...new Set(skillNames ?? [])].flatMap((n) => {
      const hit = allowed.find((s) => s.name.toLowerCase() === n.trim().toLowerCase())
      const loaded = hit && this.deps.skills.load(hit.name)
      return loaded ? [loaded] : []
    })
    const skillText = picked.length
      ? 'The user chose these skills for this message. Follow them.\n\n' +
        picked
          .map(
            (s) =>
              `<skill name="${s.name}" folder="${s.dir}">\n${s.body}\n${s.files.length ? `Files in the folder: ${s.files.join(', ')}\n` : ''}</skill>`
          )
          .join('\n\n')
      : undefined
    this.push(chat, {
      id: uid(),
      role: 'user',
      content: text,
      ...(images.length ? { images } : {}),
      ...(documents.length ? { documents } : {}),
      ...(picked.length ? { skills: picked.map((s) => s.name), skillText } : {}),
      createdAt: Date.now()
    })
    void this.run(chat)
  }

  /** Drops everything after the last user message and answers it again. */
  regenerate(chatId: string): void {
    const chat = this.requireIdle(chatId)
    const lastUser = chat.messages.findLastIndex((m) => m.role === 'user')
    if (lastUser === -1) return
    this.unarchive(chat)
    this.deps.images.removeFromMessages(chat.messages.slice(lastUser + 1))
    chat.messages.splice(lastUser + 1)
    this.deps.store.save(chat)
    void this.run(chat)
  }

  /**
   * Replaces the conversation so far with a summary written by the model. It runs like a reply (the chat
   * shows as working and Stop cancels it); a failure is shown on the summary's card.
   */
  async compact(chatId: string, instructions?: string): Promise<void> {
    const chat = this.requireIdle(chatId)
    if (!canCompact(chat.messages)) throw new Error('There is nothing to compact yet')
    this.unarchive(chat)
    const controller = new AbortController()
    this.runs.set(chat.id, controller)
    this.chains.set(chat.id, [this.agentFor(chat).id])
    this.emit({ chatId: chat.id, type: 'run-start' })
    this.emit({ chatId: chat.id, type: 'chat-updated', meta: this.meta(chat) })
    let done = false
    try {
      await this.summarize(chat, controller.signal, { instructions })
      done = !controller.signal.aborted
    } finally {
      this.runs.delete(chat.id)
      this.chains.delete(chat.id)
      chat.updatedAt = Date.now()
      this.deps.store.saveNow(chat)
      this.emit({ chatId: chat.id, type: 'run-end' })
      this.emit({ chatId: chat.id, type: 'chat-updated', meta: this.meta(chat) })
      if (done) this.resumeQueue(chat.id)
    }
  }

  setAgent(chatId: string, agentId: string): ChatMeta | null {
    const chat = this.deps.store.get(chatId)
    if (!chat) return null
    chat.agentId = agentId
    this.deps.store.saveNow(chat)
    const meta = this.meta(chat)
    this.emit({ chatId, type: 'chat-updated', meta })
    return meta
  }

  /** The provider a chat runs on: its own override, else its agent's. */
  harnessFor(chat: Chat, agent: AgentDefinition): AgentHarness {
    return chat.harness ?? agentHarness(agent, this.deps.getSettings())
  }

  /** The model server a chat runs on (harness "openai"): its own, else its agent's, else the default. */
  serverFor(chat: Chat, agent: AgentDefinition): ModelServer {
    const server = resolveServer(this.deps.getSettings(), chat.server ?? agent.server)
    if (!server) throw new Error('No model server is set up. Add one in Settings → Servers.')
    return server
  }

  /** The chat runs where its agent does (same harness and, for model servers, the same server). */
  private onAgentProvider(chat: Chat, agent: AgentDefinition): boolean {
    const harness = this.harnessFor(chat, agent)
    if (harness !== agentHarness(agent, this.deps.getSettings())) return false
    if (harness !== 'openai') return true
    const settings = this.deps.getSettings()
    return resolveServer(settings, chat.server ?? agent.server)?.id === resolveServer(settings, agent.server)?.id
  }

  /** The chat's model, falling back to the agent's only when the chat runs where the agent does. */
  modelFor(chat: Chat, agent: AgentDefinition): string | undefined {
    if (chat.model) return chat.model
    return this.onAgentProvider(chat, agent) ? agent.model : undefined
  }

  /** The model to ask a server for: the chat's or agent's, else the server's own default. */
  private serverModel(chat: Chat, agent: AgentDefinition, server: ModelServer): string {
    return this.modelFor(chat, agent) || server.model
  }

  setModel(chatId: string, harness: AgentHarness | undefined, model: string | undefined, server?: string): ChatMeta | null {
    const chat = this.deps.store.get(chatId)
    if (!chat) return null
    if (harness && harness !== 'openai' && harness !== 'claude-code' && harness !== 'codex') return this.meta(chat)
    chat.harness = harness || undefined
    // A server only applies to model servers, and only one that exists.
    chat.server =
      (harness ?? 'openai') === 'openai' && server && this.deps.getSettings().servers.some((s) => s.id === server) ? server : undefined
    chat.model = model?.trim() || undefined
    this.deps.store.saveNow(chat)
    const meta = this.meta(chat)
    this.emit({ chatId, type: 'chat-updated', meta })
    return meta
  }

  setEffort(chatId: string, effort: ThinkingEffort | undefined): ChatMeta | null {
    const chat = this.deps.store.get(chatId)
    if (!chat) return null
    if (effort && !THINKING_EFFORTS.includes(effort)) return this.meta(chat)
    chat.effort = effort || undefined
    this.deps.store.saveNow(chat)
    const meta = this.meta(chat)
    this.emit({ chatId, type: 'chat-updated', meta })
    return meta
  }

  /** Starts an automation run and returns its chat id. */
  startAutomation(automation: AutomationDefinition, prompt: string): string {
    let chat: Chat | undefined
    if (automation.chatMode === 'same') {
      chat = this.deps.store.all().find((c) => c.automationId === automation.id && !c.parentId)
    }
    if (chat && this.isRunning(chat.id)) throw new Error('The automation chat is still running')
    if (chat) this.unarchive(chat)
    if (chat && chat.agentId !== automation.agentId) chat.agentId = automation.agentId
    chat ??= this.deps.store.create({
      title:
        automation.chatMode === 'same'
          ? automation.name
          : `${automation.name} · ${new Date().toLocaleString('en-US', { dateStyle: 'short', timeStyle: 'short' })}`,
      agentId: automation.agentId,
      automationId: automation.id
    })
    this.emit({ chatId: chat.id, type: 'chat-updated', meta: this.meta(chat) })
    this.push(chat, { id: uid(), role: 'user', content: prompt, createdAt: Date.now() })
    void this.run(chat)
    return chat.id
  }

  stop(chatId: string): void {
    this.runs.get(chatId)?.abort()
    for (const [key, resolve] of this.approvals) {
      if (key.startsWith(`${chatId}:`)) resolve('cancel')
    }
    for (const [key, resolve] of this.questions) {
      if (key.startsWith(`${chatId}:`)) resolve(null)
    }
  }

  stopAll(): void {
    for (const id of [...this.runs.keys()]) this.stop(id)
  }

  respondToApproval(chatId: string, messageId: string, decision: ApprovalDecision): void {
    this.approvals.get(`${chatId}:${messageId}`)?.(decision)
  }

  respondToQuestion(chatId: string, messageId: string, answer: QuestionAnswer | null): void {
    this.questions.get(`${chatId}:${messageId}`)?.(answer)
  }

  /** The folder and MCP tools that are enabled and that this agent is allowed to use. */
  private appTools(agent: AgentDefinition): Tool[] {
    const settings = this.deps.getSettings()
    const allowed = (t: Tool) => !agent.tools || agent.tools.some((p) => matchesPattern(t.name, p))
    return this.deps.getTools().filter((t) => toolPermission(settings, t).enabled && allowed(t))
  }

  /** Tools an agent may use: allowed folder/MCP tools plus the agents it can delegate to. */
  toolsForAgent(agent: AgentDefinition, chain: string[], chat?: Chat): Tool[] {
    const tools = this.appTools(agent)
    if (agent.memory !== false && agentHarness(agent, this.deps.getSettings()) === 'openai') {
      for (const t of this.memoryTools(agent)) if (!tools.some((x) => x.name === t.name)) tools.push(t)
    }
    if (chat && agent.knowledge !== false && agentHarness(agent, this.deps.getSettings()) === 'openai') {
      for (const t of this.knowledgeTools(chat)) if (!tools.some((x) => x.name === t.name)) tools.push(t)
    }
    if (this.skillsFor(agent).length && agentHarness(agent, this.deps.getSettings()) === 'openai') {
      for (const t of this.skillTools(agent)) if (!tools.some((x) => x.name === t.name)) tools.push(t)
    }
    return [...tools, ...this.delegationTools(agent, chain)]
  }

  /** The skills an agent may use: all of them, or the ones named in its definition. */
  skillsFor(agent: AgentDefinition): Skill[] {
    const all = this.deps.skills.list()
    if (!agent.skills) return all
    const allowed = new Set(agent.skills.map((n) => n.trim().toLowerCase()))
    return all.filter((s) => allowed.has(s.name.toLowerCase()))
  }

  /** use_skill: loads a skill's instructions (the prompt only lists names and descriptions). */
  private skillTools(agent: AgentDefinition): Tool[] {
    return [
      {
        name: 'use_skill',
        description:
          'Load a skill: saved instructions for a kind of work, listed under "Skills" in your instructions. Call it when a request matches a skill\'s description, before starting. ' +
          'Returns the instructions and the files in the skill\'s folder (read those with the file tools when the instructions say so). Without a name it lists the skills.',
        parameters: { type: 'object', properties: { name: { type: 'string', description: 'The skill\'s name' } } },
        defaults: { enabled: true, autoApprove: true },
        run: (args) => {
          const name = typeof args.name === 'string' ? args.name.trim() : ''
          const all = this.skillsFor(agent)
          if (!name) return all.length ? all.map((s) => `${s.name}: ${s.description}`).join('\n') : 'There are no skills.'
          const skill = all.some((s) => s.name.toLowerCase() === name.toLowerCase()) ? this.deps.skills.load(name) : undefined
          if (!skill) return `There is no skill called "${name}". Skills: ${all.map((s) => s.name).join(', ') || '(none)'}.`
          return (
            `# Skill: ${skill.name}\nFolder: ${skill.dir}\n` +
            (skill.files.length ? `Files in the folder: ${skill.files.join(', ')}\n` : '') +
            `\n${skill.body || '(the skill has no instructions)'}`
          )
        }
      }
    ]
  }

  /** The agents this agent may delegate to, as tools (for every harness). */
  delegationTools(agent: AgentDefinition, chain: string[]): Tool[] {
    if (chain.length >= MAX_AGENT_DEPTH) return []
    const out: Tool[] = []
    const agents = this.deps.getAgents()
    for (const id of agent.agents ?? []) {
      const sub = agents.find((a) => a.id === id)
      // An agent may call a fresh copy of itself (the depth limit stops it), but not another agent that is
      // already in this chain (no loops).
      if (!sub || (sub.id !== agent.id && chain.includes(sub.id))) continue
      out.push(this.agentTool(sub, sub.id === agent.id))
    }
    return out
  }

  // ---------------------------------------------------------------------------

  /** The agent's long-term notes plus this chat's own notes and knowledge graph, for the system prompt. */
  private memoryText(chat: Chat, agent: AgentDefinition): string {
    return (
      (agent.memory === false ? '' : formatMemory(this.deps.memory.read(agent.id), true)) +
      (agent.knowledge === false ? '' : formatKnowledge(chat.knowledge)) +
      formatSkills(this.skillsFor(agent))
    )
  }

  /** Runs a change to the chat's knowledge, saves it and tells the window. */
  private editKnowledge(chat: Chat, fn: (k: NonNullable<Chat['knowledge']>) => string): string {
    const k = normalizeKnowledge((chat.knowledge ??= emptyKnowledge()))
    const result = fn(k)
    this.deps.store.saveNow(chat)
    this.emit({ chatId: chat.id, type: 'knowledge', knowledge: structuredClone(k) })
    return result
  }

  /** The chat's knowledge tools (see shared/knowledge.ts): an exploration graph plus an entity graph. */
  private knowledgeTools(chat: Chat): Tool[] {
    const defaults = { enabled: true, autoApprove: true }
    const str = (description: string) => ({ type: 'string', description })
    const kinds = ['goal', 'intent', 'fact', 'finding', 'note']
    const states = ['open', 'running', 'done', 'blocked', 'dropped']
    const relations = ['spawns', 'derived_from', 'yields', 'proves']
    const read = () => normalizeKnowledge(chat.knowledge ?? emptyKnowledge())
    return [
      {
        name: 'node_add',
        description:
          'Add a node to this chat\'s exploration graph. kind: goal (what the user wants), intent (a step you pursue; starts open), fact (something learned), finding (a conclusion or result), note (a preference or decision). ' +
          '"parent" links it under an existing node #id (goal spawns intent, intent yields fact/finding, fact proves finding, otherwise derived_from); "entities" anchors it to entities (created if new). Returns the new #id.',
        parameters: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: kinds },
            text: str('One short, self-contained statement (under 500 characters)'),
            state: { type: 'string', enum: states, description: 'Goals and intents only (default open)' },
            parent: str('Id of the node it comes from, e.g. 3'),
            relation: { type: 'string', enum: relations, description: 'Override the link type' },
            entities: { type: 'array', items: { type: 'string' }, description: 'Entity names to anchor it to' }
          },
          required: ['kind', 'text']
        },
        defaults,
        run: (args) => this.editKnowledge(chat, (k) => addNode(k, args))
      },
      {
        name: 'save_note',
        description: 'Shortcut for node_add with kind "note": save a decision, preference or reminder for THIS chat only.',
        parameters: { type: 'object', properties: { note: str('The note (under 500 characters)') }, required: ['note'] },
        defaults,
        run: ({ note }) => this.editKnowledge(chat, (k) => addNode(k, { kind: 'note', text: note }))
      },
      {
        name: 'node_update',
        description: 'Change a node: set an intent/goal state (e.g. done when finished), edit its text, add anchors ("entities"), or link it under another node ("parent"). Settled intents get folded away from the overview.',
        parameters: {
          type: 'object',
          properties: {
            id: str('Node id, e.g. 4'),
            state: { type: 'string', enum: states },
            text: str('New text'),
            parent: str('Link under this node id'),
            relation: { type: 'string', enum: relations },
            entities: { type: 'array', items: { type: 'string' } }
          },
          required: ['id']
        },
        defaults,
        run: (args) => this.editKnowledge(chat, (k) => updateNode(k, args))
      },
      {
        name: 'node_remove',
        description: 'Delete a node (and its links) that is wrong or no longer matters.',
        parameters: { type: 'object', properties: { id: str('Node id') }, required: ['id'] },
        defaults,
        run: ({ id }) => this.editKnowledge(chat, (k) => removeNode(k, id))
      },
      {
        name: 'node_detail',
        description: 'Full detail of one thing from the overview: a node by id (e.g. "12": text, links, anchored entities), a folded digest by its d-id (e.g. "d7": lists its members), or an entity by name (facts, relations, anchored nodes).',
        parameters: { type: 'object', properties: { id: str('Node id, digest id (d7) or entity name') }, required: ['id'] },
        defaults,
        readOnly: true,
        run: ({ id }) => nodeDetail(read(), id)
      },
      {
        name: 'list_nodes',
        description: 'List exploration nodes, newest first, filtered by kind, state and/or text.',
        parameters: {
          type: 'object',
          properties: { kind: { type: 'string', enum: kinds }, state: { type: 'string', enum: states }, query: str('Text the node (or its anchored entity) contains'), limit: { type: 'number', description: 'Default 20, at most 50' } }
        },
        defaults,
        readOnly: true,
        run: (args) => listNodes(read(), args)
      },
      {
        name: 'knowledge_search',
        description: 'Keyword search over every node and entity of this chat (including folded ones), best matches first. Use it before assuming you do not know something that may have come up earlier in this chat.',
        parameters: { type: 'object', properties: { query: str('Words to look for'), limit: { type: 'number', description: 'Default 8, at most 25' } }, required: ['query'] },
        defaults,
        readOnly: true,
        run: ({ query, limit }) => searchKnowledge(read(), String(query ?? ''), Number(limit) || 8)
      },
      {
        name: 'graph_add',
        description:
          'Add to the ENTITY graph. Entities are things (people, files, components, concepts) with short facts; relations link two entities with a label (from "Auth service", relation "depends on", to "Database"). Existing entities are extended, never duplicated; relations create missing entities.',
        parameters: {
          type: 'object',
          properties: {
            entities: {
              type: 'array',
              items: {
                type: 'object',
                properties: { name: str('Entity name'), type: str('Kind, e.g. person, file, service'), facts: { type: 'array', items: { type: 'string' } } },
                required: ['name']
              }
            },
            relations: {
              type: 'array',
              items: { type: 'object', properties: { from: str('Source entity'), relation: str('Label, e.g. "depends on"'), to: str('Target entity') }, required: ['from', 'relation', 'to'] }
            }
          }
        },
        defaults,
        run: (args) => this.editKnowledge(chat, (k) => addToGraph(k, args))
      },
      {
        name: 'graph_remove',
        description:
          'Remove from the entity graph: an entity with its relations and anchors ("entity"); one of its facts ("entity" + "fact": text the fact contains); or relations between two entities ("from" + "to", optionally "relation").',
        parameters: {
          type: 'object',
          properties: { entity: str('Entity name'), fact: str('Text contained in the fact(s) to remove'), from: str('Source entity'), to: str('Target entity'), relation: str('Relation label') }
        },
        defaults,
        run: (args) => this.editKnowledge(chat, (k) => removeFromGraph(k, args))
      }
    ]
  }

  /** remember / forget: the agent edits its own notes (see memory.ts). */
  private memoryTools(agent: AgentDefinition): Tool[] {
    return [
      {
        name: 'remember',
        description:
          'Save a note to your long-term memory. Notes are shown to you at the start of every future conversation. Use it for lasting facts: the user\'s preferences, project conventions, decisions, where things are. One short, self-contained fact per note.',
        parameters: {
          type: 'object',
          properties: { note: { type: 'string', description: 'The fact to remember (under 500 characters)' } },
          required: ['note']
        },
        defaults: { enabled: true, autoApprove: true },
        run: ({ note }) => this.deps.memory.add(agent.id, String(note ?? ''))
      },
      {
        name: 'forget',
        description: 'Delete every note from your long-term memory that contains the given text (case-insensitive).',
        parameters: {
          type: 'object',
          properties: { match: { type: 'string', description: 'Text contained in the note(s) to delete' } },
          required: ['match']
        },
        defaults: { enabled: true, autoApprove: true },
        run: ({ match }) => this.deps.memory.forget(agent.id, String(match ?? ''))
      }
    ]
  }

  private agentTool(sub: AgentDefinition, self = false): Tool {
    return {
      name: agentToolName(sub.id),
      description:
        (self
          ? `Delegate a task to a fresh copy of yourself (the "${sub.name}" agent), for example to work on a separate part of the job without filling up this conversation. `
          : `Delegate a task to the "${sub.name}" agent. ${sub.description} `) +
        'It works on its own with its own tools and cannot see this conversation, so give it complete, ' +
        'self-contained instructions. It cannot see your images or PDFs either unless you pass them in "files". Returns its final answer.',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'What the agent should do, with every detail it needs' },
          context: { type: 'string', description: 'Optional background: relevant files, changes made, requirements' },
          files: {
            type: 'array',
            items: { type: 'string' },
            description: `Optional paths of images and PDFs to hand over (at most ${MAX_IMAGES_PER_MESSAGE}): attachments of this conversation or files in the workspace. The agent gets them with its task.`
          }
        },
        required: ['task']
      },
      defaults: { enabled: true, autoApprove: true },
      agentId: sub.id,
      run: () => {
        throw new Error('Agent tools run through the engine')
      }
    }
  }

  private requireIdle(chatId: string): Chat {
    const chat = this.deps.store.get(chatId)
    if (!chat) throw new Error('Chat not found')
    if (this.isRunning(chatId)) throw new Error('This chat is already generating a response')
    return chat
  }

  private emit(event: ChatEvent): void {
    this.deps.emit(event)
  }

  private push(chat: Chat, message: Message): void {
    chat.messages.push(message)
    chat.updatedAt = Date.now()
    this.deps.store.save(chat)
    this.emit({ chatId: chat.id, type: 'message-added', message: structuredClone(message) })
  }

  /** Tells the window how far the server has read the prompt for this message (llama.cpp). Not stored. */
  private promptProgress(chat: Chat, messageId: string, p: NonNullable<StreamChunk['prompt_progress']>): void {
    const total = Number(p.total) || 0
    if (total <= 0) return
    this.emit({
      chatId: chat.id,
      type: 'prompt-progress',
      messageId,
      progress: { total, cache: Number(p.cache) || 0, processed: Number(p.processed) || 0, timeMs: Number(p.time_ms) || 0 }
    })
  }

  private changed(chat: Chat, message: Message): void {
    this.deps.store.save(chat)
    this.emit({ chatId: chat.id, type: 'message-updated', message: structuredClone(message) })
  }

  /**
   * Runs the agent loop on a chat until it gives a final answer.
   * @param parentSignal aborting the parent (e.g. the delegating agent) also stops this run
   * @param chain agent ids of the delegation chain that led here
   * @returns the error message, if the run failed
   */
  private async run(chat: Chat, parentSignal?: AbortSignal, chain: string[] = []): Promise<string | undefined> {
    const controller = new AbortController()
    const onParentAbort = () => this.stop(chat.id)
    parentSignal?.addEventListener('abort', onParentAbort)
    this.runs.set(chat.id, controller)
    this.chains.set(chat.id, [...chain, this.agentFor(chat).id])
    this.emit({ chatId: chat.id, type: 'run-start' })
    this.emit({ chatId: chat.id, type: 'chat-updated', meta: this.meta(chat) })

    let error: string | undefined
    try {
      await this.loop(chat, controller.signal)
    } catch (err) {
      error = (err as Error).message
    } finally {
      parentSignal?.removeEventListener('abort', onParentAbort)
      this.runs.delete(chat.id)
      this.chains.delete(chat.id)
      chat.updatedAt = Date.now()
      this.deps.store.saveNow(chat)
      this.emit({ chatId: chat.id, type: 'run-end', error })
      this.emit({ chatId: chat.id, type: 'chat-updated', meta: this.meta(chat) })
    }

    if (!controller.signal.aborted) this.deps.onRunEnd?.(chat, error)
    if (chat.title === DEFAULT_TITLE && !controller.signal.aborted) void this.generateTitle(chat)
    // Stop and errors leave the queue paused, for the user to resume or clear.
    if (!controller.signal.aborted && !error) this.resumeQueue(chat.id)
    return controller.signal.aborted ? 'Stopped by the user' : error
  }

  /**
   * Claude Code or Codex turns, waiting out the usage limit when the setting says so: the chat stays working (Stop
   * gives up, new messages queue) and, once the limit is over, the session is asked to go on.
   */
  private async loopCliThroughLimits(chat: Chat, agent: AgentDefinition, harness: 'claude-code' | 'codex', signal: AbortSignal): Promise<void> {
    for (;;) {
      try {
        return await (harness === 'codex' ? this.loopCodex(chat, agent, signal) : this.loopClaudeCode(chat, agent, signal))
      } catch (err) {
        if (!(err instanceof UsageLimitError) || !this.deps.getSettings().claudeAutoContinue) throw err
        const at = retryTime(err)
        this.notice(
          chat,
          'warning',
          `${CLI_NAMES[harness]} reached its usage limit. OctoCoder will continue ${err.resetsAt ? 'when it resets' : 'by trying again'}, on ${new Date(at).toLocaleString()}. Press Stop to give up. Keep the app open.`
        )
        await waitUntil(at, signal)
        if (signal.aborted) return
        this.push(chat, { id: uid(), role: 'user', content: 'Continue from where you left off.', createdAt: Date.now() })
      }
    }
  }

  private async loop(chat: Chat, signal: AbortSignal): Promise<void> {
    const settings = this.deps.getSettings()
    const agent = this.agentFor(chat)
    const harness = this.harnessFor(chat, agent)
    // A CLI's session does not know the turns that ran elsewhere: it starts again from the chat next time.
    if (harness !== 'claude-code') delete chat.claudeSessionId
    if (harness !== 'codex') delete chat.codexThreadId
    if (harness !== 'openai') return this.loopCliThroughLimits(chat, agent, harness, signal)

    const guard = new RunGuard(resolveBudget(settings.budget, agent.budget))
    this.guards.set(chat.id, guard)
    try {
      await this.agentLoop(chat, agent, settings, guard, signal)
    } finally {
      this.guards.delete(chat.id)
    }
  }

  /** A note in the chat. It is also sent to the model (as a user message), so it is worded for both readers. */
  private notice(chat: Chat, level: NoticeMessage['level'], content: string): void {
    this.push(chat, { id: uid(), role: 'notice', level, content, createdAt: Date.now() })
  }

  /**
   * The model/tool loop. Each pass is one step: ask the model, then run the tools it called.
   * Around that:
   *  - budgets, loop and stall detection end tool use and ask the model to wrap up;
   *  - malformed tool calls are repaired, or reported back so the model can resend them;
   *  - a model that stops too early is nudged to continue;
   *  - requests that fail in a transient way are retried.
   */
  private async agentLoop(
    chat: Chat,
    agent: AgentDefinition,
    settings: Settings,
    guard: RunGuard,
    signal: AbortSignal
  ): Promise<void> {
    const chain = this.chains.get(chat.id) ?? [agent.id]
    /** Set once tool use is switched off; the next reply is the final one. */
    let wrapUp: string | undefined
    /** Summary turned off for this agent: the run just ends when a limit is hit. */
    let halted = false
    const wrapUpNow = (reason: string) => {
      if (wrapUp) return
      wrapUp = reason
      if (agent.summarize === false) {
        halted = true
        this.notice(chat, 'warning', `Stopped because ${reason}.`)
        return
      }
      this.notice(
        chat,
        'warning',
        `Stopped using tools because ${reason}. Do not call any more tools. Briefly say what you finished, what is left, and what you would do next.`
      )
    }
    let usedTools = false
    let visionWarned = false
    let recoveries = 0
    let malformedSteps = 0
    let autoCompactions = 0
    /** The server already said the context was too big once in this reply (and we compacted). */
    let overflowed = false

    steps: for (;;) {
      if (signal.aborted) return
      if (!wrapUp) {
        const reason = guard.exceeded()
        if (reason) wrapUpNow(reason)
      }
      if (halted) return

      // Re-read every step: the user may switch servers or edit them while the agent works. Before
      // the reply is added, so a missing server does not leave it "streaming".
      const server = this.serverFor(chat, agent)
      const window = await contextWindowFor(settings, server)

      // Nearly full: replace the history with a summary before the next request, while there is still
      // room for the summarizing request.
      if (!wrapUp && autoCompactions < MAX_AUTO_COMPACTIONS && needsCompaction(chat, settings, window)) {
        autoCompactions++
        const result = await this.summarize(chat, signal, { auto: true })
        if (signal.aborted) return
        if (result.status !== 'done') autoCompactions = MAX_AUTO_COMPACTIONS // the request may still fit; do not keep trying
      }

      // Re-read every step: tool settings and MCP connections can change mid-conversation. Too many MCP
      // definitions for the context: only the ones tool_search loaded are defined (see toolSearch.ts).
      const { tools, callable } = deferTools(this.toolsForAgent(agent, chain, chat), window, chat.messages)
      const assistant: AssistantMessage = {
        id: uid(),
        role: 'assistant',
        content: '',
        reasoning: '',
        status: 'streaming',
        createdAt: Date.now()
      }
      this.push(chat, assistant)
      guard.steps++

      const memory = this.memoryText(chat, agent)
      // A server that says it cannot see (llama.cpp started without --mmproj) would fail on every image:
      // leave them out, and tell the user once.
      const hasPictures = activeHistory(chat.messages).some((m) => (m.role === 'user' || m.role === 'tool') && !!m.images?.length)
      const sendImages = !hasPictures || (await serverSupportsVision(server)) !== false
      if (!sendImages && !visionWarned) {
        visionWarned = true
        this.notice(
          chat,
          'warning',
          'The model server reports no image support, so the images in this chat are not sent to it (the model only sees a note that they exist). With llama.cpp, start llama-server with a multimodal projector: --mmproj <file>, or load a model that includes one with -hf. Then send the message again.'
        )
      }
      const body: Record<string, unknown> = {
        model: this.serverModel(chat, agent, server),
        messages: buildApiMessages(chat, agent, settings, memory, this.deps.images, sendImages, 0, tools.some((t) => !!t.agentId)),
        temperature: agent.temperature ?? settings.temperature,
        stream_options: { include_usage: true }
      }
      // OpenAI-style reasoning_effort only knows low/medium/high.
      const effort = chat.effort ?? agent.effort
      if (effort) body.reasoning_effort = effort === 'xhigh' || effort === 'max' ? 'high' : effort
      // llama.cpp reports how far it has read a long prompt, shown while the reply has not started.
      if (await isLlamaCpp(server)) body.return_progress = true
      if (tools.length) {
        body.tools = tools.map(toOpenAI)
        if (wrapUp) body.tool_choice = 'none'
      }

      let step: StepResult
      for (let attempt = 0; ; attempt++) {
        try {
          step = await this.withModelSlot(chat, assistant.id, server, String(body.model), signal, () =>
            this.streamStep(chat, assistant, body, server, signal)
          )
          break
        } catch (err) {
          delete assistant.tool_calls // possibly incomplete JSON, never send it back
          if (signal.aborted) {
            assistant.status = 'stopped'
            this.changed(chat, assistant)
            return
          }
          // Too big for the server: compact once and try again.
          if (!overflowed && !wrapUp && isContextOverflow(err) && canCompact(chat.messages)) {
            overflowed = true
            assistant.status = 'error'
            assistant.error = describeError(err)
            this.changed(chat, assistant)
            const result = await this.summarize(chat, signal, { auto: true })
            if (signal.aborted) return
            if (result.status === 'done') continue steps
            throw new Error(assistant.error)
          }
          if (attempt < MAX_NETWORK_RETRIES && isTransient(err) && !IMAGE_REJECTED.test(describeError(err))) {
            // Start the reply over; the user sees the typing dots again.
            assistant.content = ''
            assistant.reasoning = ''
            this.changed(chat, assistant)
            await delay(1500 * (attempt + 1) ** 2, signal)
            if (signal.aborted) {
              assistant.status = 'stopped'
              this.changed(chat, assistant)
              return
            }
            continue
          }
          assistant.status = 'error'
          assistant.error = describeError(err)
          if (countImages(body.messages) > 0 && (/HTTP (400|413|415|422)\b/.test(assistant.error) || IMAGE_REJECTED.test(assistant.error)))
            assistant.error +=
              '\n\nThis request contains images. If the model cannot read images (it needs vision support; with llama.cpp that means starting llama-server with --mmproj), remove them from the chat or choose a model that can.'
          this.changed(chat, assistant)
          throw new Error(assistant.error)
        }
      }

      const finalCalls = step.calls.filter((c) => c && c.function.name)
      for (const c of finalCalls) if (!c.id) c.id = `call_${uid()}`

      // Token accounting: the server's numbers if it sent them, else an estimate.
      const completionText = assistant.content + assistant.reasoning + finalCalls.map((c) => c.function.arguments).join('')
      assistant.usage = step.usage ?? {
        prompt: estimateRequestTokens(body),
        completion: estimateTokens(completionText),
        estimated: true
      }
      guard.outputTokens += assistant.usage.completion

      if (!finalCalls.length) {
        // Stopped mid-task? Nudge it (a few times) before accepting the reply as final.
        const nudge = wrapUp ? undefined : looksUnfinished(assistant.content, step.finish, usedTools)
        const reasoningOnly = !assistant.content.trim() && !!assistant.reasoning.trim() && !usedTools && step.finish !== 'length'
        if (nudge && !reasoningOnly && recoveries < MAX_RECOVERIES) {
          recoveries++
          assistant.status = 'done'
          this.changed(chat, assistant)
          this.notice(chat, 'info', nudge)
          continue
        }
        // Some reasoning models never close their think block, so the server labels the
        // whole answer as reasoning. A final reply with no text: show the reasoning as the answer.
        if (!assistant.content.trim() && assistant.reasoning.trim()) {
          assistant.content = assistant.reasoning.trim()
          assistant.reasoning = ''
        }
        delete assistant.tool_calls
        if (wrapUp && !assistant.content.trim()) assistant.content = `(I stopped because ${wrapUp}.)`
        assistant.status = 'done'
        this.changed(chat, assistant)
        return
      }
      recoveries = 0

      if (wrapUp) {
        // The model called tools although they are switched off: its reply is the final one.
        delete assistant.tool_calls
        if (!assistant.content.trim()) assistant.content = `(I stopped because ${wrapUp}.)`
        assistant.status = 'done'
        this.changed(chat, assistant)
        return
      }

      // History must stay valid for the server: unparseable arguments are never sent back,
      // and repaired ones are sent in their repaired form.
      const prepared = finalCalls.map((c) => ({ call: c, parsed: parseToolArgs(c.function.arguments, step.finish !== 'length') }))
      for (const { call, parsed } of prepared) {
        if (parsed.error) call.function.arguments = '{}'
        else if (parsed.repaired) call.function.arguments = JSON.stringify(parsed.args)
      }
      assistant.tool_calls = finalCalls
      assistant.status = 'done'
      this.changed(chat, assistant)

      // Create a result slot for every call first, so the history stays valid even if stopped.
      const results: ToolMessage[] = prepared.map(({ call, parsed }) => ({
        id: uid(),
        role: 'tool',
        tool_call_id: call.id,
        name: call.function.name,
        args: parsed.error ? call.function.arguments : parsed.repaired ? JSON.stringify(parsed.args) : call.function.arguments,
        content: '',
        status: 'pending',
        createdAt: Date.now()
      }))
      // Keep the raw text of invalid calls, for the error message and the card.
      prepared.forEach(({ call, parsed }, i) => {
        if (parsed.error) results[i].args = step.rawArgs.get(call.id) ?? '{}'
      })
      for (const r of results) this.push(chat, r)
      usedTools = true
      guard.toolCalls += results.length

      const outcomes = await this.runBatch(chat, results, callable, signal, guard, step.finish === 'length')
      if (signal.aborted) return

      malformedSteps = outcomes.every((o) => o.bad) ? malformedSteps + 1 : 0
      if (malformedSteps >= MAX_MALFORMED_STEPS) wrapUpNow('the model kept sending invalid tool calls')
      else if (outcomes.some((o) => o.loop === 'stop')) wrapUpNow('the same tool call kept returning the same result')
      else if (guard.recordStep(outcomes.every((o) => o.failed || o.bad))) wrapUpNow('tool calls failed several times in a row')
    }
  }

  /** One request to the model: streams the reply into `assistant` and returns what else came back. */
  private async streamStep(
    chat: Chat,
    assistant: AssistantMessage,
    body: Record<string, unknown>,
    server: ModelServer,
    signal: AbortSignal
  ): Promise<StepResult> {
    const calls: ToolCall[] = []
    const rawArgs = new Map<string, string>()
    let finish: string | null | undefined
    let usage: StepResult['usage']
    let lastToolEmit = 0

    for await (const chunk of streamChat({ ...server, body, signal }) as AsyncIterable<StreamChunk>) {
      if (chunk.usage?.prompt_tokens !== undefined || chunk.usage?.completion_tokens !== undefined) {
        usage = { prompt: chunk.usage.prompt_tokens ?? 0, completion: chunk.usage.completion_tokens ?? 0 }
      }
      if (chunk.prompt_progress) this.promptProgress(chat, assistant.id, chunk.prompt_progress)
      const choice = chunk.choices?.[0]
      if (choice?.finish_reason) finish = choice.finish_reason
      const delta = choice?.delta
      if (!delta) continue
      const content = delta.content ?? ''
      const reasoning = delta.reasoning_content ?? ''
      if (content || reasoning) {
        assistant.content += content
        assistant.reasoning += reasoning
        this.deps.store.save(chat)
        this.emit({ chatId: chat.id, type: 'delta', messageId: assistant.id, content, reasoning })
      }
      for (const tc of delta.tool_calls ?? []) {
        const slot = (calls[tc.index ?? 0] ??= { id: '', type: 'function', function: { name: '', arguments: '' } })
        if (tc.id) slot.id = tc.id
        if (tc.function?.name) slot.function.name += tc.function.name
        if (tc.function?.arguments) slot.function.arguments += tc.function.arguments
      }
      if (delta.tool_calls && Date.now() - lastToolEmit > 150) {
        lastToolEmit = Date.now()
        assistant.tool_calls = calls.filter(Boolean)
        this.changed(chat, assistant)
      }
    }
    for (const c of calls) if (c?.function.name) {
      if (!c.id) c.id = `call_${uid()}`
      rawArgs.set(c.id, c.function.arguments)
    }
    return { calls, finish, usage, rawArgs }
  }

  /**
   * Runs the calls of one model reply. Read-only calls that sit next to each other run at the same
   * time; anything that may change files runs alone, in the order the model gave.
   */
  private async runBatch(
    chat: Chat,
    results: ToolMessage[],
    tools: Tool[],
    signal: AbortSignal,
    guard: RunGuard,
    truncated: boolean
  ): Promise<CallOutcome[]> {
    const outcomes: CallOutcome[] = new Array(results.length)
    const runOne = async (i: number) => {
      const result = results[i]
      if (signal.aborted) {
        result.status = 'cancelled'
        result.content = 'Cancelled by the user.'
        this.changed(chat, result)
        outcomes[i] = { bad: false, failed: false, loop: 'ok' }
        return
      }
      outcomes[i] = await this.runTool(chat, result, tools, signal, guard, truncated)
    }
    const readOnly = (r: ToolMessage) => {
      const tool = resolveTool(r.name, tools)
      return !!tool && isReadOnly(tool)
    }
    for (let i = 0; i < results.length; ) {
      if (!readOnly(results[i])) {
        await runOne(i++)
        continue
      }
      const group: Promise<void>[] = []
      while (i < results.length && readOnly(results[i])) group.push(runOne(i++))
      await Promise.all(group)
    }
    return outcomes
  }

  /**
   * What a turn through a CLI harness (Claude Code, Codex) needs besides the CLI itself: the chat messages
   * its events are mirrored into, and the OctoCoder tools served to it over MCP (app and MCP tools, memory,
   * skills, delegation). Undefined when there is no user message to answer.
   */
  private async cliTurn(chat: Chat, agent: AgentDefinition, signal: AbortSignal, askDelegation: boolean) {
    const settings = this.deps.getSettings()
    const lastUser = chat.messages.findLast((m) => m.role === 'user')
    if (!lastUser) return
    const workspace = path.resolve(expandHome(agent.workspaceDir || settings.workspaceDir))
    // The CLI runs its own tools, so snapshot the workspace up front (nothing to undo when it only plans).
    if (agent.permissionMode !== 'plan') await this.ensureCheckpoint(chat, workspace, true)

    // Where the pictures are, for an agent that can hand them to another one.
    const canShare = agent.permissionMode !== 'plan' && this.delegationTools(agent, this.chains.get(chat.id) ?? [agent.id]).length > 0
    const shared = canShare ? this.deps.images : undefined
    /** What to send; a new session (first message, regenerate, switched agent) gets earlier turns as text. */
    const promptFor = (resumed: boolean): string => {
      const prompt = userText(lastUser, shared)
      const history = resumed ? '' : transcript(chat.messages.slice(0, chat.messages.indexOf(lastUser)), shared)
      return history ? `Earlier in this conversation:\n${history}\n\nCurrent message:\n${prompt}` : prompt
    }

    const byApiId = new Map<string, AssistantMessage>() // the CLI's message id -> our message
    const toolMsgs = new Map<string, ToolMessage>() // tool_use id -> our tool message
    let current: AssistantMessage | undefined

    const open = (apiId: string): AssistantMessage => {
      let m = byApiId.get(apiId)
      if (!m) {
        m = { id: uid(), role: 'assistant', content: '', reasoning: '', status: 'streaming', createdAt: Date.now() }
        byApiId.set(apiId, m)
        this.push(chat, m)
      }
      current = m
      return m
    }
    const settle = (status: 'done' | 'stopped' | 'error') => {
      for (const m of byApiId.values()) {
        if (m.status !== 'streaming') continue
        m.status = status
        this.changed(chat, m)
      }
      for (const t of toolMsgs.values()) {
        if (t.status !== 'running') continue
        t.status = 'cancelled'
        t.content = 'Cancelled.'
        this.changed(chat, t)
      }
    }

    // Delegation tools reach the CLI through our MCP server (mcp__octo__agent__<id>). The chat shows
    // them like OctoCoder's own delegation (agent__<id>): "Delegate to <agent>" and an Open chat link.
    const shown = (name: string) => (name.startsWith(OCTO_MCP_PREFIX) ? name.slice(OCTO_MCP_PREFIX.length) : name)
    const waiters = new Map<string, Array<(m: ToolMessage) => void>>()
    const addCard = (id: string, rawName: string, input: unknown): ToolMessage => {
      const name = shown(rawName)
      const tm: ToolMessage = {
        id: uid(),
        role: 'tool',
        tool_call_id: id,
        name,
        args: JSON.stringify(input ?? {}),
        content: '',
        status: 'running',
        createdAt: Date.now()
      }
      toolMsgs.set(id, tm)
      this.push(chat, tm)
      for (const w of waiters.get(id) ?? []) w(tm)
      waiters.delete(id)
      return tm
    }
    const addToolCall = (m: AssistantMessage, b: ClaudeBlock) => {
      if (!m.tool_calls?.some((c) => c.id === b.id)) {
        m.tool_calls = [
          ...(m.tool_calls ?? []),
          { id: b.id!, type: 'function', function: { name: shown(b.name ?? 'tool'), arguments: JSON.stringify(b.input ?? {}) } }
        ]
        this.changed(chat, m)
      }
      if (!toolMsgs.has(b.id!)) addCard(b.id!, b.name ?? 'tool', b.input)
    }

    // The agents this one may delegate to are served to the CLI as tools (mcp__octo__agent__<id>), so
    // delegation works as for any other agent: its own chat nested under this one. Not while only planning.
    const chain = this.chains.get(chat.id) ?? [agent.id]
    const delegates = agent.permissionMode === 'plan' ? [] : this.delegationTools(agent, chain)
    // The app's own memory tools, so the CLI writes to OctoCoder's memory (shown back each turn and in
    // the memory UI) instead of its own per-folder memory, which the app never reads. Bridged over the same
    // MCP server as delegation, so they appear to it as mcp__octo__remember / mcp__octo__forget.
    const memTools = [
      ...(agent.memory === false ? [] : this.memoryTools(agent)),
      ...(agent.knowledge === false ? [] : this.knowledgeTools(chat)),
      ...(this.skillsFor(agent).length ? this.skillTools(agent) : [])
    ]
    // OctoCoder's own tools and MCP servers, served over the same MCP server (mcp__octo__<name>). They run
    // here, as for other agents: same tool settings, approval, diffs, undo and pictures.
    const appTools = this.appTools(agent).filter(
      (t) => (agent.permissionMode !== 'plan' || isReadOnly(t)) && !memTools.some((m) => m.name === t.name)
    )
    const bridged = new Map(appTools.map((t, i) => [bridgedName(t.name, i), t]))
    const guard = new RunGuard(resolveBudget(settings.budget, agent.budget))
    /** Cards of calls run here: the CLI's copy of their result is ignored. */
    const ran = new Set<string>()
    const canon = (v: unknown): string =>
      JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x))
    /** The card of a call we run: made from the CLI's event for it, which arrives before the call does. */
    const callCard = async (name: string, args: Record<string, unknown>): Promise<ToolMessage> => {
      const wanted = canon(args)
      for (let i = 0; i < 100; i++) {
        for (const tm of toolMsgs.values()) {
          if (tm.name === name && !ran.has(tm.id) && !tm.childChatId && canon(parseToolArgs(tm.args, true).args ?? {}) === wanted) return tm
        }
        await delay(50, signal)
        if (signal.aborted) break
      }
      return addCard(`call_${uid()}`, `${OCTO_MCP_PREFIX}${name}`, args)
    }
    const extra: ExtraTools | undefined =
      delegates.length || memTools.length || bridged.size
        ? {
            tools: [...memTools, ...delegates, ...[...bridged].map(([name, t]) => ({ ...t, name }))].map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: t.parameters
            })),
            call: async (name, args) => {
              const mem = memTools.find((t) => t.name === name)
              if (mem) return String(await mem.run(args, {} as ToolContext))
              const app = bridged.get(name)
              if (app) {
                const card = await callCard(name, args)
                ran.add(card.id)
                card.name = app.name
                card.args = JSON.stringify(args)
                await this.runTool(chat, card, [app], signal, guard, false, agent.permissionMode === 'bypassPermissions')
                if (card.status !== 'done') throw new Error(card.content)
                const images = (card.images ?? []).flatMap((ref) => {
                  const img = this.deps.images.load(ref.id)
                  return img ? [{ mimeType: img.mimeType, data: img.data.toString('base64') }] : []
                })
                return { text: card.content, images }
              }
              const tool = delegates.find((t) => t.name === name)
              if (!tool?.agentId) throw new Error(`There is no agent tool named ${name}`)
              const problem = validateArgs(tool.parameters, args)
              if (problem) throw new Error(problem)
              const card = await callCard(name, args)
              ran.add(card.id)
              // Claude Code asks through its permission prompt (see loopClaudeCode); for Codex it is asked here.
              if (askDelegation && !delegationRunsFreely(tool) && !this.chatAllowed.get(chat.id)?.has(`${OCTO_MCP_PREFIX}${name}`)) {
                const refusal = await this.approveCliCall(chat, card, `${OCTO_MCP_PREFIX}${name}`, signal)
                if (refusal) throw new Error(card.content)
              }
              // The CLI's copy of the result is ignored (see `ran`), so the card is finished here.
              const done = (status: ToolMessage['status'], content: string) => {
                card.status = status
                card.content = truncate(content)
                this.changed(chat, card)
              }
              try {
                const answer = await this.delegate(chat, card, tool.agentId, args, signal)
                done('done', answer)
                return answer
              } catch (err) {
                if (!signal.aborted) done('error', describeError(err))
                throw err
              }
            }
          }
        : undefined

    const delegationRunsFreely = (tool: Tool): boolean => {
      // Same rule as for other agents: delegating runs without asking unless the agent or Settings say to ask.
      const override = agent.toolApproval?.[tool.name]
      return override ? override === 'auto' : toolPermission(settings, tool).autoApprove
    }
    /** How long one of our tools may take: delegated agents and waiting for the user can take long. */
    const toolTimeoutMs = settings.claudeAutoContinue ? LIMIT_WAIT_TIMEOUT_MS : DELEGATION_TIMEOUT_MS

    /** Ends the turn's messages; a failure is shown on the last one and thrown (`limit` picks the error). */
    const finish = (failure: string | undefined, toError: (message: string) => Error = (m) => new Error(m)): void => {
      if (signal.aborted) return settle('stopped')
      if (!failure) return settle('done')
      settle('error')
      const last = [...byApiId.values()].at(-1)
      if (last) {
        last.error = failure
        this.changed(chat, last)
      } else {
        // Nothing streamed (e.g. the CLI is missing): show the error on a message of its own.
        this.push(chat, {
          id: uid(),
          role: 'assistant',
          content: '',
          reasoning: '',
          status: 'error',
          error: failure,
          createdAt: Date.now()
        })
      }
      throw toError(failure)
    }

    return {
      settings, lastUser, workspace, promptFor, open, current: () => current, settle, finish,
      toolMsgs, waiters, ran, addCard, addToolCall, shown, delegates, memTools, bridged, extra,
      delegationRunsFreely, toolTimeoutMs
    }
  }

  /** Asks the user about a CLI's tool call. Returns why it was refused, or undefined when it may run. */
  private async approveCliCall(chat: Chat, card: ToolMessage, key: string, signal: AbortSignal): Promise<'deny' | 'cancel' | undefined> {
    if (!this.chatAllowed.get(chat.id)?.has(key)) {
      const decision = await this.awaitApproval(chat, card, signal)
      if (decision === 'cancel' || signal.aborted) {
        card.status = 'cancelled'
        card.content = 'Cancelled by the user.'
        this.changed(chat, card)
        return 'cancel'
      }
      if (decision === 'deny') {
        card.status = 'denied'
        card.content = 'The user declined to run this tool call.'
        this.changed(chat, card)
        return 'deny'
      }
      if (decision === 'always' || decision === 'chat') this.allowInChat(chat.id, key)
    }
    card.status = 'running'
    this.changed(chat, card)
    return undefined
  }

  /** The card of a CLI's tool call, which may not have arrived yet: wait briefly for it. */
  private async cliCard(
    toolMsgs: Map<string, ToolMessage>,
    waiters: Map<string, Array<(m: ToolMessage) => void>>,
    id: string
  ): Promise<ToolMessage | undefined> {
    const card = toolMsgs.get(id)
    if (card) return card
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(undefined), 1500)
      waiters.set(id, [...(waiters.get(id) ?? []), (m) => (clearTimeout(timer), resolve(m))])
    })
  }

  /**
   * One turn through the Claude Code CLI. It runs its own tool loop; we mirror its text, thinking
   * and tool calls into the chat (tool calls are display-only: Claude Code already ran them).
   */
  private async loopClaudeCode(chat: Chat, agent: AgentDefinition, signal: AbortSignal): Promise<void> {
    const turn = await this.cliTurn(chat, agent, signal, false)
    if (!turn) return
    const { settings, workspace, toolMsgs, waiters, ran, addCard, addToolCall, shown, delegates, memTools, bridged, extra } = turn
    const images = (turn.lastUser.images ?? []).flatMap((ref) => {
      const img = this.deps.images.load(ref.id)
      return img ? [{ mimeType: img.mimeType, data: img.data.toString('base64') }] : []
    })
    const streamed = new Set<string>() // API message ids whose text arrived as deltas
    let failure: string | undefined
    let resultText = ''
    /** Set while the plan refuses requests. */
    let rejected: { resetsAt?: number } | undefined

    // Permission requests from Claude Code arrive over a local MCP server, separately from the
    // event stream, so the tool's card may not exist yet: wait briefly, then create it.
    const permission = await registerPermissionHandler(async (req: PermissionRequest): Promise<PermissionDecision> => {
      if (this.chatAllowed.get(chat.id)?.has(req.toolName)) return { allow: true }
      let card = req.toolUseId ? await this.cliCard(toolMsgs, waiters, req.toolUseId) : undefined
      card ??= addCard(req.toolUseId ?? `call_${uid()}`, req.toolName, req.input)

      // The app's own memory tools run without asking, as they do for local agents.
      if (memTools.some((t) => `${OCTO_MCP_PREFIX}${t.name}` === req.toolName)) {
        card.status = 'running'
        this.changed(chat, card)
        return { allow: true }
      }

      // OctoCoder asks for these itself when they run, with its own rules (see runTool).
      if (req.toolName.startsWith(OCTO_MCP_PREFIX) && bridged.has(shown(req.toolName))) {
        card.status = 'running'
        this.changed(chat, card)
        return { allow: true }
      }

      const delegate = delegates.find((t) => `${OCTO_MCP_PREFIX}${t.name}` === req.toolName)
      if (delegate && turn.delegationRunsFreely(delegate)) {
        card.status = 'running'
        this.changed(chat, card)
        return { allow: true }
      }

      if (req.toolName === 'AskUserQuestion') {
        // Claude Code's question tool: show each question in the card and hand the answers back
        // through updatedInput (a map of question text -> chosen label(s)).
        const raw = Array.isArray(req.input.questions) ? (req.input.questions as any[]) : []
        const answers: Record<string, string> = {}
        for (const q of raw) {
          const text = String(q?.question ?? '')
          const options: string[] = Array.isArray(q?.options)
            ? q.options.map((o: any) => String(typeof o === 'string' ? o : (o?.label ?? ''))).filter(Boolean)
            : []
          const question: UserQuestion = options.length
            ? { kind: q?.multiSelect ? 'multiple' : 'select', question: text, options }
            : { kind: 'text', question: text }
          const answer = await this.askUser(chat, card, question, signal)
          if (!answer || signal.aborted) {
            card.status = 'cancelled'
            card.content = 'The user skipped the question.'
            this.changed(chat, card)
            return { allow: false, message: 'The user dismissed the question without answering.' }
          }
          const parts = [...(answer.selected ?? []), ...(answer.other?.trim() ? [answer.other.trim()] : [])]
          if (answer.text?.trim()) parts.push(answer.text.trim())
          answers[text] = parts.join(', ')
        }
        card.status = 'running'
        this.changed(chat, card)
        return { allow: true, updatedInput: { ...req.input, answers } }
      }

      const refusal = await this.approveCliCall(chat, card, req.toolName, signal)
      if (refusal === 'cancel') return { allow: false, message: 'The user stopped this run.' }
      if (refusal) return { allow: false, message: 'The user declined this tool call. Do not retry it; ask what to do instead.' }
      return { allow: true }
    }, extra)

    try {
      for await (const ev of streamClaudeCode({
        command: settings.claudePath,
        cwd: workspace,
        prompt: turn.promptFor(!!chat.claudeSessionId),
        images,
        systemPrompt: (
          renderSystemPrompt(agent, settings, this.memoryText(chat, agent)).trim() +
          appToolsNote([...bridged.keys()]) +
          delegationNote(delegates, this.deps.getAgents())
        ).trim(),
        model: this.modelFor(chat, agent),
        permissionMode: agent.permissionMode,
        permissionMcpConfig: permission.mcpConfig,
        // Claude Code's own sub-agents would bypass the chats, limits and rules above: use ours instead.
        disallowedTools: delegates.length ? CLAUDE_BUILTIN_SUBAGENTS : undefined,
        toolTimeoutMs: delegates.length || bridged.size ? turn.toolTimeoutMs : undefined,
        effort: chat.effort ?? agent.effort,
        sessionId: chat.claudeSessionId,
        signal
      })) {
        if (ev.session_id && ev.session_id !== chat.claudeSessionId) {
          chat.claudeSessionId = ev.session_id
          this.deps.store.save(chat)
        }

        if (ev.type === 'stream_event' && ev.event) {
          const se = ev.event
          if (se.type === 'message_start' && se.message?.id) {
            streamed.add(se.message.id)
            turn.open(se.message.id)
          } else if (se.type === 'content_block_delta' && turn.current()) {
            const current = turn.current()!
            const content = se.delta?.type === 'text_delta' ? (se.delta.text ?? '') : ''
            const reasoning = se.delta?.type === 'thinking_delta' ? (se.delta.thinking ?? '') : ''
            if (content || reasoning) {
              current.content += content
              current.reasoning += reasoning
              this.deps.store.save(chat)
              this.emit({ chatId: chat.id, type: 'delta', messageId: current.id, content, reasoning })
            }
          }
        } else if (ev.type === 'assistant' && ev.message) {
          const apiId = ev.message.id ?? uid()
          const m = turn.open(apiId)
          const blocks: ClaudeBlock[] = Array.isArray(ev.message.content) ? ev.message.content : []
          const fresh = !streamed.has(apiId)
          for (const b of blocks) {
            if (fresh && b.type === 'text') m.content += b.text ?? ''
            else if (fresh && b.type === 'thinking') m.reasoning += b.thinking ?? ''
            else if (b.type === 'tool_use' && b.id) addToolCall(m, b)
          }
          if (fresh) this.changed(chat, m)
        } else if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
          for (const b of ev.message.content as ClaudeBlock[]) {
            const tm = b.type === 'tool_result' && b.tool_use_id ? toolMsgs.get(b.tool_use_id) : undefined
            if (!tm || ran.has(tm.id) || tm.status === 'denied' || tm.status === 'cancelled') continue
            tm.status = b.is_error ? 'error' : 'done'
            // Claude Code returns pictures it read (a PNG file, a screenshot from an MCP tool) as image blocks.
            const pics = blockImages(b.content)
            if (pics.length) {
              const saved = this.deps.images.saveBase64(pics)
              if (saved.refs.length) tm.images = saved.refs
            }
            tm.content = truncate(blockText(b.content) || (tm.images?.length ? `[${tm.images.length} image${tm.images.length === 1 ? '' : 's'}]` : '(no output)'))
            this.changed(chat, tm)
          }
        } else if (ev.type === 'rate_limit_event') {
          rejected = ev.rate_limit_info?.status === 'rejected' ? ev.rate_limit_info : undefined
        } else if (ev.type === 'result' && ev.is_error) {
          resultText = ev.result ?? ''
          failure = ev.result || 'Claude Code reported an error'
        }
      }
    } catch (err) {
      if (signal.aborted) return turn.settle('stopped')
      failure = describeError(err)
    } finally {
      permission.dispose()
    }

    turn.finish(failure, (message) => claudeFailure(resultText || message, resultText, rejected))
  }

  /**
   * One turn through `codex app-server`. Like Claude Code, Codex runs its own tool loop and we mirror it into
   * the chat; its requests to run something outside what the permission mode allows are asked in the chat.
   */
  private async loopCodex(chat: Chat, agent: AgentDefinition, signal: AbortSignal): Promise<void> {
    const turn = await this.cliTurn(chat, agent, signal, true)
    if (!turn) return
    const { settings, workspace, toolMsgs, waiters, ran, addCard, addToolCall, delegates, memTools, bridged, extra } = turn
    const tools = extra ? await registerPermissionHandler(undefined, extra) : undefined

    const instructions = (
      renderSystemPrompt(agent, settings, this.memoryText(chat, agent)).trim() +
      appToolsNote([...bridged.keys()]) +
      delegationNote(delegates, this.deps.getAgents())
    ).trim()
    const instructionsHash = createHash('sha256').update(instructions).digest('hex')
    const params = {
      cwd: workspace,
      model: this.modelFor(chat, agent),
      ...codexPolicy(agent.permissionMode),
      config: {
        // OctoCoder adds AGENTS.md (per agent) and keeps the memory itself.
        project_doc_max_bytes: 0,
        'features.memories': false,
        // Codex's own sub-agents would bypass the chats, limits and rules of OctoCoder's: use ours instead.
        ...(delegates.length ? { 'features.multi_agent': false, 'features.multi_agent_v2': false } : {}),
        // These ask in OctoCoder when they need to (see runTool and cliTurn), so Codex must not.
        ...(tools
          ? { mcp_servers: { [PERMISSION_SERVER_NAME]: { url: tools.url, default_tools_approval_mode: 'approve', tool_timeout_sec: turn.toolTimeoutMs / 1000 } } }
          : {})
      }
    }

    let threadId = ''
    let turnId = ''
    let failure: string | undefined
    let usageLimit = false
    let limits: CodexRateLimits = {}
    let ended!: () => void
    const completed = new Promise<void>((resolve) => (ended = resolve))
    const streamed = new Set<string>() // item ids whose text arrived as deltas
    let textItem = ''

    /** The message text of an item goes into: a new one once the last has text or tool calls of its own. */
    const messageFor = (itemId: string): AssistantMessage => {
      const current = turn.current()
      if (current && !current.tool_calls?.length && (!current.content || textItem === itemId)) return current
      return turn.open(itemId)
    }
    const append = (itemId: string, content: string, reasoning: string): void => {
      if (!content && !reasoning) return
      const m = messageFor(itemId)
      if (content) textItem = itemId
      m.content += content
      m.reasoning += reasoning
      this.deps.store.save(chat)
      this.emit({ chatId: chat.id, type: 'delta', messageId: m.id, content, reasoning })
    }
    const startCall = (item: CodexItem): void => {
      const call = codexCall(item)
      if (!call) return
      const current = turn.current() ?? turn.open(item.id)
      addToolCall(current, { type: 'tool_use', id: item.id, name: call.name, input: call.args })
      const card = toolMsgs.get(item.id)
      if (card && item.changes) {
        card.diff = codexDiff(item.changes)
        this.changed(chat, card)
      }
    }
    const endCall = (item: CodexItem): void => {
      const call = codexCall(item)
      if (!call) return
      // Our own tools have their cards filled in where they run.
      if (item.type === 'mcpToolCall' && item.server === PERMISSION_SERVER_NAME && !toolMsgs.has(item.id)) return
      if (!toolMsgs.has(item.id)) startCall(item)
      const card = toolMsgs.get(item.id)!
      if (ran.has(card.id) || card.status === 'denied' || card.status === 'cancelled') return
      card.args = JSON.stringify(call.args)
      const result = codexResult(item)
      card.status = result.failed ? 'error' : 'done'
      if (result.images.length) {
        const saved = this.deps.images.saveBase64(result.images)
        if (saved.refs.length) card.images = saved.refs
      }
      card.content = truncate(result.text || (card.images?.length ? '[image]' : '(no output)'))
      this.changed(chat, card)
    }

    const onNotification = (method: string, p: any): void => {
      if (method === 'account/rateLimits/updated') {
        // Updates are partial: keep what an earlier one said.
        limits = { primary: p.rateLimits?.primary ?? limits.primary, secondary: p.rateLimits?.secondary ?? limits.secondary }
        return
      }
      if (p.threadId !== threadId) return
      if (method === 'turn/started') turnId = p.turn?.id ?? turnId
      else if (method === 'item/agentMessage/delta') {
        streamed.add(p.itemId)
        append(p.itemId, p.delta ?? '', '')
      } else if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
        streamed.add(p.itemId)
        append(p.itemId, '', p.delta ?? '')
      } else if (method === 'item/reasoning/summaryPartAdded') {
        if (turn.current()?.reasoning) append(p.itemId, '', '\n\n')
      } else if (method === 'item/started') startCall(p.item)
      else if (method === 'item/completed') {
        const item: CodexItem = p.item
        if (item.type === 'agentMessage' && !streamed.has(item.id)) append(item.id, item.text ?? '', '')
        else if (item.type === 'reasoning' && !streamed.has(item.id)) append(item.id, '', (item.summary ?? []).join('\n\n'))
        else endCall(item)
      } else if (method === 'thread/tokenUsage/updated') {
        const current = turn.current()
        const last = p.tokenUsage?.last
        if (current && last) current.usage = { prompt: last.inputTokens ?? 0, completion: last.outputTokens ?? 0 }
      } else if (method === 'turn/completed') {
        if (p.turn?.status === 'failed') {
          failure = p.turn.error?.message || 'Codex reported an error'
          usageLimit = p.turn.error?.codexErrorInfo === 'usageLimitExceeded'
        }
        ended()
      }
    }

    const card = async (id: string, name: string, args: Record<string, unknown>): Promise<ToolMessage> => {
      const found = await this.cliCard(toolMsgs, waiters, id)
      const tm = found ?? addCard(id, name, args)
      // What the approval is about (why it wants more, which host) belongs on the card.
      tm.args = JSON.stringify({ ...args, ...JSON.parse(tm.args), ...pickDefined(args, ['reason', 'network']) })
      return tm
    }
    const decide = async (tm: ToolMessage, key: string): Promise<'accept' | 'decline' | 'cancel'> => {
      const refusal = await this.approveCliCall(chat, tm, key, signal)
      return refusal === 'deny' ? 'decline' : (refusal ?? 'accept')
    }
    const onRequest = async (method: string, p: any): Promise<unknown> => {
      switch (method) {
        case 'item/commandExecution/requestApproval': {
          const network = p.networkApprovalContext
          const tm = await card(p.itemId, 'shell', {
            command: p.command ?? undefined,
            reason: p.reason ?? undefined,
            network: network ? `${network.protocol}://${network.host}` : undefined
          })
          return { decision: await decide(tm, 'shell') }
        }
        case 'item/fileChange/requestApproval': {
          const tm = await card(p.itemId, 'apply_patch', { reason: p.reason ?? undefined })
          return { decision: await decide(tm, 'apply_patch') }
        }
        case 'item/permissions/requestApproval': {
          const tm = await card(p.itemId, 'request_permissions', { reason: p.reason ?? undefined, permissions: p.permissions })
          const decision = await decide(tm, 'request_permissions')
          if (tm.status === 'running') {
            tm.status = 'done'
            this.changed(chat, tm)
          }
          return { permissions: decision === 'accept' ? pickDefined(p.permissions ?? {}, ['network', 'fileSystem']) : {}, scope: 'turn' }
        }
        case 'mcpServer/elicitation/request': {
          // A tool of an MCP server from the user's own Codex config wants approval. Forms are not supported.
          if (p._meta?.codex_approval_kind !== 'mcp_tool_call') return { action: 'decline', content: null, _meta: null }
          const name = `mcp__${p.serverName}__${p._meta.tool_name ?? 'tool'}`
          const tm =
            [...toolMsgs.values()].find((t) => t.name === name && t.status === 'running') ??
            addCard(`call_${uid()}`, name, p._meta.tool_params)
          const decision = await decide(tm, name)
          return { action: decision === 'accept' ? 'accept' : decision, content: decision === 'accept' ? {} : null, _meta: null }
        }
        case 'item/tool/requestUserInput': {
          const tm = await card(p.itemId, 'ask_user', {})
          const answers: Record<string, { answers: string[] }> = {}
          for (const q of p.questions ?? []) {
            const options: string[] = (q.options ?? []).map((o: any) => String(o.label ?? o))
            const question: UserQuestion = options.length
              ? { kind: 'select', question: q.question, options }
              : { kind: 'text', question: q.question }
            const answer = await this.askUser(chat, tm, question, signal)
            if (!answer || signal.aborted) break
            answers[q.id] = { answers: [...(answer.selected ?? []), answer.other?.trim(), answer.text?.trim()].filter((a): a is string => !!a) }
          }
          tm.status = 'done'
          this.changed(chat, tm)
          return { answers }
        }
        default:
          throw new Error(`OctoCoder does not handle ${method}`)
      }
    }

    let client: CodexClient | undefined
    /** Ends the turn when the user presses Stop: ask Codex to (it stops its commands), then end the process. */
    const stop = () => {
      const running = client
      // Before the turn started there is nothing to interrupt: ending the process also fails a pending request.
      if (!running || !turnId) return running?.close()
      const interrupt = running.request('turn/interrupt', { threadId, turnId }).catch(() => {})
      void Promise.race([interrupt, new Promise((r) => setTimeout(r, 2000))]).then(ended)
    }
    try {
      client = await CodexClient.start(settings.codexPath, workspace, { onNotification, onRequest })
      signal.addEventListener('abort', stop)
      if (!signal.aborted) {
        let resumed = false
        if (chat.codexThreadId) {
          try {
            await client.request('thread/resume', { threadId: chat.codexThreadId, excludeTurns: true, developerInstructions: instructions, ...params })
            threadId = chat.codexThreadId
            resumed = true
          } catch (err) {
            // Its saved session is gone (cleared, or another computer's): start over from the chat.
            if (!/no rollout found|not found/i.test((err as Error).message)) throw err
          }
        }
        if (!resumed) {
          const started = await client.request('thread/start', { developerInstructions: instructions, ...params })
          threadId = started.thread.id
          chat.codexThreadId = threadId
          chat.codexInstructions = instructionsHash
        } else if (chat.codexInstructions !== instructionsHash) {
          // A resumed thread keeps the instructions it started with: add the current ones.
          const text = `Your instructions were updated. These replace the earlier ones:\n\n${instructions}`
          await client.request('thread/inject_items', { threadId, items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] }] })
          chat.codexInstructions = instructionsHash
        }
        this.deps.store.save(chat)

        const images = (turn.lastUser.images ?? []).flatMap((ref) => {
          const file = this.deps.images.pathOf(ref.id)
          return file ? [{ type: 'localImage', path: file }] : []
        })
        const started = await client.request('turn/start', {
          threadId,
          input: [...images, { type: 'text', text: turn.promptFor(resumed), text_elements: [] }],
          effort: chat.effort ?? agent.effort,
          summary: 'auto'
        })
        turnId ||= started?.turn?.id ?? ''
        await Promise.race([completed, client.closed])
        if (usageLimit && !limitReset(limits)) {
          limits = (await client.request('account/rateLimits/read').catch(() => undefined))?.rateLimits ?? limits
        }
      }
    } catch (err) {
      if (!signal.aborted) failure = describeError(err)
    } finally {
      signal.removeEventListener('abort', stop)
      client?.close()
      tools?.dispose()
    }

    turn.finish(failure, (message) => (usageLimit ? new UsageLimitError(message, limitReset(limits)) : new Error(message)))
  }

  private async runTool(
    chat: Chat,
    msg: ToolMessage,
    tools: Tool[],
    signal: AbortSignal,
    guard: RunGuard,
    truncated: boolean,
    /** Never ask for approval. */
    unattended = false
  ): Promise<CallOutcome> {
    const settings = this.deps.getSettings()
    const agent = this.agentFor(chat)
    const outcome: CallOutcome = { bad: false, failed: false, loop: 'ok' }
    const finish = (status: ToolMessage['status'], content: string): CallOutcome => {
      msg.status = status
      msg.content = truncate(content)
      if (status === 'error') outcome.failed = true
      this.changed(chat, msg)
      return outcome
    }

    const tool = resolveTool(msg.name, tools)
    if (!tool) {
      outcome.bad = true
      const names = tools.map((t) => t.name).slice(0, 40).join(', ')
      return finish(
        'error',
        `Error: there is no tool named '${msg.name}' available to the ${agent.name} agent (unknown, disabled, not allowed, or its MCP server is not connected). Available tools: ${names || '(none)'}.`
      )
    }
    if (tool.name !== msg.name) {
      msg.name = tool.name // the model wrote it slightly differently
      this.changed(chat, msg)
    }

    const parsed = parseToolArgs(msg.args, !truncated)
    if (parsed.error) {
      outcome.bad = true
      const cutOff = truncated
        ? ' Your reply hit the output length limit, so the arguments were cut off. Send a smaller call (for a large file, write it in several parts).'
        : ''
      return finish('error', `Error: ${parsed.error}.${cutOff} Send the call again with valid JSON arguments. You sent: ${msg.args.slice(0, 400)}`)
    }
    const args = parsed.args!
    const problem = validateArgs(tool.parameters, args)
    if (problem) {
      outcome.bad = true
      return finish('error', `Error: ${problem}`)
    }

    const workspaceDir = path.resolve(expandHome(agent.workspaceDir || settings.workspaceDir))
    const ctx = this.toolContext(chat, msg, workspaceDir, signal)

    // A preview shows the change for approval, and may reject the call before the user is asked.
    if (tool.preview) {
      try {
        const diff = await tool.preview(args, ctx)
        if (diff) {
          msg.diff = diff
          this.changed(chat, msg)
        }
      } catch (err) {
        if (signal.aborted) return finish('cancelled', 'Cancelled by the user.')
        return finish('error', `Error: ${(err as Error).message}`)
      }
    }

    const override = agent.toolApproval?.[tool.name]
    const autoApprove = override ? override === 'auto' : toolPermission(settings, tool).autoApprove
    // "Allow in this chat" wins over asking, also over an agent's own "ask" for the tool.
    if (!autoApprove && !unattended && !this.chatAllowed.get(chat.id)?.has(tool.name)) {
      const decision = await this.awaitApproval(chat, msg, signal)
      if (decision === 'cancel' || signal.aborted) return finish('cancelled', 'Cancelled by the user.')
      if (decision === 'deny') return finish('denied', 'The user declined to run this tool call.')
      if (decision === 'chat') this.allowInChat(chat.id, tool.name)
      if (decision === 'always') {
        const current = this.deps.getSettings()
        this.deps.setSettings({
          tools: { ...current.tools, [msg.name]: { ...current.tools?.[msg.name], autoApprove: true } }
        })
      }
    }

    const changesWorkspace = !isReadOnly(tool) && !tool.agentId && !tool.server && !NO_WORKSPACE_CHANGES.has(tool.name)
    if (changesWorkspace) await this.ensureCheckpoint(chat, workspaceDir, !tool.backsUp)

    msg.status = 'running'
    this.changed(chat, msg)
    try {
      const output = tool.agentId
        ? await this.delegate(chat, msg, tool.agentId, args, signal)
        : await tool.run(args, ctx)
      if (signal.aborted) return finish('cancelled', 'Cancelled by the user.')
      const split = splitToolOutput(output)
      let text = split.text
      if (split.images.length) {
        // Pictures are stored next to the chat; the model gets them with its next request.
        const saved = this.deps.images.saveBase64(split.images)
        if (saved.refs.length) msg.images = saved.refs
        if (saved.problems.length) text += `${text ? '\n' : ''}[${saved.problems.length} image(s) from this tool could not be used: ${[...new Set(saved.problems)].join('; ')}]`
        else if (!text) text = `[${saved.refs.length} image${saved.refs.length === 1 ? '' : 's'}]`
      }
      // The same call with the same result again: the model is going in circles.
      outcome.loop = guard.recordCall(callSignature(tool.name, args), text, !!tool.backsUp)
      const repeat =
        outcome.loop === 'ok'
          ? ''
          : `\n\n[OctoCoder: this exact call has returned this exact result several times. Do not repeat it. Try something different, or answer with what you have.]`
      // After an edit, say what it broke. Agents without the lsp tool (or with it off) are left alone.
      if (tool.backsUp && typeof args.path === 'string' && this.appTools(agent).some((t) => t.name === 'lsp')) {
        const errors = (await this.deps.errorsAfterEdit?.(ctx.resolvePath(args.path), workspaceDir, signal)) ?? ''
        if (errors) text += `\n\n${errors}`
      }
      return finish('done', text + repeat)
    } catch (err) {
      if (signal.aborted) return finish('cancelled', 'Cancelled by the user.')
      return finish('error', `Error: ${(err as Error).message}`)
    }
  }

  /** What a running tool gets from the app: paths, questions, and the read-before-edit and undo bookkeeping. */
  private toolContext(chat: Chat, msg: ToolMessage, workspaceDir: string, signal: AbortSignal): ToolContext {
    const seen = () => {
      let map = this.seenFiles.get(chat.id)
      if (!map) this.seenFiles.set(chat.id, (map = new Map()))
      return map
    }
    const root = this.rootOf(chat)
    return {
      chatId: root.id,
      chatTitle: root.title,
      workspaceDir,
      signal,
      resolvePath: (p) => resolvePath(p, workspaceDir),
      ask: (question) => this.askUser(chat, msg, question, signal),
      toolbox: this.deps.toolbox,
      files: {
        markRead: async (file) => {
          try {
            const st = await fs.stat(file)
            seen().set(file, { mtimeMs: st.mtimeMs, size: st.size })
          } catch {
            seen().delete(file)
          }
        },
        checkEditable: async (file) => {
          let st
          try {
            st = await fs.stat(file)
          } catch {
            return null // a new file
          }
          const before = seen().get(file)
          if (!before) return `You have not read ${file} yet. Read it with read_file first, so your change is based on its current content.`
          if (before.mtimeMs !== st.mtimeMs || before.size !== st.size)
            return `${file} changed since you read it (edited by you through a command, by the user, or by another program). Read it again with read_file first.`
          return null
        },
        backup: async (file) => {
          const owner = this.rootOf(chat)
          const cp = this.currentCheckpoint(owner, workspaceDir)
          if (!cp) return
          await this.deps.checkpoints.backupFile(cp, owner.id, file)
          this.deps.store.save(owner)
        }
      }
    }
  }

  // --- checkpoints -----------------------------------------------------------------------------

  /** The chat that started this work: checkpoints and undo belong to it, also for delegated agents. */
  private rootOf(chat: Chat): Chat {
    let current = chat
    for (let i = 0; i < 10 && current.parentId; i++) {
      const parent = this.deps.store.get(current.parentId)
      if (!parent) break
      current = parent
    }
    return current
  }

  private currentCheckpoint(owner: Chat, workspace: string): Checkpoint | undefined {
    const turn = owner.messages.findLast((m) => m.role === 'user')
    return turn ? owner.checkpoints?.find((c) => c.messageId === turn.id && c.workspace === workspace) : undefined
  }

  /** Takes the turn's checkpoint if this is the first change it makes. Never blocks the tool if it fails. */
  private async ensureCheckpoint(chat: Chat, workspace: string, opaque: boolean): Promise<void> {
    try {
      const owner = this.rootOf(chat)
      const turn = owner.messages.findLast((m) => m.role === 'user')
      if (!turn) return
      const wasPartial = this.currentCheckpoint(owner, workspace)?.partial
      const { checkpoint, created } = await this.deps.checkpoints.ensure(owner, turn.id, workspace, opaque)
      if (created || checkpoint.partial !== wasPartial) {
        this.deps.store.save(owner)
        this.emit({ chatId: owner.id, type: 'checkpoint', checkpoint: structuredClone(checkpoint) })
      }
    } catch (err) {
      console.error('Checkpoint failed:', (err as Error).message)
    }
  }

  /** Forgets a chat's checkpoints and read-file state (the chat was deleted). */
  forgetChat(chat: Chat): void {
    this.seenFiles.delete(chat.id)
    this.queues.delete(chat.id)
    void this.deps.checkpoints.drop(chat.id, chat.checkpoints ?? [], true)
  }

  /**
   * Goes back to before the turn that started at `messageId`: restores the workspace and, in mode
   * "both", also removes that message and everything after it.
   */
  async rewind(chatId: string, messageId: string, mode: 'files' | 'both'): Promise<RewindResult> {
    const chat = this.requireIdle(chatId)
    if (chat.parentId) throw new Error('Rewind from the chat that started this work')
    const index = chat.messages.findIndex((m) => m.id === messageId && m.role === 'user')
    if (index === -1) throw new Error('Message not found')
    const target = chat.messages[index] as Extract<Message, { role: 'user' }>

    const turns = new Set(chat.messages.slice(index).filter((m) => m.role === 'user').map((m) => m.id))
    const affected = (chat.checkpoints ?? []).filter((c) => turns.has(c.messageId)).sort((a, b) => a.createdAt - b.createdAt)

    let summary = 'No files had been changed.'
    if (affected.length) {
      const r = await this.deps.checkpoints.restore(chat.id, affected)
      const parts = [`Restored ${r.restored} file${r.restored === 1 ? '' : 's'}`]
      if (r.removed) parts.push(`removed ${r.removed} that did not exist before`)
      summary = parts.join(', ') + '.'
      if (r.partial) summary += ' Shell commands run outside a git repository cannot be undone.'
      if (r.safetyRefs.length) summary += ` The state before this undo is kept in git: ${r.safetyRefs.join('; ')}.`
      await this.deps.checkpoints.drop(chat.id, affected)
      chat.checkpoints = (chat.checkpoints ?? []).filter((c) => !affected.includes(c))
    }
    this.seenFiles.delete(chat.id) // what the model read is no longer what is on disk

    let draft: string | undefined
    let draftImages: ImageUpload[] | undefined
    if (mode === 'both') {
      for (const child of this.deps.store.all().filter((c) => c.parentId === chat.id && c.createdAt >= target.createdAt)) {
        this.deps.images.removeFromChat(child)
        this.deps.documents.removeFromChat(child)
        this.deps.store.delete(child.id)
      }
      // The message's pictures go back into the composer; their files are removed with the messages.
      draftImages = (target.images ?? []).flatMap((ref) => {
        const img = this.deps.images.load(ref.id)
        return img ? [{ name: ref.name, mimeType: img.mimeType, data: img.data.toString('base64') }] : []
      })
      this.deps.images.removeFromMessages(chat.messages.slice(index))
      chat.messages.splice(index)
      delete chat.claudeSessionId // the CLI's own session still remembers the removed turns
      delete chat.codexThreadId
      draft = target.content
    } else {
      this.notice(
        chat,
        'info',
        `The user undid the file changes made since their message "${target.content.replace(/\s+/g, ' ').slice(0, 80)}". Files in the workspace are back to how they were before. Do not assume your earlier edits exist, and read a file again before editing it.`
      )
    }
    chat.updatedAt = Date.now()
    this.deps.store.saveNow(chat)
    this.emit({ chatId: chat.id, type: 'chat-updated', meta: this.meta(chat) })
    return { chat: structuredClone(chat), summary, draft, draftImages: draftImages?.length ? draftImages : undefined }
  }

  /** Marks a tool call as needing approval and waits for the user's decision in the chat. */
  private async awaitApproval(chat: Chat, msg: ToolMessage, signal: AbortSignal): Promise<Decision> {
    // Register the handler before announcing, so an immediate answer is never lost.
    const key = `${chat.id}:${msg.id}`
    const decided = new Promise<Decision>((resolve) => {
      this.approvals.set(key, (d) => {
        this.approvals.delete(key)
        resolve(d)
      })
    })
    if (signal.aborted) this.approvals.get(key)?.('cancel')
    msg.status = 'awaiting-approval'
    this.changed(chat, msg)
    this.emit({ chatId: chat.id, type: 'chat-updated', meta: this.meta(chat) })
    this.deps.onApprovalNeeded?.(chat, msg)
    const waitStart = Date.now()
    const decision = await decided
    this.guards.get(chat.id)?.pause(Date.now() - waitStart)
    this.emit({ chatId: chat.id, type: 'chat-updated', meta: this.meta(chat) })
    return decision
  }

  /** Shows a question on the tool call and waits for the user's answer (null if skipped or stopped). */
  private async askUser(
    chat: Chat,
    msg: ToolMessage,
    question: UserQuestion,
    signal: AbortSignal
  ): Promise<QuestionAnswer | null> {
    const key = `${chat.id}:${msg.id}`
    // Register the handler before announcing, so an immediate answer is never lost.
    const answered = new Promise<QuestionAnswer | null>((resolve) => {
      this.questions.set(key, (a) => {
        this.questions.delete(key)
        resolve(a)
      })
    })
    if (signal.aborted) this.questions.get(key)?.(null)
    msg.question = question
    // The agent may answer for a user who stays silent (off by default: wait as long as it takes).
    const timeout = this.deps.getAgents().find((a) => a.id === chat.agentId)?.questionTimeout
    let timer: NodeJS.Timeout | undefined
    if (timeout?.enabled && timeout.seconds > 0) {
      msg.questionDeadline = Date.now() + timeout.seconds * 1000
      timer = setTimeout(() => {
        const text = timeout.response.trim() || DEFAULT_QUESTION_TIMEOUT.response
        this.questions.get(key)?.(question.kind === 'text' ? { text, timedOut: true } : { other: text, timedOut: true })
      }, timeout.seconds * 1000)
    } else delete msg.questionDeadline
    msg.status = 'awaiting-input'
    this.changed(chat, msg)
    this.emit({ chatId: chat.id, type: 'chat-updated', meta: this.meta(chat) })
    this.deps.onApprovalNeeded?.(chat, msg)
    const waitStart = Date.now()
    const answer = await answered
    clearTimeout(timer)
    this.guards.get(chat.id)?.pause(Date.now() - waitStart)
    msg.status = 'running'
    this.changed(chat, msg)
    this.emit({ chatId: chat.id, type: 'chat-updated', meta: this.meta(chat) })
    return answer
  }

  /** Runs a task with another agent in a child chat and returns its final answer. */
  private async delegate(
    parent: Chat,
    msg: ToolMessage,
    agentId: string,
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<string> {
    const sub = this.deps.getAgents().find((a) => a.id === agentId)
    if (!sub) throw new Error(`The agent "${agentId}" no longer exists`)
    const task = String(args.task ?? '').trim()
    if (!task) throw new Error('"task" is required')
    const context = typeof args.context === 'string' && args.context.trim() ? `\n\nContext:\n${args.context.trim()}` : ''

    const files = fileArgs(args.files)
    const settings = this.deps.getSettings()
    const workspaceDir = path.resolve(expandHome(this.agentFor(parent).workspaceDir || settings.workspaceDir))
    const { images, documents } = copyFiles(files, { chat: parent, workspaceDir }, this.deps)
    // A local agent reads PDFs with read_pdf; without it the files would reach it only as paths.
    if (documents.length && agentHarness(sub, settings) === 'openai' && !this.toolsForAgent(sub, []).some((t) => t.name === 'read_pdf')) {
      this.deps.images.remove(images)
      this.deps.documents.remove(documents)
      throw new Error(`The ${sub.name} agent cannot read PDFs (it has no read_pdf tool). Choose another agent, or put the text it needs in "context".`)
    }

    const child = this.deps.store.create({
      title: `${sub.name}: ${task.replace(/\s+/g, ' ').slice(0, 60)}`,
      agentId: sub.id,
      parentId: parent.id,
      automationId: parent.automationId
    })
    msg.childChatId = child.id
    this.changed(parent, msg)
    this.emit({ chatId: child.id, type: 'chat-updated', meta: this.meta(child) })
    this.push(child, {
      id: uid(),
      role: 'user',
      content: task + context,
      ...(images.length ? { images } : {}),
      ...(documents.length ? { documents } : {}),
      createdAt: Date.now()
    })

    const error = await this.run(child, signal, this.chains.get(parent.id) ?? [this.agentFor(parent).id])
    if (error) throw new Error(`The ${sub.name} agent did not finish: ${error}`)
    const answer = child.messages.findLast((m): m is AssistantMessage => m.role === 'assistant' && !!m.content.trim())
    return answer?.content ?? `(the ${sub.name} agent returned no answer)`
  }

  /**
   * Asks the model to summarize the conversation and adds the summary as a compaction message: from then
   * on the model sees the summary instead of the messages before it. Runs inside a run of the chat.
   */
  private async summarize(
    chat: Chat,
    signal: AbortSignal,
    opts: { auto?: boolean; instructions?: string } = {}
  ): Promise<CompactionMessage> {
    const agent = this.agentFor(chat)
    const settings = this.deps.getSettings()
    const instructions = opts.instructions?.trim() || undefined
    const msg: CompactionMessage = {
      id: uid(),
      role: 'compaction',
      content: '',
      status: 'running',
      ...(opts.auto ? { auto: true } : {}),
      ...(instructions ? { instructions } : {}),
      tokensBefore: contextTokens(chat.messages).tokens,
      createdAt: Date.now()
    }
    this.push(chat, msg)
    const prompt = summaryPrompt(instructions)
    try {
      const harness = this.harnessFor(chat, agent)
      const summarize =
        harness === 'claude-code' ? this.summarizeWithClaudeCode : harness === 'codex' ? this.summarizeWithCodex : this.summarizeWithServer
      const raw = await summarize.call(this, chat, agent, settings, msg, prompt, signal)
      if (signal.aborted) throw new Error('Stopped')
      const summary = raw.replace(/<think>[\s\S]*?<\/think>/g, '').trim()
      if (!summary) throw new Error('The model returned an empty summary')
      msg.content = summary
      msg.status = 'done'
      delete chat.claudeSessionId // the next CLI turn starts a new session from the summary
      delete chat.codexThreadId
      this.seenFiles.delete(chat.id) // file contents read before are out of view: read again before editing
    } catch (err) {
      msg.content = ''
      if (signal.aborted) msg.status = 'stopped'
      else {
        msg.status = 'error'
        msg.error = describeError(err)
      }
    }
    this.changed(chat, msg)
    return msg
  }

  /** Summary from the OpenAI-compatible server: the same request as a reply (so the server can reuse its prompt cache), plus the summary prompt. */
  private async summarizeWithServer(
    chat: Chat,
    agent: AgentDefinition,
    settings: Settings,
    msg: CompactionMessage,
    prompt: string,
    signal: AbortSignal
  ): Promise<string> {
    const memory = this.memoryText(chat, agent)
    const server = this.serverFor(chat, agent)
    let window = await contextWindowFor(settings, server)
    const { tools } = deferTools(this.toolsForAgent(agent, this.chains.get(chat.id) ?? [agent.id], chat), window, chat.messages)
    const model = this.serverModel(chat, agent, server)
    const hasPictures = activeHistory(chat.messages).some((m) => (m.role === 'user' || m.role === 'tool') && !!m.images?.length)
    const sendImages = !hasPictures || (await serverSupportsVision(server)) !== false

    const llamaCpp = await isLlamaCpp(server)
    /** Real tokens per estimated token, learned when the server rejects a request as too big. */
    let factor = 1
    let lastEstimate = 0
    /** The level of the request last sent (level 0 may have been sent as level 1). */
    let sentLevel = 0

    /**
     * Level 0 is the same request as a reply (the server can reuse its prompt cache). Higher levels make
     * it fit: no tool definitions or images, tool results cut short, and, when the context window is
     * known, the oldest messages left out until the rest fits with room for the summary.
     */
    const build = (level: number): Record<string, unknown> => {
      const reduced = level > 0
      const messages = buildApiMessages(chat, agent, settings, memory, this.deps.images, sendImages && !reduced, reduced ? SUMMARY_TOOL_CHARS : 0)
      if (reduced && window > 0) {
        const keep = (messages[0]?.role === 'system' ? 1 : 0) + (lastCompaction(chat.messages) !== -1 ? 1 : 0)
        const budget = ((window - reserveTokens(window)) * (level >= 2 ? 0.6 : 0.9)) / factor - estimateTokens(prompt)
        fitMessages(messages, budget, keep)
      }
      messages.push({ role: 'user', content: prompt })
      const body: Record<string, unknown> = {
        model,
        messages,
        temperature: agent.temperature ?? settings.temperature,
        stream_options: { include_usage: true }
      }
      // Think as hard as for a reply in this chat (see agentLoop).
      const effort = chat.effort ?? agent.effort
      if (effort) body.reasoning_effort = effort === 'xhigh' || effort === 'max' ? 'high' : effort
      if (llamaCpp) body.return_progress = true
      // Same tool definitions as a normal request (they are part of the cached prompt), but none may be called.
      if (!reduced && tools.length) {
        body.tools = tools.map(toOpenAI)
        body.tool_choice = 'none'
      }
      return body
    }

    const request = async (level: number): Promise<string> => {
      let body = build(level)
      // Would not leave room for the summary: go straight to a request that fits.
      sentLevel = level
      if (level === 0 && window > 0 && estimateRequestTokens(body) * factor > window - reserveTokens(window)) {
        body = build(1)
        sentLevel = 1
      }
      lastEstimate = estimateRequestTokens(body)
      let content = ''
      let reasoning = ''
      let usage: CompactionMessage['usage']
      for await (const chunk of streamChat({ ...server, body, signal }) as AsyncIterable<StreamChunk>) {
        if (chunk.usage?.prompt_tokens !== undefined || chunk.usage?.completion_tokens !== undefined)
          usage = { prompt: chunk.usage.prompt_tokens ?? 0, completion: chunk.usage.completion_tokens ?? 0 }
        if (chunk.prompt_progress) this.promptProgress(chat, msg.id, chunk.prompt_progress)
        const delta = chunk.choices?.[0]?.delta
        const thought = delta?.reasoning_content ?? ''
        const text = delta?.content ?? ''
        if (!text && !thought) continue
        content += text
        reasoning += thought
        msg.content += text
        msg.reasoning = (msg.reasoning ?? '') + thought
        this.deps.store.save(chat)
        this.emit({ chatId: chat.id, type: 'delta', messageId: msg.id, content: text, reasoning: thought })
      }
      msg.usage = usage ?? { prompt: estimateRequestTokens(body), completion: estimateTokens(content + reasoning), estimated: true }
      if (content.trim()) return content
      // A model that never closes its think block: the whole answer arrives as reasoning, and it is the summary.
      msg.reasoning = ''
      return reasoning
    }

    for (let attempt = 0, level = 0; ; attempt++) {
      try {
        return await this.withModelSlot(chat, msg.id, server, model, signal, () => request(level))
      } catch (err) {
        if (signal.aborted) throw err
        if (isContextOverflow(err) && sentLevel < MAX_SUMMARY_LEVEL) {
          level = sentLevel + 1
          // The server counts more tokens than the estimate: scale the next budget by as much.
          const real = requestTokensFromError(describeError(err))
          if (real && lastEstimate) factor = Math.max(factor, (real / lastEstimate) * 1.05)
          // The window may only now be known (from this error).
          if (window <= 0) window = await contextWindowFor(settings, server)
        } else if (attempt >= MAX_NETWORK_RETRIES || !isTransient(err)) throw err
        msg.content = ''
        msg.reasoning = ''
        this.changed(chat, msg)
      }
    }
  }

  /** Summary from Claude Code: continues its session (it holds the whole history) with every tool switched off. */
  private async summarizeWithClaudeCode(
    chat: Chat,
    agent: AgentDefinition,
    settings: Settings,
    msg: CompactionMessage,
    prompt: string,
    signal: AbortSignal
  ): Promise<string> {
    let input = prompt
    if (!chat.claudeSessionId) {
      const history = transcript(chat.messages)
      input = `The conversation so far:\n${history}\n\n${prompt}`
    }
    let streamedText = ''
    let result: string | undefined
    for await (const ev of streamClaudeCode({
      command: settings.claudePath,
      cwd: path.resolve(expandHome(agent.workspaceDir || settings.workspaceDir)),
      prompt: input,
      model: this.modelFor(chat, agent),
      permissionMode: 'plan',
      disallowedTools: CLAUDE_BUILTIN_TOOLS,
      effort: chat.effort ?? agent.effort,
      sessionId: chat.claudeSessionId,
      signal
    })) {
      if (ev.type === 'stream_event' && ev.event?.type === 'content_block_delta') {
        const text = ev.event.delta?.type === 'text_delta' ? (ev.event.delta.text ?? '') : ''
        const thought = ev.event.delta?.type === 'thinking_delta' ? (ev.event.delta.thinking ?? '') : ''
        if (!text && !thought) continue
        streamedText += text
        msg.content += text
        msg.reasoning = (msg.reasoning ?? '') + thought
        this.deps.store.save(chat)
        this.emit({ chatId: chat.id, type: 'delta', messageId: msg.id, content: text, reasoning: thought })
      } else if (ev.type === 'result') {
        if (ev.is_error) throw new Error(ev.result || 'Claude Code could not write the summary')
        result = ev.result
      }
    }
    return result ?? streamedText
  }

  /** Summary from Codex: continues its thread (it holds the whole history), read-only and without OctoCoder's tools. */
  private async summarizeWithCodex(
    chat: Chat,
    agent: AgentDefinition,
    settings: Settings,
    msg: CompactionMessage,
    prompt: string,
    signal: AbortSignal
  ): Promise<string> {
    const workspace = path.resolve(expandHome(agent.workspaceDir || settings.workspaceDir))
    const params = { cwd: workspace, model: this.modelFor(chat, agent), ...codexPolicy('plan'), config: { 'features.memories': false } }
    let text = ''
    let failure: string | undefined
    let ended!: () => void
    const completed = new Promise<void>((resolve) => (ended = resolve))
    const client = await CodexClient.start(settings.codexPath, workspace, {
      onNotification: (method, p) => {
        if (method === 'item/agentMessage/delta' || method === 'item/reasoning/summaryTextDelta') {
          const content = method === 'item/agentMessage/delta' ? (p.delta ?? '') : ''
          const thought = content ? '' : (p.delta ?? '')
          text += content
          msg.content += content
          msg.reasoning = (msg.reasoning ?? '') + thought
          this.deps.store.save(chat)
          this.emit({ chatId: chat.id, type: 'delta', messageId: msg.id, content, reasoning: thought })
        } else if (method === 'turn/completed') {
          if (p.turn?.status === 'failed') failure = p.turn.error?.message || 'Codex could not write the summary'
          ended()
        }
      }
    })
    signal.addEventListener('abort', ended)
    try {
      let input = prompt
      let threadId = chat.codexThreadId
      if (threadId) {
        try {
          await client.request('thread/resume', { threadId, excludeTurns: true, ...params })
        } catch (err) {
          if (!/no rollout found|not found/i.test((err as Error).message)) throw err
          threadId = undefined
        }
      }
      if (!threadId) {
        threadId = (await client.request('thread/start', params)).thread.id
        input = `The conversation so far:\n${transcript(chat.messages)}\n\n${prompt}`
      }
      if (signal.aborted) return ''
      await client.request('turn/start', { threadId, input: [{ type: 'text', text: input, text_elements: [] }], effort: chat.effort ?? agent.effort })
      await Promise.race([completed, client.closed])
      if (failure) throw new Error(failure)
      return text
    } finally {
      signal.removeEventListener('abort', ended)
      client.close()
    }
  }

  private async generateTitle(chat: Chat): Promise<void> {
    const firstUser = chat.messages.find((m) => m.role === 'user')
    if (!firstUser) return
    const fallback = firstUser.content.replace(/\s+/g, ' ').trim().slice(0, 48) || (firstUser.images?.length ? 'Image' : DEFAULT_TITLE)
    let title = fallback
    try {
      if (!firstUser.content.trim()) throw new Error('nothing to summarize')
      if (this.harnessFor(chat, this.agentFor(chat)) !== 'openai') throw new Error('no local model for titles')
      const agent = this.agentFor(chat)
      const server = this.serverFor(chat, agent)
      const model = this.serverModel(chat, agent, server)
      // A title is not worth a long wait for a busy model: the timeout covers the wait in line too.
      const signal = AbortSignal.timeout(30000)
      const res = await this.withModelSlot(chat, '', server, model, signal, () => complete({
        ...server,
        signal,
        body: {
          model,
          max_tokens: 24,
          temperature: 0.3,
          chat_template_kwargs: { enable_thinking: false },
          messages: [
            {
              role: 'user',
              content: `Write a short title (2-6 words) for a conversation that starts with the message below. Reply with the title only, no quotes or punctuation at the end.\n\n${firstUser.content.slice(0, 2000)}`
            }
          ]
        }
      }))
      const raw = res.choices?.[0]?.message?.content ?? ''
      const cleaned = raw
        .replace(/<think>[\s\S]*?<\/think>/g, '')
        .replace(/^["'#*\s]+|["'.*\s]+$/g, '')
        .split('\n')[0]
        .slice(0, 60)
      if (cleaned) title = cleaned
    } catch {
      // keep the fallback
    }
    // The user may have renamed or deleted the chat meanwhile.
    if (this.deps.store.get(chat.id) !== chat || chat.title !== DEFAULT_TITLE) return
    chat.title = title
    this.deps.store.saveNow(chat)
    this.emit({ chatId: chat.id, type: 'chat-updated', meta: this.meta(chat) })
  }
}

/** What one streamed model request returned besides the reply text. */
interface StepResult {
  calls: ToolCall[]
  finish?: string | null
  usage?: { prompt: number; completion: number }
  /** The arguments exactly as the model wrote them, by call id. */
  rawArgs: Map<string, string>
}

function isReadOnly(tool: Tool): boolean {
  return tool.readOnly ?? BUILTIN_READ_ONLY.has(tool.name)
}

/** Errors worth retrying: a server hiccup or dropped connection, not a refused connection or a bad request. */
/** How servers say they cannot take images (llama.cpp answers with a 500 for this). */
const IMAGE_REJECTED = /image input is not supported|mmproj|multimodal|does not support (image|vision)|\bvision\b/i

/** How servers say a request does not fit in the model's context (llama.cpp, vLLM, OpenAI and others). */
const CONTEXT_OVERFLOW =
  /exceeds? (the )?(available |maximum )?context|context (length|size|window) (exceeded|is exceeded)|maximum context length|context_length_exceeded|prompt is too long|too many tokens|n_ctx/i

function isContextOverflow(err: unknown): boolean {
  return CONTEXT_OVERFLOW.test(describeError(err))
}

/** Whether there is anything new to summarize: a reply since the last compaction. */
function canCompact(messages: Message[]): boolean {
  return activeHistory(messages).some((m) => m.role === 'assistant' && m.status !== 'streaming' && (!!m.content.trim() || !!m.tool_calls?.length))
}

/**
 * The context window to plan for: the setting, or what the server says it enforces (llama.cpp's /props, or
 * an earlier overflow error), whichever is smaller. 0 = unknown.
 */
async function contextWindowFor(settings: Settings, server: { baseUrl: string; apiKey?: string }): Promise<number> {
  const detected = (await serverContextSize(server)) ?? 0
  const set = settings.contextWindow > 0 ? settings.contextWindow : 0
  return set && detected ? Math.min(set, detected) : set || detected
}

/** Room kept free for the reply, and for the summary when compacting: 15% of the window, 2k to 32k tokens. */
function reserveTokens(window: number): number {
  return Math.min(32_000, Math.max(2048, Math.round(window * 0.15)))
}

/**
 * Whether to compact before the next request: at the automatic compaction percentage, and in any case
 * once the context reaches the window minus the reserve (else the summarizing request would not fit).
 */
function needsCompaction(chat: Chat, settings: Settings, window: number): boolean {
  if (window <= 0 || !canCompact(chat.messages)) return false
  const percent = Math.min(100, settings.autoCompact ?? 0)
  const limit = window - reserveTokens(window)
  const at = percent > 0 ? Math.min(limit, (window * percent) / 100) : limit
  return contextTokens(chat.messages).tokens >= at
}

/**
 * Leaves out the oldest messages (after the first `keep`) until the estimate fits in `budget` tokens, and
 * says so in their place. Never starts on a tool result whose call was left out; the last message stays.
 */
function fitMessages(messages: Record<string, unknown>[], budget: number, keep: number): void {
  const size = (m: Record<string, unknown>) => estimateTokens(JSON.stringify(m))
  let total = messages.reduce((n, m) => n + size(m), 0)
  let dropped = 0
  while (messages.length - keep > 1 && (total > budget || messages[keep].role === 'tool')) {
    total -= size(messages[keep])
    messages.splice(keep, 1)
    dropped++
  }
  if (dropped)
    messages.splice(keep, 0, {
      role: 'user',
      content: `[OctoCoder] The ${dropped} oldest messages of this conversation were left out of this request to fit the model's context. Summarize what is shown.`
    })
}

/** The request for a summary that replaces the conversation so far. */
function summaryPrompt(instructions?: string): string {
  return (
    '[OctoCoder] The conversation so far is about to be replaced by a summary to free up context. Write that summary now. ' +
    'Whoever reads it (you, later) will not see the earlier messages, so it must hold everything needed to carry on seamlessly. ' +
    'Do not call any tools. Reply with the summary only, in Markdown, under these headings:\n' +
    "1. **Request**: what the user asked for, with every explicit requirement and preference (quote them where wording matters). Quote the user's most recent message in full.\n" +
    '2. **Done so far**: what has been done, the decisions made and why.\n' +
    '3. **Files and code**: each file read, created or changed, with what matters about it (paths, function names, short key snippets).\n' +
    '4. **Problems**: errors met and how they were fixed; approaches that did not work.\n' +
    "5. **User feedback**: corrections and answers the user gave.\n" +
    '6. **Current state and next step**: exactly what was being worked on just now, where it stopped, and what comes next. Say if nothing is pending.\n' +
    'If an earlier summary is part of the conversation, carry over what still matters from it. Be complete about facts and brief in wording.' +
    (instructions ? `\n\nThe user asks the summary to focus on: ${instructions}` : '')
  )
}

/** How a compaction's summary is shown to the model, in place of the messages before it. */
function compactionNote(summary: string): string {
  return (
    '[OctoCoder] The earlier part of this conversation was compacted to save context; this summary replaces it. ' +
    'Files may have changed since and their contents are no longer in view, so read a file again before editing it. ' +
    `Pick up from where the summary leaves off.\n\n${summary}`
  )
}

function isTransient(err: unknown): boolean {
  const e = err as Error & { cause?: { code?: string } }
  if (/HTTP (5\d\d|429)\b/.test(e.message ?? '')) return true
  const code = e.cause?.code
  if (code && ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_BODY_TIMEOUT'].includes(code)) return true
  return /terminated|other side closed|socket hang up/i.test(e.message ?? '')
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done)
  })
}

function describeError(err: unknown): string {
  const e = err as Error & { cause?: { code?: string; message?: string } }
  if (e.cause?.code === 'ECONNREFUSED') return 'Could not connect to the model server (connection refused). Is it running?'
  if (e.cause?.code === 'ETIMEDOUT' || e.cause?.code === 'EHOSTUNREACH')
    return 'Could not reach the model server. Check the base URL in Settings.'
  if (e.message === 'fetch failed' && e.cause?.message) return `Could not reach the model server: ${e.cause.message}`
  return e.message || String(err)
}

/** The agent's prompt with placeholders filled in, plus the workspace's AGENTS.md files. */
export function renderSystemPrompt(agent: AgentDefinition, settings: Settings, extra = ''): string {
  const workspace = path.resolve(expandHome(agent.workspaceDir || settings.workspaceDir))
  const prompt = agent.systemPrompt
    .replaceAll('{{date}}', new Date().toLocaleDateString('en-US', { dateStyle: 'full' }))
    .replaceAll('{{workspace}}', workspace)
    .replaceAll('{{os}}', `${os.type()} ${os.release()} (${process.arch})`)
    .replaceAll('{{agent}}', agent.name)
  return (agent.readAgentsMd === false ? prompt : prompt + formatAgentsMd(readAgentsMd(workspace))) + extra
}

/** Converts stored chat history into the OpenAI chat format. */
function buildApiMessages(
  chat: Chat,
  agent: AgentDefinition,
  settings: Settings,
  memory: string,
  images: ImageStore,
  sendImages = true,
  /** Cut tool results to this many characters (0 = keep them whole). */
  toolChars = 0,
  /** The agent can delegate: give the pictures' paths, so it can hand them over. */
  sharePaths = false
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  const system = renderSystemPrompt(agent, settings, memory).trim()
  if (system) out.push({ role: 'system', content: system })

  /** Message content with pictures: text first, then one image part per picture. */
  const withImages = (text: string, refs: ImageRef[]): string | unknown[] => {
    if (!sendImages) {
      const note = `[${refs.length === 1 ? 'an image' : `${refs.length} images`} not shown: the model server cannot read images]`
      return text ? `${text}\n${note}` : note
    }
    const parts: unknown[] = []
    if (text) parts.push({ type: 'text', text })
    for (const ref of refs) {
      const url = images.dataUrl(ref.id)
      parts.push(url ? { type: 'image_url', image_url: { url } } : { type: 'text', text: `[image ${ref.name ?? ref.id} is no longer available]` })
    }
    return parts
  }

  // Chat servers only take pictures in user messages, so a tool's pictures are sent in a user message
  // right after the tool results of that step (the tool messages must stay together).
  let toolImages: Array<{ tool: string; refs: ImageRef[] }> = []
  const flushToolImages = () => {
    if (!toolImages.length || !sendImages) return void (toolImages = [])
    const parts: unknown[] = []
    for (const { tool, refs } of toolImages) {
      const label = `[OctoCoder] ${refs.length === 1 ? 'Image' : `${refs.length} images`} returned by the ${tool} tool:`
      const paths = sharePaths ? `\n${imagePaths(refs, images)}` : ''
      parts.push({ type: 'text', text: label + paths }, ...(withImages('', refs) as unknown[]))
    }
    out.push({ role: 'user', content: parts })
    toolImages = []
  }

  // A compaction's summary stands in for everything before it.
  for (const m of chat.messages.slice(Math.max(0, lastCompaction(chat.messages)))) {
    if (m.role !== 'tool') flushToolImages()
    if (m.role === 'compaction') {
      if (m.status === 'done') out.push({ role: 'user', content: compactionNote(m.content) })
    } else if (m.role === 'user') {
      const text = userText(m, sharePaths ? images : undefined)
      out.push({ role: 'user', content: m.images?.length ? withImages(text, m.images) : text })
    } else if (m.role === 'notice') {
      out.push({ role: 'user', content: `[OctoCoder notice] ${m.content}` })
    } else if (m.role === 'assistant') {
      if (m.status === 'streaming') continue // the message being generated right now
      const hasCalls = !!m.tool_calls?.length
      if (!m.content && !hasCalls) continue // empty, failed or stopped before any output
      out.push({
        role: 'assistant',
        content: m.content,
        ...(hasCalls ? { tool_calls: m.tool_calls!.map(({ id, type, function: f }) => ({ id, type, function: f })) } : {})
      })
    } else {
      const attached = m.images?.length && !sendImages ? '\n[The image this tool returned is not shown: the model server cannot read images.]' : m.images?.length ? `\n[${m.images.length === 1 ? 'The image is' : `The ${m.images.length} images are`} attached in the next message.]` : ''
      const content = toolChars > 0 ? truncate(m.content, toolChars) : m.content
      // Pictures the model cannot see can still be handed to an agent that can.
      const hidden = sharePaths && !sendImages && m.images?.length ? `\n${imagePaths(m.images, images)}` : ''
      out.push({ role: 'tool', tool_call_id: m.tool_call_id, content: (content || '(no output)') + attached + hidden })
      if (m.images?.length) toolImages.push({ tool: m.name, refs: m.images })
    }
  }
  flushToolImages()
  return out
}

/** Pictures in a request body, to tell whether a failure may be caused by them. */
function countImages(messages: unknown): number {
  let n = 0
  for (const m of (Array.isArray(messages) ? messages : []) as Array<{ content?: unknown }>) {
    if (Array.isArray(m.content)) n += m.content.filter((p) => (p as { type?: string })?.type === 'image_url').length
  }
  return n
}

/** Estimated prompt size of a request. Pictures count a fixed amount instead of their base64 length. */
function estimateRequestTokens(body: Record<string, unknown>): number {
  const json = JSON.stringify(body.messages, (_k, v) => (typeof v === 'string' && v.startsWith('data:image/') ? '' : v))
  return estimateTokens(json + JSON.stringify(body.tools ?? '')) + estimateTokens('x'.repeat(IMAGE_CHARS)) * countImages(body.messages)
}

/** The name a tool is served to a CLI under: the API limits "mcp__octo__<name>" to 64 characters. */
function bridgedName(name: string, index: number): string {
  const max = 64 - OCTO_MCP_PREFIX.length
  return name.length <= max ? name : `${name.slice(0, max - 4)}_${index}`
}

/** A Codex item that is a tool call, as the name and arguments its card shows. */
function codexCall(item: CodexItem): { name: string; args: Record<string, unknown> } | undefined {
  switch (item.type) {
    case 'commandExecution':
      return { name: 'shell', args: { command: item.command } }
    case 'fileChange':
      return { name: 'apply_patch', args: { path: (item.changes ?? []).map((c) => c.path).join(', ') || undefined } }
    case 'mcpToolCall':
      return {
        name: item.server === PERMISSION_SERVER_NAME ? `${OCTO_MCP_PREFIX}${item.tool}` : `mcp__${item.server}__${item.tool}`,
        args: (item.arguments ?? {}) as Record<string, unknown>
      }
    case 'webSearch':
      return { name: 'web_search', args: { query: item.query } }
    case 'imageView':
      return { name: 'view_image', args: { path: item.path } }
  }
}

/** What a finished Codex tool call returned. */
function codexResult(item: CodexItem): { text: string; failed: boolean; images: Array<{ mimeType: string; data: string }> } {
  const parts = item.result?.content ?? []
  const images = parts.flatMap((c) => (c.type === 'image' && c.data ? [{ mimeType: c.mimeType ?? 'image/png', data: c.data }] : []))
  let text = item.error?.message ?? parts.map((c) => c.text ?? '').filter(Boolean).join('\n')
  if (item.type === 'commandExecution') {
    text = item.aggregatedOutput ?? ''
    if (item.exitCode) text = `${text}${text.endsWith('\n') || !text ? '' : '\n'}Exit code ${item.exitCode}`
  } else if (item.type === 'fileChange') text = item.status === 'completed' ? 'Applied.' : 'The changes were not applied.'
  else if (item.type === 'webSearch') text = 'Searched.'
  return { text, images, failed: item.status === 'failed' || item.status === 'declined' || !!item.error }
}

/** Codex's file changes as one diff: it sends the whole text for new and deleted files, hunks for edits. */
function codexDiff(changes: CodexFileChange[]): string {
  return changes
    .map((c) => {
      const moved = c.kind.type === 'update' ? c.kind.move_path : undefined
      const head = `--- ${c.path}\n+++ ${moved || c.path}\n`
      if (c.kind.type === 'update') return head + c.diff.replace(/\n$/, '')
      const sign = c.kind.type === 'add' ? '+' : '-'
      return `${head}@@ @@\n${c.diff.replace(/\n$/, '').split('\n').map((l) => sign + l).join('\n')}`
    })
    .join('\n')
}

/** The named properties of an object that have a value. */
function pickDefined(from: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.flatMap((k) => (from[k] === undefined || from[k] === null ? [] : [[k, from[k]]])))
}

/** Claude Code loads MCP tools on demand: name OctoCoder's, so the model knows they are there. */
function appToolsNote(names: string[]): string {
  if (!names.length) return ''
  return (
    '\n\nOctoCoder also gives you these tools, from the app and its MCP servers. Use them for what your built-in tools cannot do, such as driving a browser:\n' +
    names.map((n) => `${OCTO_MCP_PREFIX}${n}`).join(', ')
  )
}

/**
 * Tells a Claude Code agent which agents it can hand tasks to. Claude Code loads MCP tools on demand, so
 * without this the model may never look for them.
 */
function delegationNote(delegates: Tool[], agents: AgentDefinition[]): string {
  if (!delegates.length) return ''
  const lines = delegates.map((t) => {
    const sub = agents.find((a) => a.id === t.agentId)
    return `- ${OCTO_MCP_PREFIX}${t.name}: ${sub?.name ?? t.agentId}${sub?.description ? ` (${sub.description})` : ''}`
  })
  return (
    '\n\nOther agents you can delegate tasks to. Each is a tool; call it with a complete, self-contained "task" (the agent works in its own chat and cannot see this conversation) and you get its final answer. Use these instead of any built-in sub-agent tool:\n' +
    lines.join('\n')
  )
}

/** Earlier turns as plain text, to seed a fresh CLI session. */
function transcript(messages: Message[], images?: ImageStore): string {
  return activeHistory(messages)
    .map((m) => {
      if (m.role === 'compaction') return m.status === 'done' ? `Summary of the earlier conversation:\n${m.content}` : ''
      if (m.role === 'user') {
        const pics = m.images?.length ? ` [${m.images.length} image${m.images.length === 1 ? '' : 's'} attached, no longer available]` : ''
        const files = images ? [m.images?.length ? imagePaths(m.images, images) : '', documentsNote(m.documents)].filter(Boolean) : []
        return [`User: ${m.content}${pics}`, ...files].join('\n')
      }
      if (m.role === 'assistant' && m.content.trim()) return `Assistant: ${m.content.trim()}`
      return ''
    })
    .filter(Boolean)
    .join('\n\n')
}

/** What the model reads for a user message: the text, then attached PDFs, then the skills the user picked. */
function userText(m: UserMessage, images?: ImageStore): string {
  const pictures = images && m.images?.length ? `Attached images:\n${imagePaths(m.images, images)}` : ''
  return [m.content, pictures, documentsNote(m.documents), m.skillText].filter(Boolean).join('\n\n')
}

/** One "- name: path" line per stored picture. */
function imagePaths(refs: ImageRef[], images: ImageStore): string {
  return refs
    .flatMap((ref) => {
      const file = images.pathOf(ref.id)
      return file ? [`- ${ref.name ?? 'image'}: ${file}`] : []
    })
    .join('\n')
}
