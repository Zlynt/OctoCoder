import { memo, useEffect, useRef, useState } from 'react'
import { AlertCircle, ArrowDown, Brain, Check, ChevronRight, Copy, FileText, FoldVertical, History, Hourglass, Info, Pencil, RotateCcw, Sparkles, Undo2, Wrench } from 'lucide-react'
import type {
  AgentDefinition,
  ApprovalDecision,
  AssistantMessage,
  Checkpoint,
  CompactionMessage,
  Message,
  NoticeMessage,
  PromptProgress,
  QuestionAnswer,
  UserMessage
} from '@shared/types'
import { ImageGallery } from '@/components/ImageView'
import { Markdown } from '@/components/Markdown'
import { ToolCard } from '@/components/ToolCard'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import type { ModelWait } from '@/lib/store'
import { N_, useI18n } from '@/lib/i18n'
import { CODE_ROWS, OCTOPUS_INNER, OCTOPUS_VIEWBOX } from '@shared/octopus'
import { formatTokens } from '@shared/tokens'
import { promptShare } from '@shared/types'

function CopyButton({ text }: { text: string }) {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)
  return (
    <IconAction
      label={copied ? t('Copied') : t('Copy')}
      onClick={() => {
        void navigator.clipboard.writeText(text)
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      }}
    >
      {copied ? <Check /> : <Copy />}
    </IconAction>
  )
}

function IconAction({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon" className="size-7 text-muted-foreground" onClick={onClick}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

interface UserBubbleProps {
  message: UserMessage
  /** Workspace checkpoints taken during this message's turn. */
  checkpoints: Checkpoint[]
  canRewind: boolean
  onRewind: (messageId: string, mode: 'files' | 'both') => void
  /** Rewinds to before this message (files included) and sends the edited text instead. */
  onEdit: (messageId: string, text: string) => void
}

const UserBubble = memo(function UserBubble({ message, checkpoints, canRewind, onRewind, onEdit }: UserBubbleProps) {
  const { t, tn } = useI18n()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(message.content)
  const partial = checkpoints.some((c) => c.partial)
  const detail = checkpoints
    .map((c) => (c.kind === 'git' ? t('git snapshot of the repository') : tn(c.files, '{n} file backed up', '{n} files backed up')))
    .join(', ')
  const startEdit = () => {
    setDraft(message.content)
    setEditing(true)
  }
  const submitEdit = () => {
    const text = draft.trim()
    if (!text && !message.images?.length) return
    if (
      checkpoints.length > 0 &&
      !confirm(
        `${t('Edit this message and continue from here?')}\n\n${t('Everything after it is removed, and file changes made since then are undone. Edits you made yourself since then are reverted too.')}${caveat}`
      )
    )
      return
    setEditing(false)
    onEdit(message.id, text)
  }
  const caveat = partial ? `\n\n${t('Shell commands run outside a git repository cannot be undone.')}` : ''
  return (
    <div className="group flex flex-col items-end gap-1">
      {!!message.images?.length && <ImageGallery images={message.images} className="max-w-[85%] justify-end" />}
      {!!message.documents?.length && (
        <div className="flex max-w-[85%] flex-wrap justify-end gap-1">
          {message.documents.map((d) => (
            <span key={d.path} className="flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
              <FileText className="size-3" /> {d.name}
            </span>
          ))}
        </div>
      )}
      {!!message.skills?.length && (
        <div className="flex max-w-[85%] flex-wrap justify-end gap-1">
          {message.skills.map((name) => (
            <span key={name} className="flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
              <Sparkles className="size-3" /> {name}
            </span>
          ))}
        </div>
      )}
      {editing ? (
        <div className="flex w-full max-w-[85%] flex-col gap-2">
          <textarea
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setEditing(false)
              else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submitEdit()
            }}
            rows={Math.min(12, Math.max(3, draft.split('\n').length))}
            className="w-full resize-none rounded-2xl border bg-background px-4 py-2.5 text-[0.925rem] outline-none focus:ring-2 focus:ring-ring"
          />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setEditing(false)}>
              {t('Cancel')}
            </Button>
            <Button size="sm" onClick={submitEdit} disabled={!draft.trim() && !message.images?.length}>
              {t('Save & send')}
            </Button>
          </div>
        </div>
      ) : (
        message.content && (
        <div className="max-w-[85%] rounded-2xl rounded-br-md bg-secondary px-4 py-2.5 text-[0.925rem] whitespace-pre-wrap break-words">
          {message.content}
        </div>
        )
      )}
      <div className={cn('flex gap-0.5 opacity-0 transition group-hover:opacity-100 pointer-coarse:opacity-100', editing && 'hidden')}>
        {message.content && <CopyButton text={message.content} />}
        {canRewind && (
          <IconAction label={t('Edit and continue from here (removes the messages after it and undoes their file changes)')} onClick={startEdit}>
            <Pencil />
          </IconAction>
        )}
        {checkpoints.length > 0 && canRewind && (
          <>
            <IconAction
              label={t('Undo file changes from this message ({detail}{partial})', { detail, partial: partial ? t('; not everything can be undone') : '' })}
              onClick={() => {
                if (
                  confirm(
                    `${t('Undo the file changes made since this message?')}\n\n${t('Files go back to how they were before it. The conversation stays. Edits you made yourself since then are reverted too.')}${caveat}`
                  )
                )
                  onRewind(message.id, 'files')
              }}
            >
              <Undo2 />
            </IconAction>
            <IconAction
              label={t('Rewind: undo the file changes and remove this message and everything after it')}
              onClick={() => {
                if (
                  confirm(
                    `${t('Rewind to before this message?')}\n\n${t('Files go back to how they were, and this message and everything after it is removed from the chat. Its text goes back into the box. Edits you made yourself since then are reverted too.')}${caveat}`
                  )
                )
                  onRewind(message.id, 'both')
              }}
            >
              <History />
            </IconAction>
          </>
        )}
      </div>
    </div>
  )
})

const Notice = memo(function Notice({ message }: { message: NoticeMessage }) {
  return (
    <div
      className={cn(
        'mx-auto flex max-w-[90%] items-start gap-2 rounded-lg border px-3 py-1.5 text-xs',
        message.level === 'warning' ? 'border-amber-500/40 bg-amber-500/5 text-amber-600 dark:text-amber-500' : 'text-muted-foreground'
      )}
    >
      <Info className="mt-0.5 size-3.5 shrink-0" />
      <span className="break-words">{message.content}</span>
    </div>
  )
})

/** Where the conversation was compacted: a divider that opens to show the summary the model now works from. */
const Compaction = memo(function Compaction({
  message,
  showReasoning,
  progress,
  wait
}: {
  message: CompactionMessage
  showReasoning: boolean
  progress?: PromptProgress
  wait?: ModelWait
}) {
  const { t } = useI18n()
  const running = message.status === 'running'
  const [open, setOpen] = useState(false)
  const label = running
    ? t('Compacting the conversation…')
    : message.status === 'done'
      ? message.auto
        ? t('Conversation compacted automatically (the context was nearly full)')
        : t('Conversation compacted')
      : message.status === 'stopped'
        ? t('Compacting stopped')
        : t('Could not compact the conversation')
  const thoughts = showReasoning && !!message.reasoning?.trim()
  const canOpen = !!message.content.trim() || thoughts
  // While it works: which phase it is in and for how long, so a slow server never looks stuck.
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [running])
  const phase = message.content
    ? t('Writing the summary…')
    : message.reasoning
      ? t('Thinking…')
      : progress && promptShare(progress) < 1
        ? t('Reading the conversation… {percent}', { percent: `${Math.floor(promptShare(progress) * 100)}%` })
        : t('Reading the conversation…')
  const elapsed = Math.max(0, Math.floor((now - message.createdAt) / 1000))
  // Keep the newest part of the summary in view while it is written.
  const summaryRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (running && summaryRef.current) summaryRef.current.scrollTop = summaryRef.current.scrollHeight
  }, [running, message.content])
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-3 text-xs text-muted-foreground">
        <div className="h-px flex-1 bg-border" />
        <button
          className={cn('flex items-center gap-1.5', canOpen && 'hover:text-foreground', message.status === 'error' && 'text-red-500')}
          onClick={() => canOpen && setOpen(!open)}
          title={message.status === 'done' ? t('The model now sees this summary instead of the messages above it') : undefined}
        >
          <FoldVertical className={cn('size-3.5', running && 'animate-pulse')} />
          <span>{label}</span>
          {message.status === 'done' && !!message.tokensBefore && (
            <span className="font-mono">
              {t('~{before} → ~{after} tokens', { before: formatTokens(message.tokensBefore), after: formatTokens(Math.ceil(message.content.length / 3.5)) })}
            </span>
          )}
          {canOpen && <ChevronRight className={cn('size-3.5 transition-transform', (open || running) && 'rotate-90')} />}
        </button>
        <div className="h-px flex-1 bg-border" />
      </div>
      {running && (
        <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground" role="status">
          <span className="size-1.5 animate-pulse rounded-full bg-current" />
          <span>{phase}</span>
          <span className="font-mono">{elapsed >= 60 ? `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}` : `${elapsed}s`}</span>
          {!message.content && !!message.reasoning && !showReasoning && (
            <span className="text-muted-foreground/70">{t('(turn on “Show reasoning” in Settings to see its thoughts)')}</span>
          )}
        </div>
      )}
      {running && !message.content && !message.reasoning && (
        <div className="flex justify-center">
          <OctoSwim progress={progress} wait={wait} />
        </div>
      )}
      {thoughts && (open || running) && (
        <Reasoning text={message.reasoning!} streaming={running && !message.content} />
      )}
      {message.instructions && (open || running) && (
        <div className="text-center text-xs text-muted-foreground italic">{t('Focus: {text}', { text: message.instructions })}</div>
      )}
      {(open || running) && !!message.content.trim() && (
        <div ref={summaryRef} className="max-h-96 overflow-y-auto rounded-lg border bg-muted/30 px-4 py-3 text-sm">
          <Markdown text={message.content} />
        </div>
      )}
      {message.error && (
        <div className="mx-auto flex max-w-[90%] items-start gap-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-1.5 text-xs text-red-500">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
          <span className="break-words">{message.error}</span>
        </div>
      )}
    </div>
  )
})

function Reasoning({ text, streaming }: { text: string; streaming: boolean }) {
  const { t } = useI18n()
  // Open while the model is still thinking; collapse once the answer starts.
  const [userToggled, setUserToggled] = useState<boolean | null>(null)
  const open = userToggled ?? streaming
  // Follow the newest thoughts while they stream in.
  const boxRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (streaming && boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight
  }, [streaming, text])
  return (
    <div className="text-sm">
      <button
        className="flex items-center gap-1.5 text-muted-foreground hover:text-foreground"
        onClick={() => setUserToggled(!open)}
      >
        <Brain className={cn('size-3.5', streaming && 'animate-pulse')} />
        <span>{streaming ? t('Thinking…') : t('Thought process')}</span>
        <ChevronRight className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
      </button>
      {open && (
        <div ref={boxRef} className="mt-2 max-h-80 overflow-y-auto border-l-2 pl-3 text-[0.85rem] leading-relaxed whitespace-pre-wrap text-muted-foreground">
          {text.trim()}
        </div>
      )}
    </div>
  )
}

const OCTO_QUIPS = [
  N_('Untangling my tentacles…'),
  N_('Eight arms, zero coffee breaks.'),
  N_('Ink-credible ideas incoming…'),
  N_('Counting semicolons; so many semicolons.'),
  N_('Have you tried turning it off and on again?'),
  N_('It works on my ocean floor.'),
  N_('Searching Stack Overflow… I mean, thinking deeply.'),
  N_('Compiling thoughts at 8 arms per second.'),
  N_('Squidding around with your code…'),
  N_('One tentacle on the keyboard, seven on the bugs.'),
  N_('Deep sea of dependencies, hold on…'),
  N_('Reticulating splines…'),
  N_('Blaming the cache, just in case.'),
  N_('git blame says it was me. Awkward.'),
  N_('Do not worry, I only delete production on Fridays.'),
  N_('Fishing for the right variable name…')
]

/** A speech balloon above the octopus's head that cycles through random quips. */
function OctoBalloon() {
  const { t } = useI18n()
  const [quip, setQuip] = useState(() => Math.floor(Math.random() * OCTO_QUIPS.length))
  useEffect(() => {
    const t = setInterval(() => setQuip((q) => (q + 1 + Math.floor(Math.random() * (OCTO_QUIPS.length - 1))) % OCTO_QUIPS.length), 4500)
    return () => clearInterval(t)
  }, [])
  return (
    <div className="absolute bottom-[92px] left-[300px] z-10 w-36 -translate-x-1/2 translate-y-1/2 rounded-[1.25rem] border bg-card px-2.5 py-1.5 text-[11px] leading-snug text-muted-foreground shadow-sm">
      <span key={quip} className="block italic animate-in fade-in duration-500">
        {t(OCTO_QUIPS[quip])}
      </span>
      {/* thought trail: shrinking bubbles from the balloon back to the octopus's head */}
      <span className="absolute top-1/2 left-0 size-2.5 -translate-x-3 rounded-full border bg-card" aria-hidden />
      <span className="absolute top-[calc(50%+10px)] left-0 size-2 -translate-x-[26px] rounded-full border bg-card" aria-hidden />
      <span className="absolute top-[calc(50%+18px)] left-0 size-1.5 -translate-x-10 rounded-full border bg-card" aria-hidden />
    </div>
  )
}

/**
 * How far the model server has read the prompt (llama.cpp reports it): a bar with the share, the tokens and,
 * once there is a pace to go by, the time left. Gone once the whole prompt is read.
 */
function PromptBar({ progress }: { progress: PromptProgress }) {
  const { t } = useI18n()
  const share = promptShare(progress)
  if (share >= 1) return null
  const todo = progress.total - progress.cache
  const done = progress.processed - progress.cache
  const perSecond = progress.timeMs > 0 ? (done / progress.timeMs) * 1000 : 0
  const left = perSecond > 0 && progress.timeMs >= 1500 ? Math.ceil((todo - done) / perSecond) : null
  const percent = `${Math.floor(share * 100)}%`
  return (
    <div className="w-72 space-y-1.5" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.floor(share * 100)}>
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="font-medium text-foreground">{t('Reading the conversation… {percent}', { percent })}</span>
        {left !== null && <span className="text-muted-foreground">{t('about {time} left', { time: left >= 60 ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : `${left} s` })}</span>}
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
        <div className="h-full rounded-full bg-[var(--series-1)] transition-[width] duration-300 ease-out" style={{ width: percent }} />
      </div>
      <div className="flex justify-between text-[11px] text-muted-foreground">
        <span className="font-mono">{t('{done} of {total} tokens', { done: formatTokens(done), total: formatTokens(todo) })}</span>
        {progress.cache > 0 && <span className="font-mono">{t('{n} from cache', { n: formatTokens(progress.cache) })}</span>}
      </div>
    </div>
  )
}

/** "model (server)" when there are several servers, else the model. */
const waitLabel = (w: ModelWait) => (w.server ? `${w.model} (${w.server})` : w.model)

/** The logo octopus swimming through a stream of scrolling code, talking through a balloon. */
function OctoSwim({ progress, wait }: { progress?: PromptProgress; wait?: ModelWait }) {
  const { t, tn } = useI18n()
  return (
    <div className="flex flex-col gap-3">
    <div role="status" aria-label={t('Thinking')} className="relative mt-16 h-24 w-72">
      <div className="absolute inset-0 overflow-hidden rounded-lg border border-border/60 bg-muted/40">
        {CODE_ROWS.slice(0, 5).map((row, i) => (
          <div
            key={i}
            className="octo-code absolute left-0 flex w-max font-mono text-[10px] whitespace-pre text-muted-foreground/50"
            style={{ top: 4 + i * 18, animationDuration: `${14 + i * 3}s`, animationDirection: i % 2 ? 'reverse' : 'normal' }}
          >
            <span>{(row + '   ·   ').repeat(3)}</span>
            <span aria-hidden>{(row + '   ·   ').repeat(3)}</span>
          </div>
        ))}
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-r from-background/80 via-transparent to-background/80" />
      </div>
      <div className="absolute inset-0 flex items-center justify-center">
        <svg
          viewBox={OCTOPUS_VIEWBOX}
          className="octo-body relative h-[88px] w-20 overflow-visible"
          aria-hidden
          dangerouslySetInnerHTML={{ __html: OCTOPUS_INNER }}
        />
      </div>
      <OctoBalloon />
    </div>
    {wait && (
      <p className="flex w-72 items-center justify-center gap-1.5 text-xs text-muted-foreground" role="status">
        <Hourglass className="size-3.5 shrink-0 animate-pulse" />
        <span className="min-w-0 truncate" title={wait.server ? `${wait.model} · ${wait.server}` : wait.model}>
          {wait.ahead > 0
            ? tn(wait.ahead, 'Waiting for {model}: {n} request ahead', 'Waiting for {model}: {n} requests ahead', { model: waitLabel(wait) })
            : t('Waiting for {model}: next in line', { model: waitLabel(wait) })}
        </span>
      </p>
    )}
    {progress && <PromptBar progress={progress} />}
    </div>
  )
}

interface AssistantProps {
  message: AssistantMessage
  /** How far the server has read this request's prompt (llama.cpp). */
  progress?: PromptProgress
  /** Waiting for a free slot on the model. */
  wait?: ModelWait
  showReasoning: boolean
  canRegenerate: boolean
  onRegenerate: () => void
}

const AssistantReply = memo(function AssistantReply({
  message,
  progress,
  wait,
  showReasoning,
  canRegenerate,
  onRegenerate
}: AssistantProps) {
  const { t, rich } = useI18n()
  const streaming = message.status === 'streaming'
  const hasContent = message.content.trim().length > 0
  const thinking = streaming && !hasContent && !message.tool_calls?.length
  const pendingCalls = streaming ? (message.tool_calls ?? []) : []

  if (!streaming && !hasContent && !message.error && !(showReasoning && message.reasoning) && message.status !== 'stopped')
    return null

  return (
    <div className="group space-y-2">
      {showReasoning && message.reasoning.trim() && <Reasoning text={message.reasoning} streaming={thinking} />}
      {hasContent && <Markdown text={message.content} streaming={streaming} />}
      {thinking && !message.reasoning && <OctoSwim progress={progress} wait={wait} />}
      {pendingCalls.map((c, i) => (
        <div key={c.id || i} className="flex items-center gap-2 text-xs text-muted-foreground">
          <Wrench className="size-3.5 animate-pulse" />
          {rich('Preparing {tool}…', { tool: <span className="font-mono">{c.function.name || t('tool call')}</span> })}
        </div>
      ))}
      {message.status === 'stopped' && <div className="text-xs text-muted-foreground italic">{t('Stopped.')}</div>}
      {message.error && (
        <div className="flex items-start gap-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-500">
          <AlertCircle className="mt-0.5 size-4 shrink-0" />
          <span className="break-words">{message.error}</span>
        </div>
      )}
      {!streaming && (hasContent || canRegenerate) && (
        <div className="flex gap-0.5 opacity-0 transition group-hover:opacity-100 pointer-coarse:opacity-100">
          {hasContent && <CopyButton text={message.content} />}
          {canRegenerate && (
            <IconAction label={t('Regenerate')} onClick={onRegenerate}>
              <RotateCcw />
            </IconAction>
          )}
        </div>
      )}
    </div>
  )
})

interface ListProps {
  messages: Message[]
  running: boolean
  showReasoning: boolean
  agents: AgentDefinition[]
  checkpoints: Checkpoint[]
  /** Prompt reading progress per message id (llama.cpp). */
  progress: Record<string, PromptProgress>
  /** Requests waiting for a free slot on their model, per message id. */
  waits: Record<string, ModelWait>
  onRewind: (messageId: string, mode: 'files' | 'both') => void
  onEdit: (messageId: string, text: string) => void
  onRegenerate: () => void
  onDecision: (messageId: string, decision: ApprovalDecision) => void
  onAnswer: (messageId: string, answer: QuestionAnswer | null) => void
  onOpenChat: (chatId: string) => void
}

export function MessageList({
  messages,
  running,
  showReasoning,
  agents,
  checkpoints,
  progress,
  waits,
  onRewind,
  onEdit,
  onRegenerate,
  onDecision,
  onAnswer,
  onOpenChat
}: ListProps) {
  const { t } = useI18n()
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickToBottom = useRef(true)

  const [awayFromBottom, setAwayFromBottom] = useState(false)
  const checkPosition = () => {
    const el = scrollRef.current
    if (!el) return
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    stickToBottom.current = atBottom
    setAwayFromBottom(!atBottom)
  }
  const scrollToBottom = () => {
    const el = scrollRef.current
    if (!el) return
    stickToBottom.current = true
    // No animation while a reply streams: the bottom would move away under it.
    el.scrollTo({ top: el.scrollHeight, behavior: running ? 'auto' : 'smooth' })
  }

  // Follow new output only while the user is already at the bottom.
  useEffect(() => {
    const el = scrollRef.current
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight
    checkPosition() // a shorter chat may have no scroll event to hide the button
  }, [messages])

  const lastAssistant = messages.findLastIndex((m) => m.role === 'assistant')

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
    <div ref={scrollRef} className="flex-1 overflow-y-auto" onScroll={checkPosition}>
      <div className="mx-auto flex max-w-3xl flex-col gap-5 px-6 py-6 max-md:px-3">
        {messages.map((m, i) => {
          if (m.role === 'user')
            return (
              <UserBubble
                key={m.id}
                message={m}
                checkpoints={checkpoints.filter((c) => c.messageId === m.id)}
                canRewind={!running}
                onRewind={onRewind}
                onEdit={onEdit}
              />
            )
          if (m.role === 'notice') return <Notice key={m.id} message={m} />
          if (m.role === 'compaction') return <Compaction key={m.id} message={m} showReasoning={showReasoning} progress={progress[m.id]} wait={waits[m.id]} />
          if (m.role === 'tool')
            return <ToolCard key={m.id} message={m} agents={agents} onDecision={onDecision} onAnswer={onAnswer} onOpenChat={onOpenChat} />
          return (
            <AssistantReply
              key={m.id}
              message={m}
              progress={progress[m.id]}
              wait={waits[m.id]}
              showReasoning={showReasoning}
              canRegenerate={!running && i === lastAssistant}
              onRegenerate={onRegenerate}
            />
          )
        })}
      </div>
    </div>
      {awayFromBottom && (
        <button
          type="button"
          onClick={scrollToBottom}
          title={t('Scroll to bottom')}
          aria-label={t('Scroll to bottom')}
          className="absolute bottom-3 left-1/2 flex size-9 -translate-x-1/2 items-center justify-center rounded-full border bg-card text-muted-foreground shadow-md hover:bg-accent hover:text-foreground"
        >
          <ArrowDown className="size-4" />
        </button>
      )}
    </div>
  )
}
