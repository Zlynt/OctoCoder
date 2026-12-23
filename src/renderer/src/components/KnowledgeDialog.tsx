import { useState } from 'react'
import { ArrowRight } from 'lucide-react'
import type { ChatKnowledge, KnowledgeNode } from '@shared/types'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { KnowledgeGraph } from '@/components/KnowledgeGraph'
import { cn } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'

const STATE_STYLE: Record<string, string> = {
  open: 'bg-blue-500/15 text-blue-600 dark:text-blue-400',
  running: 'bg-amber-500/15 text-amber-600 dark:text-amber-400',
  done: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
  blocked: 'bg-red-500/15 text-red-600 dark:text-red-400',
  dropped: 'bg-muted text-muted-foreground'
}

/** The exploration graph as an outline: goals at the top, what each spawned / yielded underneath. */
function Outline({ k }: { k: ChatKnowledge }) {
  const byId = new Map(k.nodes.map((n) => [n.id, n]))
  const kids = new Map<number, Array<{ rel: string; node: KnowledgeNode }>>()
  const hasParent = new Set<number>()
  for (const e of k.edges) {
    const node = byId.get(e.to)
    if (!node || !byId.has(e.from)) continue
    kids.set(e.from, [...(kids.get(e.from) ?? []), { rel: e.rel, node }])
    hasParent.add(e.to)
  }
  const roots = k.nodes.filter((n) => !hasParent.has(n.id))
  const row = (n: KnowledgeNode, rel: string | undefined, path: Set<number>, depth: number): React.ReactNode => {
    const children = path.has(n.id) || depth > 12 ? [] : (kids.get(n.id) ?? [])
    return (
      <li key={`${rel}-${n.id}`} className="space-y-1">
        <div className="flex flex-wrap items-baseline gap-1.5">
          {rel && <span className="text-xs text-muted-foreground">{rel}→</span>}
          <span className="rounded bg-muted px-1.5 py-0.5 text-xs">
            #{n.id} {n.kind}
          </span>
          {n.state && <span className={cn('rounded px-1.5 py-0.5 text-xs', STATE_STYLE[n.state])}>{n.state}</span>}
          <span>{n.text}</span>
          {n.entities?.map((e) => (
            <span key={e} className="rounded border px-1.5 text-xs text-muted-foreground">
              @{e}
            </span>
          ))}
        </div>
        {children.length > 0 && <ul className="ml-3 space-y-1 border-l pl-3">{children.map((c) => row(c.node, c.rel, new Set(path).add(n.id), depth + 1))}</ul>}
      </li>
    )
  }
  return <ul className="space-y-2">{roots.map((n) => row(n, undefined, new Set(), 0))}</ul>
}

/** What the agent saved for this chat: an exploration graph and an entity graph (see shared/knowledge.ts). Read-only. */
export function KnowledgeDialog({ knowledge, open, onOpenChange }: { knowledge?: ChatKnowledge; open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useI18n()
  const k = knowledge
  const [tab, setTab] = useState<'exploration' | 'graph' | 'list'>('exploration')
  const empty = !k || (!k.nodes?.length && !k.entities?.length && !k.relations?.length)
  const tabs = [
    { id: 'exploration', label: t('Exploration') },
    { id: 'graph', label: t('Entity graph') },
    { id: 'list', label: t('List') }
  ] as const
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t('Chat knowledge')}</DialogTitle>
          <DialogDescription>{t('Two linked graphs the agent keeps for this chat only: what it is exploring, and the things involved. Ask the agent to change them.')}</DialogDescription>
        </DialogHeader>
        {empty ? (
          <p className="text-sm text-muted-foreground">{t('Nothing saved yet.')}</p>
        ) : (
          <div className="space-y-5 text-sm">
            <div className="flex gap-1 rounded-md bg-muted p-0.5 text-xs">
              {tabs.map(({ id, label }) => (
                <button
                  key={id}
                  onClick={() => setTab(id)}
                  className={cn('flex-1 rounded px-3 py-1', tab === id ? 'bg-background font-medium shadow-sm' : 'text-muted-foreground hover:text-foreground')}
                >
                  {label}
                </button>
              ))}
            </div>
            {tab === 'exploration' &&
              (k.nodes.length ? <Outline k={k} /> : <p className="text-muted-foreground">{t('No goals, intents, facts or notes yet.')}</p>)}
            {tab === 'graph' &&
              (k.entities.length ? <KnowledgeGraph knowledge={k} /> : <p className="text-muted-foreground">{t('The graph has no entities yet.')}</p>)}
            {tab === 'list' && k.entities.length > 0 && (
              <section>
                <h3 className="mb-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">{t('Entities')}</h3>
                <ul className="space-y-2">
                  {k.entities.map((e) => (
                    <li key={e.name} className="rounded-md border px-3 py-2">
                      <div className="font-medium">
                        {e.name}
                        {e.type && <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-xs font-normal text-muted-foreground">{e.type}</span>}
                      </div>
                      {e.facts.length > 0 && (
                        <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted-foreground">
                          {e.facts.map((f, i) => (
                            <li key={i}>{f}</li>
                          ))}
                        </ul>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {tab === 'list' && k.relations.length > 0 && (
              <section>
                <h3 className="mb-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">{t('Relations')}</h3>
                <ul className="space-y-1">
                  {k.relations.map((r, i) => (
                    <li key={i} className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium">{r.from}</span>
                      <ArrowRight className="size-3 text-muted-foreground" />
                      <span className="rounded bg-muted px-1.5 py-0.5 text-xs">{r.relation}</span>
                      <ArrowRight className="size-3 text-muted-foreground" />
                      <span className="font-medium">{r.to}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
