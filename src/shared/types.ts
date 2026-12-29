// Types shared by the main process, preload bridge and renderer.

import type { MenuCommand, MenuState } from './menu'

export interface ToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export type AssistantStatus = 'streaming' | 'done' | 'stopped' | 'error'
export type ToolStatus =
  | 'pending'
  | 'awaiting-approval'
  /** The tool asked the user a question and waits for the answer. */
  | 'awaiting-input'
  | 'running'
  | 'done'
  | 'error'
  | 'denied'
  | 'cancelled'

/** How hard the model should think. Unset = the model's / Claude Code's default. */
export const THINKING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type ThinkingEffort = (typeof THINKING_EFFORTS)[number]

/** An image kept on disk next to the chat files (see main/images.ts); messages only hold this reference. */
export interface ImageRef {
  id: string
  mimeType: string
  /** File name the user attached, if any. */
  name?: string
}

/** An image on its way in: picked, dropped or pasted by the user. `data` is base64 without a "data:" prefix. */
export interface ImageUpload {
  name?: string
  mimeType: string
  data: string
}

/** A PDF attached to a message: kept as a file the agent reads with read_pdf. */
export interface DocumentRef {
  name: string
  path: string
}

/** The type of a PDF in an upload (PDFs travel in the same list as images). */
export const PDF_MIME = 'application/pdf'

/** Image types the app accepts (the ones models and Claude Code can read). */
export const IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const
/** Most images in one message. */
export const MAX_IMAGES_PER_MESSAGE = 8
/** Largest image file accepted, before it is shrunk. */
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024

export interface UserMessage {
  id: string
  role: 'user'
  content: string
  /** Images attached to the message. */
  images?: ImageRef[]
  /** PDF files attached to the message. */
  documents?: DocumentRef[]
  /** Skills the user picked for this message (shown under it). */
  skills?: string[]
  /** What the model gets after the text for those skills: their instructions, as they were when sent. */
  skillText?: string
  createdAt: number
}

export interface SkillInfo {
  name: string
  description: string
}

export interface AssistantMessage {
  id: string
  role: 'assistant'
  content: string
  reasoning: string
  tool_calls?: ToolCall[]
  status: AssistantStatus
  error?: string
  usage?: TokenUsage
  createdAt: number
}

export interface ToolMessage {
  id: string
  role: 'tool'
  tool_call_id: string
  name: string
  /** Raw JSON arguments string as produced by the model. */
  args: string
  content: string
  /** Images the tool returned (an image file it read, a screenshot from an MCP server...). */
  images?: ImageRef[]
  status: ToolStatus
  /** For agent tools: the chat where the delegated agent is working. */
  childChatId?: string
  /** The question the tool is asking the user (while status is "awaiting-input", and kept afterwards). */
  question?: UserQuestion
  /** When an unanswered question is answered automatically (ms since epoch), if the agent has a question timeout. */
  questionDeadline?: number
  /** Unified diff of the change this call makes (shown before approval, kept afterwards). */
  diff?: string
  createdAt: number
}

/** A note from OctoCoder itself (budget reached, retry, undo...). Shown in the chat and sent to the model as a user message. */
export interface NoticeMessage {
  id: string
  role: 'notice'
  level: 'info' | 'warning'
  content: string
  createdAt: number
}

/**
 * A summary of the conversation before it. When talking to the model it stands in for every earlier
 * message (those stay in the chat for the user to read), so a long chat fits in the context again.
 */
export interface CompactionMessage {
  id: string
  role: 'compaction'
  /** The summary (streamed in while status is "running"). */
  content: string
  /** What the model thought while writing the summary. */
  reasoning?: string
  status: 'running' | 'done' | 'error' | 'stopped'
  error?: string
  /** Started by OctoCoder because the context was nearly full, not by the user. */
  auto?: boolean
  /** What the user asked the summary to focus on (/compact <instructions>). */
  instructions?: string
  /** Context size just before compacting (estimated). */
  tokensBefore?: number
  /** Tokens used by the summarizing request. */
  usage?: TokenUsage
  createdAt: number
}

export type Message = UserMessage | AssistantMessage | ToolMessage | NoticeMessage | CompactionMessage

/** How far the model server has read a request's prompt before it starts answering (llama.cpp reports it). */
export interface PromptProgress {
  /** Prompt tokens in all. */
  total: number
  /** Tokens it could reuse from its cache (no need to read them again). */
  cache: number
  /** Tokens done so far, the cached ones included. */
  processed: number
  /** Time spent reading so far, in ms. */
  timeMs: number
}

/** Share of the prompt read so far, 0 to 1, counting only the tokens that had to be read (not the cached ones). */
export function promptShare(p: PromptProgress): number {
  const todo = p.total - p.cache
  if (todo <= 0) return 1
  return Math.min(1, Math.max(0, (p.processed - p.cache) / todo))
}

/** Tokens used by one model request (as reported by the server, or estimated). */
export interface TokenUsage {
  prompt: number
  completion: number
  estimated?: boolean
}

export interface Chat {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  /** Agent that answers in this chat; the default agent when unset. */
  agentId?: string
  /** Set on chats created when another agent delegated a task. */
  parentId?: string
  /** Set on chats created by an automation run. */
  automationId?: string
  /** Claude Code session to resume, for agents that use the Claude Code harness. */
  claudeSessionId?: string
  /** Codex thread to resume, for agents that use the Codex harness. */
  codexThreadId?: string
  /** Hash of the instructions the Codex thread last received: it keeps them, so changes are sent again. */
  codexInstructions?: string
  /** The Codex thread was started with Codex's own tools switched off. An older one is not resumed: its history still lists them. */
  codexToolsOff?: boolean
  /** Thinking effort for this chat's replies. */
  effort?: ThinkingEffort
  /** Model for this chat's replies; the agent's / default model when unset. */
  model?: string
  /** Provider override for this chat; the agent's harness when unset. */
  harness?: AgentHarness
  /** Model server override for this chat (harness "openai"); the agent's server when unset. */
  server?: string
  /** Restore points: the workspace as it was before a turn changed it. */
  checkpoints?: Checkpoint[]
  /** Hidden from the chat list (shown under "Archived"). Delegated chats follow their parent. */
  archived?: boolean
  /** Notes and knowledge graph the agent keeps for this chat only. */
  knowledge?: ChatKnowledge
  messages: Message[]
}

export interface KnowledgeEntity {
  name: string
  type?: string
  facts: string[]
}

export interface KnowledgeRelation {
  from: string
  relation: string
  to: string
}

export type KnowledgeNodeKind = 'goal' | 'intent' | 'fact' | 'finding' | 'note'
export type KnowledgeNodeState = 'open' | 'running' | 'done' | 'blocked' | 'dropped'
export type KnowledgeRelationKind = 'spawns' | 'derived_from' | 'yields' | 'proves'

/** A node of the exploration graph. goals and intents have a state; `entities` anchor it to the entity graph. */
export interface KnowledgeNode {
  id: number
  kind: KnowledgeNodeKind
  text: string
  state?: KnowledgeNodeState
  entities?: string[]
  createdAt: number
}

export interface KnowledgeEdge {
  from: number
  rel: KnowledgeRelationKind
  to: number
}

/**
 * What an agent saved in one chat, as two linked graphs: an entity graph (entities + relations) and an
 * exploration graph (typed nodes + edges, anchored to entities). No size limit.
 */
export interface ChatKnowledge {
  entities: KnowledgeEntity[]
  relations: KnowledgeRelation[]
  nodes: KnowledgeNode[]
  edges: KnowledgeEdge[]
  nextId: number
}

/** The workspace's state just before the first change made while answering one user message. */
export interface Checkpoint {
  id: string
  /** The user message whose turn this checkpoint precedes. */
  messageId: string
  createdAt: number
  workspace: string
  /** "git": a snapshot of the whole repository. "files": copies of the files our tools changed. */
  kind: 'git' | 'files'
  /** Number of files copied (kind "files", or files outside the repository). */
  files: number
  /** Some changes (shell commands) cannot be undone because the workspace is not a git repository. */
  partial?: boolean
}

/** A message written while the chat was working, sent once the current task is done. */
export interface QueuedMessage {
  id: string
  text: string
  /** How many images and PDFs go with it. */
  attachments: number
  skills?: string[]
}

export interface ChatMeta {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  agentId?: string
  parentId?: string
  automationId?: string
  effort?: ThinkingEffort
  model?: string
  harness?: AgentHarness
  server?: string
  archived?: boolean
  running: boolean
  /** A tool call in this chat is waiting for the user's approval or answer. */
  awaitingApproval: boolean
  /** Messages waiting for their turn, next first. Kept in memory only. */
  queued?: QueuedMessage[]
}

export type ToolApprovalMode = 'ask' | 'auto'

export interface ToolPermission {
  enabled: boolean
  autoApprove: boolean
}

/** An OpenAI-compatible model server (llama.cpp, Ollama, vLLM, LM Studio, a hosted API...). */
export interface ModelServer {
  /** Stable id, referenced by agents (`server:` in their file) and chats. Kept when the server is renamed. */
  id: string
  name: string
  baseUrl: string
  apiKey: string
  /** Model used on this server when the agent or chat does not name one. */
  model: string
}

export interface Settings {
  /** The model servers agents can run on. */
  servers: ModelServer[]
  /** Server for agents and chats that do not choose one; CLAUDE_CODE_ID or CODEX_ID makes that CLI the default. */
  defaultServerId: string
  temperature: number
  /**
   * How many agents may send requests to the same model at once (model server only); the rest wait
   * their turn. 0 = unlimited. modelAgentLimits overrides it per model id.
   */
  maxAgentsPerModel: number
  /** Per-model override of maxAgentsPerModel, by model id. 0 = unlimited for that model. */
  modelAgentLimits: Record<string, number>
  /** Default limits for one reply's tool loop; agents can override them. */
  budget: Budget
  /** The model's context window in tokens, for the usage meter and automatic compacting (0 = unknown). */
  contextWindow: number
  /**
   * Compact the conversation (replace it with a summary) when the context reaches this percentage of the
   * context window. 0 = never automatically. Needs contextWindow.
   */
  autoCompact: number
  workspaceDir: string
  /** Where the agent's web browser opens: its own window, or docked to the right of the chat in the main window. */
  browserPlacement: 'window' | 'side'
  /** Width of the docked browser in pixels (the divider next to it changes it). */
  browserDockWidth: number
  showReasoning: boolean
  tools: Record<string, Partial<ToolPermission>>
  /** Folder of TypeScript tool files. */
  toolsDir: string
  /** Agent skills: one folder with a SKILL.md for each. */
  skillsDir: string
  /** Folder of MCP server config files (.json). */
  mcpConfigDir: string
  /** Folder where chat history is saved (one .json file per chat). */
  chatsDir: string
  /** Folder of agent definitions (one .md file per agent). */
  agentsDir: string
  /** Folder of automation definitions (one .json file per automation). */
  automationsDir: string
  /** Folder of agent memories (one .md file per agent). */
  memoryDir: string
  /** Agent used for new chats. */
  defaultAgentId: string
  /** Local port for automation webhooks (bound to 127.0.0.1). */
  webhookPort: number
  /** Path to the Claude Code CLI; "claude" (from PATH) when empty. */
  claudePath: string
  /** Path to the Codex CLI; "codex" (from PATH) when empty. */
  codexPath: string
  /** When Claude Code or Codex reaches its usage limit, wait for the reset and go on by itself. */
  claudeAutoContinue: boolean
  /** Check for new versions every few hours and download them; they install when the app quits or restarts. */
  autoUpdate: boolean
  /** The welcome screen's setup has been finished or skipped. */
  setupComplete: boolean
}

/** defaultServerId when Claude Code is the default; never a model server's id. */
export const CLAUDE_CODE_ID = 'claude-code'
/** defaultServerId when Codex is the default. */
export const CODEX_ID = 'codex'

/** What runs agents that choose neither a harness nor a server. */
export function defaultHarness(settings: Pick<Settings, 'defaultServerId'>): AgentHarness {
  const id = settings.defaultServerId
  return id === CLAUDE_CODE_ID ? 'claude-code' : id === CODEX_ID ? 'codex' : 'openai'
}

/** What runs an agent: its own harness, a model server when it names one, else the default. */
export function agentHarness(agent: Pick<AgentDefinition, 'harness' | 'server'> | undefined, settings: Pick<Settings, 'defaultServerId'>): AgentHarness {
  return agent?.harness ?? (agent?.server ? 'openai' : defaultHarness(settings))
}

/** Whether a CLI (Claude Code, Codex) answers to `--version`. */
export interface CliStatus {
  ok: boolean
  version?: string
  error?: string
}

/** One limit of a CLI's plan. */
export interface PlanUsageWindow {
  kind: 'session' | 'week'
  /** Set on a weekly limit that counts one model only. */
  model?: string
  /** Percent used, 0 to 100. */
  used: number
  /** When it starts over, as the CLI words it. */
  resets?: string
}

export interface PlanUsage {
  windows: PlanUsageWindow[]
  /** Why there are no numbers. */
  error?: string
}

/** A server by id; an unknown or missing id means the default server (or the first one). */
export function resolveServer(settings: Pick<Settings, 'servers' | 'defaultServerId'>, id?: string): ModelServer | undefined {
  const servers = settings.servers ?? []
  return (
    (id ? servers.find((s) => s.id === id) : undefined) ??
    servers.find((s) => s.id === settings.defaultServerId) ??
    servers[0]
  )
}

/** A new server id from its name, unlike the ids in `taken`. */
export function serverIdFor(name: string, taken: string[]): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'server'
  let id = base
  for (let n = 2; taken.includes(id) || id === CLAUDE_CODE_ID || id === CODEX_ID; n++) id = `${base}-${n}`
  return id
}

export type UpdateStatus = 'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'ready' | 'installing' | 'error'

export interface UpdateState {
  /** The running version, as in package.json. */
  currentVersion: string
  status: UpdateStatus
  /** Whether this copy can install the update itself; if not, the release page is offered. */
  canInstall: boolean
  /** The newer release, when there is one. */
  latest?: { version: string; url: string; notes: string; publishedAt?: string }
  /** Download progress, 0 to 1. */
  progress?: number
  error?: string
  /** When the last check finished (ms). */
  checkedAt?: number
}

/** Limits for one reply. 0 = unlimited. When one is reached the model is asked to wrap up. */
export interface Budget {
  /** Model requests (a request that calls tools and the next one count as 2). */
  steps: number
  /** Tool calls in total. */
  toolCalls: number
  /** Tokens the model may generate in total. */
  outputTokens: number
  /** Wall-clock minutes, not counting time spent waiting for the user. */
  minutes: number
}

export const BUDGET_FIELDS: { key: keyof Budget; label: string; hint: string }[] = [
  { key: 'steps', label: 'Max steps', hint: 'model requests per reply' },
  { key: 'toolCalls', label: 'Max tool calls', hint: 'per reply' },
  { key: 'outputTokens', label: 'Max output tokens', hint: 'generated per reply' },
  { key: 'minutes', label: 'Max minutes', hint: 'not counting waits for you' }
]

/** What runs an agent's turns: the OpenAI-compatible server, or the Claude Code or Codex CLI. */
export type AgentHarness = 'openai' | 'claude-code' | 'codex'

/** How a CLI harness is called in the interface. */
export const CLI_NAMES = { 'claude-code': 'Claude Code', codex: 'Codex' } as const

/** A model a CLI offers. */
export interface CliModel {
  id: string
  label: string
}

/** Models offered for the Claude Code harness (any other id typed in an agent file also works). */
export const CLAUDE_MODELS = [
  { id: 'claude-fable-5-2', label: 'Fable 5.2' },
  { id: 'claude-opus-5-5', label: 'Opus 5.5' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5' }
] as const

export const CLAUDE_PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'bypassPermissions'] as const
export type ClaudePermissionMode = (typeof CLAUDE_PERMISSION_MODES)[number]

/** An agent: a system prompt plus the model, tools and other agents it may use. */
export interface AgentDefinition {
  /** File name without .md; letters, digits, "-" and "_". */
  id: string
  name: string
  /** What the agent is for. Shown to other agents that can delegate to it. */
  description: string
  systemPrompt: string
  /** Overrides the default model (the server's own, or the CLI's). */
  model?: string
  /** Model server id (harness "openai"); the default server when unset or gone. */
  server?: string
  temperature?: number
  /** Overrides the default workspace folder. */
  workspaceDir?: string
  /** Overrides parts of the default budget. */
  budget?: Partial<Budget>
  /** When a limit is reached (or the agent gets stuck), ask the model for a final summary (default true). False stops silently. */
  summarize?: boolean
  /** What happens when the user does not answer a question the agent asked (default: wait forever). */
  questionTimeout?: QuestionTimeout
  /** Keep notes between conversations with the remember/forget tools (default true). */
  memory?: boolean
  /** Keep notes and a searchable knowledge graph for each chat (default true). */
  knowledge?: boolean
  /** Names of the skills (Settings → Skills folder) the agent may use; unset: all of them, empty: none. */
  skills?: string[]
  /** Allowed tool names ("*" wildcards allowed, e.g. "mcp__github__*"). Unset = every enabled tool. */
  tools?: string[]
  /** Per-tool approval for this agent, overriding Settings → Tools: ask before every call, or run without asking. */
  toolApproval?: Record<string, ToolApprovalMode>
  /** Ids of agents this agent can delegate tasks to. */
  agents?: string[]
  /** Add AGENTS.md files from the workspace to the system prompt (default true). */
  readAgentsMd?: boolean
  /**
   * "claude-code" runs the agent through the Claude Code CLI and "codex" through the Codex CLI, both with only
   * OctoCoder's tools, MCP servers and delegation. Default "openai".
   */
  harness?: AgentHarness
  /** Default thinking effort for this agent's chats; a chat can override it. */
  effort?: ThinkingEffort
  /** CLI harnesses: what may run without asking (default "default"); acceptEdits covers edits in the workspace. */
  permissionMode?: ClaudePermissionMode
}

export interface AgentsState {
  dir: string
  agents: AgentDefinition[]
  errors: FileError[]
}

export type AutomationTrigger =
  | { type: 'interval'; minutes: number }
  /** Every day at HH:MM local time, optionally only on some weekdays (0 = Sunday). */
  | { type: 'daily'; time: string; days?: number[] }
  /** POST http://127.0.0.1:<webhookPort>/hooks/<id>?token=<secret> */
  | { type: 'webhook'; secret: string }

export interface AutomationDefinition {
  /** File name without .json. */
  id: string
  name: string
  enabled: boolean
  agentId: string
  /** Message sent to the agent. Placeholders: {{date}}, {{lastRun}}, {{payload}}. */
  prompt: string
  trigger: AutomationTrigger
  /** "new": a new chat per run. "same": keep appending to one chat. */
  chatMode: 'new' | 'same'
}

export interface AutomationRunRecord {
  at: number
  chatId?: string
  status: 'started' | 'skipped' | 'error'
  reason?: string
}

export interface AutomationStatus {
  id: string
  running: boolean
  lastRun?: number
  nextRun?: number
  /** Most recent runs, newest first. */
  history: AutomationRunRecord[]
}

export interface AutomationsState {
  dir: string
  automations: AutomationDefinition[]
  errors: FileError[]
  status: AutomationStatus[]
  /** Base URL of the webhook server, or the reason it is not running. */
  webhookUrl?: string
  webhookError?: string
}

export interface LspState {
  /** The lsp.json that configures the language servers. */
  file: string
  servers: Array<{
    id: string
    label: string
    command: string
    extensions: string[]
    install?: string
    /** Built into OctoCoder; the others were added to lsp.json by the user. */
    supported: boolean
    enabled: boolean
    installed: boolean
  }>
  /** Why lsp.json could not be read. */
  error?: string
}

export interface ToolInfo {
  name: string
  description: string
  defaults: ToolPermission
  /** MCP server name, for MCP tools. */
  server?: string
  /** Source file in the tools folder, for TypeScript tools. */
  file?: string
  /** Agent id, for tools that delegate to another agent. */
  agentId?: string
}

export interface FileError {
  file: string
  message: string
}

export interface ToolsState {
  dir: string
  tools: ToolInfo[]
  /** Tool files that failed to load. */
  errors: FileError[]
}

export interface McpServerConfig {
  /** Transport. Inferred when omitted: `command` means stdio, `url` means Streamable HTTP. */
  type?: 'stdio' | 'http' | 'sse'
  // stdio
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  // http / sse
  url?: string
  headers?: Record<string, string>
  /**
   * OAuth for remote servers. Used automatically when the server asks for it (HTTP 401), unless
   * an Authorization header is set. Pass settings for a pre-registered client, or false to turn it off.
   */
  oauth?: McpOAuthConfig | false
  /** Skip connecting to this server. */
  disabled?: boolean
  /** Run this server's tools without asking: true for all, or a list of tool names. */
  autoApprove?: boolean | string[]
}

export interface McpOAuthConfig {
  /** Pre-registered client ID. Omit to register dynamically (most servers, e.g. Linear). */
  clientId?: string
  clientSecret?: string
  /** Scopes to request. Defaults to what the server asks for. */
  scope?: string
  /** Fixed loopback port for the redirect URI http://127.0.0.1:<port>/callback (for pre-registered clients). */
  callbackPort?: number
}

export interface McpServerEntry {
  name: string
  /** Config file the server is defined in. */
  file: string
  config: McpServerConfig
}

export interface McpState {
  dir: string
  servers: McpServerEntry[]
  /** Config files that could not be read. */
  errors: FileError[]
  status: McpServerStatus[]
}

export type McpServerState =
  | 'disabled'
  | 'connecting'
  | 'connected'
  | 'error'
  /** The server wants an OAuth sign-in before it can connect. */
  | 'needs-auth'
  /** Waiting for the user to finish signing in in the browser. */
  | 'authorizing'

export interface McpServerStatus {
  name: string
  transport: 'stdio' | 'http' | 'sse'
  state: McpServerState
  error?: string
  serverName?: string
  serverVersion?: string
  tools: Array<{ name: string; description?: string }>
  /** OAuth applies to this server (remote, no Authorization header, not turned off). */
  oauth?: boolean
  /** OAuth tokens are stored for this server. */
  signedIn?: boolean
}

/** allow: this call only. chat: this tool, for the rest of this chat (until the app restarts). always: from now on. */
export type ApprovalDecision = 'allow' | 'deny' | 'chat' | 'always'

/** A question an agent asks the user through the ask_user tool. */
export type UserQuestion =
  | { kind: 'text'; question: string; placeholder?: string; multiline?: boolean }
  /** Pick any number of options (checkboxes), plus an optional free-text "Other". */
  | { kind: 'multiple'; question: string; options: string[] }
  /** Pick exactly one option (radio buttons), plus an optional free-text "Other". */
  | { kind: 'select'; question: string; options: string[] }

/** Answer a question on the user's behalf after they stay silent for `seconds`. */
export interface QuestionTimeout {
  enabled: boolean
  seconds: number
  /** Given to the agent as the answer. */
  response: string
}

export const DEFAULT_QUESTION_TIMEOUT: QuestionTimeout = {
  enabled: false,
  seconds: 120,
  response:
    'The user did not answer in time. Continue with your best judgment, pick the most reasonable option, and say which assumption you made.'
}

/** The user's answer. Choice questions fill `selected` and/or `other`; text questions fill `text`. */
export interface QuestionAnswer {
  text?: string
  selected?: string[]
  /** What the user typed in the "Other" field. */
  other?: string
  /** True when this is the automatic response after the question timed out. */
  timedOut?: boolean
}

export type ChatEvent =
  | { chatId: string; type: 'run-start' }
  | { chatId: string; type: 'run-end'; error?: string }
  | { chatId: string; type: 'message-added'; message: Message }
  | { chatId: string; type: 'message-updated'; message: Message }
  | { chatId: string; type: 'delta'; messageId: string; content: string; reasoning: string }
  /** The model server is reading the prompt for this message (llama.cpp only): not stored, only shown. */
  | { chatId: string; type: 'prompt-progress'; messageId: string; progress: PromptProgress }
  /** The request for this message waits for a free slot on its model (see maxAgentsPerModel); `ahead` null: it got one. */
  | { chatId: string; type: 'model-wait'; messageId: string; model: string; server?: string; ahead: number | null }
  | { chatId: string; type: 'chat-updated'; meta: ChatMeta }
  | { chatId: string; type: 'checkpoint'; checkpoint: Checkpoint }
  | { chatId: string; type: 'knowledge'; knowledge: ChatKnowledge }

export interface RewindResult {
  chat: Chat
  /** What was restored, e.g. "Restored 3 files, removed 1". */
  summary: string
  /** The rewound user message's text (mode "both"), to put back in the composer. */
  draft?: string
  /** The rewound user message's images (mode "both"), to put back in the composer. */
  draftImages?: ImageUpload[]
}

/** Using OctoCoder from a web browser (Settings → General). Only the desktop app can change it. */
export interface WebAccess {
  enabled: boolean
  /** Also reachable from other devices on the network, not only this computer. */
  lan: boolean
  port: number
}

export interface WebAccessState extends WebAccess {
  /** Addresses that sign in by themselves (they carry the token), while running. */
  urls: string[]
  error?: string
}

export interface OctoApi {
  getWebAccess(): Promise<WebAccessState>
  setWebAccess(patch: Partial<WebAccess>): Promise<WebAccessState>
  /** A new token: browsers that are signed in are signed out. */
  resetWebToken(): Promise<WebAccessState>
  platform: string
  listChats(): Promise<ChatMeta[]>
  getChat(id: string): Promise<Chat | null>
  createChat(agentId?: string): Promise<ChatMeta>
  setChatAgent(chatId: string, agentId: string): Promise<ChatMeta | null>
  /** Sets the chat's thinking effort; undefined restores the default. */
  setChatEffort(chatId: string, effort: ThinkingEffort | undefined): Promise<ChatMeta | null>
  /** Sets the chat's provider and model; undefined harness/server keep the agent's, undefined model the default. */
  setChatModel(chatId: string, harness: AgentHarness | undefined, model: string | undefined, server?: string): Promise<ChatMeta | null>
  deleteChat(id: string): Promise<void>
  /** Moves a chat (with the chats of agents it delegated to) in or out of the archive. Fails while it is running. */
  archiveChat(id: string, archived: boolean): Promise<ChatMeta | null>
  renameChat(id: string, title: string): Promise<ChatMeta | null>
  /** Sends a message, optionally with images (picked, dropped or pasted). Needs text or at least one image. */
  /** Sends a message, or queues it when the chat is working. */
  send(chatId: string, text: string, images?: ImageUpload[], skills?: string[]): Promise<void>
  unqueue(chatId: string, queuedId: string): Promise<void>
  /** Sends the next queued message of an idle chat (the queue pauses after Stop or an error). */
  resumeQueue(chatId: string): Promise<void>
  /** The skills an agent may use (all of them without an agent id), for pickers. */
  listSkills(agentId?: string): Promise<SkillInfo[]>
  /** An image stored with a chat, as a "data:" URL; null if the file is gone. */
  getImage(id: string): Promise<string | null>
  stop(chatId: string): Promise<void>
  regenerate(chatId: string): Promise<void>
  /**
   * Replaces the conversation so far with a summary written by the model (the messages stay visible),
   * to free up context. `instructions` says what the summary should focus on.
   */
  compact(chatId: string, instructions?: string): Promise<void>
  /**
   * Goes back to before a user message's turn. "files" restores the workspace only; "both" also
   * removes that message and everything after it (its text comes back as `draft`).
   */
  rewind(chatId: string, messageId: string, mode: 'files' | 'both'): Promise<RewindResult>
  respondToApproval(chatId: string, messageId: string, decision: ApprovalDecision): Promise<void>
  /** Answers a question asked by a tool; null means the user skipped it. */
  answerQuestion(chatId: string, messageId: string, answer: QuestionAnswer | null): Promise<void>
  getSettings(): Promise<Settings>
  setSettings(patch: Partial<Settings>): Promise<Settings>
  listModels(connection: { baseUrl: string; apiKey: string }): Promise<string[]>
  /** Runs `<path> --version` (empty path: "claude" from PATH). */
  claudeCodeStatus(path: string): Promise<CliStatus>
  /** Runs `<path> --version` (empty path: "codex" from PATH). */
  codexStatus(path: string): Promise<CliStatus>
  /** The models Codex offers; empty when it cannot be asked. */
  codexModels(path: string): Promise<CliModel[]>
  /** What is used of the Codex plan; a recent reading is reused unless `force`. */
  codexUsage(path: string, force?: boolean): Promise<PlanUsage>
  /** What is used of the Claude Code plan; a recent reading is reused unless `force`. */
  claudeCodeUsage(path: string, force?: boolean): Promise<PlanUsage>
  getToolsState(): Promise<ToolsState>
  reloadTools(): Promise<void>
  restoreDefaultTools(): Promise<void>
  onToolsState(listener: (state: ToolsState) => void): () => void
  getLspState(): Promise<LspState>
  /** Turns a supported language server on or off. */
  setLspEnabled(id: string, enabled: boolean): Promise<LspState>
  /** Opens lsp.json (created if missing), where other language servers are added. */
  openLspConfig(): Promise<void>
  getMcpState(): Promise<McpState>
  reconnectMcp(name: string): Promise<void>
  /** Opens the browser to sign in to an OAuth server; resolves once signed in and reconnecting. */
  signInMcp(name: string): Promise<void>
  cancelMcpSignIn(name: string): Promise<void>
  /** Forgets the server's OAuth tokens. */
  signOutMcp(name: string): Promise<void>
  /** Writes a server's config file. Renames the server when previousName differs from name. */
  saveMcpServer(name: string, config: McpServerConfig, previousName?: string): Promise<void>
  removeMcpServer(name: string): Promise<void>
  /** Adds servers from pasted JSON: { "mcpServers": {...} } or { "name": {...} }. Returns the names added. */
  importMcpServers(json: string): Promise<string[]>
  onMcpState(listener: (state: McpState) => void): () => void
  openPath(path: string): Promise<void>
  getAgentsState(): Promise<AgentsState>
  saveAgent(agent: AgentDefinition, previousId?: string): Promise<void>
  deleteAgent(id: string): Promise<void>
  /** Asks for a file and writes the agent to it as JSON; returns the path, or null if cancelled. */
  exportAgent(id: string): Promise<string | null>
  /** Asks for one or more JSON files (one agent each) and imports them; returns the new ids, or null if cancelled. */
  importAgents(): Promise<string[] | null>
  onAgentsState(listener: (state: AgentsState) => void): () => void
  getAgentMemory(agentId: string): Promise<string>
  setAgentMemory(agentId: string, text: string): Promise<void>
  getAutomationsState(): Promise<AutomationsState>
  saveAutomation(automation: AutomationDefinition, previousId?: string): Promise<void>
  deleteAutomation(id: string): Promise<void>
  runAutomation(id: string): Promise<void>
  onAutomationsState(listener: (state: AutomationsState) => void): () => void
  /** Fired when the user clicks a notification about a chat. */
  onOpenChat(listener: (chatId: string) => void): () => void
  /** Fired when the chat list must be re-read (chat folder changed, agent renamed). */
  onChatsReload(listener: () => void): () => void
  pickDirectory(defaultPath?: string): Promise<string | null>
  getUpdateState(): Promise<UpdateState>
  checkForUpdates(): Promise<void>
  downloadUpdate(): Promise<void>
  /** Restarts into the downloaded update, or opens the release page when this copy cannot install it. */
  installUpdate(): Promise<void>
  onUpdateState(listener: (state: UpdateState) => void): () => void
  /** Sends the menu its translated labels and the open chat's state (see shared/menu.ts). */
  setMenuState(state: MenuState): void
  onMenuCommand(listener: (command: MenuCommand) => void): () => void
  /** Whether the browser is docked beside the chat now (the chat leaves room for it). */
  getBrowserDock(): Promise<{ open: boolean }>
  onBrowserDock(listener: (dock: { open: boolean }) => void): () => void
  /** The divider next to the docked browser was dragged. */
  setBrowserDockWidth(width: number): Promise<void>
  /** Tells the app which chat is on screen, so a docked browser shows only with the chat it belongs to. */
  setActiveChat(id: string | null): Promise<void>
  /** Opens a local HTML file (a path, relative to the chat's workspace, or a file: address) in the chat's browser. */
  openHtml(chatId: string, target: string): Promise<void>
  onEvent(listener: (event: ChatEvent) => void): () => void
}
