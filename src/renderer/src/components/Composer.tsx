import { useEffect, useRef, useState } from 'react'
import { ArrowUp, Brain, ChevronUp, FileText, FoldVertical, ImagePlus, ListPlus, Play, Sparkles, Square, X } from 'lucide-react'
import { formatPercent, formatTokens, type SliceKey, type TokenStats } from '@shared/tokens'
import { Donut, DonutCenter, Legend } from '@/components/TokenPie'
import { IMAGE_MIME_TYPES, MAX_IMAGES_PER_MESSAGE, PDF_MIME, THINKING_EFFORTS, type ImageUpload, type QueuedMessage, type SkillInfo, type ThinkingEffort } from '@shared/types'
import { cn } from '@/lib/utils'
import { isTouch } from '@/lib/screen'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { Thumb } from '@/components/ImageView'
import { fileToUpload, imageTypeOf, isPdf, UNSUPPORTED_IMAGE, uploadUrl } from '@/lib/images'
import { EFFORT_NAMES, useI18n } from '@/lib/i18n'

interface Props {
  chatId: string | null
  /** The agent the message goes to: its skills can be picked. */
  agentId?: string
  running: boolean
  placeholder?: string
  effort?: ThinkingEffort
  /** The agent's default effort, used while the chat has none. */
  defaultEffort?: ThinkingEffort
  onEffortChange: (effort: ThinkingEffort | undefined) => void
  /** Token usage of this chat, with the model's context window folded in. */
  stats?: TokenStats
  /** Text and images to put in the box (set after a rewind); a new nonce replaces what is there. */
  seed?: { chatId: string; text: string; images?: ImageUpload[]; nonce: number }
  onSend: (text: string, images: ImageUpload[], skills: string[]) => void
  /** Messages waiting for the current task to finish. */
  queued?: QueuedMessage[]
  onUnqueue: (queuedId: string) => void
  onResumeQueue: () => void
  /** Summarizes the conversation to free up context ("/compact [focus]" or the meter's button); unset when there is nothing to compact. */
  onCompact?: (instructions: string) => void
  onStop: () => void
}

/** "/compact" or "/compact <what the summary should focus on>". */
const COMPACT_COMMAND = /^\/compact(?:\s+([\s\S]*))?$/

/** An image waiting to be sent. `preview` is a "data:" URL (the page's CSP does not allow blob: images). */
interface Attachment {
  key: string
  upload: ImageUpload
  preview: string
}

const ACCEPT = [...IMAGE_MIME_TYPES, PDF_MIME].join(',')

export function Composer({
  chatId,
  agentId,
  running,
  placeholder,
  effort,
  defaultEffort,
  onEffortChange,
  stats,
  seed,
  onSend,
  queued,
  onUnqueue,
  onResumeQueue,
  onCompact,
  onStop
}: Props) {
  const { t, tn } = useI18n()
  // Keep an unsent draft per chat while switching between them.
  const drafts = useRef(new Map<string, string>())
  const imageDrafts = useRef(new Map<string, Attachment[]>())
  const [text, setText] = useState('')
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [problem, setProblem] = useState('')
  const [dragging, setDragging] = useState(false)
  // Skills the user can pick for this message (the agent's), and the ones picked so far.
  const [skillList, setSkillList] = useState<SkillInfo[]>([])
  const [picked, setPicked] = useState<string[]>([])
  const [menuIndex, setMenuIndex] = useState(0)
  const [menuClosed, setMenuClosed] = useState(false)
  const ref = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  // The latest values, for the window-level drop handlers below.
  const live = useRef({ attachments, chatId })
  live.current = { attachments, chatId }

  useEffect(() => {
    setText(chatId ? (drafts.current.get(chatId) ?? '') : '')
    setAttachments(chatId ? (imageDrafts.current.get(chatId) ?? []) : [])
    setProblem('')
    setPicked([])
    if (!isTouch()) ref.current?.focus() // on a phone that would pop up the keyboard
  }, [chatId])

  const loadSkills = () => {
    window.octo.listSkills(agentId).then(setSkillList, () => setSkillList([]))
  }
  useEffect(loadSkills, [agentId, chatId]) // eslint-disable-line react-hooks/exhaustive-deps

  // Typing "/" at the start suggests skills ("/res" finds "Deep Research").
  const slash = /^\/([^\s]*)$/.exec(text)
  const suggestions =
    slash && !menuClosed
      ? skillList.filter(
          (s) => !picked.includes(s.name) && s.name.toLowerCase().replace(/\s+/g, '-').includes(slash[1].toLowerCase())
        )
      : []
  useEffect(() => setMenuIndex(0), [slash?.[1]])
  useEffect(() => setMenuClosed(false), [slash === null])

  const pick = (name: string) => {
    setPicked((p) => (p.includes(name) ? p : [...p, name]))
    if (slash) update('')
    ref.current?.focus()
  }

  useEffect(() => {
    if (!seed || seed.chatId !== chatId) return
    update(seed.text)
    updateAttachments(
      (seed.images ?? []).map((upload) => ({ key: crypto.randomUUID(), upload, preview: uploadUrl(upload) }))
    )
    ref.current?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seed?.nonce])

  const update = (value: string) => {
    setText(value)
    if (chatId) drafts.current.set(chatId, value)
  }

  const updateAttachments = (next: Attachment[]) => {
    setAttachments(next)
    if (live.current.chatId) imageDrafts.current.set(live.current.chatId, next)
  }

  /** Reads image files (picked, dropped or pasted) and adds them to the message. */
  const addFiles = async (files: File[]) => {
    if (!files.length) return
    const images = files.filter((f) => imageTypeOf(f) || isPdf(f))
    const errors: string[] = []
    if (images.length < files.length) errors.push(t(UNSUPPORTED_IMAGE))
    const room = MAX_IMAGES_PER_MESSAGE - live.current.attachments.length
    if (images.length > room) errors.push(t('At most {n} images per message.', { n: MAX_IMAGES_PER_MESSAGE }))
    const added: Attachment[] = []
    for (const file of images.slice(0, Math.max(0, room))) {
      try {
        const upload = await fileToUpload(file)
        added.push({ key: crypto.randomUUID(), upload, preview: uploadUrl(upload) })
      } catch (err) {
        errors.push((err as Error).message)
      }
    }
    setProblem([...new Set(errors)].join(' '))
    // Read the list again: it may have changed while the files were being read.
    if (added.length) updateAttachments([...live.current.attachments, ...added])
  }

  const remove = (key: string) => {
    updateAttachments(live.current.attachments.filter((a) => a.key !== key))
    setProblem('')
  }

  // Dropping files anywhere in the window attaches them (and keeps the browser from opening them).
  const addFilesRef = useRef(addFiles)
  addFilesRef.current = addFiles
  useEffect(() => {
    const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files')
    let depth = 0
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return
      depth++
      setDragging(true)
    }
    const over = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    }
    const leave = (e: DragEvent) => {
      if (!hasFiles(e)) return
      depth = Math.max(0, depth - 1)
      if (depth === 0) setDragging(false)
    }
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      depth = 0
      setDragging(false)
      void addFilesRef.current([...(e.dataTransfer?.files ?? [])])
    }
    window.addEventListener('dragenter', enter)
    window.addEventListener('dragover', over)
    window.addEventListener('dragleave', leave)
    window.addEventListener('drop', drop)
    return () => {
      window.removeEventListener('dragenter', enter)
      window.removeEventListener('dragover', over)
      window.removeEventListener('dragleave', leave)
      window.removeEventListener('drop', drop)
    }
  }, [])

  const canSend = !!text.trim() || attachments.length > 0

  const submit = () => {
    const value = text.trim()
    if (!value && !attachments.length) return
    const command = COMPACT_COMMAND.exec(value)
    if (command && !attachments.length) {
      if (running) return setProblem(t('Wait for the current task to finish before compacting.'))
      if (!onCompact) return setProblem(t('There is nothing to compact yet.'))
      onCompact(command[1]?.trim() ?? '')
      update('')
      setProblem('')
      return
    }
    onSend(value, attachments.map((a) => a.upload), picked)
    update('')
    setPicked([])
    updateAttachments([])
    setProblem('')
  }

  return (
    <div className="mx-auto w-full max-w-3xl px-6 pb-5 max-md:px-2 max-md:pb-2">
      {stats && stats.context > 0 && <TokenMeter stats={stats} onCompact={!running && onCompact ? () => onCompact('') : undefined} />}
      {dragging && (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-background/70 backdrop-blur-[1px]">
          <div className="flex items-center gap-3 rounded-2xl border-2 border-dashed border-primary/60 bg-card px-8 py-6 text-sm font-medium shadow-lg">
            <ImagePlus className="size-5" />
            {t('Drop images or PDFs to attach them to your message')}
          </div>
        </div>
      )}
      {problem && <p className="mb-1.5 px-2 text-xs text-red-500">{problem}</p>}
      <input
        ref={picker}
        type="file"
        accept={ACCEPT}
        multiple
        hidden
        onChange={(e) => {
          void addFiles([...(e.target.files ?? [])])
          e.target.value = '' // picking the same file again must still fire
        }}
      />
      {queued && queued.length > 0 && (
        <div className="mb-1.5 rounded-xl border bg-muted/40 p-1.5 text-xs">
          <div className="flex items-center gap-2 px-1.5 pb-1 text-muted-foreground">
            <span className="flex-1">
              {running
                ? tn(queued.length, '{n} message queued, sent when the current task is done', '{n} messages queued, sent one by one when the current task is done')
                : tn(queued.length, 'Queue paused: {n} message waiting', 'Queue paused: {n} messages waiting')}
            </span>
            {!running && (
              <button type="button" className="flex items-center gap-1 rounded px-1 text-foreground hover:bg-accent" onClick={onResumeQueue}>
                <Play className="size-3" /> {t('Resume')}
              </button>
            )}
          </div>
          <ol className="max-h-32 overflow-auto">
            {queued.map((q) => (
              <li key={q.id} className="flex items-center gap-2 rounded-md px-1.5 py-1 hover:bg-accent">
                <span className="min-w-0 flex-1 truncate" title={q.text}>
                  {q.text}
                </span>
                {q.skills?.map((name) => (
                  <span key={name} className="flex shrink-0 items-center gap-1 text-muted-foreground">
                    <Sparkles className="size-3" /> {name}
                  </span>
                ))}
                {q.attachments > 0 && (
                  <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
                    <FileText className="size-3" /> {q.attachments}
                  </span>
                )}
                <button
                  type="button"
                  className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
                  title={t('Remove')}
                  onClick={() => onUnqueue(q.id)}
                >
                  <X className="size-3" />
                </button>
              </li>
            ))}
          </ol>
        </div>
      )}
      <div className="relative rounded-2xl border bg-card shadow-sm focus-within:ring-2 focus-within:ring-ring/40">
        {suggestions.length > 0 && (
          <div
            role="listbox"
            className="absolute right-2 bottom-full left-2 z-30 mb-2 max-h-64 overflow-auto rounded-xl border bg-popover p-1 text-popover-foreground shadow-md"
          >
            <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">{t('Skills')}</div>
            {suggestions.map((s, i) => (
              <button
                key={s.name}
                type="button"
                role="option"
                aria-selected={i === menuIndex}
                className={cn('flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left', i === menuIndex && 'bg-accent')}
                onMouseEnter={() => setMenuIndex(i)}
                onMouseDown={(e) => {
                  e.preventDefault()
                  pick(s.name)
                }}
              >
                <Sparkles className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0">
                  <span className="block text-sm font-medium">{s.name}</span>
                  <span className="line-clamp-2 block text-xs text-muted-foreground">{s.description}</span>
                </span>
              </button>
            ))}
          </div>
        )}
        {picked.length > 0 && (
          <div className="flex flex-wrap gap-1.5 px-3 pt-3">
            {picked.map((name) => (
              <span key={name} className="flex items-center gap-1 rounded-md bg-muted py-0.5 pr-1 pl-2 text-xs">
                <Sparkles className="size-3 text-muted-foreground" />
                {name}
                <button
                  type="button"
                  className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                  title={t('Remove')}
                  onClick={() => setPicked(picked.filter((n) => n !== name))}
                >
                  <X className="size-3" />
                </button>
              </span>
            ))}
          </div>
        )}
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-2 px-3 pt-3">
            {attachments.map((a) => (
              <div key={a.key} className="group/thumb relative">
                {a.upload.mimeType === PDF_MIME ? (
                  <div className="flex h-16 w-32 flex-col justify-between rounded-lg border bg-muted/40 p-2" title={a.upload.name}>
                    <FileText className="size-5 text-muted-foreground" />
                    <span className="truncate text-xs">{a.upload.name || 'PDF'}</span>
                  </div>
                ) : (
                  <Thumb src={a.preview} name={a.upload.name} className="size-16" />
                )}
                <button
                  type="button"
                  className="absolute -top-1.5 -right-1.5 flex size-5 items-center justify-center rounded-full border bg-background text-muted-foreground opacity-0 shadow-sm transition group-hover/thumb:opacity-100 pointer-coarse:opacity-100 hover:text-foreground focus-visible:opacity-100"
                  title={t('Remove image')}
                  onClick={() => remove(a.key)}
                >
                  <X className="size-3" />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="flex items-end gap-2 p-2 max-md:flex-wrap">
          <Button
            size="icon"
            variant="ghost"
            className="size-9 shrink-0 rounded-xl text-muted-foreground"
            title={t('Attach images or PDFs (or drop or paste them)')}
            disabled={attachments.length >= MAX_IMAGES_PER_MESSAGE}
            onClick={() => picker.current?.click()}
          >
            <ImagePlus />
          </Button>
          {skillList.length > 0 && (
            <DropdownMenu onOpenChange={(open) => open && loadSkills()}>
              <DropdownMenuTrigger asChild>
                <Button
                  size="icon"
                  variant="ghost"
                  className="size-9 shrink-0 rounded-xl text-muted-foreground"
                  title={t('Use a skill for this message (or type /)')}
                >
                  <Sparkles />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-w-80">
                <DropdownMenuLabel>{t('Skills')}</DropdownMenuLabel>
                {skillList.map((s) => (
                  <DropdownMenuItem key={s.name} disabled={picked.includes(s.name)} onSelect={() => pick(s.name)} className="items-start">
                    <span className="min-w-0">
                      <span className="block text-sm font-medium">{s.name}</span>
                      <span className="line-clamp-2 block text-xs text-muted-foreground">{s.description}</span>
                    </span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <Textarea
            ref={ref}
            value={text}
            rows={1}
            placeholder={isTouch() ? t('Message…') : running ? t('Queue a message…  (Enter to add it, sent when the current task is done)') : placeholder ?? t('Message {name}…  (Enter to send, Shift+Enter for a new line)', { name: 'OctoCoder' })}
            className="max-h-60 min-h-10 min-w-32 flex-1 max-md:order-first max-md:basis-full resize-none border-0 bg-transparent shadow-none focus-visible:ring-0 dark:bg-transparent"
            onChange={(e) => update(e.target.value)}
            onPaste={(e) => {
              const files = [...e.clipboardData.files].filter((f) => imageTypeOf(f) || isPdf(f))
              if (!files.length) return
              // A copied picture has no text; a copied web page may have both, so keep its text.
              if (!e.clipboardData.getData('text/plain')) e.preventDefault()
              void addFiles(files)
            }}
            onKeyDown={(e) => {
              if (suggestions.length && !e.nativeEvent.isComposing) {
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault()
                  setMenuIndex((i) => (i + (e.key === 'ArrowDown' ? 1 : suggestions.length - 1)) % suggestions.length)
                  return
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault()
                  pick(suggestions[Math.min(menuIndex, suggestions.length - 1)].name)
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setMenuClosed(true)
                  return
                }
              }
              // A phone keyboard has no Shift+Enter: Enter is a new line there, and the button sends.
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !isTouch()) {
                e.preventDefault()
                submit()
              }
            }}
          />
          <Select
            value={effort ?? 'default'}
            onValueChange={(v) => onEffortChange(v === 'default' ? undefined : (v as ThinkingEffort))}
            disabled={!chatId || running}
          >
            <SelectTrigger size="sm" className="h-9 w-auto max-w-56 min-w-9 shrink gap-1.5 rounded-xl border-0 text-xs shadow-none" title={t('Thinking effort for this chat')}>
              <Brain className="size-3.5" />
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              <SelectItem value="default">{defaultEffort ? t('Effort: agent default ({effort})', { effort: t(EFFORT_NAMES[defaultEffort]) }) : t('Effort: default')}</SelectItem>
              {THINKING_EFFORTS.map((e) => (
                <SelectItem key={e} value={e}>
                  {t('Effort: {effort}', { effort: t(EFFORT_NAMES[e]) })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {running && (
            <Button size="icon" variant="secondary" className="size-9 rounded-xl" onClick={onStop} title={t('Stop')}>
              <Square className="fill-current" />
            </Button>
          )}
          {(!running || canSend) && (
            <Button size="icon" className="size-9 rounded-xl" disabled={!canSend} onClick={submit} title={running ? t('Add to queue') : t('Send')}>
              {running ? <ListPlus /> : <ArrowUp />}
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}

export function TokenMeter({ stats, defaultOpen = false, onCompact }: { stats: TokenStats; defaultOpen?: boolean; onCompact?: () => void }) {
  const { t, tn } = useI18n()
  const [open, setOpen] = useState(defaultOpen)
  const [hovered, setHovered] = useState<SliceKey | null>(null)
  const known = stats.window > 0
  // The whole circle is the window; past it (context over the window) it is the context itself.
  const total = known ? Math.max(stats.window, stats.context) : stats.context
  const tilde = stats.estimated ? '~' : ''
  const tone = stats.share > 0.95 ? 'text-red-500' : stats.share > 0.8 ? 'text-amber-500' : 'text-muted-foreground'
  const summary = known
    ? t('Context {used} of {window} tokens ({percent} used)', { used: tilde + stats.context.toLocaleString(), window: stats.window.toLocaleString(), percent: formatPercent(stats.share) })
    : t('Context {used} tokens', { used: tilde + stats.context.toLocaleString() })

  return (
    <div className="mb-1.5 px-2 text-[11px]">
      {open && (
        <div className="mb-1.5 ml-auto w-full max-w-md rounded-lg border bg-card p-3 text-xs shadow-sm">
          <div className={cn('mb-2 font-medium', tone === 'text-muted-foreground' ? 'text-foreground' : tone)}>{summary}</div>
          <div className="flex items-center gap-4">
            <Donut slices={stats.slices} total={total} size={116} surface="var(--card)" hovered={hovered} onHover={setHovered} label={summary}>
              <DonutCenter hovered={hovered} slices={stats.slices} total={total} used={stats.share} windowKnown={known} />
            </Donut>
            <Legend slices={stats.slices} total={total} hovered={hovered} onHover={setHovered} />
          </div>
          <dl className="mt-3 grid grid-cols-[1fr_auto_auto] gap-x-4 gap-y-1 border-t pt-2">
            <dt />
            <dd className="text-right text-muted-foreground">{t('input')}</dd>
            <dd className="text-right text-muted-foreground">{t('output')}</dd>
            <dt className="text-muted-foreground" title={t('The most recent request: its prompt, and what the model generated in reply')}>
              {t('Last request')}
            </dt>
            <dd className="text-right font-mono">{stats.lastInput === null ? '–' : stats.lastInput.toLocaleString()}</dd>
            <dd className="text-right font-mono">{stats.lastOutput === null ? '–' : stats.lastOutput.toLocaleString()}</dd>
            <dt
              className="text-muted-foreground"
              title={t('Each request re-sends the conversation, so input adds up much faster than the context grows')}
            >
              {tn(stats.requests, 'Whole chat ({n} request)', 'Whole chat ({n} requests)')}
            </dt>
            <dd className="text-right font-mono">
              {stats.totalsEstimated ? '~' : ''}
              {stats.totalInput.toLocaleString()}
            </dd>
            <dd className="text-right font-mono">
              {stats.totalsEstimated ? '~' : ''}
              {stats.totalOutput.toLocaleString()}
            </dd>
          </dl>
          {!known && <p className="mt-2 text-muted-foreground">{t('Set the context window in Settings to see free space and how full it is.')}</p>}
          {onCompact && (
            <div className="mt-3 flex items-center gap-3 border-t pt-2">
              <p className="flex-1 text-muted-foreground">
                {t('Compacting replaces the conversation with a summary, so the model keeps the essentials and the context frees up. Type /compact <focus> to say what the summary should keep.')}
              </p>
              <Button
                variant="outline"
                size="sm"
                className="shrink-0"
                onClick={() => {
                  setOpen(false)
                  onCompact()
                }}
              >
                <FoldVertical />
                {t('Compact')}
              </Button>
            </div>
          )}
          <p className="mt-2 text-muted-foreground">
            {stats.estimated
              ? t('The context total is partly estimated (~); how it divides between the parts is estimated from text length. Chats of delegated agents are counted in their own chats.')
              : t('The context total is the server’s count; how it divides between the parts is estimated from text length. Chats of delegated agents are counted in their own chats.')}
          </p>
        </div>
      )}
      <button
        className={cn('ml-auto flex items-center gap-2 rounded-md px-1.5 py-0.5 hover:bg-accent', tone)}
        onClick={() => setOpen(!open)}
        title={t('{summary}. Click for details.', { summary })}
      >
        <Donut slices={stats.slices} total={total} size={22} gap={1} surface="var(--background)" label={summary} />
        <span className="font-mono">
          {known ? formatPercent(stats.share) : `${tilde}${formatTokens(stats.context)}`}
        </span>
        <ChevronUp className={cn('size-3 transition-transform', !open && 'rotate-180')} />
      </button>
    </div>
  )
}

