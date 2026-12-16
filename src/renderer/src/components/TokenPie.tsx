import { formatPercent, formatTokens, type ContextSlice, type SliceKey } from '@shared/tokens'
import { cn } from '@/lib/utils'
import { N_, useI18n } from '@/lib/i18n'

/** Fixed slot per kind, so a part keeps its colour. "Free" is the neutral track, not a data colour. */
export const SLICE_STYLE: Record<SliceKey, { label: string; color: string; hint: string }> = {
  system: { label: N_('System & tools'), color: 'var(--series-1)', hint: N_('The agent prompt, AGENTS.md, memory and the tool definitions') },
  user: { label: N_('You'), color: 'var(--series-2)', hint: N_('Your messages, notices from OctoCoder and the summary of compacted history') },
  assistant: { label: N_('Assistant'), color: 'var(--series-3)', hint: N_('Replies and tool calls the model wrote (its reasoning is not sent again)') },
  tools: { label: N_('Tool results'), color: 'var(--series-4)', hint: N_('What tools returned: file contents, command output, search results') },
  free: { label: N_('Free'), color: 'color-mix(in oklab, var(--muted-foreground) 28%, transparent)', hint: N_('Room left in the context window') }
}

const R = 46
const INNER = 30

const point = (radius: number, angle: number): [number, number] => [50 + radius * Math.sin(angle), 50 - radius * Math.cos(angle)]

function arcPath(from: number, to: number): string {
  const [x0, y0] = point(R, from)
  const [x1, y1] = point(R, to)
  const [x2, y2] = point(INNER, to)
  const [x3, y3] = point(INNER, from)
  const large = to - from > Math.PI ? 1 : 0
  return `M${x0} ${y0}A${R} ${R} 0 ${large} 1 ${x1} ${y1}L${x2} ${y2}A${INNER} ${INNER} 0 ${large} 0 ${x3} ${y3}Z`
}

interface DonutProps {
  slices: ContextSlice[]
  /** What the whole circle stands for: the context window, or just the context when the window is unknown. */
  total: number
  size: number
  /** Colour the 2px gaps between slices take: the surface the chart sits on. */
  surface: string
  gap?: number
  hovered?: SliceKey | null
  onHover?: (key: SliceKey | null) => void
  label: string
  children?: React.ReactNode
}

export function Donut({ slices, total, size, surface, gap = 2, hovered, onHover, label, children }: DonutProps) {
  const { t } = useI18n()
  let angle = 0
  const marks = slices.map((s) => {
    const share = total > 0 ? Math.min(1, s.tokens / total) : 0
    const from = angle
    angle += share * Math.PI * 2
    return { ...s, from, to: angle, share }
  })

  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      <svg viewBox="0 0 100 100" width={size} height={size} role="img" aria-label={label}>
        {marks.map((m) => {
          const style = SLICE_STYLE[m.key]
          const dim = hovered && hovered !== m.key
          const common = {
            fill: style.color,
            stroke: surface,
            strokeWidth: gap,
            vectorEffect: 'non-scaling-stroke' as const,
            opacity: dim ? 0.35 : 1,
            className: 'outline-none transition-opacity',
            onMouseEnter: () => onHover?.(m.key),
            onMouseLeave: () => onHover?.(null),
            onFocus: () => onHover?.(m.key),
            onBlur: () => onHover?.(null),
            tabIndex: onHover ? 0 : undefined,
            'aria-label': t('{part}: {n} tokens', { part: t(style.label), n: m.tokens.toLocaleString() })
          }
          // A single part filling the circle has no ends to draw an arc between.
          if (m.share >= 0.9999)
            return <circle key={m.key} cx={50} cy={50} r={(R + INNER) / 2} {...common} fill="none" stroke={style.color} strokeWidth={R - INNER} vectorEffect="none" />
          return <path key={m.key} d={arcPath(m.from, m.to)} {...common} />
        })}
      </svg>
      {children && <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">{children}</div>}
    </div>
  )
}

/** The figures behind the chart: every part with its tokens and share, so close values can be told apart. */
export function Legend({
  slices,
  total,
  hovered,
  onHover
}: {
  slices: ContextSlice[]
  total: number
  hovered: SliceKey | null
  onHover: (key: SliceKey | null) => void
}) {
  const { t } = useI18n()
  return (
    <ul className="min-w-0 flex-1 space-y-0.5">
      {slices.map((s) => {
        const style = SLICE_STYLE[s.key]
        return (
          <li
            key={s.key}
            title={t(style.hint)}
            onMouseEnter={() => onHover(s.key)}
            onMouseLeave={() => onHover(null)}
            className={cn('flex items-center gap-2 rounded px-1.5 py-0.5', hovered === s.key && 'bg-accent')}
          >
            <span className="size-2.5 shrink-0 rounded-[3px]" style={{ background: style.color }} />
            <span className="min-w-0 flex-1 truncate text-foreground">{t(style.label)}</span>
            <span className="font-mono">{s.tokens.toLocaleString()}</span>
            <span className="w-11 text-right font-mono text-muted-foreground">{formatPercent(total > 0 ? s.tokens / total : 0)}</span>
          </li>
        )
      })}
    </ul>
  )
}

/** Centre text of the big donut: the share used, or the hovered part. */
export function DonutCenter({
  hovered,
  slices,
  total,
  used,
  windowKnown
}: {
  hovered: SliceKey | null
  slices: ContextSlice[]
  total: number
  used: number
  windowKnown: boolean
}) {
  const { t } = useI18n()
  const part = hovered ? slices.find((s) => s.key === hovered) : undefined
  if (part) {
    return (
      <>
        <span className="font-mono text-base leading-none font-semibold">{formatPercent(total > 0 ? part.tokens / total : 0)}</span>
        <span className="mt-0.5 max-w-[4.5rem] truncate text-[10px] text-muted-foreground">{t(SLICE_STYLE[part.key].label)}</span>
      </>
    )
  }
  return windowKnown ? (
    <>
      <span className="font-mono text-base leading-none font-semibold">{formatPercent(used)}</span>
      <span className="mt-0.5 text-[10px] text-muted-foreground">{t('used')}</span>
    </>
  ) : (
    <>
      <span className="font-mono text-base leading-none font-semibold">{formatTokens(total)}</span>
      <span className="mt-0.5 text-[10px] text-muted-foreground">{t('tokens')}</span>
    </>
  )
}
