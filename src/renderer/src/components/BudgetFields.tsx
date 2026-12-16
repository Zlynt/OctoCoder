import { BUDGET_FIELDS, type Budget } from '@shared/types'
import { N_, useI18n } from '@/lib/i18n'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

const FIELD_TEXT: Record<keyof Budget, { label: string; hint: string }> = {
  steps: { label: N_('Max steps'), hint: N_('model requests per reply') },
  toolCalls: { label: N_('Max tool calls'), hint: N_('per reply') },
  outputTokens: { label: N_('Max output tokens'), hint: N_('generated per reply') },
  minutes: { label: N_('Max minutes'), hint: N_('not counting waits for you') }
}

interface Props {
  value: Partial<Budget>
  /** Shown as the placeholder for unset values (an agent inheriting Settings). */
  inherited?: Budget
  onChange: (value: Partial<Budget>) => void
}

/** The four limits of a reply's tool loop. 0 means unlimited. */
export function BudgetFields({ value, inherited, onChange }: Props) {
  const { t } = useI18n()
  return (
    <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
      {BUDGET_FIELDS.map(({ key }) => (
        <div key={key} className="space-y-1.5">
          <Label>{t(FIELD_TEXT[key].label)}</Label>
          <Input
            type="number"
            min={0}
            value={value[key] ?? ''}
            placeholder={inherited ? String(inherited[key]) : undefined}
            onChange={(e) => {
              const next = { ...value }
              if (e.target.value === '') delete next[key]
              else next[key] = Math.max(0, Math.floor(Number(e.target.value)))
              onChange(next)
            }}
          />
          <p className="text-[11px] text-muted-foreground">{t(FIELD_TEXT[key].hint)}</p>
        </div>
      ))}
    </div>
  )
}
