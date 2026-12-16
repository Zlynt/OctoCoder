// Translations. The English text itself is the key: t('Save') returns "Save" in English and the
// entry of the same name in the active language's dictionary otherwise. A missing entry falls back
// to English, so a half-translated UI still works.

import { createContext, Fragment, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { pt } from './pt'
import { uk } from './uk'
import { es } from './es'
import { fr } from './fr'
import { de } from './de'

export type Lang = 'en' | 'pt' | 'uk' | 'es' | 'fr' | 'de'
export type LangChoice = Lang | 'auto'

/** A translation, or one per plural form (see tn). */
export type Entry = string | Partial<Record<Intl.LDMLPluralRule, string>>
export type Dictionary = Record<string, Entry>

/** Languages shown in Settings, each named in itself. */
export const LANGUAGES: { id: Lang; name: string; tag: string }[] = [
  { id: 'en', name: 'English (US)', tag: 'en-US' },
  { id: 'pt', name: 'Português (Portugal)', tag: 'pt-PT' },
  { id: 'uk', name: 'Українська', tag: 'uk-UA' },
  { id: 'es', name: 'Español', tag: 'es-ES' },
  { id: 'fr', name: 'Français', tag: 'fr-FR' },
  { id: 'de', name: 'Deutsch', tag: 'de-DE' }
]

const DICTIONARIES: Partial<Record<Lang, Dictionary>> = { pt, uk, es, fr, de }
const STORAGE_KEY = 'octo.language'

function detect(): Lang {
  const code = (navigator.language || 'en').slice(0, 2).toLowerCase()
  return LANGUAGES.some((l) => l.id === code) ? (code as Lang) : 'en'
}

export function storedChoice(): LangChoice {
  const v = localStorage.getItem(STORAGE_KEY)
  return v === 'auto' || LANGUAGES.some((l) => l.id === v) ? ((v as LangChoice) ?? 'auto') : 'auto'
}

let current: Lang = 'en'
let plural = new Intl.PluralRules('en-US')

function activate(lang: Lang): void {
  current = lang
  const tag = LANGUAGES.find((l) => l.id === lang)!.tag
  plural = new Intl.PluralRules(tag)
  document.documentElement.lang = tag
}

activate(storedChoice() === 'auto' ? detect() : (storedChoice() as Lang))

const fill = (text: string, vars?: Record<string, string | number>): string =>
  vars ? text.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)) : text

/** Marks a string for translation without translating it yet (module-level constants); pass it to t() when rendering. */
export const N_ = (text: string): string => text

/** Thinking effort levels, by name. */
export const EFFORT_NAMES: Record<string, string> = {
  low: N_('low'),
  medium: N_('medium'),
  high: N_('high'),
  xhigh: N_('xhigh'),
  max: N_('max')
}

/** Translates `text`; `{name}` placeholders are filled from `vars`. */
export function t(text: string, vars?: Record<string, string | number>): string {
  const e = DICTIONARIES[current]?.[text]
  return fill(typeof e === 'string' ? e : text, vars)
}

/** Picks a plural form: `other` is the key, `one` is the English singular. {n} is filled in. */
export function tn(n: number, one: string, other: string, vars?: Record<string, string | number>): string {
  const e = DICTIONARIES[current]?.[other]
  const all = { n, ...vars }
  if (e && typeof e !== 'string') return fill(e[plural.select(n)] ?? e.other ?? other, all)
  if (typeof e === 'string') return fill(e, all)
  return fill(n === 1 ? one : other, all)
}

/** Like t(), but `{name}` placeholders become React nodes (for text with links, bold or code inside). */
export function rich(text: string, parts: Record<string, ReactNode>): ReactNode {
  const e = DICTIONARIES[current]?.[text]
  const source = typeof e === 'string' ? e : text
  return source.split(/(\{\w+\})/).map((chunk, i) => {
    const key = /^\{(\w+)\}$/.exec(chunk)?.[1]
    return <Fragment key={i}>{key && key in parts ? parts[key] : chunk}</Fragment>
  })
}

/** The BCP 47 tag of the active language, for dates and numbers. */
export const localeTag = (): string => LANGUAGES.find((l) => l.id === current)!.tag

interface Ctx {
  choice: LangChoice
  lang: Lang
  setChoice: (choice: LangChoice) => void
}

const I18nContext = createContext<Ctx>({ choice: 'auto', lang: 'en', setChoice: () => {} })

export function I18nProvider({ children }: { children: ReactNode }) {
  const [choice, setChoiceState] = useState<LangChoice>(storedChoice)
  const lang: Lang = choice === 'auto' ? detect() : choice
  activate(lang) // before the children render, so t() already speaks the new language
  const setChoice = useCallback((c: LangChoice) => {
    localStorage.setItem(STORAGE_KEY, c)
    setChoiceState(c)
  }, [])
  useEffect(() => document.documentElement.setAttribute('lang', localeTag()), [lang])
  const value = useMemo(() => ({ choice, lang, setChoice }), [choice, lang, setChoice])
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

/** Subscribes the component to language changes; returns the translation helpers. */
export function useI18n() {
  const ctx = useContext(I18nContext)
  return { ...ctx, t, tn, rich }
}
