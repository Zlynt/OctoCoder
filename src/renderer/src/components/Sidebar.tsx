import { useState } from 'react'
import {
  Archive,
  ArchiveRestore,
  Bot,
  ChevronRight,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Plus,
  Settings,
  Trash2,
  Users,
  Zap
} from 'lucide-react'
import type { AgentDefinition, ChatMeta } from '@shared/types'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { UpdateButton } from '@/components/Updates'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'

export type View = 'chat' | 'agents' | 'automations'

interface Props {
  view: View
  onViewChange: (view: View) => void
  chats: ChatMeta[]
  agents: AgentDefinition[]
  activeId: string | null
  onSelect: (id: string) => void
  onNew: () => void
  onDelete: (id: string) => void
  onArchive: (id: string, archived: boolean) => void
  onRename: (id: string, title: string) => void
  onOpenSettings: () => void
}

function group(updatedAt: number): 'Today' | 'Yesterday' | 'Previous 7 days' | 'Older' {
  const day = 24 * 60 * 60 * 1000
  const startOfToday = new Date().setHours(0, 0, 0, 0)
  if (updatedAt >= startOfToday) return 'Today'
  if (updatedAt >= startOfToday - day) return 'Yesterday'
  if (updatedAt >= startOfToday - 7 * day) return 'Previous 7 days'
  return 'Older'
}

export function Sidebar(props: Props) {
  const { t } = useI18n()
  const { view, onViewChange, chats, activeId, onNew, onOpenSettings } = props
  const isMac = window.octo.platform === 'darwin'
  const [showArchive, setShowArchive] = useState(false)

  const children = new Map<string, ChatMeta[]>()
  for (const c of chats) {
    if (!c.parentId) continue
    children.set(c.parentId, [...(children.get(c.parentId) ?? []), c])
  }
  // Child chats whose parent is gone are shown at the top level.
  const roots = chats.filter((c) => !c.parentId || !chats.some((p) => p.id === c.parentId))
  const activeRoots = roots.filter((c) => !c.archived)
  const archivedRoots = roots.filter((c) => c.archived)
  const activeInArchive = (c: ChatMeta): boolean => c.id === activeId || (children.get(c.id) ?? []).some(activeInArchive)
  // The archive stays open while you are looking at one of its chats.
  const archiveOpen = showArchive || (view === 'chat' && archivedRoots.some(activeInArchive))
  const groups = new Map<string, ChatMeta[]>()
  for (const c of activeRoots) {
    const g = group(c.updatedAt)
    groups.set(g, [...(groups.get(g) ?? []), c])
  }

  return (
    <aside className="flex w-64 shrink-0 flex-col border-r bg-sidebar text-sidebar-foreground">
      <div className={cn('drag flex items-center gap-2 px-3 pb-2', isMac ? 'pt-11' : 'pt-3')}>
        <span className="text-lg">🐙</span>
        <span className="font-semibold tracking-tight">OctoCoder</span>
        <Button variant="ghost" size="icon" className="no-drag ml-auto size-8" onClick={onNew} title={t('New chat (⌘N)')}>
          <Plus />
        </Button>
      </div>

      <div className="space-y-0.5 px-2 pb-2">
        <NavItem icon={MessageSquare} label={t('Chats')} active={view === 'chat'} onClick={() => onViewChange('chat')} />
        <NavItem icon={Users} label={t('Agents')} active={view === 'agents'} onClick={() => onViewChange('agents')} />
        <NavItem
          icon={Zap}
          label={t('Automations')}
          active={view === 'automations'}
          onClick={() => onViewChange('automations')}
        />
      </div>

      <nav className="flex-1 overflow-y-auto border-t px-2 pb-2">
        {roots.length === 0 && <p className="px-2 py-6 text-center text-sm text-muted-foreground">{t('No chats yet')}</p>}
        {roots.length > 0 && activeRoots.length === 0 && (
          <p className="px-2 py-6 text-center text-sm text-muted-foreground">{t('All chats are archived')}</p>
        )}
        {[...groups].map(([label, items]) => (
          <div key={label} className="mt-3">
            <div className="px-2 pb-1 text-[11px] font-medium text-muted-foreground">{label === 'Today' ? t('Today') : label === 'Yesterday' ? t('Yesterday') : label === 'Previous 7 days' ? t('Previous 7 days') : t('Older')}</div>
            {items.map((chat) => (
              <ChatTree
                key={chat.id}
                chat={chat}
                childrenOf={children}
                depth={0}
                {...props}
                activeId={view === 'chat' ? activeId : null}
              />
            ))}
          </div>
        ))}

        {archivedRoots.length > 0 && (
          <div className="mt-3 border-t pt-2">
            <button
              className="flex w-full items-center gap-1.5 rounded px-2 pb-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
              onClick={() => setShowArchive(!archiveOpen)}
            >
              <ChevronRight className={cn('size-3 transition-transform', archiveOpen && 'rotate-90')} />
              <Archive className="size-3" />
              {t('Archived ({n})', { n: archivedRoots.length })}
            </button>
            {archiveOpen &&
              archivedRoots.map((chat) => (
                <ChatTree
                  key={chat.id}
                  chat={chat}
                  childrenOf={children}
                  depth={0}
                  {...props}
                  activeId={view === 'chat' ? activeId : null}
                />
              ))}
          </div>
        )}
      </nav>

      <div className="border-t p-2">
        <UpdateButton />
        <Button variant="ghost" className="w-full justify-start gap-2" onClick={onOpenSettings}>
          <Settings /> {t('Settings')}
        </Button>
      </div>
    </aside>
  )
}

function NavItem({
  icon: Icon,
  label,
  active,
  onClick
}: {
  icon: typeof Bot
  label: string
  active: boolean
  onClick: () => void
}) {
  return (
    <button
      onClick={onClick}
      className={cn(
        'flex h-8 w-full items-center gap-2 rounded-md px-2 text-sm hover:bg-sidebar-accent',
        active && 'bg-sidebar-accent font-medium'
      )}
    >
      <Icon className="size-4 text-muted-foreground" />
      {label}
    </button>
  )
}

function ChatTree({
  chat,
  childrenOf,
  depth,
  ...props
}: Props & { chat: ChatMeta; childrenOf: Map<string, ChatMeta[]>; depth: number }) {
  const { t } = useI18n()
  const kids = childrenOf.get(chat.id) ?? []
  const containsActive = (c: ChatMeta): boolean =>
    c.id === props.activeId || (childrenOf.get(c.id) ?? []).some(containsActive)
  const busyInside = (c: ChatMeta): boolean =>
    (childrenOf.get(c.id) ?? []).some((k) => k.running || k.awaitingApproval || busyInside(k))
  const [open, setOpen] = useState(false)
  const expanded = open || kids.some(containsActive)
  // Why this chat cannot be archived right now (checked whether or not its delegated chats are shown).
  const busyReason = chat.running
    ? t('it is running')
    : chat.awaitingApproval
      ? t('it is waiting for your approval')
      : busyInside(chat)
        ? t('an agent it delegated to is working')
        : undefined

  return (
    <>
      <ChatItem
        chat={chat}
        depth={depth}
        agentName={props.agents.find((a) => a.id === chat.agentId)?.name}
        hasChildren={kids.length > 0}
        expanded={expanded}
        childBusy={!expanded && busyInside(chat)}
        busyReason={busyReason}
        onToggle={() => setOpen(!expanded)}
        active={chat.id === props.activeId}
        onSelect={() => props.onSelect(chat.id)}
        onDelete={() => props.onDelete(chat.id)}
        onArchive={() => props.onArchive(chat.id, !chat.archived)}
        onRename={(title) => props.onRename(chat.id, title)}
      />
      {expanded &&
        kids.map((k) => <ChatTree key={k.id} {...props} chat={k} childrenOf={childrenOf} depth={depth + 1} />)}
    </>
  )
}

function ChatItem({
  chat,
  depth,
  agentName,
  hasChildren,
  expanded,
  childBusy,
  busyReason,
  onToggle,
  active,
  onSelect,
  onDelete,
  onArchive,
  onRename
}: {
  chat: ChatMeta
  depth: number
  agentName?: string
  hasChildren: boolean
  expanded: boolean
  childBusy: boolean
  busyReason?: string
  onToggle: () => void
  active: boolean
  onSelect: () => void
  onDelete: () => void
  onArchive: () => void
  onRename: (title: string) => void
}) {
  const { t } = useI18n()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(chat.title)
  const Icon = chat.parentId ? Bot : chat.automationId ? Zap : MessageSquare

  if (editing) {
    const commit = () => {
      setEditing(false)
      if (draft.trim() && draft !== chat.title) onRename(draft.trim())
    }
    return (
      <Input
        autoFocus
        value={draft}
        className="h-8 text-sm"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit()
          if (e.key === 'Escape') setEditing(false)
        }}
      />
    )
  }

  return (
    <div
      className={cn(
        'group flex h-8 cursor-pointer items-center gap-1.5 rounded-md pr-2 text-sm hover:bg-sidebar-accent',
        active && 'bg-sidebar-accent font-medium',
        chat.archived && 'text-muted-foreground'
      )}
      style={{ paddingLeft: 4 + depth * 14 }}
      onClick={onSelect}
      onDoubleClick={() => {
        setDraft(chat.title)
        setEditing(true)
      }}
      title={agentName ? `${chat.title} — ${agentName}` : chat.title}
    >
      <button
        className={cn('rounded p-0.5 text-muted-foreground hover:text-foreground', !hasChildren && 'invisible')}
        onClick={(e) => {
          e.stopPropagation()
          onToggle()
        }}
      >
        <ChevronRight className={cn('size-3 transition-transform', expanded && 'rotate-90')} />
      </button>
      {chat.running ? (
        <Loader2 className="size-3.5 shrink-0 animate-spin text-sky-500" />
      ) : (
        <Icon className={cn('size-3.5 shrink-0 text-muted-foreground', chat.automationId && !chat.parentId && 'text-amber-500')} />
      )}
      <span className="min-w-0 flex-1 truncate">{chat.title}</span>
      {(chat.awaitingApproval || childBusy) && (
        <span
          className={cn('size-2 shrink-0 rounded-full', chat.awaitingApproval ? 'bg-amber-500' : 'animate-pulse bg-sky-500')}
          title={chat.awaitingApproval ? t('Waiting for your approval or answer') : t('A delegated agent is working')}
        />
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild onClick={(e) => e.stopPropagation()}>
          <button className="rounded p-0.5 text-muted-foreground opacity-0 group-hover:opacity-100 pointer-coarse:opacity-100 hover:text-foreground data-[state=open]:opacity-100">
            <MoreHorizontal className="size-4" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" onClick={(e) => e.stopPropagation()}>
          <DropdownMenuItem
            onSelect={() => {
              setDraft(chat.title)
              setEditing(true)
            }}
          >
            <Pencil /> {t('Rename')}
          </DropdownMenuItem>
          {depth === 0 && (
            <DropdownMenuItem
              disabled={!chat.archived && !!busyReason}
              title={!chat.archived && busyReason ? t('Stop it first: {reason}', { reason: busyReason }) : undefined}
              onSelect={onArchive}
            >
              {chat.archived ? <ArchiveRestore /> : <Archive />}
              {chat.archived ? t('Unarchive') : !busyReason ? t('Archive') : t('Archive ({reason})', { reason: busyReason })}
              {hasChildren && !chat.archived && !busyReason ? ` ${t('(with delegated chats)')}` : ''}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem variant="destructive" onSelect={onDelete}>
            <Trash2 /> {t('Delete')}{hasChildren ? ` ${t('(with delegated chats)')}` : ''}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
