// A model id field: type any model, or pick one the server lists from a styled menu
// (the browser's own <datalist> popup cannot be styled and looks out of place).

import { useRef, useState } from 'react'
import { Check, ChevronDown } from 'lucide-react'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { useI18n } from '@/lib/i18n'

interface Props {
  value: string
  onChange: (value: string) => void
  /** Models to offer; the menu button is disabled when there are none. */
  models: string[]
  id?: string
  placeholder?: string
  className?: string
}

export function ModelInput({ value, onChange, models, id, placeholder, className }: Props) {
  const { t, tn } = useI18n()
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState<number>()

  return (
    <div ref={box} className={cn('relative', className)}>
      <Input
        id={id}
        className="pr-9 font-mono text-xs"
        placeholder={placeholder}
        value={value}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => onChange(e.target.value)}
      />
      <DropdownMenu onOpenChange={(open) => open && setWidth(box.current?.offsetWidth)}>
        <DropdownMenuTrigger asChild disabled={!models.length}>
          <button
            type="button"
            className="absolute inset-y-0 right-0 flex w-9 items-center justify-center rounded-r-md text-muted-foreground hover:text-foreground disabled:pointer-events-none disabled:opacity-40 data-[state=open]:text-foreground"
            title={models.length ? t('Choose a model') : t('Test the connection to list the server’s models')}
            aria-label={t('Choose a model')}
          >
            <ChevronDown className="size-4" />
          </button>
        </DropdownMenuTrigger>
        {/* As wide as the field, lined up under it. */}
        <DropdownMenuContent align="end" alignOffset={0} sideOffset={4} style={{ width }} className="max-h-72 min-w-56">
          <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
            {tn(models.length, '{n} model on the server', '{n} models on the server')}
          </DropdownMenuLabel>
          {models.map((m) => (
            <DropdownMenuItem key={m} onSelect={() => onChange(m)} className="font-mono text-xs" title={m}>
              <span className="min-w-0 flex-1 truncate">{m}</span>
              <Check className={cn('size-3.5', m === value ? 'opacity-100' : 'opacity-0')} />
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
