// Per-chat knowledge, two linked graphs:
//  - an ENTITY graph ("assets"): things with facts and labelled relations, deduplicated by name;
//  - an EXPLORATION graph: typed nodes (goal / intent / fact / finding / note) joined by typed edges
//    (spawns, derived_from, yields, proves), each optionally anchored to entities.
// The prompt gets a bounded overview: live work in full, settled work folded into digests, and the agent
// drills down by id (node_detail) or by keyword (knowledge_search). Nothing here uses embeddings.

import type { ChatKnowledge, KnowledgeEdge, KnowledgeNode, KnowledgeNodeKind, KnowledgeRelationKind } from './types'

export const MAX_NOTE_CHARS = 500
const MAX_NAME = 80
const MAX_FACT = 300
/** Size of the overview in the prompt (characters). The graph itself has no limit. */
export const OVERVIEW_CHARS = 4000
const MAX_BLOCK = 32
const KEEP_RECENT_COLD = 6
const KEEP_RECENT_NOTES = 8

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim()
const key = (s: string): string => norm(s).toLowerCase()
const cut = (s: string, n: number): string => (s.length > n ? s.slice(0, n - 1) + '…' : s)

export const NODE_KINDS: KnowledgeNodeKind[] = ['goal', 'intent', 'fact', 'finding', 'note']
export const NODE_STATES = ['open', 'running', 'done', 'blocked', 'dropped'] as const
const RELATIONS: KnowledgeRelationKind[] = ['spawns', 'derived_from', 'yields', 'proves']

export const emptyKnowledge = (): ChatKnowledge => ({ entities: [], relations: [], nodes: [], edges: [], nextId: 1 })

/** Fills in missing parts and moves the notes of older chats into note nodes. Call on anything loaded from disk. */
export function normalizeKnowledge(k: ChatKnowledge): ChatKnowledge {
  k.entities ??= []
  k.relations ??= []
  k.nodes ??= []
  k.edges ??= []
  k.nextId ??= k.nodes.reduce((m, n) => Math.max(m, n.id), 0) + 1
  const legacy = (k as { notes?: string[] }).notes
  if (legacy) {
    for (const text of legacy) k.nodes.push({ id: k.nextId++, kind: 'note', text, createdAt: Date.now() })
    delete (k as { notes?: string[] }).notes
  }
  return k
}

export const isKnowledgeEmpty = (k?: ChatKnowledge): boolean => !k || (!k.nodes?.length && !k.entities?.length && !k.relations?.length)

// --- entity graph -----------------------------------------------------------------------------------------

function entity(k: ChatKnowledge, name: string, type?: string) {
  const n = norm(name).slice(0, MAX_NAME)
  if (!n) throw new Error('An entity name is empty')
  let e = k.entities.find((x) => key(x.name) === key(n))
  if (!e) {
    e = { name: n, facts: [] }
    k.entities.push(e)
  }
  if (type && norm(type)) e.type = norm(type).slice(0, 40)
  return e
}

export interface GraphInput {
  entities?: Array<{ name?: unknown; type?: unknown; facts?: unknown }>
  relations?: Array<{ from?: unknown; relation?: unknown; to?: unknown }>
}

/** Adds or extends entities and relations; relations create missing entities. Duplicates are merged by name. */
export function addToGraph(k: ChatKnowledge, input: GraphInput): string {
  const snapshot = structuredClone(k)
  let facts = 0
  let rels = 0
  try {
    for (const e of input.entities ?? []) {
      const ent = entity(k, String(e.name ?? ''), e.type ? String(e.type) : undefined)
      for (const f of Array.isArray(e.facts) ? e.facts : e.facts ? [e.facts] : []) {
        const text = norm(String(f)).slice(0, MAX_FACT)
        if (text && !ent.facts.some((x) => key(x) === key(text))) (ent.facts.push(text), facts++)
      }
    }
    for (const r of input.relations ?? []) {
      const from = entity(k, String(r.from ?? '')).name
      const to = entity(k, String(r.to ?? '')).name
      const label = norm(String(r.relation ?? '')).slice(0, 60)
      if (!label) throw new Error('A relation needs a "relation" label')
      if (!k.relations.some((x) => key(x.from) === key(from) && key(x.to) === key(to) && key(x.relation) === key(label))) {
        k.relations.push({ from, relation: label, to })
        rels++
      }
    }
  } catch (err) {
    Object.assign(k, snapshot)
    throw err
  }
  return `Entity graph: ${k.entities.length} entities, ${k.relations.length} relations (${facts} new facts, ${rels} new relations).`
}

/**
 * Removes from the entity graph: an entity and its relations and anchors ("entity"); one of its facts ("entity" +
 * "fact": text it contains); or relations between two entities ("from" + "to", optionally "relation").
 */
export function removeFromGraph(
  k: ChatKnowledge,
  a: { entity?: unknown; fact?: unknown; from?: unknown; to?: unknown; relation?: unknown }
): string {
  if (a.entity) {
    const name = key(String(a.entity))
    const e = k.entities.find((x) => key(x.name) === name)
    if (!e) return `No entity named "${a.entity}".`
    if (a.fact) {
      const needle = key(String(a.fact))
      const kept = e.facts.filter((f) => !f.toLowerCase().includes(needle))
      const gone = e.facts.length - kept.length
      e.facts = kept
      return gone ? `Removed ${gone} fact${gone > 1 ? 's' : ''} from ${e.name}.` : `No fact of ${e.name} contains "${a.fact}".`
    }
    k.entities = k.entities.filter((x) => x !== e)
    const n = k.relations.length
    k.relations = k.relations.filter((r) => key(r.from) !== name && key(r.to) !== name)
    for (const node of k.nodes) if (node.entities) node.entities = node.entities.filter((x) => key(x) !== name)
    return `Removed ${e.name}, ${n - k.relations.length} relations and its anchors.`
  }
  if (a.from && a.to) {
    const from = key(String(a.from))
    const to = key(String(a.to))
    const label = a.relation ? key(String(a.relation)) : ''
    const kept = k.relations.filter((r) => !(key(r.from) === from && key(r.to) === to && (!label || key(r.relation) === label)))
    const gone = k.relations.length - kept.length
    k.relations = kept
    return gone ? `Removed ${gone} relation${gone > 1 ? 's' : ''}.` : 'No such relation.'
  }
  throw new Error('Give "entity" (optionally with "fact"), or "from" and "to" (optionally "relation").')
}

// --- exploration graph ------------------------------------------------------------------------------------

const nodeId = (v: unknown): number => {
  const n = Number(String(v ?? '').replace(/^#/, ''))
  if (!Number.isInteger(n) || n < 1) throw new Error(`"${v}" is not a node id (use the number after # in the overview)`)
  return n
}
const getNode = (k: ChatKnowledge, id: number): KnowledgeNode => {
  const n = k.nodes.find((x) => x.id === id)
  if (!n) throw new Error(`There is no node #${id}`)
  return n
}

/** The edge type that fits a parent → child pair (goal spawns intent, intent yields fact, fact derived_from…). */
function defaultRelation(parent: KnowledgeNodeKind, child: KnowledgeNodeKind): KnowledgeRelationKind {
  if (child === 'intent' && parent === 'goal') return 'spawns'
  if (parent === 'intent' && (child === 'fact' || child === 'finding')) return 'yields'
  if (parent === 'fact' && child === 'finding') return 'proves'
  return 'derived_from'
}

function anchors(k: ChatKnowledge, names: unknown): string[] | undefined {
  const list = (Array.isArray(names) ? names : names ? [names] : []).map((n) => norm(String(n))).filter(Boolean)
  return list.length ? [...new Set(list.map((n) => entity(k, n).name))] : undefined
}

function link(k: ChatKnowledge, from: number, rel: KnowledgeRelationKind, to: number): void {
  if (from === to) throw new Error('A node cannot link to itself')
  if (!k.edges.some((e) => e.from === from && e.to === to && e.rel === rel)) k.edges.push({ from, rel, to })
}

export interface NodeInput {
  kind?: unknown
  text?: unknown
  state?: unknown
  parent?: unknown
  relation?: unknown
  entities?: unknown
}

/**
 * Adds a node. goal/intent start "open". `parent` adds an edge parent → node; `entities` anchors it to entities
 * (created when new). The same kind and text is never stored twice.
 */
export function addNode(k: ChatKnowledge, a: NodeInput): string {
  const kind = String(a.kind ?? 'note') as KnowledgeNodeKind
  if (!NODE_KINDS.includes(kind)) throw new Error(`"kind" must be one of: ${NODE_KINDS.join(', ')}`)
  const text = norm(String(a.text ?? '')).replace(/^[-*]\s+/, '')
  if (!text) throw new Error('"text" is empty')
  if (text.length > MAX_NOTE_CHARS) throw new Error(`The text is too long (${text.length} characters, limit ${MAX_NOTE_CHARS}). Shorten it.`)
  const same = k.nodes.find((n) => n.kind === kind && key(n.text) === key(text))
  if (same) return `Already saved as #${same.id}.`
  const parent = a.parent !== undefined && a.parent !== '' ? getNode(k, nodeId(a.parent)) : undefined
  let state = a.state ? String(a.state) : kind === 'goal' || kind === 'intent' ? 'open' : undefined
  if (state && !(NODE_STATES as readonly string[]).includes(state)) throw new Error(`"state" must be one of: ${NODE_STATES.join(', ')}`)
  if (state && kind !== 'goal' && kind !== 'intent') state = undefined
  const rel = a.relation ? (String(a.relation) as KnowledgeRelationKind) : parent ? defaultRelation(parent.kind, kind) : undefined
  if (rel && !RELATIONS.includes(rel)) throw new Error(`"relation" must be one of: ${RELATIONS.join(', ')}`)
  const snapshot = structuredClone(k)
  try {
    const node: KnowledgeNode = { id: k.nextId++, kind, text, createdAt: Date.now() }
    if (state) node.state = state as KnowledgeNode['state']
    const anch = anchors(k, a.entities)
    if (anch) node.entities = anch
    k.nodes.push(node)
    if (parent && rel) link(k, parent.id, rel, node.id)
    return `Saved #${node.id} (${kind}${node.state ? `, ${node.state}` : ''}).`
  } catch (err) {
    Object.assign(k, snapshot)
    throw err
  }
}

/** Changes a node's state or text, adds anchors, or links it under another node. */
export function updateNode(k: ChatKnowledge, a: { id?: unknown; state?: unknown; text?: unknown; parent?: unknown; relation?: unknown; entities?: unknown }): string {
  const n = getNode(k, nodeId(a.id))
  const done: string[] = []
  if (a.state) {
    const s = String(a.state)
    if (!(NODE_STATES as readonly string[]).includes(s)) throw new Error(`"state" must be one of: ${NODE_STATES.join(', ')}`)
    if (n.kind !== 'goal' && n.kind !== 'intent') throw new Error('Only goals and intents have a state')
    n.state = s as KnowledgeNode['state']
    done.push(`state ${s}`)
  }
  if (a.text) {
    const text = norm(String(a.text))
    if (text.length > MAX_NOTE_CHARS) throw new Error(`The text is too long (limit ${MAX_NOTE_CHARS})`)
    n.text = text
    done.push('text')
  }
  if (a.entities) {
    n.entities = [...new Set([...(n.entities ?? []), ...(anchors(k, a.entities) ?? [])])]
    done.push('anchors')
  }
  if (a.parent !== undefined && a.parent !== '') {
    const p = getNode(k, nodeId(a.parent))
    const rel = a.relation ? (String(a.relation) as KnowledgeRelationKind) : defaultRelation(p.kind, n.kind)
    if (!RELATIONS.includes(rel)) throw new Error(`"relation" must be one of: ${RELATIONS.join(', ')}`)
    link(k, p.id, rel, n.id)
    done.push(`linked under #${p.id}`)
  }
  if (!done.length) throw new Error('Nothing to change: give "state", "text", "entities" or "parent".')
  return `Updated #${n.id}: ${done.join(', ')}.`
}

/** Removes a node and the edges touching it. */
export function removeNode(k: ChatKnowledge, id: unknown): string {
  const n = getNode(k, nodeId(id))
  k.nodes = k.nodes.filter((x) => x !== n)
  const before = k.edges.length
  k.edges = k.edges.filter((e) => e.from !== n.id && e.to !== n.id)
  return `Removed #${n.id} and ${before - k.edges.length} links.`
}

// --- hot / cold folding -------------------------------------------------------------------

const settled = (n: KnowledgeNode): boolean => n.kind === 'intent' && (n.state === 'done' || n.state === 'blocked' || n.state === 'dropped')
const live = (n: KnowledgeNode): boolean => n.kind === 'intent' && (n.state === 'open' || n.state === 'running' || n.state === undefined)

export interface Digest {
  /** "d<smallest member id>": stable while its members stay the same. */
  id: string
  members: number[]
  body: string
}

/**
 * Splits the graph into what stays in view and what is folded. A node is hot when it is a live intent, an ancestor of
 * one, or a live intent's direct child. Only facts, settled intents and older notes can be cold; goals and findings
 * never fold. Connected cold nodes become one digest (at most 32 each); leftover loose ones stay visible if recent.
 */
export function fold(k: ChatKnowledge): { hot: Set<number>; digests: Digest[]; folded: Set<number> } {
  const byId = new Map(k.nodes.map((n) => [n.id, n]))
  const parents = new Map<number, number[]>()
  const children = new Map<number, number[]>()
  for (const e of k.edges) {
    if (!byId.has(e.from) || !byId.has(e.to)) continue
    ;(parents.get(e.to) ?? parents.set(e.to, []).get(e.to)!).push(e.from)
    ;(children.get(e.from) ?? children.set(e.from, []).get(e.from)!).push(e.to)
  }
  const hot = new Set<number>()
  const stack = k.nodes.filter(live).map((n) => n.id)
  const liveIds = [...stack]
  while (stack.length) {
    const id = stack.pop()!
    if (hot.has(id)) continue
    hot.add(id)
    stack.push(...(parents.get(id) ?? []))
  }
  for (const id of liveIds) for (const c of children.get(id) ?? []) hot.add(c)
  // The newest notes stay in view.
  for (const n of k.nodes.filter((x) => x.kind === 'note').slice(-KEEP_RECENT_NOTES)) hot.add(n.id)

  const foldable = (n: KnowledgeNode) => n.kind === 'fact' || n.kind === 'note' || settled(n)
  const cold = new Set(k.nodes.filter((n) => foldable(n) && !hot.has(n.id)).map((n) => n.id))

  // Connected components among cold nodes.
  const seen = new Set<number>()
  const blocks: number[][] = []
  for (const start of [...cold].sort((a, b) => a - b)) {
    if (seen.has(start)) continue
    const comp: number[] = []
    const q = [start]
    seen.add(start)
    while (q.length) {
      const id = q.pop()!
      comp.push(id)
      for (const nb of [...(parents.get(id) ?? []), ...(children.get(id) ?? [])]) if (cold.has(nb) && !seen.has(nb)) (seen.add(nb), q.push(nb))
    }
    comp.sort((a, b) => a - b)
    for (let i = 0; i < comp.length; i += MAX_BLOCK) blocks.push(comp.slice(i, i + MAX_BLOCK))
  }
  const groups: number[][] = blocks.filter((b) => b.length >= 2)
  // Single loose nodes: the newest few stay visible, older ones are folded together per kind.
  const loose = blocks.filter((b) => b.length === 1).map((b) => b[0]).sort((a, b) => a - b)
  const older = loose.slice(0, Math.max(0, loose.length - KEEP_RECENT_COLD))
  for (const kind of NODE_KINDS) {
    const ids = older.filter((id) => byId.get(id)!.kind === kind)
    for (let i = 0; i < ids.length; i += MAX_BLOCK) if (ids.slice(i, i + MAX_BLOCK).length >= 2) groups.push(ids.slice(i, i + MAX_BLOCK))
  }
  const digests = groups.map((members): Digest => {
    const kinds = new Map<string, number>()
    for (const id of members) kinds.set(byId.get(id)!.kind, (kinds.get(byId.get(id)!.kind) ?? 0) + 1)
    const sample = members.slice(-3).map((id) => cut(byId.get(id)!.text, 60))
    return { id: `d${members[0]}`, members, body: `${[...kinds].map(([kd, c]) => `${c} ${kd}${c > 1 ? 's' : ''}`).join(', ')}: ${sample.join(' | ')}${members.length > 3 ? ' …' : ''}` }
  })
  return { hot, digests, folded: new Set(digests.flatMap((d) => d.members)) }
}

// --- reading ----------------------------------------------------------------------------------------------

const line = (n: KnowledgeNode, k?: ChatKnowledge, len = 140): string => {
  const from = k ? k.edges.filter((e) => e.to === n.id).map((e) => `#${e.from}`) : []
  return `#${n.id} ${n.kind}${n.state ? ` [${n.state}]` : ''} ${cut(n.text, len)}${n.entities?.length ? ` @${n.entities.join(',')}` : ''}${from.length ? ` (from ${from.slice(0, 3).join(' ')})` : ''}`
}

/** A bounded overview: goals, live intents, findings, hot nodes, folded digests, the busiest entities. */
export function overview(k: ChatKnowledge, budget = OVERVIEW_CHARS): string {
  const { digests, folded } = fold(k)
  const out: string[] = []
  let used = 0
  const add = (s: string): boolean => {
    if (used + s.length + 1 > budget) return false
    out.push(s)
    used += s.length + 1
    return true
  }
  const section = (title: string, items: string[], more: string) => {
    if (!items.length) return
    if (!add(`${title}:`)) return
    let shown = 0
    for (const it of items) {
      if (!add(`- ${it}`)) break
      shown++
    }
    if (shown < items.length) add(`  … ${items.length - shown} more ${more}`)
  }
  const visible = (n: KnowledgeNode) => !folded.has(n.id)
  const newest = (a: KnowledgeNode, b: KnowledgeNode) => b.id - a.id

  add(`Totals: ${k.nodes.length} nodes, ${k.edges.length} links, ${k.entities.length} entities, ${k.relations.length} entity relations; ${digests.length} folded digests.`)
  section('Goals', k.nodes.filter((n) => n.kind === 'goal').sort(newest).map((n) => line(n, k)), '(list_nodes kind=goal)')
  section('Live intents', k.nodes.filter((n) => live(n)).sort(newest).map((n) => line(n, k)), '(list_nodes kind=intent)')
  section('Findings', k.nodes.filter((n) => n.kind === 'finding').sort(newest).map((n) => line(n, k)), '(list_nodes kind=finding)')
  section('Recent facts, notes and settled work', k.nodes.filter((n) => (n.kind === 'fact' || n.kind === 'note' || settled(n)) && visible(n)).sort(newest).map((n) => line(n, k)), '(list_nodes)')
  section('Folded (use node_detail with the d-id to open)', [...digests].sort((a, b) => b.members[b.members.length - 1] - a.members[a.members.length - 1]).map((d) => `${d.id} (${d.members.length} nodes) ${d.body}`), '(knowledge_search)')
  const degree = new Map<string, number>()
  for (const r of k.relations) for (const n of [r.from, r.to]) degree.set(n, (degree.get(n) ?? 0) + 1)
  for (const n of k.nodes) for (const e of n.entities ?? []) degree.set(e, (degree.get(e) ?? 0) + 1)
  section(
    'Entities (busiest first)',
    [...k.entities].sort((a, b) => (degree.get(b.name) ?? 0) - (degree.get(a.name) ?? 0)).map((e) => `${e.name}${e.type ? ` (${e.type})` : ''}`),
    '(knowledge_search, node_detail name=…)'
  )
  return out.join('\n')
}

/** Everything about one node, a folded digest ("d12"), or an entity (by name). */
export function nodeDetail(k: ChatKnowledge, ref: unknown): string {
  const s = norm(String(ref ?? ''))
  if (!s) throw new Error('"id" is empty')
  const dm = /^d(\d+)$/i.exec(s)
  if (dm) {
    const d = fold(k).digests.find((x) => x.id === `d${dm[1]}`)
    if (!d) throw new Error(`There is no folded digest ${s} (digests change as work settles; see the overview)`)
    return `Digest ${d.id}, ${d.members.length} nodes:\n${d.members.map((id) => line(getNode(k, id), k, 200)).join('\n')}`
  }
  if (/^#?\d+$/.test(s)) {
    const n = getNode(k, nodeId(s))
    const out = [`#${n.id} ${n.kind}${n.state ? ` [${n.state}]` : ''}\n${n.text}`]
    const into = k.edges.filter((e) => e.to === n.id)
    const outOf = k.edges.filter((e) => e.from === n.id)
    if (into.length) out.push(`Comes from: ${into.map((e) => `#${e.from} —${e.rel}→`).join(', ')}`)
    if (outOf.length) out.push(`Leads to:\n${outOf.slice(0, 20).map((e) => `${e.rel}→ ${line(getNode(k, e.to), undefined, 100)}`).join('\n')}${outOf.length > 20 ? `\n… ${outOf.length - 20} more` : ''}`)
    for (const name of n.entities ?? []) out.push(entityText(k, name))
    return out.join('\n')
  }
  const e = k.entities.find((x) => key(x.name) === key(s))
  if (!e) throw new Error(`No node, digest or entity "${s}"`)
  return entityText(k, e.name, true)
}

function entityText(k: ChatKnowledge, name: string, full = false): string {
  const e = k.entities.find((x) => key(x.name) === key(name))
  if (!e) return `Entity ${name} (no longer exists)`
  const rels = k.relations.filter((r) => key(r.from) === key(e.name) || key(r.to) === key(e.name))
  const out = [`Entity ${e.name}${e.type ? ` (${e.type})` : ''}${e.facts.length ? `: ${e.facts.join('; ')}` : ''}`]
  if (rels.length) out.push(`  relations: ${rels.slice(0, full ? 40 : 8).map((r) => `${r.from} —${r.relation}→ ${r.to}`).join('; ')}${rels.length > (full ? 40 : 8) ? `; … ${rels.length - (full ? 40 : 8)} more` : ''}`)
  if (full) {
    const anchored = k.nodes.filter((n) => n.entities?.some((x) => key(x) === key(e.name)))
    if (anchored.length) out.push(`  anchored nodes:\n${anchored.slice(0, 20).map((n) => `  ${line(n, undefined, 100)}`).join('\n')}${anchored.length > 20 ? `\n  … ${anchored.length - 20} more` : ''}`)
  }
  return out.join('\n')
}

/** Nodes filtered by kind, state and text, newest first. */
export function listNodes(k: ChatKnowledge, a: { kind?: unknown; state?: unknown; query?: unknown; limit?: unknown }): string {
  const q = key(String(a.query ?? ''))
  const limit = Math.min(50, Math.max(1, Math.round(Number(a.limit)) || 20))
  const hits = k.nodes
    .filter((n) => (!a.kind || n.kind === a.kind) && (!a.state || n.state === a.state) && (!q || n.text.toLowerCase().includes(q) || n.entities?.some((e) => key(e).includes(q))))
    .sort((x, y) => y.id - x.id)
  if (!hits.length) return 'No matching nodes.'
  return `${hits.slice(0, limit).map((n) => line(n, k)).join('\n')}${hits.length > limit ? `\n… ${hits.length - limit} more (raise "limit" or narrow the filter)` : ''}`
}

const tokens = (s: string): string[] => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []

/** Keyword search (TF-IDF style) over nodes and entities, best first, with the neighbours of each hit. */
export function searchKnowledge(k: ChatKnowledge, query: string, limit = 8): string {
  const q = [...new Set(tokens(query))]
  if (!q.length) throw new Error('"query" is empty')
  type Doc = { text: string; node?: KnowledgeNode; ent?: string }
  const docs: Doc[] = [
    ...k.nodes.map((n): Doc => ({ text: `${n.kind} ${n.text} ${(n.entities ?? []).join(' ')}`, node: n })),
    ...k.entities.map((e): Doc => ({ text: `${e.name} ${e.type ?? ''} ${e.facts.join(' ')}`, ent: e.name }))
  ]
  const lists = docs.map((d) => tokens(d.text))
  const df = new Map<string, number>()
  for (const l of lists) for (const t of new Set(l)) df.set(t, (df.get(t) ?? 0) + 1)
  const scored = docs
    .map((d, i) => {
      let s = 0
      for (const t of q) {
        const tf = lists[i].filter((x) => x === t || (t.length > 3 && x.startsWith(t))).length
        if (tf) s += (1 + Math.log(tf)) * Math.log(1 + docs.length / (df.get(t) ?? 1))
      }
      return { d, s: s / Math.sqrt(lists[i].length || 1) }
    })
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, Math.min(25, Math.max(1, limit)))
  if (!scored.length) return 'Nothing matches. Try other words, or list_nodes / the overview.'
  return scored.map(({ d }, i) => `${i + 1}. ${d.node ? line(d.node, k, 200) : entityText(k, d.ent!)}`).join('\n')
}

/** The system prompt section: how to use the chat's knowledge, then the bounded overview. */
export function formatKnowledge(k: ChatKnowledge | undefined): string {
  const body = k && !isKnowledgeEmpty(k) ? overview(k) : '(Nothing saved yet.)'
  return (
    '\n\n# This chat\'s knowledge graph\n' +
    'You keep two linked graphs for THIS conversation only (no size limit, so below is just an overview). ' +
    'EXPLORATION graph, nodes numbered #id: goal (what the user wants), intent (a step or direction you pursue; open/running/done/blocked/dropped), ' +
    'fact (something learned), finding (a conclusion or result), note (a preference, decision or reminder); linked by spawns / yields / derived_from / proves. ' +
    'ENTITY graph: things (people, files, components, concepts) with facts and labelled relations. Nodes can be anchored to entities.\n' +
    'Use node_add (with "parent" to link, "entities" to anchor) and node_update (e.g. set an intent done) as you work, save_note for a quick note, graph_add for entities. ' +
    'Settled work is folded into digests (d-ids): open them with node_detail. Look things up with knowledge_search (keywords) or list_nodes before assuming you do not know. ' +
    'Keep it current: finish intents, remove what is wrong. It survives compaction. Do not save secrets.\n' +
    `<chat-knowledge>\n${body}\n</chat-knowledge>`
  )
}

export type { KnowledgeEdge }
