// Settings → "Agents at once per model": a default limit plus per-model overrides.

import { useEffect, useState } from 'react'
import { Plus, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useI18n } from '@/lib/i18n'

type Row = { model: string; limit: number }

const toRows = (limits: Record<string, number>): Row[] => Object.entries(limits).map(([model, limit]) => ({ model, limit }))

/** Rows without a model name are kept on screen while being typed, but not saved. */
function toRecord(rows: Row[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const r of rows) if (r.model.trim()) out[r.model.trim()] = r.limit
  return out
}

const sameRecord = (a: Record<string, number>, b: Record<string, number>) =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k] === v)

/** A whole number of agents, 0 or more (0 = unlimited). */
export const parseLimit = (text: string): number => Math.max(0, Math.floor(Number(text) || 0))

interface Props {
  /** The default for every model (0 = unlimited). */
  value: number
  onChange: (value: number) => void
  overrides: Record<string, number>
  onOverridesChange: (overrides: Record<string, number>) => void
  /** Model ids the server offers, suggested for the overrides. */
  models: string[]
}

export function ModelLimits({ value, onChange, overrides, onOverridesChange, models }: Props) {
  const { t } = useI18n()
  const [rows, setRows] = useState(() => toRows(overrides))

  // Settings re-read from disk (the dialog opening) replace what is shown.
  useEffect(() => {
    if (!sameRecord(toRecord(rows), overrides)) setRows(toRows(overrides))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overrides])

  const update = (next: Row[]) => {
    setRows(next)
    onOverridesChange(toRecord(next))
  }

  return (
    <div className="space-y-2">
      <Label>{t('Agents at once per model (0 = unlimited)')}</Label>
      <p className="text-xs text-muted-foreground">
        {t('How many agents may send requests to the same model at the same time; the others wait their turn. Match what the server can run in parallel (llama.cpp: --parallel). Agents running tools hold no slot. Does not apply to Claude Code.')}
      </p>
      <div className="flex items-center gap-2">
        <span className="w-48 shrink-0 text-sm text-muted-foreground">{t('Every model')}</span>
        <Input type="number" min={0} step={1} className="w-24" value={value} onChange={(e) => onChange(parseLimit(e.target.value))} />
      </div>
      <datalist id="model-limit-options">
        {models.map((m) => (
          <option key={m} value={m} />
        ))}
      </datalist>
      {rows.map((row, i) => (
        <div key={i} className="flex items-center gap-2">
          <Input
            list="model-limit-options"
            className="w-48 shrink-0 font-mono text-xs"
            placeholder={t('Model')}
            value={row.model}
            onChange={(e) => update(rows.map((r, j) => (j === i ? { ...r, model: e.target.value } : r)))}
          />
          <Input
            type="number"
            min={0}
            step={1}
            className="w-24"
            value={row.limit}
            onChange={(e) => update(rows.map((r, j) => (j === i ? { ...r, limit: parseLimit(e.target.value) } : r)))}
          />
          <Button variant="ghost" size="icon" className="size-8" title={t('Remove')} onClick={() => update(rows.filter((_, j) => j !== i))}>
            <X />
          </Button>
        </div>
      ))}
      <Button
        variant="outline"
        size="sm"
        onClick={() => update([...rows, { model: models.find((m) => !(m in overrides)) ?? '', limit: 1 }])}
      >
        <Plus /> {t('Limit for one model')}
      </Button>
    </div>
  )
}
