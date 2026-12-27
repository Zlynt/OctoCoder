import {
  Children,
  createContext,
  isValidElement,
  memo,
  useContext,
  useDeferredValue,
  useState,
  type ComponentProps,
  type ReactNode
} from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Check, Code2, Loader2, Copy, Eye, Maximize2, Minimize2 } from 'lucide-react'
import { useI18n } from '@/lib/i18n'
import { isHtmlPath, useOpenHtml } from '@/lib/openHtml'

/** True while the message this text belongs to is still being written. */
const Streaming = createContext(false)

/** A ```html block holding a whole page (a report) is shown rendered inside the chat. */
function htmlDocument(children: ReactNode, streaming: boolean): { html: string; building: boolean } | null {
  const child = Children.toArray(children)[0]
  if (!isValidElement(child)) return null
  const props = child.props as { className?: string; children?: ReactNode }
  if (!/\blanguage-html\b/.test(props.className ?? '') || typeof props.children !== 'string') return null
  const html = props.children
  const isPage = /<!doctype html|<html[\s>]/i.test(html)
  // The page is only drawn once its last tag has arrived; until then a placeholder stands in for it.
  if (streaming && isPage && !/<\/html>\s*$/i.test(html)) return { html, building: true }
  return isPage ? { html, building: false } : null
}

/** Shown in place of the page while the model is still writing it. */
function HtmlBuilding({ size }: { size: number }) {
  const { t } = useI18n()
  return (
    <div className="my-3 overflow-hidden rounded-xl border">
      <div className="flex items-center gap-2 border-b bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" />
        <span className="font-medium">{t('Building the page…')}</span>
        <span className="ml-auto tabular-nums">{(size / 1024).toFixed(1)} KB</span>
      </div>
      <div className="h-72 animate-pulse space-y-3 bg-muted/20 p-5" aria-hidden>
        <div className="h-5 w-1/3 rounded bg-muted" />
        <div className="h-3 w-2/3 rounded bg-muted/70" />
        <div className="h-3 w-1/2 rounded bg-muted/70" />
        <div className="mt-5 grid grid-cols-3 gap-3">
          <div className="h-24 rounded bg-muted/60" />
          <div className="h-24 rounded bg-muted/60" />
          <div className="h-24 rounded bg-muted/60" />
        </div>
        <div className="h-3 w-3/4 rounded bg-muted/70" />
      </div>
    </div>
  )
}

/**
 * The page runs in a sandbox with no scripts and no access to the app: the app's content security policy
 * already blocks scripts, and the sandbox also blocks forms, popups and navigation of the app itself.
 */
function HtmlPreview({ html, source }: { html: string; source: ReactNode }) {
  const { t } = useI18n()
  const [view, setView] = useState<'page' | 'code'>('page')
  const [tall, setTall] = useState(false)
  const shown = useDeferredValue(html)
  return (
    <div className="my-3 overflow-hidden rounded-xl border">
      <div className="flex items-center gap-1 border-b bg-muted/40 px-2 py-1 text-xs text-muted-foreground">
        <span className="mr-auto pl-1 font-medium">HTML</span>
        <button
          onClick={() => setView(view === 'page' ? 'code' : 'page')}
          className="flex items-center gap-1 rounded-md px-2 py-1 hover:bg-accent hover:text-foreground"
        >
          {view === 'page' ? <Code2 className="size-3.5" /> : <Eye className="size-3.5" />}
          {view === 'page' ? t('Code') : t('Page')}
        </button>
        {view === 'page' && (
          <button
            onClick={() => setTall(!tall)}
            className="rounded-md p-1.5 hover:bg-accent hover:text-foreground"
            title={tall ? t('Smaller') : t('Larger')}
          >
            {tall ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
          </button>
        )}
      </div>
      {view === 'page' ? (
        <iframe
          title="HTML"
          sandbox=""
          srcDoc={shown}
          className="block w-full bg-white"
          style={{ height: tall ? '85vh' : 560 }}
        />
      ) : (
        <div className="max-h-[560px] overflow-auto">{source}</div>
      )}
    </div>
  )
}

function CodeBlock({ node: _node, ...props }: ComponentProps<'pre'> & { node?: unknown }) {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)
  const copy = (e: React.MouseEvent<HTMLButtonElement>) => {
    const text = e.currentTarget.parentElement?.querySelector('pre')?.innerText ?? ''
    void navigator.clipboard.writeText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }
  const streaming = useContext(Streaming)
  const page = htmlDocument(props.children, streaming)
  const block = (
    <div className="group/code relative">
      <pre {...props} />
      <button
        onClick={copy}
        className="absolute top-2 right-2 rounded-md border bg-background/80 p-1.5 text-muted-foreground opacity-0 transition group-hover/code:opacity-100 pointer-coarse:opacity-100 hover:text-foreground"
        title={t('Copy code')}
      >
        {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      </button>
    </div>
  )
  if (page?.building) return <HtmlBuilding size={page.html.length} />
  return page ? <HtmlPreview html={page.html} source={block} /> : block
}

/** A link to a local HTML page opens it in the chat's browser instead of leaving the app. */
function Link({ node: _node, href, ...props }: ComponentProps<'a'> & { node?: unknown }) {
  const { t } = useI18n()
  const open = useOpenHtml()
  if (open && isHtmlPath(href)) {
    return (
      <a
        {...props}
        href={href}
        title={t('Open in the browser')}
        onClick={(e) => {
          e.preventDefault()
          open(href)
        }}
      />
    )
  }
  return <a {...props} href={href} target="_blank" rel="noreferrer" />
}

/** `path/to/page.html` in inline code is clickable too. */
function Code({ node: _node, className, children, ...props }: ComponentProps<'code'> & { node?: unknown }) {
  const { t } = useI18n()
  const open = useOpenHtml()
  const text = typeof children === 'string' ? children : ''
  if (open && !className && text && !/\s/.test(text) && isHtmlPath(text)) {
    return (
      <code
        {...props}
        role="link"
        tabIndex={0}
        title={t('Open in the browser')}
        className="cursor-pointer underline decoration-dotted underline-offset-2 hover:text-primary"
        onClick={() => open(text)}
        onKeyDown={(e) => e.key === 'Enter' && open(text)}
      >
        {children}
      </code>
    )
  }
  return (
    <code className={className} {...props}>
      {children}
    </code>
  )
}

export const Markdown = memo(function Markdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
  return (
    <Streaming.Provider value={streaming}>
      <div className="markdown">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          components={{
            pre: CodeBlock,
            code: Code,
            a: Link
          }}
        >
          {text}
        </ReactMarkdown>
      </div>
    </Streaming.Provider>
  )
})
