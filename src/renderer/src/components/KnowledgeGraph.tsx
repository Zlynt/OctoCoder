import { useEffect, useMemo, useRef, useState } from 'react'
import { Maximize, ZoomIn, ZoomOut } from 'lucide-react'
import type { ChatKnowledge } from '@shared/types'
import { useI18n } from '@/lib/i18n'

const W = 720
const H = 460
const R = 9

interface Pos {
  x: number
  y: number
}

/** A small force-directed layout (repulsion, springs along relations, pull to the centre), deterministic. */
function layout(k: ChatKnowledge): Pos[] {
  const n = k.entities.length
  const index = new Map(k.entities.map((e, i) => [e.name.toLowerCase(), i]))
  const pos: Pos[] = k.entities.map((_, i) => ({ x: W / 2 + Math.cos((i / n) * 2 * Math.PI) * 140, y: H / 2 + Math.sin((i / n) * 2 * Math.PI) * 140 }))
  const edges = k.relations
    .map((r) => [index.get(r.from.toLowerCase()), index.get(r.to.toLowerCase())] as const)
    .filter((e): e is readonly [number, number] => e[0] !== undefined && e[1] !== undefined && e[0] !== e[1])
  const rest = Math.min(170, 60 + 400 / Math.sqrt(Math.max(n, 1)))
  for (let it = 0; it < 300; it++) {
    const cool = 1 - it / 300
    const f = pos.map(() => ({ x: 0, y: 0 }))
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let dx = pos[i].x - pos[j].x
        let dy = pos[i].y - pos[j].y
        const d2 = Math.max(dx * dx + dy * dy, 25)
        const d = Math.sqrt(d2)
        const push = 9000 / d2
        dx /= d
        dy /= d
        f[i].x += dx * push
        f[i].y += dy * push
        f[j].x -= dx * push
        f[j].y -= dy * push
      }
    }
    for (const [a, b] of edges) {
      const dx = pos[b].x - pos[a].x
      const dy = pos[b].y - pos[a].y
      const d = Math.max(Math.hypot(dx, dy), 1)
      const pull = (d - rest) * 0.04
      f[a].x += (dx / d) * pull
      f[a].y += (dy / d) * pull
      f[b].x -= (dx / d) * pull
      f[b].y -= (dy / d) * pull
    }
    for (let i = 0; i < n; i++) {
      f[i].x += (W / 2 - pos[i].x) * 0.01
      f[i].y += (H / 2 - pos[i].y) * 0.01
      pos[i].x = Math.min(W - 60, Math.max(60, pos[i].x + Math.max(-20, Math.min(20, f[i].x)) * cool))
      pos[i].y = Math.min(H - 30, Math.max(30, pos[i].y + Math.max(-20, Math.min(20, f[i].y)) * cool))
    }
  }
  return pos
}

type Selection = { kind: 'entity'; name: string } | { kind: 'relation'; index: number } | null
interface View {
  k: number
  x: number
  y: number
}
const HOME: View = { k: 1, x: 0, y: 0 }
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/**
 * The knowledge graph drawn as connected nodes, with each relation's label on its arrow.
 * Wheel zooms, dragging the background pans, nodes can be dragged, and clicking a node or relation shows its details.
 */
export function KnowledgeGraph({ knowledge: k }: { knowledge: ChatKnowledge }) {
  const { t } = useI18n()
  const svg = useRef<SVGSVGElement>(null)
  const [hover, setHover] = useState<string | null>(null)
  const [selected, setSelected] = useState<Selection>(null)
  const [view, setView] = useState<View>(HOME)
  const base = useMemo(() => layout(k), [k])
  // Positions the user dragged nodes to, by entity name; they survive new entities arriving.
  const [moved, setMoved] = useState<Record<string, Pos>>({})
  const pos = k.entities.map((e, i) => moved[e.name] ?? base[i])
  const at = (name: string): Pos | undefined => pos[k.entities.findIndex((e) => e.name.toLowerCase() === name.toLowerCase())]
  const drag = useRef<{ kind: 'pan' | 'node'; name?: string; sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null)

  /** Pixel offset on screen to the SVG's own coordinate system (viewBox units). */
  const toSvg = (cx: number, cy: number): Pos => {
    const m = svg.current!.getScreenCTM()!.inverse()
    return { x: m.a * cx + m.e, y: m.d * cy + m.f }
  }

  // A non-passive wheel listener, so the page does not scroll while zooming.
  useEffect(() => {
    const el = svg.current
    if (!el) return
    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault()
      const p = toSvg(ev.clientX, ev.clientY)
      setView((v) => {
        const nk = clamp(v.k * Math.exp(-ev.deltaY * 0.0015), 0.3, 6)
        // Keep the point under the cursor fixed.
        return { k: nk, x: p.x - ((p.x - v.x) / v.k) * nk, y: p.y - ((p.y - v.y) / v.k) * nk }
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const zoomBy = (f: number) =>
    setView((v) => {
      const nk = clamp(v.k * f, 0.3, 6)
      return { k: nk, x: W / 2 - ((W / 2 - v.x) / v.k) * nk, y: H / 2 - ((H / 2 - v.y) / v.k) * nk }
    })

  const onDown = (ev: React.PointerEvent, kind: 'pan' | 'node', name?: string) => {
    ev.stopPropagation()
    svg.current!.setPointerCapture(ev.pointerId)
    const p = toSvg(ev.clientX, ev.clientY)
    const start = kind === 'node' ? at(name!)! : { x: view.x, y: view.y }
    drag.current = { kind, name, sx: p.x, sy: p.y, ox: start.x, oy: start.y, moved: false }
  }
  const onMove = (ev: React.PointerEvent) => {
    const d = drag.current
    if (!d) return
    const p = toSvg(ev.clientX, ev.clientY)
    const dx = p.x - d.sx
    const dy = p.y - d.sy
    if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true
    if (!d.moved) return
    if (d.kind === 'pan') setView((v) => ({ ...v, x: d.ox + dx, y: d.oy + dy }))
    else setMoved((m) => ({ ...m, [d.name!]: { x: d.ox + dx / view.k, y: d.oy + dy / view.k } }))
  }
  const onUp = () => {
    const d = drag.current
    drag.current = null
    // A click without movement selects (or, on the background, clears the selection).
    if (d && !d.moved) setSelected(d.kind === 'node' ? { kind: 'entity', name: d.name! } : null)
  }

  // Several relations between the same two entities are drawn as separate curves.
  const seen = new Map<string, number>()
  const edges = k.relations.flatMap((r, i) => {
    const a = at(r.from)
    const b = at(r.to)
    if (!a || !b) return []
    const pair = [r.from, r.to].map((s) => s.toLowerCase()).sort().join('\n')
    const nth = seen.get(pair) ?? 0
    seen.set(pair, nth + 1)
    return [{ r, a, b, nth, i }]
  })

  const focus = hover ?? (selected?.kind === 'entity' ? selected.name : null)
  const linked = (name: string) => focus === null || focus === name || k.relations.some((r) => (r.from === focus && r.to === name) || (r.to === focus && r.from === name))
  const entity = selected?.kind === 'entity' ? k.entities.find((e) => e.name === selected.name) : undefined
  const relation = selected?.kind === 'relation' ? k.relations[selected.index] : undefined

  return (
    <div className="space-y-2">
      <div className="relative">
        <svg
          ref={svg}
          viewBox={`0 0 ${W} ${H}`}
          className="w-full cursor-grab touch-none rounded-md border bg-muted/20 select-none active:cursor-grabbing"
          role="img"
          onPointerDown={(ev) => onDown(ev, 'pan')}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
        >
          <defs>
            <marker id="kg-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0 0L10 5L0 10z" fill="var(--muted-foreground)" />
            </marker>
          </defs>
          <g transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
            {edges.map(({ r, a, b, nth, i }) => {
              const dx = b.x - a.x
              const dy = b.y - a.y
              const d = Math.max(Math.hypot(dx, dy), 1)
              const sx = a.x + (dx / d) * (R + 1)
              const sy = a.y + (dy / d) * (R + 1)
              const ex = b.x - (dx / d) * (R + 3)
              const ey = b.y - (dy / d) * (R + 3)
              const bend = nth === 0 ? 0 : (nth % 2 ? 1 : -1) * Math.ceil(nth / 2) * 28
              const mx = (sx + ex) / 2 - (dy / d) * bend
              const my = (sy + ey) / 2 + (dx / d) * bend
              const lx = (sx + ex) / 4 + mx / 2
              const ly = (sy + ey) / 4 + my / 2
              const on = selected?.kind === 'relation' && selected.index === i
              const dim = !on && focus !== null && r.from !== focus && r.to !== focus
              const path = `M${sx} ${sy}Q${mx} ${my} ${ex} ${ey}`
              return (
                <g key={i} opacity={dim ? 0.15 : 1} className="cursor-pointer" onPointerDown={(ev) => ev.stopPropagation()} onClick={() => setSelected({ kind: 'relation', index: i })}>
                  <title>{`${r.from} → ${r.relation} → ${r.to}`}</title>
                  <path d={path} fill="none" stroke="transparent" strokeWidth={12} />
                  <path d={path} fill="none" stroke={on ? 'var(--series-1)' : 'var(--muted-foreground)'} strokeWidth={on ? 2.2 : 1.2} markerEnd="url(#kg-arrow)" />
                  <text x={lx} y={ly - 3} textAnchor="middle" fontSize={10} fontWeight={on ? 600 : 400} fill={on ? 'var(--foreground)' : 'var(--muted-foreground)'} stroke="var(--background)" strokeWidth={3} paintOrder="stroke">
                    {r.relation}
                  </text>
                </g>
              )
            })}
            {k.entities.map((e, i) => {
              const on = selected?.kind === 'entity' && selected.name === e.name
              return (
                <g
                  key={e.name}
                  opacity={linked(e.name) ? 1 : 0.2}
                  onPointerDown={(ev) => onDown(ev, 'node', e.name)}
                  onMouseEnter={() => setHover(e.name)}
                  onMouseLeave={() => setHover(null)}
                  className="cursor-pointer"
                >
                  <title>{[e.type ? `${e.name} (${e.type})` : e.name, ...e.facts].join('\n')}</title>
                  <circle cx={pos[i].x} cy={pos[i].y} r={on ? R + 2 : R} fill="var(--series-1)" stroke={on ? 'var(--foreground)' : 'var(--background)'} strokeWidth={2} />
                  <text x={pos[i].x} y={pos[i].y + R + 13} textAnchor="middle" fontSize={11} fontWeight={500} fill="var(--foreground)" stroke="var(--background)" strokeWidth={3} paintOrder="stroke">
                    {e.name}
                  </text>
                </g>
              )
            })}
          </g>
        </svg>
        <div className="absolute top-2 right-2 flex flex-col gap-1">
          {[
            { icon: ZoomIn, label: t('Zoom in'), run: () => zoomBy(1.3) },
            { icon: ZoomOut, label: t('Zoom out'), run: () => zoomBy(1 / 1.3) },
            { icon: Maximize, label: t('Reset view'), run: () => (setView(HOME), setMoved({})) }
          ].map(({ icon: Icon, label, run }) => (
            <button key={label} title={label} aria-label={label} onClick={run} className="rounded-md border bg-background p-1.5 text-muted-foreground hover:text-foreground">
              <Icon className="size-3.5" />
            </button>
          ))}
        </div>
      </div>

      <div className="min-h-12 rounded-md border px-3 py-2 text-sm">
        {entity ? (
          <>
            <div className="font-medium">
              {entity.name}
              {entity.type && <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-xs font-normal text-muted-foreground">{entity.type}</span>}
            </div>
            {entity.facts.length > 0 && (
              <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted-foreground">
                {entity.facts.map((f, i) => (
                  <li key={i}>{f}</li>
                ))}
              </ul>
            )}
            <ul className="mt-1.5 space-y-0.5 text-xs">
              {k.relations.flatMap((r, i) =>
                r.from === entity.name || r.to === entity.name ? (
                  <li key={i}>
                    <button className="text-left hover:underline" onClick={() => setSelected({ kind: 'relation', index: i })}>
                      {r.from} <span className="text-muted-foreground">— {r.relation} →</span> {r.to}
                    </button>
                  </li>
                ) : []
              )}
            </ul>
          </>
        ) : relation ? (
          <div className="space-y-1">
            <div>
              <button className="font-medium hover:underline" onClick={() => setSelected({ kind: 'entity', name: relation.from })}>
                {relation.from}
              </button>
              <span className="mx-2 rounded bg-muted px-1.5 py-0.5 text-xs">{relation.relation}</span>
              <button className="font-medium hover:underline" onClick={() => setSelected({ kind: 'entity', name: relation.to })}>
                {relation.to}
              </button>
            </div>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">{t('Scroll to zoom, drag to move, click a node or an arrow for details.')}</p>
        )}
      </div>
    </div>
  )
}
