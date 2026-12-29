import { memo, useState } from 'react'
import {
  Bot,
  AppWindow,
  Calculator,
  Camera,
  Code,
  Cookie,
  Hourglass,
  Link,
  Network,
  Images,
  ExternalLink,
  MousePointerClick,
  Check,
  ChevronRight,
  Brain,
  Clock,
  FileDiff,
  FilePen,
  FileSearch,
  FileText,
  FolderOpen,
  Globe,
  Loader2,
  MessageCircleQuestion,
  Plug,
  Search,
  ShieldQuestion,
  Terminal,
  Wrench,
  X
} from 'lucide-react'
import type { AgentDefinition, ApprovalDecision, QuestionAnswer, ToolMessage, UserQuestion } from '@shared/types'
import { ImageGallery } from '@/components/ImageView'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { claudeEditDiff, diffCounts, diffLineKind } from '@/lib/diff'
import { parseMcpToolName } from '@/lib/mcp'
import { isHtmlPath, useOpenHtml } from '@/lib/openHtml'
import { cn } from '@/lib/utils'
import { N_, localeTag, useI18n } from '@/lib/i18n'

const ICONS: Record<string, typeof Wrench> = {
  get_current_time: Clock,
  sleep: Hourglass,
  calculate: Calculator,
  fetch_url: Globe,
  list_directory: FolderOpen,
  read_file: FileText,
  read_pdf: FileText,
  write_file: FilePen,
  edit_file: FileDiff,
  grep: Search,
  glob: FileSearch,
  remember: Brain,
  forget: Brain,
  Edit: FileDiff,
  MultiEdit: FileDiff,
  Write: FilePen,
  Read: FileText,
  Grep: Search,
  Glob: FileSearch,
  ask_user: MessageCircleQuestion,
  run_command: Terminal,
  shell: Terminal,
  apply_patch: FilePen,
  web_search: Search,
  view_image: Images,
  browser_open: AppWindow,
  browser_read: AppWindow,
  browser_act: MousePointerClick,
  browser_screenshot: Camera,
  browser_images: Images,
  browser_url: Link,
  browser_network: Network,
  browser_cookie: Cookie,
  browser_cookies: Cookie,
  browser_eval: Code
}

const SUMMARY_KEYS = [
  'question',
  'task',
  'command',
  'expression',
  'url',
  'pattern',
  'path',
  'file_path',
  'note',
  'match',
  'action',
  'find',
  'script',
  'reason'
]

function parseArgs(raw: string): Record<string, unknown> | null {
  try {
    const v = raw.trim() ? JSON.parse(raw) : {}
    return v && typeof v === 'object' ? v : null
  } catch {
    return null
  }
}

function prettyArgs(raw: string): string {
  const parsed = parseArgs(raw)
  return parsed ? JSON.stringify(parsed, null, 2) : raw
}

function summary(raw: string): string {
  const args = parseArgs(raw)
  if (!args) return ''
  for (const key of SUMMARY_KEYS) if (typeof args[key] === 'string') return args[key] as string
  // Unknown (e.g. MCP) tools: show the first short string argument.
  const first = Object.values(args).find((v) => typeof v === 'string' || typeof v === 'number')
  return first === undefined ? '' : String(first)
}

const FILE_TOOLS = new Set(['write_file', 'edit_file', 'Write', 'Edit', 'MultiEdit'])

const STATUS: Record<ToolMessage['status'], { label: string; className: string }> = {
  pending: { label: N_('Queued'), className: 'text-muted-foreground' },
  'awaiting-approval': { label: N_('Needs approval'), className: 'border-amber-500/40 text-amber-500' },
  'awaiting-input': { label: N_('Waiting for you'), className: 'border-amber-500/40 text-amber-500' },
  running: { label: N_('Running'), className: 'border-sky-500/40 text-sky-500' },
  done: { label: N_('Done'), className: 'border-emerald-500/40 text-emerald-500' },
  error: { label: N_('Error'), className: 'border-red-500/40 text-red-500' },
  denied: { label: N_('Denied'), className: 'text-muted-foreground' },
  cancelled: { label: N_('Cancelled'), className: 'text-muted-foreground' }
}

interface Props {
  message: ToolMessage
  agents: AgentDefinition[]
  onDecision: (messageId: string, decision: ApprovalDecision) => void
  onAnswer: (messageId: string, answer: QuestionAnswer | null) => void
  onOpenChat: (chatId: string) => void
}

export const ToolCard = memo(function ToolCard({ message, agents, onDecision, onAnswer, onOpenChat }: Props) {
  const { t } = useI18n()
  const awaiting = message.status === 'awaiting-approval'
  const asking = message.status === 'awaiting-input' && !!message.question
  const [open, setOpen] = useState(false)
  // While the agent asks a question, only the question is shown; the arguments open on click.
  const expanded = open || awaiting
  const mcp = parseMcpToolName(message.name)
  const agentId = message.name.startsWith('agent__') ? message.name.slice(7) : null
  const agentName = agentId ? (agents.find((a) => a.id === agentId)?.name ?? agentId) : null
  const Icon = agentId ? Bot : mcp ? Plug : (ICONS[message.name] ?? Wrench)
  const status = STATUS[message.status]
  // Our tools send a diff before running; Claude Code's edit tools are shown from their arguments.
  const diff = message.diff ?? claudeEditDiff(message.name, parseArgs(message.args))
  const counts = diff ? diffCounts(diff) : null
  const busy = message.status === 'running' || message.status === 'pending'
  // An HTML page the agent wrote or changed can be opened in the chat's browser.
  const openHtml = useOpenHtml()
  const written = FILE_TOOLS.has(message.name) ? parseArgs(message.args) : null
  const htmlFile = [written?.path, written?.file_path].find((p): p is string => typeof p === 'string' && isHtmlPath(p))

  return (
    <div
      className={cn(
        'overflow-hidden rounded-lg border bg-card/50 text-sm',
        (awaiting || asking) && 'border-amber-500/50 ring-1 ring-amber-500/20'
      )}
    >
      <button
        className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-accent/40"
        onClick={() => setOpen(!open)}
      >
        <ChevronRight
          className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', expanded && 'rotate-90')}
        />
        <Icon className="size-4 shrink-0 text-muted-foreground" />
        <span className="shrink-0 font-mono text-xs font-medium">
          {agentName ? (
            <>
              <span className="text-muted-foreground">{t('Delegate to')} </span>
              {agentName}
            </>
          ) : mcp ? (
            <>
              <span className="text-muted-foreground">{mcp.server} › </span>
              {mcp.tool}
            </>
          ) : (
            message.name
          )}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{summary(message.args)}</span>
        {counts && (
          <span className="shrink-0 font-mono text-xs">
            <span className="text-emerald-500">+{counts.added}</span>{' '}
            <span className="text-red-500">−{counts.removed}</span>
          </span>
        )}
        {htmlFile && openHtml && message.status === 'done' && (
          <span
            role="button"
            onClick={(e) => {
              e.stopPropagation()
              openHtml(htmlFile)
            }}
            className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-sky-500 hover:bg-sky-500/10"
            title={t('Open in the browser')}
          >
            <Globe className="size-3" /> {t('Open')}
          </span>
        )}
        {message.childChatId && (
          <span
            role="button"
            onClick={(e) => {
              e.stopPropagation()
              onOpenChat(message.childChatId!)
            }}
            className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-sky-500 hover:bg-sky-500/10"
          >
            <ExternalLink className="size-3" /> {t('Open chat')}
          </span>
        )}
        <Badge variant="outline" className={cn('gap-1 font-normal', status.className)}>
          {busy && <Loader2 className="size-3 animate-spin" />}
          {t(status.label)}
        </Badge>
      </button>

      {!!message.images?.length && (
        <div className="border-t px-3 py-2">
          <ImageGallery images={message.images} />
        </div>
      )}

      {expanded && (
        <div className="space-y-2 border-t px-3 py-2">
          {diff ? (
            <DiffSection diff={diff} />
          ) : (
            <Section label={t('Arguments')} text={prettyArgs(message.args) || '{}'} />
          )}
          {message.content && <Section label={t('Result')} text={message.content} />}
        </div>
      )}

      {asking && (
        <QuestionForm
          question={message.question!}
          deadline={message.questionDeadline}
          onSubmit={(a) => onAnswer(message.id, a)}
        />
      )}

      {awaiting && (
        <div className="space-y-2 border-t bg-amber-500/5 px-3 py-2">
          <div className="flex items-center gap-2">
            <ShieldQuestion className="size-4 shrink-0 text-amber-500" />
            <span className="text-xs text-muted-foreground">{t('Allow the assistant to run this?')}</span>
          </div>
          {/* All the choices on one line (it wraps as a whole only when the card is too narrow). */}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => onDecision(message.id, 'deny')}>
              <X /> {t('Deny')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              title={t('Runs without asking for the rest of this chat (until OctoCoder restarts)')}
              onClick={() => onDecision(message.id, 'chat')}
            >
              {t('Allow in this chat')}
            </Button>
            <Button size="sm" variant="outline" onClick={() => onDecision(message.id, 'always')}>
              {t('Always allow {name}', { name: agentName ?? mcp?.tool ?? message.name })}
            </Button>
            <Button size="sm" onClick={() => onDecision(message.id, 'allow')}>
              <Check /> {t('Allow')}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
})

function DiffSection({ diff }: { diff: string }) {
  const { t } = useI18n()
  return (
    <div>
      <div className="mb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{t('Changes')}</div>
      <pre className="max-h-80 overflow-auto rounded-md bg-muted/60 py-1 font-mono text-xs">
        {diff.split('\n').map((line, i) => {
          const kind = diffLineKind(line)
          return (
            <div
              key={i}
              className={cn(
                'px-2 break-all whitespace-pre-wrap',
                kind === 'add' && 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
                kind === 'del' && 'bg-red-500/15 text-red-600 dark:text-red-400',
                kind === 'hunk' && 'text-sky-500',
                kind === 'meta' && 'text-muted-foreground'
              )}
            >
              {line || ' '}
            </div>
          )
        })}
      </pre>
    </div>
  )
}

function Section({ label, text }: { label: string; text: string }) {
  return (
    <div>
      <div className="mb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{label}</div>
      <pre className="max-h-72 overflow-auto rounded-md bg-muted/60 p-2 font-mono text-xs whitespace-pre-wrap break-all">
        {text}
      </pre>
    </div>
  )
}

const OTHER_PLACEHOLDER = N_('Other — type your own answer…')

function QuestionForm({
  question,
  deadline,
  onSubmit
}: {
  question: UserQuestion
  deadline?: number
  onSubmit: (answer: QuestionAnswer | null) => void
}) {
  const { t } = useI18n()
  const [text, setText] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [other, setOther] = useState('')

  const isChoice = question.kind !== 'text'
  const canSubmit = isChoice ? selected.length > 0 || other.trim() !== '' : text.trim() !== ''

  const submit = () => {
    if (!canSubmit) return
    onSubmit(isChoice ? { selected, other: other.trim() || undefined } : { text: text.trim() })
  }

  const toggle = (option: string) => {
    if (question.kind === 'select') {
      setSelected([option])
      setOther('') // a single answer: picking an option replaces the typed one
    } else {
      setSelected((s) => (s.includes(option) ? s.filter((o) => o !== option) : [...s, option]))
    }
  }

  return (
    <div className="space-y-3 border-t bg-amber-500/5 px-3 py-3">
      <div className="flex items-start gap-2">
        <MessageCircleQuestion className="mt-0.5 size-4 shrink-0 text-amber-500" />
        <p className="text-sm font-medium whitespace-pre-wrap">{question.question}</p>
      </div>
      {deadline && (
        <p className="text-xs text-muted-foreground">
          {t('No answer by {time}? The agent continues with an automatic answer.', {
            time: new Date(deadline).toLocaleTimeString(localeTag())
          })}
        </p>
      )}

      {question.kind === 'text' &&
        (question.multiline ? (
          <Textarea
            autoFocus
            value={text}
            placeholder={question.placeholder ?? t('Type your answer…')}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit()
            }}
          />
        ) : (
          <Input
            autoFocus
            value={text}
            placeholder={question.placeholder ?? t('Type your answer…')}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submit()
            }}
          />
        ))}

      {question.kind !== 'text' && (
        <div className="space-y-1.5" role={question.kind === 'select' ? 'radiogroup' : 'group'}>
          {question.options.map((option) => (
            <label
              key={option}
              className="flex cursor-pointer items-start gap-2 rounded-md border bg-background/50 px-2.5 py-1.5 text-sm hover:bg-accent/40"
            >
              <input
                type={question.kind === 'select' ? 'radio' : 'checkbox'}
                name="answer"
                className="mt-1 accent-amber-500"
                checked={selected.includes(option)}
                onChange={() => toggle(option)}
              />
              <span className="min-w-0 break-words">{option}</span>
            </label>
          ))}
          <Input
            value={other}
            placeholder={t(OTHER_PLACEHOLDER)}
            onChange={(e) => {
              setOther(e.target.value)
              if (question.kind === 'select' && e.target.value) setSelected([])
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submit()
            }}
          />
        </div>
      )}

      <div className="flex items-center justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={() => onSubmit(null)}>
          {t('Skip')}
        </Button>
        <Button size="sm" disabled={!canSubmit} onClick={submit}>
          <Check /> {t('Send answer')}
        </Button>
      </div>
    </div>
  )
}
