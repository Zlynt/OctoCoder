// Agent definitions stored as Markdown files in the agents folder chosen in Settings.
//
//   qa.md
//   ---
//   name: QA
//   description: Tests code changes...
//   model: optional-model-override
//   server: local                 # model server id from Settings → Servers (default: the default server)
//   temperature: 0.2
//   workspace: /optional/workspace/override
//   budget:                       # limits for one reply (omit a line to use the default from Settings; 0 = unlimited)
//     steps: 30                   # model requests
//     toolCalls: 100
//     outputTokens: 50000
//     minutes: 20
//   summarize: true               # when a limit is reached, ask the model to summarize what is done/left; false just stops
//   questionTimeout:              # answer for the user when they do not reply to ask_user (default: wait forever)
//     enabled: true
//     seconds: 120
//     response: "The user did not answer in time. Use your best judgment."
//   knowledge: true               # notes and a knowledge graph for each chat; false turns them off
//   skills: [Deep Research]       # the skills (Settings → skills folder) this agent may use; omit for all, [] for none
//   memory: true                  # keep notes between conversations (remember/forget tools); false turns it off
//   tools: [read_file, run_command, "mcp__github__*"]   # omit for every enabled tool
//   toolApproval:                 # per tool: ask (always ask before executing) | auto (execute without asking); overrides Settings
//     run_command: ask
//     read_file: auto
//   agents: [project-manager]                          # agents it can delegate to
//   readAgentsMd: true
//   effort: high                  # default thinking effort: low | medium | high | xhigh | max
//   harness: claude-code          # run through the Claude Code CLI, or "codex" (default: openai)
//   permissionMode: acceptEdits   # Claude Code and Codex: default | acceptEdits | plan | bypassPermissions
//   ---
//   System prompt in Markdown...

import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import {
  CLAUDE_PERMISSION_MODES,
  DEFAULT_QUESTION_TIMEOUT,
  THINKING_EFFORTS,
  type AgentDefinition,
  type AgentsState,
  type Budget,
  type FileError,
  type QuestionTimeout,
  type ToolApprovalMode
} from '@shared/types'
import { ID_PATTERN, watchFolder, writeFileAtomic } from './folder'
import { expandHome } from './tools'

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/

function stringList(value: unknown, field: string): string[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw new Error(`"${field}" must be a list of strings`)
  return value as string[]
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T | undefined {
  if (value === undefined || value === null) return undefined
  if (!allowed.includes(value as T)) throw new Error(`"${field}" must be one of: ${allowed.join(', ')}`)
  return value as T
}

function parseToolApproval(value: unknown): Record<string, ToolApprovalMode> | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('"toolApproval" must map tool names to ask or auto')
  const out: Record<string, ToolApprovalMode> = {}
  for (const [name, mode] of Object.entries(value)) {
    if (mode !== 'ask' && mode !== 'auto') throw new Error(`"toolApproval.${name}" must be ask or auto`)
    out[name] = mode
  }
  return Object.keys(out).length ? out : undefined
}

function parseBudget(front: Record<string, unknown>): Partial<Budget> | undefined {
  const out: Partial<Budget> = {}
  const raw = front.budget
  if (raw !== undefined && raw !== null) {
    if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('"budget" must be a mapping (steps, toolCalls, outputTokens, minutes)')
    for (const key of ['steps', 'toolCalls', 'outputTokens', 'minutes'] as const) {
      const v = (raw as Record<string, unknown>)[key]
      if (v === undefined || v === null) continue
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Error(`"budget.${key}" must be a number, 0 or more`)
      out[key] = v
    }
  }
  // Files from before budgets existed.
  if (out.steps === undefined && typeof front.maxToolRounds === 'number' && front.maxToolRounds >= 0) out.steps = front.maxToolRounds
  return Object.keys(out).length ? out : undefined
}

function parseQuestionTimeout(raw: unknown): QuestionTimeout | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('"questionTimeout" must be a mapping (enabled, seconds, response)')
  const r = raw as Record<string, unknown>
  const seconds = r.seconds ?? DEFAULT_QUESTION_TIMEOUT.seconds
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 1) throw new Error('"questionTimeout.seconds" must be a number, 1 or more')
  const response = typeof r.response === 'string' && r.response.trim() ? r.response.trim() : DEFAULT_QUESTION_TIMEOUT.response
  return { enabled: r.enabled !== false, seconds: Math.floor(seconds), response }
}

function parseAgent(id: string, text: string): AgentDefinition {
  const match = FRONT_MATTER.exec(text)
  const front = (match ? YAML.parse(match[1]) : {}) ?? {}
  const body = (match ? match[2] : text).trim()
  if (typeof front !== 'object' || Array.isArray(front)) throw new Error('Front matter must be a YAML mapping')
  const num = (v: unknown, field: string) => {
    if (v === undefined || v === null) return undefined
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`"${field}" must be a number`)
    return v
  }
  return {
    id,
    name: typeof front.name === 'string' && front.name.trim() ? front.name.trim() : id,
    description: typeof front.description === 'string' ? front.description.trim() : '',
    systemPrompt: body,
    model: typeof front.model === 'string' && front.model.trim() ? front.model.trim() : undefined,
    server: typeof front.server === 'string' && front.server.trim() ? front.server.trim() : undefined,
    temperature: num(front.temperature, 'temperature'),
    workspaceDir: typeof front.workspace === 'string' && front.workspace.trim() ? front.workspace.trim() : undefined,
    budget: parseBudget(front),
    summarize: front.summarize === false ? false : undefined,
    questionTimeout: parseQuestionTimeout(front.questionTimeout),
    memory: front.memory === false ? false : undefined,
    knowledge: front.knowledge === false ? false : undefined,
    skills: front.skills === false ? [] : front.skills === true ? undefined : stringList(front.skills, 'skills'),
    tools: stringList(front.tools, 'tools'),
    toolApproval: parseToolApproval(front.toolApproval),
    agents: stringList(front.agents, 'agents'),
    readAgentsMd: front.readAgentsMd === false ? false : undefined,
    effort: oneOf(front.effort, THINKING_EFFORTS, 'effort'),
    harness: oneOf(front.harness, ['openai', 'claude-code', 'codex'] as const, 'harness'),
    permissionMode: oneOf(front.permissionMode, CLAUDE_PERMISSION_MODES, 'permissionMode')
  }
}

function serializeAgent(agent: AgentDefinition): string {
  const front: Record<string, unknown> = { name: agent.name, description: agent.description }
  if (agent.model) front.model = agent.model
  if (agent.server && (agent.harness ?? 'openai') === 'openai') front.server = agent.server
  if (agent.temperature !== undefined) front.temperature = agent.temperature
  if (agent.workspaceDir) front.workspace = agent.workspaceDir
  if (agent.budget && Object.keys(agent.budget).length) front.budget = agent.budget
  if (agent.summarize === false) front.summarize = false
  if (agent.questionTimeout) front.questionTimeout = agent.questionTimeout
  if (agent.memory === false) front.memory = false
  if (agent.knowledge === false) front.knowledge = false
  if (agent.skills) front.skills = agent.skills
  if (agent.tools) front.tools = agent.tools
  if (agent.toolApproval && Object.keys(agent.toolApproval).length) front.toolApproval = agent.toolApproval
  if (agent.agents?.length) front.agents = agent.agents
  if (agent.readAgentsMd === false) front.readAgentsMd = false
  if (agent.effort) front.effort = agent.effort
  if (agent.harness === 'claude-code' || agent.harness === 'codex') front.harness = agent.harness
  // Also without harness: the agent may run on a CLI because it is the default.
  if (agent.permissionMode && agent.harness !== 'openai' && !agent.server) front.permissionMode = agent.permissionMode
  return `---\n${YAML.stringify(front, { lineWidth: 0 })}---\n\n${agent.systemPrompt.trim()}\n`
}

export class AgentStore {
  private dir = ''
  private list: AgentDefinition[] = []
  private errs: FileError[] = []
  private unwatch?: () => void

  constructor(
    private defaultsDir: string,
    private onChange: (state: AgentsState) => void
  ) {}

  state(): AgentsState {
    return { dir: this.dir, agents: this.list, errors: this.errs }
  }

  all(): AgentDefinition[] {
    return this.list
  }

  get(id: string | undefined): AgentDefinition | undefined {
    return id ? this.list.find((a) => a.id === id) : undefined
  }

  /** Switches folders. A new or empty folder gets the default agents. */
  setDir(dir: string): void {
    const resolved = path.resolve(expandHome(dir))
    if (resolved === this.dir) return
    this.unwatch?.()
    this.dir = resolved
    const isNew = !fs.existsSync(resolved) || fs.readdirSync(resolved).length === 0
    fs.mkdirSync(resolved, { recursive: true })
    if (isNew) {
      this.list = []
      for (const name of fs.readdirSync(this.defaultsDir).filter((f) => f.endsWith('.json'))) {
        this.importJson(fs.readFileSync(path.join(this.defaultsDir, name), 'utf8'))
      }
    }
    this.unwatch = watchFolder(resolved, () => this.load())
    this.load()
  }

  close(): void {
    this.unwatch?.()
  }

  load(): void {
    const agents: AgentDefinition[] = []
    const errors: FileError[] = []
    let files: string[] = []
    try {
      files = fs.readdirSync(this.dir).filter((f) => f.endsWith('.md') && !f.startsWith('.') && f !== 'README.md')
    } catch (err) {
      errors.push({ file: this.dir, message: (err as Error).message })
    }
    for (const file of files.sort()) {
      const id = file.slice(0, -3)
      try {
        if (!ID_PATTERN.test(id)) throw new Error('File names may only use letters, digits, "-" and "_"')
        agents.push(parseAgent(id, fs.readFileSync(path.join(this.dir, file), 'utf8')))
      } catch (err) {
        errors.push({ file, message: (err as Error).message })
      }
    }
    for (const agent of agents) {
      const unknown = (agent.agents ?? []).filter((id) => !agents.some((a) => a.id === id))
      if (unknown.length) errors.push({ file: `${agent.id}.md`, message: `Unknown agents: ${unknown.join(', ')}` })
    }
    this.list = agents.sort((a, b) => a.name.localeCompare(b.name))
    this.errs = errors
    this.onChange(this.state())
  }

  /** Creates or updates an agent. With previousId, renames it and updates references in other agents. */
  save(agent: AgentDefinition, previousId?: string): void {
    if (!ID_PATTERN.test(agent.id)) throw new Error('The id may only use letters, digits, "-" and "_" (max 48)')
    if (!agent.name.trim()) throw new Error('The agent needs a name')
    const target = path.join(this.dir, `${agent.id}.md`)
    const renaming = previousId !== undefined && previousId !== agent.id
    if ((previousId === undefined || renaming) && fs.existsSync(target))
      throw new Error(`An agent with the id "${agent.id}" already exists`)

    writeFileAtomic(target, serializeAgent({
        ...agent,
        // An agent that delegates to itself keeps doing so under its new id.
        agents: renaming ? agent.agents?.map((id) => (id === previousId ? agent.id : id)) : agent.agents
      })
    )
    if (renaming) {
      fs.rmSync(path.join(this.dir, `${previousId}.md`), { force: true })
      for (const other of this.list) {
        if (other.id === previousId || !other.agents?.includes(previousId!)) continue
        const updated = { ...other, agents: other.agents.map((id) => (id === previousId ? agent.id : id)) }
        writeFileAtomic(path.join(this.dir, `${other.id}.md`), serializeAgent(updated))
      }
    }
    this.load()
  }

  /** Serializes one agent as JSON for sharing. */
  exportJson(id: string): string {
    const agent = this.get(id)
    if (!agent) throw new Error(`Unknown agent "${id}"`)
    return JSON.stringify(agent, null, 2) + '\n'
  }

  /** Imports one agent from JSON. An id that already exists is kept: the imported agent gets a numeric suffix. Returns the new id. */
  importJson(json: string): string {
    let data: unknown
    try {
      data = JSON.parse(json)
    } catch {
      throw new Error('The file is not valid JSON')
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('The file must contain a single agent object')
    const a = data as AgentDefinition
    if (typeof a.id !== 'string' || !ID_PATTERN.test(a.id)) throw new Error(`Invalid agent id: ${JSON.stringify(a.id)}`)
    if (typeof a.systemPrompt !== 'string') throw new Error(`Agent "${a.id}" has no systemPrompt`)
    // Round-trip through the Markdown format to validate and drop unknown fields.
    const clean = parseAgent(a.id, serializeAgent({ ...a, name: typeof a.name === 'string' && a.name.trim() ? a.name : a.id }))
    const taken = new Set(this.list.map((x) => x.id))
    let id = clean.id
    for (let n = 2; taken.has(id); n++) id = `${clean.id}-${n}`.slice(-48)
    writeFileAtomic(path.join(this.dir, `${id}.md`), serializeAgent({ ...clean, id }))
    this.load()
    return id
  }

  delete(id: string): void {
    fs.rmSync(path.join(this.dir, `${id}.md`), { force: true })
    for (const other of this.list) {
      if (other.id === id || !other.agents?.includes(id)) continue
      writeFileAtomic(
        path.join(this.dir, `${other.id}.md`),
        serializeAgent({ ...other, agents: other.agents.filter((a) => a !== id) })
      )
    }
    this.load()
  }
}
